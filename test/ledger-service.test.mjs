import test from 'node:test';
import assert from 'node:assert/strict';

import { calculateInvoiceTotal, computeIdempotencyKey, applyCreditNote, formatInvoiceCsvRow, splitInvoiceEvenly } from '../packages/ledger-service/src/invoice-calculator.mjs';
import { computeBackoffMs, classifyDeliveryOutcome, verifyWebhookSignature, isWebhookTimestampFresh, summarizeDeliveryBatch } from '../packages/ledger-service/src/webhook-retry.mjs';
import { createTokenBucketLimiter, computeLatencyPercentiles } from '../packages/ledger-service/src/rate-limiter.mjs';

test('Invoice Calculator: calculateInvoiceTotal', async (t) => {
  await t.test('basic calculation without discount or tax', () => {
    const items = [
      { unitPriceCents: 1000, quantity: 2 },
      { unitPriceCents: 500, quantity: 1 },
    ];
    const res = calculateInvoiceTotal(items);
    assert.deepEqual(res, {
      subtotalCents: 2500,
      discountCents: 0,
      taxCents: 0,
      totalCents: 2500,
    });
  });

  await t.test('calculation with discount and tax', () => {
    const items = [{ unitPriceCents: 10000, quantity: 1 }];
    const res = calculateInvoiceTotal(items, { discountPercent: 10, taxRate: 0.2 });
    // subtotal = 10000
    // discount 10% = 1000 -> discountedSubtotal = 9000
    // tax 20% = 1800 -> total = 10800
    assert.deepEqual(res, {
      subtotalCents: 10000,
      discountCents: 1000,
      taxCents: 1800,
      totalCents: 10800,
    });
  });

  await t.test('validation errors', () => {
    assert.throws(() => calculateInvoiceTotal([]), /Items must be a non-empty array/);
    assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: -1, quantity: 1 }]), /unitPriceCents must be a non-negative integer/);
    assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: 100, quantity: -1 }]), /quantity must be a non-negative integer/);
    assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: 100, quantity: 1 }], { discountPercent: 60 }), /discountPercent must be between 0 and 50/);
    assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: 100, quantity: 1 }], { taxRate: 0.4 }), /taxRate must be between 0 and 0.3/);
  });
});

test('Invoice Calculator: computeIdempotencyKey', async (t) => {
  await t.test('computes consistent sha256 hex digest', () => {
    const key1 = computeIdempotencyKey('tenant_1', 'order_123', 5000);
    const key2 = computeIdempotencyKey('tenant_1', 'order_123', 5000);
    const key3 = computeIdempotencyKey('tenant_2', 'order_123', 5000);

    assert.equal(typeof key1, 'string');
    assert.equal(key1.length, 64);
    assert.equal(key1, key2);
    assert.notEqual(key1, key3);
  });

  await t.test('validates inputs', () => {
    assert.throws(() => computeIdempotencyKey('', 'order_1', 100), /tenantId must be a non-empty string/);
    assert.throws(() => computeIdempotencyKey('tenant_1', '', 100), /orderId must be a non-empty string/);
    assert.throws(() => computeIdempotencyKey('tenant_1', 'order_1', -1), /totalCents must be a non-negative integer/);
  });
});

test('Invoice Calculator: applyCreditNote', async (t) => {
  await t.test('applies credit note correctly', () => {
    const summary = { subtotalCents: 1000, totalCents: 1000 };
    const res = applyCreditNote(summary, 300);
    assert.deepEqual(res, {
      subtotalCents: 1000,
      totalCents: 1000,
      creditCents: 300,
      netTotalCents: 700,
    });
  });

  await t.test('applies zero credit and full credit correctly', () => {
    const summary = { totalCents: 500 };
    assert.deepEqual(applyCreditNote(summary, 0), {
      totalCents: 500,
      creditCents: 0,
      netTotalCents: 500,
    });
    assert.deepEqual(applyCreditNote(summary, 500), {
      totalCents: 500,
      creditCents: 500,
      netTotalCents: 0,
    });
  });

  await t.test('validates invoiceSummary and creditCents inputs and bounds', () => {
    assert.throws(() => applyCreditNote(null, 100), /invoiceSummary must be a valid object/);
    assert.throws(() => applyCreditNote([], 100), /invoiceSummary must be a valid object/);
    assert.throws(() => applyCreditNote({ totalCents: -1 }, 100), /invoiceSummary\.totalCents must be a non-negative safe integer/);
    assert.throws(() => applyCreditNote({ totalCents: '100' }, 100), /invoiceSummary\.totalCents must be a non-negative safe integer/);
    assert.throws(() => applyCreditNote({ totalCents: 100 }, -10), /creditCents must be a non-negative safe integer/);
    assert.throws(() => applyCreditNote({ totalCents: 100 }, '50'), /creditCents must be a non-negative safe integer/);
    assert.throws(() => applyCreditNote({ totalCents: 100 }, 150), /creditCents cannot exceed invoiceSummary\.totalCents/);
  });
});

test('Invoice Calculator: formatInvoiceCsvRow', async (t) => {
  await t.test('formats normal fields correctly', () => {
    assert.equal(formatInvoiceCsvRow(['apple', 123, true]), 'apple,123,true');
  });

  await t.test('neutralizes formula injection starting with =, +, -, @', () => {
    assert.equal(formatInvoiceCsvRow(['=SUM(A1)', '+123', '-456', '@cmd']), "'=SUM(A1),'+123,'-456,'@cmd");
  });

  await t.test('quotes and escapes fields containing commas, quotes, or newlines', () => {
    assert.equal(formatInvoiceCsvRow(['hello, world', 'say "hi"', 'line1\nline2', 'line1\r\nline2']), '"hello, world","say ""hi""","line1\nline2","line1\r\nline2"');
  });

  await t.test('handles null and undefined values as empty strings', () => {
    assert.equal(formatInvoiceCsvRow([null, undefined, 'normal']), ',,normal');
  });

  await t.test('validates inputs', () => {
    assert.throws(() => formatInvoiceCsvRow(null), /fields must be a non-empty array/);
    assert.throws(() => formatInvoiceCsvRow([]), /fields must be a non-empty array/);
    assert.throws(() => formatInvoiceCsvRow('not an array'), /fields must be a non-empty array/);
  });
});

test('Invoice Calculator: splitInvoiceEvenly', async (t) => {
  await t.test('splits evenly without remainder', () => {
    assert.deepEqual(splitInvoiceEvenly(100, 4), [25, 25, 25, 25]);
    assert.deepEqual(splitInvoiceEvenly(0, 3), [0, 0, 0]);
  });

  await t.test('splits with remainder distributed to earliest entries', () => {
    assert.deepEqual(splitInvoiceEvenly(10, 3), [4, 3, 3]);
    assert.deepEqual(splitInvoiceEvenly(5, 2), [3, 2]);
    assert.deepEqual(splitInvoiceEvenly(1, 3), [1, 0, 0]);
  });

  await t.test('handles 1 part', () => {
    assert.deepEqual(splitInvoiceEvenly(42, 1), [42]);
  });

  await t.test('validates totalCents and parts inputs', () => {
    assert.throws(() => splitInvoiceEvenly(-1, 2), /totalCents must be a non-negative safe integer/);
    assert.throws(() => splitInvoiceEvenly(10.5, 2), /totalCents must be a non-negative safe integer/);
    assert.throws(() => splitInvoiceEvenly('100', 2), /totalCents must be a non-negative safe integer/);
    assert.throws(() => splitInvoiceEvenly(Number.MAX_SAFE_INTEGER + 1, 2), /totalCents must be a non-negative safe integer/);

    assert.throws(() => splitInvoiceEvenly(100, 0), /parts must be a positive integer >= 1/);
    assert.throws(() => splitInvoiceEvenly(100, -1), /parts must be a positive integer >= 1/);
    assert.throws(() => splitInvoiceEvenly(100, 1.5), /parts must be a positive integer >= 1/);
    assert.throws(() => splitInvoiceEvenly(100, '2'), /parts must be a positive integer >= 1/);
    assert.throws(() => splitInvoiceEvenly(100, Number.MAX_SAFE_INTEGER + 1), /parts must be a positive integer >= 1/);
  });
});

test('Webhook Retry: computeBackoffMs', async (t) => {
  await t.test('computes deterministic capped exponential backoff', () => {
    assert.equal(computeBackoffMs(1, 1000, 60000), 1000);
    assert.equal(computeBackoffMs(2, 1000, 60000), 2000);
    assert.equal(computeBackoffMs(3, 1000, 60000), 4000);
    assert.equal(computeBackoffMs(10, 1000, 60000), 60000); // capped at maxMs
  });

  await t.test('validates inputs', () => {
    assert.throws(() => computeBackoffMs(0), /attempt must be an integer >= 1/);
    assert.throws(() => computeBackoffMs(1, -1), /baseMs must be a non-negative integer/);
    assert.throws(() => computeBackoffMs(1, 1000, -1), /maxMs must be a non-negative integer/);
  });
});

test('Webhook Retry: classifyDeliveryOutcome', async (t) => {
  await t.test('classifies correctly', () => {
    assert.equal(classifyDeliveryOutcome(200, 1, 3), 'delivered');
    assert.equal(classifyDeliveryOutcome(201, 2, 3), 'delivered');
    assert.equal(classifyDeliveryOutcome(500, 1, 3), 'retry');
    assert.equal(classifyDeliveryOutcome(500, 3, 3), 'dead_letter');
    assert.equal(classifyDeliveryOutcome(400, 1, 3), 'dead_letter');
    assert.equal(classifyDeliveryOutcome(429, 1, 3), 'retry');
    assert.equal(classifyDeliveryOutcome(408, 1, 3), 'retry');
  });

  await t.test('validates inputs', () => {
    assert.throws(() => classifyDeliveryOutcome(99, 1, 3), /statusCode must be a valid HTTP status code/);
    assert.throws(() => classifyDeliveryOutcome(200, 0, 3), /attempt must be an integer >= 1/);
    assert.throws(() => classifyDeliveryOutcome(200, 1, 0), /maxAttempts must be an integer >= 1/);
  });
});

test('Webhook Retry: verifyWebhookSignature', async (t) => {
  await t.test('verifies correct HMAC signature with timingSafeEqual', () => {
    const payload = '{"event":"charge.succeeded"}';
    const secret = 'whsec_testsecret';
    import('node:crypto').then((crypto) => {
      const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
      assert.equal(verifyWebhookSignature(payload, secret, sig), true);
      assert.equal(verifyWebhookSignature(payload, secret, 'invalid_sig'), false);
    });
  });

  await t.test('validates inputs', () => {
    assert.throws(() => verifyWebhookSignature(123, 'secret', 'sig'), /payload must be string or Buffer/);
    assert.throws(() => verifyWebhookSignature('payload', '', 'sig'), /secret must be a non-empty string/);
    assert.throws(() => verifyWebhookSignature('payload', 'secret', 123), /signatureHex must be a string/);
    assert.equal(verifyWebhookSignature('payload', 'secret', 'too-short'), false);
  });
});

test('Webhook Retry: isWebhookTimestampFresh', async (t) => {
  await t.test('returns true within tolerance and false outside tolerance', () => {
    // default tolerance 300s (5 minutes)
    assert.equal(isWebhookTimestampFresh(1000, 1200, 300), true); // diff 200 <= 300
    assert.equal(isWebhookTimestampFresh(1200, 1000, 300), true); // diff 200 <= 300
    assert.equal(isWebhookTimestampFresh(1000, 1000, 300), true); // diff 0 <= 300
    assert.equal(isWebhookTimestampFresh(500, 1000, 300), false); // diff 500 > 300
    assert.equal(isWebhookTimestampFresh(1000, 500, 300), false); // diff 500 > 300
    
    // custom tolerance 60s
    assert.equal(isWebhookTimestampFresh(1000, 1050, 60), true);
    assert.equal(isWebhookTimestampFresh(1000, 1070, 60), false);

    // default tolerance argument (300s)
    assert.equal(isWebhookTimestampFresh(1000, 1250), true);
    assert.equal(isWebhookTimestampFresh(1000, 1400), false);
  });

  await t.test('validates finite numbers and tolerance >= 0', () => {
    assert.throws(() => isWebhookTimestampFresh('1000', 1200), /timestampSec must be a finite number/);
    assert.throws(() => isWebhookTimestampFresh(NaN, 1200), /timestampSec must be a finite number/);
    assert.throws(() => isWebhookTimestampFresh(Infinity, 1200), /timestampSec must be a finite number/);

    assert.throws(() => isWebhookTimestampFresh(1000, '1200'), /nowSec must be a finite number/);
    assert.throws(() => isWebhookTimestampFresh(1000, NaN), /nowSec must be a finite number/);
    assert.throws(() => isWebhookTimestampFresh(1000, Infinity), /nowSec must be a finite number/);

    assert.throws(() => isWebhookTimestampFresh(1000, 1200, '300'), /toleranceSec must be a non-negative finite number/);
    assert.throws(() => isWebhookTimestampFresh(1000, 1200, -1), /toleranceSec must be a non-negative finite number/);
    assert.throws(() => isWebhookTimestampFresh(1000, 1200, NaN), /toleranceSec must be a non-negative finite number/);
  });
});

test('Webhook Retry: summarizeDeliveryBatch', async (t) => {
  await t.test('summarizes empty and various batch outcomes correctly', () => {
    assert.deepEqual(summarizeDeliveryBatch([]), {
      total: 0,
      delivered: 0,
      retry: 0,
      deadLetter: 0,
      successRate: 0,
    });

    const outcomes = ['delivered', 'delivered', 'retry', 'dead_letter', 'delivered'];
    const summary = summarizeDeliveryBatch(outcomes);
    assert.deepEqual(summary, {
      total: 5,
      delivered: 3,
      retry: 1,
      deadLetter: 1,
      successRate: 0.6000,
    });
  });

  await t.test('rounds successRate to 4 decimal places', () => {
    // 1 delivered out of 3 total = 0.333333... -> 0.3333
    const summary = summarizeDeliveryBatch(['delivered', 'retry', 'dead_letter']);
    assert.equal(summary.successRate, 0.3333);
  });

  await t.test('throws RangeError for non-array or unknown outcome values', () => {
    assert.throws(() => summarizeDeliveryBatch(null), RangeError);
    assert.throws(() => summarizeDeliveryBatch({}), RangeError);
    assert.throws(() => summarizeDeliveryBatch('delivered'), RangeError);
    assert.throws(() => summarizeDeliveryBatch(['delivered', 'unknown_status']), RangeError);
  });
});

test('Rate Limiter: createTokenBucketLimiter', async (t) => {
  await t.test('allows and refills tokens with injected clock', () => {
    let currentTime = 1000000;
    const nowFn = () => currentTime;

    const limiter = createTokenBucketLimiter({
      capacity: 5,
      refillPerSec: 2, // 2 tokens per second -> 2 tokens per 1000ms
      nowFn,
    });

    // Initial check remaining
    assert.equal(limiter.getRemaining('tenant_a'), 5);

    // Allow cost 3
    assert.equal(limiter.allow('tenant_a', 3), true);
    assert.equal(limiter.getRemaining('tenant_a'), 2);

    // Allow another 3 should fail (only 2 left)
    assert.equal(limiter.allow('tenant_a', 3), false);

    // Advance time by 1000ms (1 second) -> adds 2 tokens, total becomes 2 + 2 = 4
    currentTime += 1000;
    assert.equal(limiter.getRemaining('tenant_a'), 4);

    // Allow 4 should succeed
    assert.equal(limiter.allow('tenant_a', 4), true);
    assert.equal(limiter.getRemaining('tenant_a'), 0);

    // Reset bucket
    limiter.reset('tenant_a');
    assert.equal(limiter.getRemaining('tenant_a'), 5);
  });

  await t.test('getTenantQuotaStats and evictIdleTenants', () => {
    let currentTime = 1000000;
    const nowFn = () => currentTime;

    const limiter = createTokenBucketLimiter({
      capacity: 10,
      refillPerSec: 1,
      nowFn,
    });

    // Unknown tenant returns null
    assert.equal(limiter.getTenantQuotaStats('unknown_tenant'), null);

    // Active tenant quota stats
    limiter.allow('tenant_1', 2);
    const stats1 = limiter.getTenantQuotaStats('tenant_1');
    assert.deepEqual(stats1, {
      remaining: 8,
      capacity: 10,
      lastSeenMs: 1000000,
    });

    // Another tenant active later
    currentTime += 5000; // 5 seconds later
    limiter.allow('tenant_2', 1);
    const stats2 = limiter.getTenantQuotaStats('tenant_2');
    assert.deepEqual(stats2, {
      remaining: 9,
      capacity: 10,
      lastSeenMs: 1005000,
    });

    // evictIdleTenants with maxIdleMs = 3000
    // At currentTime = 1005000:
    // tenant_1 lastSeenMs = 1000000 (idle = 5000ms > 3000ms) -> evicted
    // tenant_2 lastSeenMs = 1005000 (idle = 0ms <= 3000ms) -> kept
    const evicted = limiter.evictIdleTenants(3000);
    assert.equal(evicted, 1);

    assert.equal(limiter.getTenantQuotaStats('tenant_1'), null);
    assert.notEqual(limiter.getTenantQuotaStats('tenant_2'), null);

    // Validation checks for new methods
    assert.throws(() => limiter.getTenantQuotaStats(''), /tenantId must be a non-empty string/);
    assert.throws(() => limiter.getTenantQuotaStats(null), /tenantId must be a non-empty string/);
    assert.throws(() => limiter.evictIdleTenants(-1), /maxIdleMs must be a non-negative number/);
    assert.throws(() => limiter.evictIdleTenants('abc'), /maxIdleMs must be a non-negative number/);
  });

  await t.test('validates inputs', () => {
    assert.throws(() => createTokenBucketLimiter({ capacity: 0, refillPerSec: 1 }), /capacity must be a positive integer/);
    assert.throws(() => createTokenBucketLimiter({ capacity: 5, refillPerSec: -1 }), /refillPerSec must be a positive number/);

    const limiter = createTokenBucketLimiter({ capacity: 5, refillPerSec: 1 });
    assert.throws(() => limiter.allow('', 1), /tenantId must be a non-empty string/);
    assert.throws(() => limiter.allow('tenant_a', 0), /cost must be a positive integer/);
    assert.throws(() => limiter.getRemaining(''), /tenantId must be a non-empty string/);
    assert.throws(() => limiter.reset(''), /tenantId must be a non-empty string/);
  });
});

test('Rate Limiter: computeLatencyPercentiles', async (t) => {
  await t.test('computes percentiles correctly with deterministic nearest-rank indexing without mutation', () => {
    const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const samplesCopy = [...samples];
    const result = computeLatencyPercentiles(samples);

    // Verify no mutation
    assert.deepEqual(samples, samplesCopy);

    assert.deepEqual(result, {
      count: 10,
      p50: 50,  // rank = ceil(50/100 * 10) = 5 -> index 4 -> 50
      p95: 100, // rank = ceil(95/100 * 10) = 10 -> index 9 -> 100
      p99: 100, // rank = ceil(99/100 * 10) = 10 -> index 9 -> 100
    });
  });

  await t.test('computes percentiles on single element and unsorted arrays', () => {
    const result = computeLatencyPercentiles([42]);
    assert.deepEqual(result, {
      count: 1,
      p50: 42,
      p95: 42,
      p99: 42,
    });

    const unsorted = [5, 1, 3, 2, 4];
    const resUnsorted = computeLatencyPercentiles(unsorted);
    assert.deepEqual(resUnsorted, {
      count: 5,
      p50: 3,
      p95: 5,
      p99: 5,
    });
  });

  await t.test('validates inputs', () => {
    assert.throws(() => computeLatencyPercentiles([]), /samplesMs must be a non-empty array/);
    assert.throws(() => computeLatencyPercentiles(null), /samplesMs must be a non-empty array/);
    assert.throws(() => computeLatencyPercentiles('not an array'), /samplesMs must be a non-empty array/);
    assert.throws(() => computeLatencyPercentiles([10, -1]), /samplesMs must contain only non-negative finite numbers/);
    assert.throws(() => computeLatencyPercentiles([10, NaN]), /samplesMs must contain only non-negative finite numbers/);
    assert.throws(() => computeLatencyPercentiles([10, Infinity]), /samplesMs must contain only non-negative finite numbers/);
    assert.throws(() => computeLatencyPercentiles([10, '20']), /samplesMs must contain only non-negative finite numbers/);
  });
});
