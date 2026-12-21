export function computeBackoffMs(attempt, baseMs = 1000, maxMs = 60000) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error('attempt must be an integer >= 1');
  }
  if (!Number.isInteger(baseMs) || baseMs < 0) {
    throw new Error('baseMs must be a non-negative integer');
  }
  if (!Number.isInteger(maxMs) || maxMs < 0) {
    throw new Error('maxMs must be a non-negative integer');
  }

  // Exponential backoff: baseMs * 2^(attempt - 1)
  const power = Math.min(attempt - 1, 30); // prevent overflow
  const calculated = baseMs * Math.pow(2, power);
  return Math.min(calculated, maxMs);
}

export function classifyDeliveryOutcome(statusCode, attempt, maxAttempts) {
  if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    throw new Error('statusCode must be a valid HTTP status code');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error('attempt must be an integer >= 1');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('maxAttempts must be an integer >= 1');
  }

  // 2xx success -> delivered
  if (statusCode >= 200 && statusCode < 300) {
    return 'delivered';
  }

  // If attempts have reached or exceeded maxAttempts, dead_letter
  if (attempt >= maxAttempts) {
    return 'dead_letter';
  }

  // Client errors (4xx except 408, 429) or other retryable errors (5xx, 408, 429)
  // Usually 4xx (except rate limit 429 and timeout 408) are permanent client errors, but standard webhook retry policies often retry 5xx, 408, 429.
  // Let's specify: 5xx, 408, 429 -> retry. Other 4xx -> dead_letter immediately.
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
    return 'retry';
  }

  if (statusCode >= 400 && statusCode < 500) {
    return 'dead_letter';
  }

  return 'retry';
}

import crypto from 'node:crypto';

export function verifyWebhookSignature(payload, secret, signatureHex) {
  if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
    throw new Error('payload must be string or Buffer');
  }
  if (typeof secret !== 'string' || !secret) {
    throw new Error('secret must be a non-empty string');
  }
  if (typeof signatureHex !== 'string') {
    throw new Error('signatureHex must be a string');
  }

  const computedHmac = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  const computedBuffer = Buffer.from(computedHmac, 'utf8');
  let providedBuffer;
  try {
    providedBuffer = Buffer.from(signatureHex, 'utf8');
  } catch {
    return false;
  }

  if (computedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(computedBuffer, providedBuffer);
}

export function isWebhookTimestampFresh(timestampSec, nowSec, toleranceSec = 300) {
  if (!Number.isFinite(timestampSec) || typeof timestampSec !== 'number') {
    throw new Error('timestampSec must be a finite number');
  }
  if (!Number.isFinite(nowSec) || typeof nowSec !== 'number') {
    throw new Error('nowSec must be a finite number');
  }
  if (!Number.isFinite(toleranceSec) || typeof toleranceSec !== 'number' || toleranceSec < 0) {
    throw new Error('toleranceSec must be a non-negative finite number');
  }

  return Math.abs(nowSec - timestampSec) <= toleranceSec;
}

export function summarizeDeliveryBatch(outcomes) {
  if (!Array.isArray(outcomes)) {
    throw new RangeError('outcomes must be an array');
  }

  const result = {
    total: outcomes.length,
    delivered: 0,
    retry: 0,
    deadLetter: 0,
    successRate: 0,
  };

  for (const outcome of outcomes) {
    if (outcome === 'delivered') {
      result.delivered++;
    } else if (outcome === 'retry') {
      result.retry++;
    } else if (outcome === 'dead_letter') {
      result.deadLetter++;
    } else {
      throw new RangeError(`unknown outcome value: ${outcome}`);
    }
  }

  if (result.total > 0) {
    const rate = result.delivered / result.total;
    result.successRate = Number(rate.toFixed(4));
  }

  return result;
}
