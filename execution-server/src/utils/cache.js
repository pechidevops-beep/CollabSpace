const crypto = require('crypto');
const { getRedisClient } = require('./redisClient');

const EXECUTION_CACHE_ENABLED = process.env.EXECUTION_CACHE_ENABLED !== 'false';
const EXECUTION_CACHE_TTL_MS = parseInt(process.env.EXECUTION_CACHE_TTL_MS || String(5 * 60 * 1000), 10);
const EXECUTION_CACHE_MAX_SIZE = parseInt(process.env.EXECUTION_CACHE_MAX_SIZE || '500', 10);

/**
 * Bounded LRU in-memory cache with per-entry TTL.
 */
class MemoryLruCache {
    constructor({ maxSize = 500, defaultTtlMs = 300000 } = {}) {
        this.maxSize = maxSize;
        this.defaultTtlMs = defaultTtlMs;
        this.store = new Map();
        this.hits = 0;
        this.misses = 0;
    }

    get(key) {
        const entry = this.store.get(key);
        if (!entry) {
            this.misses++;
            return null;
        }
        if (entry.expiresAt <= Date.now()) {
            this.store.delete(key);
            this.misses++;
            return null;
        }
        // Refresh LRU order
        this.store.delete(key);
        this.store.set(key, entry);
        this.hits++;
        return entry.value;
    }

    set(key, value, ttlMs = this.defaultTtlMs) {
        if (this.maxSize <= 0) return;
        if (this.store.has(key)) {
            this.store.delete(key);
        } else if (this.store.size >= this.maxSize) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey !== undefined) {
                this.store.delete(oldestKey);
            }
        }
        this.store.set(key, {
            value,
            expiresAt: Date.now() + Math.max(1, ttlMs),
        });
    }

    delete(key) {
        return this.store.delete(key);
    }

    clear() {
        this.store.clear();
        this.hits = 0;
        this.misses = 0;
    }

    prune() {
        const now = Date.now();
        for (const [k, entry] of this.store.entries()) {
            if (entry.expiresAt <= now) {
                this.store.delete(k);
            }
        }
    }

    stats() {
        this.prune();
        return {
            size: this.store.size,
            maxSize: this.maxSize,
            hits: this.hits,
            misses: this.misses,
        };
    }
}

const executionMemoryCache = new MemoryLruCache({
    maxSize: EXECUTION_CACHE_MAX_SIZE,
    defaultTtlMs: EXECUTION_CACHE_TTL_MS,
});

setInterval(() => executionMemoryCache.prune(), 5 * 60 * 1000).unref();

/**
 * Computes a deterministic SHA-256 cache key for a code execution request.
 */
function buildExecutionCacheKey({ language, files, stdin = '', entryFile = '' }) {
    const normalizedFiles = [...(files || [])]
        .map(f => ({
            path: String(f.path || '').replace(/\\/g, '/'),
            content: typeof f.content === 'string' ? f.content : String(f.content || ''),
        }))
        .sort((a, b) => a.path.localeCompare(b.path));

    const canonical = JSON.stringify({
        language: String(language || '').toLowerCase(),
        files: normalizedFiles,
        stdin: typeof stdin === 'string' ? stdin : '',
        entryFile: typeof entryFile === 'string' ? entryFile.replace(/\\/g, '/') : '',
    });

    return `exec:${crypto.createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Looks up a cached execution result (Redis first when configured, then local LRU).
 */
async function getCachedExecution(key) {
    if (!EXECUTION_CACHE_ENABLED) return null;

    const redis = getRedisClient();
    if (redis) {
        try {
            const raw = await redis.get(key);
            if (raw) {
                const parsed = JSON.parse(raw);
                executionMemoryCache.set(key, parsed, EXECUTION_CACHE_TTL_MS);
                return parsed;
            }
        } catch (err) {
            console.warn('[cache] Redis lookup failed, falling back to memory:', err.message);
        }
    }

    return executionMemoryCache.get(key);
}

/**
 * Stores deterministic execution results ('ok' or 'compile_error') in cache.
 */
async function setCachedExecution(key, result, ttlMs = EXECUTION_CACHE_TTL_MS) {
    if (!EXECUTION_CACHE_ENABLED || !result) return;
    if (!['ok', 'compile_error'].includes(result.status)) return;

    const payload = {
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        exitCode: result.exitCode ?? 0,
        executionTime: result.executionTime ?? 0,
        status: result.status,
    };

    executionMemoryCache.set(key, payload, ttlMs);

    const redis = getRedisClient();
    if (redis) {
        try {
            await redis.set(key, JSON.stringify(payload), ttlMs);
        } catch (err) {
            console.warn('[cache] Redis store failed:', err.message);
        }
    }
}

const NON_DETERMINISTIC_PATTERNS = [
    /\b(import\s+random|from\s+random\b|random\.\w+|np\.random\b|numpy\.random\b)/,
    /\b(import\s+time|from\s+time\b|time\.(time|monotonic|perf_counter|localtime|gmtime|ctime|sleep)\s*\()/,
    /\b(datetime\.(now|utcnow|today)|date\.today|import\s+uuid|from\s+uuid\b|uuid\.uuid\d*|os\.urandom|secrets\.\w+)/,
    /\b(java\.util\.Random|new\s+Random\b|Math\.random\s*\(|ThreadLocalRandom|SecureRandom|SplittableRandom|UUID\.randomUUID)/,
    /\b(System\.(currentTimeMillis|nanoTime)|Instant\.now|LocalDate\.now|LocalTime\.now|LocalDateTime\.now|ZonedDateTime\.now|Clock\.system\w*|new\s+Date\s*\(\s*\)|Calendar\.getInstance)/,
];

/**
 * Conservative check returning true if any source file references common random, clock,
 * or UUID APIs whose output must never be served from the execution cache.
 */
function containsNonDeterministicApi(files) {
    if (!Array.isArray(files)) return false;
    for (const f of files) {
        const content = typeof f?.content === 'string' ? f.content : '';
        if (!content) continue;
        if (NON_DETERMINISTIC_PATTERNS.some((re) => re.test(content))) {
            return true;
        }
    }
    return false;
}

function resetExecutionCache() {
    executionMemoryCache.clear();
}

function getCacheStats() {
    return {
        enabled: EXECUTION_CACHE_ENABLED,
        ttlMs: EXECUTION_CACHE_TTL_MS,
        backend: process.env.REDIS_URL ? 'redis+memory' : 'memory',
        execution: executionMemoryCache.stats(),
    };
}

module.exports = {
    MemoryLruCache,
    buildExecutionCacheKey,
    containsNonDeterministicApi,
    getCachedExecution,
    setCachedExecution,
    resetExecutionCache,
    getCacheStats,
    EXECUTION_CACHE_ENABLED,
    EXECUTION_CACHE_TTL_MS,
};
