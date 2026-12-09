const { getRedisClient } = require('../utils/redisClient');

// ── Rate Limiter ─────────────────────────────────────────────────────────────
// Sliding window rate limiter per user (or IP fallback).
// Uses distributed Redis sorted sets when REDIS_URL is configured, with automatic
// in-memory fallback. Sets X-RateLimit-* headers on every response and 429 + Retry-After.

const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10); // 1 minute
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX || '20', 10);                 // 20 requests/min
const API_RATE_LIMIT_MAX = parseInt(process.env.API_RATE_LIMIT_MAX || '120', 10);        // 120 API requests/min

const REDIS_SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= maxReq then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local oldestTs = now
    if oldest[2] then
        oldestTs = tonumber(oldest[2])
    end
    return {0, count, oldestTs}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, count + 1, now}
`;

// Shared registry of in-memory stores for resetRateLimiter() in tests
const memoryStores = [];

function createRateLimiter({
    windowMs = RATE_LIMIT_WINDOW_MS,
    max = RATE_LIMIT_MAX,
    prefix = 'run',
    errorMessage = 'Too many execution requests. Please wait before submitting again.',
} = {}) {
    const requestLogs = new Map();
    memoryStores.push(requestLogs);

    setInterval(() => {
        const cutoff = Date.now() - windowMs;
        for (const [key, timestamps] of requestLogs.entries()) {
            const fresh = timestamps.filter(t => t > cutoff);
            if (fresh.length === 0) {
                requestLogs.delete(key);
            } else {
                requestLogs.set(key, fresh);
            }
        }
    }, 5 * 60 * 1000).unref();

    function checkMemory(key, now) {
        const windowStart = now - windowMs;
        let timestamps = requestLogs.get(key) || [];
        timestamps = timestamps.filter(t => t > windowStart);

        if (timestamps.length >= max) {
            const oldest = timestamps[0];
            requestLogs.set(key, timestamps);
            return { allowed: false, count: timestamps.length, oldest };
        }

        timestamps.push(now);
        requestLogs.set(key, timestamps);
        return { allowed: true, count: timestamps.length, oldest: timestamps[0] || now };
    }

    async function checkRedis(redis, key, now) {
        const redisKey = `rl:${prefix}:${key}`;
        const member = `${now}-${Math.random().toString(36).slice(2, 10)}`;
        const result = await redis.eval(
            REDIS_SLIDING_WINDOW_LUA,
            [redisKey],
            [now, windowMs, max, member]
        );
        return {
            allowed: Number(result[0]) === 1,
            count: Number(result[1]),
            oldest: Number(result[2]),
        };
    }

    function applyResult(res, next, now, result) {
        const resetEpochSeconds = Math.ceil((result.oldest + windowMs) / 1000);
        res.setHeader('X-RateLimit-Limit', max);
        res.setHeader('X-RateLimit-Reset', resetEpochSeconds);

        if (!result.allowed) {
            const retryAfterSeconds = Math.max(1, Math.ceil((result.oldest + windowMs - now) / 1000));
            res.setHeader('Retry-After', retryAfterSeconds);
            res.setHeader('X-RateLimit-Remaining', 0);
            return res.status(429).json({
                error: errorMessage,
                retryAfter: retryAfterSeconds,
            });
        }

        res.setHeader('X-RateLimit-Remaining', Math.max(0, max - result.count));
        return next();
    }

    return function rateLimitMiddleware(req, res, next) {
        const key = req.userId || req.ip || 'anonymous';
        const now = Date.now();
        const redis = getRedisClient();

        if (!redis) {
            const result = checkMemory(key, now);
            return applyResult(res, next, now, result);
        }

        checkRedis(redis, key, now)
            .then((result) => applyResult(res, next, now, result))
            .catch((err) => {
                console.warn(`[rateLimiter:${prefix}] Redis failed, falling back to memory:`, err.message);
                const result = checkMemory(key, now);
                applyResult(res, next, now, result);
            });
    };
}

const rateLimiter = createRateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: RATE_LIMIT_MAX,
    prefix: 'run',
});

const apiRateLimiter = createRateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: API_RATE_LIMIT_MAX,
    prefix: 'api',
    errorMessage: 'API rate limit exceeded. Please slow down.',
});

/**
 * Reset helper for testing
 */
function resetRateLimiter() {
    for (const store of memoryStores) {
        store.clear();
    }
}

module.exports = {
    rateLimiter,
    apiRateLimiter,
    createRateLimiter,
    resetRateLimiter,
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX,
    API_RATE_LIMIT_MAX,
};
