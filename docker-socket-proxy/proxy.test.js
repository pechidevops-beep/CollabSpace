const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const url = require('url');
const { createSocketProxyServer, validateContainerCreate } = require('./server');

function httpCall(port, method, path, bodyObj = null) {
    return new Promise((resolve, reject) => {
        const body = bodyObj !== null ? JSON.stringify(bodyObj) : null;
        const headers = body !== null
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
            : {};
        const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c.toString('utf8'); });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch {}
                resolve({ status: res.statusCode, raw, json });
            });
        });
        req.on('error', reject);
        if (body !== null) req.end(body);
        else req.end();
    });
}

function validSandboxPayload(overrides = {}) {
    return {
        Image: 'collabspace-python:latest',
        Labels: { collabspace: 'true', 'collabspace.runId': 'r1' },
        HostConfig: {
            NetworkMode: 'none',
            ReadonlyRootfs: true,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges'],
            Mounts: [{ Type: 'volume', Source: 'collabspace-sandbox', Target: '/app', ReadOnly: true }],
        },
        ...overrides,
    };
}

test('Docker Socket Proxy policy unit and integration tests', async (t) => {
    const observedUpstream = [];
    const containers = {
        'collabspace-run-1': { Id: 'collabspace-run-1', Config: { Labels: { collabspace: 'true' } } },
        'other-prod-db': { Id: 'other-prod-db', Config: { Labels: { service: 'db' } } },
    };

    const mockDocker = http.createServer((req, res) => {
        const parsed = url.parse(req.url || '/', true);
        observedUpstream.push(`${req.method} ${req.url}`);

        if (parsed.pathname === '/v1.45/_ping') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            return res.end('OK');
        }
        if (parsed.pathname === '/v1.45/info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ServerVersion: '27.0.0' }));
        }
        if (parsed.pathname === '/v1.45/containers/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ filtersSeen: parsed.query.filters }));
        }
        if (parsed.pathname === '/v1.45/containers/create') {
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ Id: 'collabspace-run-1' }));
        }

        const inspectMatch = /^\/(?:v\d+\.\d+\/)?containers\/([^/]+)\/json$/.exec(parsed.pathname || '');
        if (inspectMatch) {
            const c = containers[inspectMatch[1]];
            if (!c) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ message: 'no such container' }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(c));
        }

        if (/^\/v\d+\.\d+\/containers\/[^/]+\/(start|kill|wait|logs)$/.test(parsed.pathname || '') ||
            (req.method === 'DELETE' && /^\/v\d+\.\d+\/containers\/[^/]+$/.test(parsed.pathname || ''))) {
            res.writeHead(204);
            return res.end();
        }

        res.writeHead(200);
        res.end('ok');
    });

    mockDocker.on('upgrade', (req, sock) => {
        sock.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nATTACHED');
        sock.end();
    });

    await new Promise((r) => mockDocker.listen(0, '127.0.0.1', r));
    const dockerPort = mockDocker.address().port;

    const proxy = createSocketProxyServer({ upstreamHost: '127.0.0.1', upstreamPort: dockerPort });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = proxy.address().port;

    t.after(async () => {
        await new Promise((r) => proxy.close(r));
        await new Promise((r) => mockDocker.close(r));
    });

    await t.test('allows _ping and info metadata probes', async () => {
        const ping = await httpCall(proxyPort, 'GET', '/v1.45/_ping');
        assert.equal(ping.status, 200);
        assert.equal(ping.raw, 'OK');

        const info = await httpCall(proxyPort, 'GET', '/v1.45/info');
        assert.equal(info.status, 200);
        assert.equal(info.json.ServerVersion, '27.0.0');
    });

    await t.test('forces collabspace=true filter on GET /containers/json', async () => {
        const res = await httpCall(proxyPort, 'GET', '/v1.45/containers/json?all=1');
        assert.equal(res.status, 200);
        const parsedFilters = JSON.parse(res.json.filtersSeen);
        assert.ok(parsedFilters.label.includes('collabspace=true'));
    });

    await t.test('allows compliant sandboxed POST /containers/create', async () => {
        const res = await httpCall(proxyPort, 'POST', '/v1.45/containers/create?name=collabspace-run-1', validSandboxPayload());
        assert.equal(res.status, 201);
    });

    await t.test('rejects unhardened or unlabelled POST /containers/create requests', async () => {
        const cases = [
            ['missing label', validSandboxPayload({ Labels: {} })],
            ['disallowed image', validSandboxPayload({ Image: 'ubuntu:latest' })],
            ['privileged', (() => { const p = validSandboxPayload(); p.HostConfig.Privileged = true; return p; })()],
            ['host network', (() => { const p = validSandboxPayload(); p.HostConfig.NetworkMode = 'bridge'; return p; })()],
            ['writable rootfs', (() => { const p = validSandboxPayload(); p.HostConfig.ReadonlyRootfs = false; return p; })()],
            ['bind mount', (() => { const p = validSandboxPayload(); p.HostConfig.Binds = ['/:/host']; return p; })()],
            ['wrong named volume', (() => { const p = validSandboxPayload(); p.HostConfig.Mounts = [{ Type: 'volume', Source: 'docker-certs', Target: '/app' }]; return p; })()],
        ];

        for (const [label, payload] of cases) {
            const res = await httpCall(proxyPort, 'POST', '/v1.45/containers/create?name=collabspace-run-1', payload);
            assert.equal(res.status, 403, `Expected 403 for ${label}, got ${res.status}`);
            assert.ok(validateContainerCreate(payload, 'collabspace-run-1'));
        }
    });

    await t.test('allows create/start/kill/rm/inspect on collabspace=true container and blocks others with 403', async () => {
        assert.equal((await httpCall(proxyPort, 'GET', '/v1.45/containers/collabspace-run-1/json')).status, 200);
        assert.equal((await httpCall(proxyPort, 'POST', '/v1.45/containers/collabspace-run-1/start')).status, 204);
        assert.equal((await httpCall(proxyPort, 'POST', '/v1.45/containers/collabspace-run-1/kill')).status, 204);
        assert.equal((await httpCall(proxyPort, 'DELETE', '/v1.45/containers/collabspace-run-1')).status, 204);

        for (const [method, endpoint] of [
            ['GET', '/v1.45/containers/other-prod-db/json'],
            ['POST', '/v1.45/containers/other-prod-db/start'],
            ['POST', '/v1.45/containers/other-prod-db/kill'],
            ['DELETE', '/v1.45/containers/other-prod-db'],
        ]) {
            const blocked = await httpCall(proxyPort, method, endpoint);
            assert.equal(blocked.status, 403, `Expected 403 for ${method} ${endpoint}`);
        }
    });

    await t.test('denies Docker API endpoints outside allowlist (/exec, /images, /volumes, /networks)', async () => {
        for (const [method, endpoint] of [
            ['POST', '/v1.45/containers/collabspace-run-1/exec'],
            ['POST', '/v1.45/images/create?fromImage=alpine'],
            ['POST', '/v1.45/volumes/create'],
            ['GET', '/v1.45/networks'],
            ['POST', '/v1.45/containers/prune'],
        ]) {
            const res = await httpCall(proxyPort, method, endpoint);
            assert.equal(res.status, 403, `Expected 403 for ${method} ${endpoint}`);
        }
    });

    await t.test('supports HTTP TCP upgrade on attach for collabspace=true and rejects unlabelled containers', async () => {
        const upgradeCall = (containerId) => new Promise((resolve) => {
            const sock = net.connect(proxyPort, '127.0.0.1', () => {
                sock.write(`POST /v1.45/containers/${containerId}/attach?stream=1 HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
            });
            let data = '';
            sock.on('data', (c) => { data += c.toString('utf8'); });
            sock.on('end', () => resolve(data));
            sock.on('close', () => resolve(data));
        });

        const okData = await upgradeCall('collabspace-run-1');
        assert.ok(okData.startsWith('HTTP/1.1 101 UPGRADED'), `Unexpected upgrade response: ${okData}`);
        assert.ok(okData.includes('ATTACHED'));

        const deniedData = await upgradeCall('other-prod-db');
        assert.ok(deniedData.startsWith('HTTP/1.1 403 Error'), `Expected 403 upgrade rejection, got: ${deniedData}`);
    });
});
