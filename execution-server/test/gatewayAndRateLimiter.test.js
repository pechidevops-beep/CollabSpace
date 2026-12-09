const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const app = require('../src/index');
const { createTestToken, createMockReqRes } = require('./setup');
const { rateLimiter, resetRateLimiter } = require('../src/middleware/rateLimiter');
const { RespParser, encodeCommand, parseRedisUrl } = require('../src/utils/redisClient');
const { buildDockerArgs } = require('../src/utils/docker');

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

test('gateway: GET /runtimes returns cacheable runtime metadata and X-Instance-Id', async () => {
    const res = await makeRequest(app, { method: 'GET', url: '/runtimes' });
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['x-instance-id'], 'X-Instance-Id header must be present');
    assert.ok(res.headers['cache-control'].includes('max-age=60'), 'Cache-Control header must enable edge caching');
    assert.ok(Array.isArray(res.body.languages));
    assert.strictEqual(res.body.languages.length, 2);
});

test('gateway: GET /api/runtimes requires auth and returns rate-limit headers', async () => {
    const unauth = await makeRequest(app, { method: 'GET', url: '/api/runtimes' });
    assert.strictEqual(unauth.status, 401);

    const token = createTestToken('runtime-auth-user');
    const authRes = await makeRequest(app, {
        method: 'GET',
        url: '/api/runtimes',
        headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(authRes.status, 200);
    assert.ok(authRes.headers['x-ratelimit-limit']);
    assert.ok(authRes.headers['x-ratelimit-remaining'] !== undefined);
    assert.ok(authRes.headers['x-ratelimit-reset']);
});

test('rateLimiter: sets X-RateLimit-Reset on allowed requests', () => {
    resetRateLimiter();
    const { req, res } = createMockReqRes();
    req.userId = 'reset-header-user';
    let called = false;
    rateLimiter(req, res, () => { called = true; });
    assert.strictEqual(called, true);
    assert.ok(res.headers['x-ratelimit-reset'] > 0, 'X-RateLimit-Reset must be set on allowed requests');
});

test('redisClient: encodes RESP2 commands and parses fragmented replies', () => {
    const encoded = encodeCommand(['SET', 'mykey', 'hello']).toString('utf8');
    assert.strictEqual(encoded, '*3\r\n$3\r\nSET\r\n$5\r\nmykey\r\n$5\r\nhello\r\n');

    const parser = new RespParser();
    parser.append(Buffer.from('*3\r\n:1\r\n$2\r\n'));
    assert.strictEqual(parser.next().complete, false);
    parser.append(Buffer.from('ok\r\n$-1\r\n+PONG\r\n'));

    const first = parser.next();
    assert.strictEqual(first.complete, true);
    assert.deepStrictEqual(first.value, [1, 'ok', null]);

    const second = parser.next();
    assert.strictEqual(second.complete, true);
    assert.strictEqual(second.value, 'PONG');
});

test('redisClient: parses Redis connection URLs safely', () => {
    const parsed = parseRedisUrl('redis://:secret%40pass@redis:6379/2');
    assert.strictEqual(parsed.host, 'redis');
    assert.strictEqual(parsed.port, 6379);
    assert.strictEqual(parsed.password, 'secret@pass');
    assert.strictEqual(parsed.db, 2);
});

test('docker: buildDockerArgs supports SANDBOX_VOLUME subpath mounts for DooD', () => {
    const prevVol = process.env.SANDBOX_VOLUME;
    const prevTmp = process.env.SANDBOX_TMP_DIR;
    try {
        process.env.SANDBOX_VOLUME = 'collabspace-sandbox';
        process.env.SANDBOX_TMP_DIR = '/sandbox-tmp';
        const args = buildDockerArgs({
            image: 'collabspace-python',
            tempDir: '/sandbox-tmp/collabspace-1234',
            command: ['python3', '/app/main.py'],
            containerName: 'collabspace-run-1234',
            runId: '1234',
        });
        assert.ok(args.includes('--mount'));
        assert.ok(args.includes('type=volume,source=collabspace-sandbox,target=/app,volume-subpath=collabspace-1234,readonly'));
    } finally {
        if (prevVol === undefined) delete process.env.SANDBOX_VOLUME;
        else process.env.SANDBOX_VOLUME = prevVol;
        if (prevTmp === undefined) delete process.env.SANDBOX_TMP_DIR;
        else process.env.SANDBOX_TMP_DIR = prevTmp;
    }
});
