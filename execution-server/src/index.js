require('dotenv').config();
const os = require('os');
const express = require('express');
const cors = require('cors');
const { requireAuth } = require('./middleware/auth');
const { apiRateLimiter } = require('./middleware/rateLimiter');
const { getConcurrencyStats } = require('./middleware/concurrency');
const { getCacheStats } = require('./utils/cache');
const { checkDockerAvailable } = require('./utils/docker');
const { isLocalDevFallbackAllowed, isRunningInContainer } = require('./utils/localFallback');
const { MAX_FILES, MAX_SINGLE_FILE_BYTES, MAX_TOTAL_BYTES } = require('./utils/fileSystem');
const runRouter = require('./routes/run');

const app = express();
const PORT = process.env.PORT || 4000;
const INSTANCE_ID = process.env.INSTANCE_ID || os.hostname();

// Trust reverse proxy / API gateway headers (X-Forwarded-For, X-Forwarded-Proto)
const trustProxyRaw = process.env.TRUST_PROXY;
app.set('trust proxy', trustProxyRaw === undefined ? 1 : (trustProxyRaw === 'true' ? true : (trustProxyRaw === 'false' ? false : trustProxyRaw)));

const KNOWN_LOCAL_JWT_SECRETS = new Set([
    'super-secret-jwt-token-with-at-least-32-characters-in-it',
    'your-super-secret-jwt-token-with-at-least-32-characters-long',
]);

/**
 * Validates security constraints before startup.
 * - Refuses to start if NODE_ENV === 'production' and ALLOW_TEST_AUTH is set.
 * - Outside "development" or "test", refuses to run if:
 *     1. SUPABASE_JWT_SECRET equals the known local default
 *     2. Any environment value starts with "YOUR_"
 *     3. SUPABASE_URL points at 127.0.0.1 or localhost
 */
function validateServerEnvironment() {
    const nodeEnv = process.env.NODE_ENV;

    if (
        nodeEnv === 'production' &&
        (process.env.ALLOW_TEST_AUTH === 'true' || process.env.ALLOW_TEST_AUTH === '1')
    ) {
        throw new Error('FATAL: Refusing to start in production with ALLOW_TEST_AUTH enabled.');
    }

    const unsafeLocalExec =
        process.env.ALLOW_UNSAFE_LOCAL_EXEC === 'true' ||
        process.env.ALLOW_UNSAFE_LOCAL_EXEC === '1';

    if (unsafeLocalExec) {
        if (nodeEnv !== 'development') {
            throw new Error(`FATAL: Refusing to start with ALLOW_UNSAFE_LOCAL_EXEC enabled outside development (NODE_ENV=${nodeEnv || 'unset'}).`);
        }
        if (isRunningInContainer()) {
            throw new Error('FATAL: Refusing to start with ALLOW_UNSAFE_LOCAL_EXEC enabled inside Docker/Compose.');
        }
    }

    if (nodeEnv !== 'development' && nodeEnv !== 'test') {
        const secret = process.env.SUPABASE_JWT_SECRET;
        if (secret && KNOWN_LOCAL_JWT_SECRETS.has(secret)) {
            throw new Error('FATAL: Insecure configuration: SUPABASE_JWT_SECRET cannot use the known local default secret outside development/test.');
        }

        for (const [key, val] of Object.entries(process.env)) {
            if (typeof val === 'string' && val.startsWith('YOUR_')) {
                throw new Error(`FATAL: Insecure configuration: ${key} contains placeholder value "${val}".`);
            }
        }

        const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
        if (supabaseUrl) {
            try {
                const parsed = new URL(supabaseUrl);
                if (
                    parsed.hostname === '127.0.0.1' ||
                    parsed.hostname === 'localhost' ||
                    parsed.hostname === '0.0.0.0'
                ) {
                    throw new Error('FATAL: Insecure configuration: SUPABASE_URL cannot point to localhost/127.0.0.1 outside development/test.');
                }
            } catch (err) {
                if (err.message.startsWith('FATAL:')) throw err;
                if (supabaseUrl.includes('127.0.0.1') || supabaseUrl.includes('localhost')) {
                    throw new Error('FATAL: Insecure configuration: SUPABASE_URL cannot point to localhost/127.0.0.1 outside development/test.');
                }
            }
        }

        const redisUrl = process.env.REDIS_URL;
        if (redisUrl) {
            let parsedRedis;
            try {
                parsedRedis = new URL(redisUrl);
            } catch {
                throw new Error('FATAL: Insecure configuration: REDIS_URL is not a valid URL.');
            }
            if (!parsedRedis.password) {
                throw new Error('FATAL: Insecure configuration: REDIS_URL must include a password outside development/test.');
            }
            if (parsedRedis.password === 'collabspace-dev-redis-change-me') {
                throw new Error('FATAL: Insecure configuration: REDIS_URL cannot use the default dev password outside development/test.');
            }
        }
    }
}

// ── CORS configuration: defaults to DENY when no origins are configured ──
const CORS_ORIGINS = process.env.CORS_ORIGIN || process.env.ALLOWED_ORIGINS || '';
const allowedOrigins = CORS_ORIGINS.split(',').map(o => o.trim()).filter(Boolean);

const corsOptions = {
    origin: function (origin, callback) {
        // Requests without Origin header (e.g. server-to-server, curl, local health checks) are allowed
        if (!origin) {
            return callback(null, true);
        }
        // If an Origin header is sent and no origins are configured, default to DENY
        if (allowedOrigins.length === 0) {
            return callback(new Error('CORS denied: no allowed origins configured.'));
        }
        if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`Origin "${origin}" not allowed by CORS policy.`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'X-Bypass-Cache', 'X-Request-ID'],
    exposedHeaders: ['X-Cache', 'X-Instance-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
};

app.use(cors(corsOptions));

// Tag responses with instance ID for load-balancing observability
app.use((req, res, next) => {
    res.setHeader('X-Instance-Id', INSTANCE_ID);
    next();
});

// Body limit (2MB) with graceful 413 error handling
const BODY_LIMIT = process.env.BODY_LIMIT || '2mb';
app.use(express.json({ limit: BODY_LIMIT }));

// Handle JSON body parse errors (e.g. payload too large)
app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
        return res.status(413).json({
            error: `Payload too large. Maximum body size is ${BODY_LIMIT}.`,
        });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ error: 'Malformed JSON payload.' });
    }
    next(err);
});

function buildRuntimesPayload() {
    return {
        languages: [
            {
                id: 'java',
                name: 'Java',
                version: 'OpenJDK 17',
                memoryLimit: process.env.JAVA_MEMORY_LIMIT || '512m',
                compileTimeoutMs: parseInt(process.env.COMPILE_TIMEOUT_MS || '15000', 10),
                runTimeoutMs: parseInt(process.env.RUN_TIMEOUT_MS || '10000', 10),
            },
            {
                id: 'python',
                name: 'Python',
                version: 'Python 3.11',
                memoryLimit: process.env.PYTHON_MEMORY_LIMIT || '384m',
                runTimeoutMs: parseInt(process.env.RUN_TIMEOUT_MS || '10000', 10),
            },
        ],
        limits: {
            maxFiles: MAX_FILES,
            maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
            maxTotalBytes: MAX_TOTAL_BYTES,
        },
    };
}

// Health check endpoint (public for orchestrators / load balancers / health monitoring)
app.get('/health', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const dockerAvailable = process.env.NODE_ENV === 'test' ? true : await checkDockerAvailable();
    res.json({
        status: 'ok',
        instanceId: INSTANCE_ID,
        uptime: process.uptime(),
        dockerAvailable,
        concurrency: getConcurrencyStats(),
        cache: getCacheStats(),
    });
});

// Cacheable runtime discovery endpoint (for API gateway & reverse proxy caching)
app.get('/runtimes', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json(buildRuntimesPayload());
});

// Protect /api/* routes with Supabase access-token auth + general API rate limiting
app.use('/api', requireAuth, apiRateLimiter);
app.get('/api/runtimes', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json(buildRuntimesPayload());
});
app.use('/api/run', runRouter);
app.use('/api/assignments/run', runRouter);
app.use('/api/assignments/:assignmentId/run', runRouter);
app.use('/api/grading/run', runRouter);

// Fallback 404 handler for unknown routes
app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
});

// Global error handler
app.use((err, req, res, next) => {
    if (err.message && err.message.includes('CORS')) {
        return res.status(403).json({ error: err.message });
    }
    console.error('[server error]', err);
    res.status(500).json({ error: 'Internal server error' });
});

const { startupReaper, startReaperInterval } = require('./utils/reaper');

if (require.main === module) {
    validateServerEnvironment();
    app.listen(PORT, () => {
        console.log(`🚀 CollabSpace Execution Server running on port ${PORT}`);
        console.log(`   Allowed origins: ${allowedOrigins.length > 0 ? allowedOrigins.join(', ') : 'NONE (DENY ALL)'}`);
        console.log(`   Java image:   ${process.env.JAVA_IMAGE || 'collabspace-java'}`);
        console.log(`   Python image: ${process.env.PYTHON_IMAGE || 'collabspace-python'}`);
        console.log(`   Timeout:      ${process.env.EXECUTION_TIMEOUT_MS || 8000}ms`);

        if (isLocalDevFallbackAllowed()) {
            console.warn('========================================================================');
            console.warn('⚠️  SECURITY WARNING: ALLOW_UNSAFE_LOCAL_EXEC=true IS ENABLED!');
            console.warn('⚠️  If Docker is unavailable, submitted code executes UNSANDBOXED');
            console.warn('⚠️  directly on the host machine. NEVER use in production or Compose.');
            console.warn('========================================================================');
        }

        // Initialize Docker container reaper
        startupReaper().catch(() => {});
        startReaperInterval(60 * 1000);
    });
}

module.exports = app;
module.exports.validateServerEnvironment = validateServerEnvironment;
module.exports.allowedOrigins = allowedOrigins;
