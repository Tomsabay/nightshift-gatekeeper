export function createTokenBucketLimiter({ capacity, refillPerSec, nowFn = Date.now }) {
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new Error('capacity must be a positive integer');
  }
  if (typeof refillPerSec !== 'number' || refillPerSec <= 0) {
    throw new Error('refillPerSec must be a positive number');
  }
  if (typeof nowFn !== 'function') {
    throw new Error('nowFn must be a function');
  }

  const buckets = new Map();

  function getBucket(tenantId) {
    const now = nowFn();
    let bucket = buckets.get(tenantId);
    if (!bucket) {
      bucket = {
        tokens: capacity,
        lastRefill: now,
        lastSeenMs: now,
      };
      buckets.set(tenantId, bucket);
    } else {
      const elapsedSec = (now - bucket.lastRefill) / 1000;
      if (elapsedSec > 0) {
        const generated = elapsedSec * refillPerSec;
        bucket.tokens = Math.min(capacity, bucket.tokens + generated);
        bucket.lastRefill = now;
      }
      bucket.lastSeenMs = now;
    }
    return bucket;
  }

  return {
    allow(tenantId, cost = 1) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw new Error('tenantId must be a non-empty string');
      }
      if (!Number.isInteger(cost) || cost <= 0) {
        throw new Error('cost must be a positive integer');
      }

      const bucket = getBucket(tenantId);
      if (bucket.tokens >= cost) {
        bucket.tokens -= cost;
        return true;
      }
      return false;
    },

    getRemaining(tenantId) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw new Error('tenantId must be a non-empty string');
      }
      const bucket = getBucket(tenantId);
      return Math.floor(bucket.tokens);
    },

    reset(tenantId) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw new Error('tenantId must be a non-empty string');
      }
      buckets.delete(tenantId);
    },

    getTenantQuotaStats(tenantId) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw new Error('tenantId must be a non-empty string');
      }
      const bucket = buckets.get(tenantId);
      if (!bucket) {
        return null;
      }
      const updatedBucket = getBucket(tenantId);
      return {
        remaining: Math.floor(updatedBucket.tokens),
        capacity,
        lastSeenMs: updatedBucket.lastSeenMs,
      };
    },

    evictIdleTenants(maxIdleMs) {
      if (typeof maxIdleMs !== 'number' || maxIdleMs < 0 || !Number.isFinite(maxIdleMs)) {
        throw new Error('maxIdleMs must be a non-negative number');
      }
      const now = nowFn();
      let evictedCount = 0;
      for (const [tenantId, bucket] of buckets.entries()) {
        const idleTime = now - bucket.lastSeenMs;
        if (idleTime > maxIdleMs) {
          buckets.delete(tenantId);
          evictedCount++;
        }
      }
      return evictedCount;
    },
  };
}

export function computeLatencyPercentiles(samplesMs) {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    throw new Error('samplesMs must be a non-empty array');
  }

  for (const sample of samplesMs) {
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) {
      throw new Error('samplesMs must contain only non-negative finite numbers');
    }
  }

  const sorted = [...samplesMs].sort((a, b) => a - b);
  const count = sorted.length;

  function getPercentile(p) {
    const rank = Math.ceil((p / 100) * count);
    const index = Math.max(0, Math.min(count - 1, rank - 1));
    return sorted[index];
  }

  return {
    count,
    p50: getPercentile(50),
    p95: getPercentile(95),
    p99: getPercentile(99),
  };
}
