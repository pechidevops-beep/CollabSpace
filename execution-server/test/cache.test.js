const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const app = require('../src/index');
const { createTestToken } = require('./setup');
const {
    MemoryLruCache,
    buildExecutionCacheKey,
    containsNonDeterministicApi,
    setCachedExecution,
    getCachedExecution,
    resetExecutionCache,
} = require('../src/utils/cache');
const {
    requireAuth,
    tokenCache,
    setTokenCacheEntry,
    getTokenCacheEntry,
    hashToken,
} = require('../src/middleware/auth');

function makeRequest(targetApp, { method, url, headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(targetApp);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: url,
                method,
                headers: {
                    'Content-Type': 'application/json',
                    ...headers,
                },
            }, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    server.close();
                    let parsed = null;
                    try { parsed = JSON.parse(data); } catch { parsed = data; }
                    resolve({ status: res.statusCode, headers: res.headers, body: parsed });
                });
            });
            req.on('error', (err) => {
                server.close();
                reject(err);
            });
            if (body) {
                req.write(typeof body === 'string' ? body : JSON.stringify(body));
            }
            req.end();
        });
    });
}

test('cache: MemoryLruCache enforces maxSize LRU eviction and TTL expiry', async () => {
    const cache = new MemoryLruCache({ maxSize: 2, defaultTtlMs: 5000 });
    cache.set('a', 1);
    cache.set('b', 2);
    // Access 'a' so 'b' becomes least-recently-used
    assert.strictEqual(cache.get('a'), 1);
    cache.set('c', 3);

    assert.strictEqual(cache.get('b'), null, 'LRU key b should be evicted');
    assert.strictEqual(cache.get('a'), 1);
    assert.strictEqual(cache.get('c'), 3);

    // TTL expiration
    cache.set('short', 'val', 20);
    await new Promise(r => setTimeout(r, 35));
    assert.strictEqual(cache.get('short'), null, 'Expired key should return null');
});

test('cache: buildExecutionCacheKey is deterministic across file ordering', () => {
    const k1 = buildExecutionCacheKey({
        language: 'Python',
        files: [
            { path: 'b.py', content: 'x = 2' },
            { path: 'a.py', content: 'x = 1' },
        ],
        stdin: 'hello',
    });
    const k2 = buildExecutionCacheKey({
        language: 'python',
        files: [
            { path: 'a.py', content: 'x = 1' },
            { path: 'b.py', content: 'x = 2' },
        ],
        stdin: 'hello',
    });
    assert.strictEqual(k1, k2);
});

test('cache: auth tokenCache clamps TTL to JWT exp and rejects expired tokens', async () => {
    tokenCache.clear();
    const soonExpSeconds = Math.floor(Date.now() / 1000) + 1;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
        sub: 'exp-test-user',
        aud: 'authenticated',
        exp: soonExpSeconds,
    })).toString('base64url');
    const sig = crypto
        .createHmac('sha256', process.env.SUPABASE_JWT_SECRET)
        .update(`${header}.${payload}`)
        .digest('base64url');
    const token = `${header}.${payload}.${sig}`;
    const key = hashToken(token);

    setTokenCacheEntry(key, { id: 'exp-test-user', exp: soonExpSeconds });
    const entry = getTokenCacheEntry(key);
    assert.ok(entry, 'Entry should initially exist');
    assert.ok(entry.expiresAt <= soonExpSeconds * 1000, 'Cache expiry must not exceed JWT exp');

    // Already-expired user must not be cached
    const expiredKey = hashToken('expired-tok');
    setTokenCacheEntry(expiredKey, { id: 'old', exp: Math.floor(Date.now() / 1000) - 10 });
    assert.strictEqual(getTokenCacheEntry(expiredKey), null);
});

test('cache: POST /api/run returns cached deterministic result with X-Cache: HIT', async () => {
    resetExecutionCache();
    const token = createTestToken('cache-api-user');
    const reqBody = {
        language: 'python',
        files: [{ path: 'main.py', content: 'print("cached ok")' }],
    };
    const key = buildExecutionCacheKey(reqBody);
    await setCachedExecution(key, {
        stdout: 'cached ok',
        stderr: '',
        exitCode: 0,
        executionTime: 42,
        status: 'ok',
    });

    const res = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: reqBody,
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['x-cache'], 'HIT');
    assert.strictEqual(res.body.cached, true);
    assert.strictEqual(res.body.stdout, 'cached ok');
    assert.strictEqual(res.body.status, 'ok');
    resetExecutionCache();
});

test('cache: setCachedExecution ignores non-deterministic failure statuses', async () => {
    resetExecutionCache();
    const key = buildExecutionCacheKey({
        language: 'python',
        files: [{ path: 'main.py', content: 'while True: pass' }],
    });
    await setCachedExecution(key, {
        stdout: '',
        stderr: 'timed out',
        exitCode: 124,
        executionTime: 10000,
        status: 'timeout',
    });
    assert.strictEqual(await getCachedExecution(key), null);
});

test('cache: entryFile differentiates cache keys for multi-entry projects', () => {
    const k1 = buildExecutionCacheKey({
        language: 'python',
        files: [{ path: 'a.py', content: 'print(1)' }, { path: 'b.py', content: 'print(2)' }],
        entryFile: 'a.py',
    });
    const k2 = buildExecutionCacheKey({
        language: 'python',
        files: [{ path: 'a.py', content: 'print(1)' }, { path: 'b.py', content: 'print(2)' }],
        entryFile: 'b.py',
    });
    assert.notStrictEqual(k1, k2);
});

test('cache + rateLimiter: repeated cached POST /api/run hits cache and decrements rate limit cleanly', async () => {
    const { resetRateLimiter } = require('../src/middleware/rateLimiter');
    resetRateLimiter();
    resetExecutionCache();

    const token = createTestToken('cache-rl-user');
    const reqBody = {
        language: 'java',
        files: [{ path: 'jav.java', content: 'public class HelloWorld { public static void main(String[] a) { System.out.println("Hello, World!"); } }' }],
        entryFile: 'jav.java',
    };
    const key = buildExecutionCacheKey(reqBody);
    await setCachedExecution(key, {
        stdout: 'Hello, World!',
        stderr: '',
        exitCode: 0,
        executionTime: 120,
        status: 'ok',
    });

    const r1 = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: reqBody,
    });
    const r2 = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: reqBody,
    });

    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.headers['x-cache'], 'HIT');
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.headers['x-cache'], 'HIT');
    assert.ok(Number(r1.headers['x-ratelimit-remaining']) > Number(r2.headers['x-ratelimit-remaining']));
    resetExecutionCache();
});

test('cache: containsNonDeterministicApi detects Python and Java random/time/UUID APIs', () => {
    assert.strictEqual(containsNonDeterministicApi([{ path: 'a.py', content: 'print(2 + 2)' }]), false);
    assert.strictEqual(containsNonDeterministicApi([{ path: 'Main.java', content: 'class Main { public static void main(String[] a){ System.out.println(42); } }' }]), false);

    const nonDeterministicSnippets = [
        'import random\nprint(random.randint(1, 10))',
        'from time import time\nprint(time())',
        'import datetime\nprint(datetime.datetime.now())',
        'import uuid\nprint(uuid.uuid4())',
        'import numpy as np\nprint(np.random.rand(3))',
        'import java.util.Random;\nRandom r = new Random();',
        'double x = Math.random();',
        'long t = System.currentTimeMillis();',
        'var now = java.time.Instant.now();',
        'var id = java.util.UUID.randomUUID();',
    ];
    for (const snippet of nonDeterministicSnippets) {
        assert.strictEqual(
            containsNonDeterministicApi([{ path: 'test.src', content: snippet }]),
            true,
            `Expected non-deterministic match for: ${snippet}`
        );
    }
});

test('cache: noCache, assignment/grading endpoints/context, and random/time source bypass cache', async () => {
    const { resetRateLimiter } = require('../src/middleware/rateLimiter');
    resetRateLimiter();
    resetExecutionCache();

    const token = createTestToken('cache-bypass-user');
    const detBody = {
        language: 'python',
        files: [{ path: 'main.py', content: 'print("seeded")' }],
    };
    const detKey = buildExecutionCacheKey(detBody);
    await setCachedExecution(detKey, {
        stdout: 'seeded',
        stderr: '',
        exitCode: 0,
        executionTime: 10,
        status: 'ok',
    });

    // Baseline hits cache
    const baseline = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: detBody,
    });
    assert.strictEqual(baseline.headers['x-cache'], 'HIT');
    assert.strictEqual(baseline.body.cached, true);

    // 1. noCache: true bypasses pre-seeded cache
    const noCacheRes = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: { ...detBody, noCache: true },
    });
    assert.strictEqual(noCacheRes.headers['x-cache'], 'BYPASS');
    assert.strictEqual(noCacheRes.body.cached, false);

    // 2. grading / assignment context & routes bypass pre-seeded cache
    for (const reqCfg of [
        { url: '/api/run', body: { ...detBody, context: 'grading' } },
        { url: '/api/run', body: { ...detBody, assignmentId: 'assign-1' } },
        { url: '/api/assignments/a1/run', body: detBody },
        { url: '/api/grading/run', body: detBody },
    ]) {
        const res = await makeRequest(app, {
            method: 'POST',
            url: reqCfg.url,
            headers: { Authorization: `Bearer ${token}` },
            body: reqCfg.body,
        });
        assert.strictEqual(res.headers['x-cache'], 'BYPASS', `Expected BYPASS for ${reqCfg.url}`);
        assert.strictEqual(res.body.cached, false);
    }

    // 3. Random / time API in source bypasses cache even if seeded
    const randBody = {
        language: 'python',
        files: [{ path: 'rand.py', content: 'import random\nprint(random.random())' }],
    };
    await setCachedExecution(buildExecutionCacheKey(randBody), {
        stdout: '0.5',
        stderr: '',
        exitCode: 0,
        executionTime: 10,
        status: 'ok',
    });
    const randRes = await makeRequest(app, {
        method: 'POST',
        url: '/api/run',
        headers: { Authorization: `Bearer ${token}` },
        body: randBody,
    });
    assert.strictEqual(randRes.headers['x-cache'], 'BYPASS');
    assert.strictEqual(randRes.body.cached, false);

    resetExecutionCache();
});
