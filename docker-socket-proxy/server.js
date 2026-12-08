const http = require('http');
const net = require('net');
const url = require('url');

const PORT = parseInt(process.env.PROXY_PORT || '2375', 10);
const LISTEN_HOST = process.env.PROXY_HOST || '0.0.0.0';
const DOCKER_SOCKET_PATH = process.env.DOCKER_SOCKET_PATH || '/var/run/docker.sock';
const DOCKER_UPSTREAM_HOST = process.env.DOCKER_UPSTREAM_HOST || '';
const DOCKER_UPSTREAM_PORT = parseInt(process.env.DOCKER_UPSTREAM_PORT || '0', 10);
const MAX_CREATE_BODY_BYTES = parseInt(process.env.MAX_CREATE_BODY_BYTES || String(512 * 1024), 10);

const ALLOWED_IMAGES = new Set(
    (process.env.ALLOWED_IMAGES || 'collabspace-java,collabspace-java:latest,collabspace-python,collabspace-python:latest')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
);

const ALLOWED_SANDBOX_VOLUME = (process.env.ALLOWED_SANDBOX_VOLUME || 'collabspace-sandbox').trim();
const ALLOW_HOST_BIND_MOUNTS = process.env.ALLOW_HOST_BIND_MOUNTS === 'true';

const CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const VERSION_PREFIX_RE = /^\/v\d+\.\d+(?=\/)/;

function stripVersionPrefix(pathname) {
    return pathname.replace(VERSION_PREFIX_RE, '');
}

function getUpstreamConnectOptions(pathAndQuery, method = 'GET', headers = {}, cfg = {}) {
    const cleanHeaders = { ...headers };
    delete cleanHeaders['host'];
    const uHost = cfg.upstreamHost ?? DOCKER_UPSTREAM_HOST;
    const uPort = cfg.upstreamPort ?? DOCKER_UPSTREAM_PORT;
    const sockPath = cfg.dockerSocketPath ?? DOCKER_SOCKET_PATH;
    if (uHost && uPort > 0) {
        return {
            host: uHost,
            port: uPort,
            path: pathAndQuery,
            method,
            headers: cleanHeaders,
        };
    }
    return {
        socketPath: sockPath,
        path: pathAndQuery,
        method,
        headers: cleanHeaders,
    };
}

function openRawUpstreamSocket(cfg = {}) {
    const uHost = cfg.upstreamHost ?? DOCKER_UPSTREAM_HOST;
    const uPort = cfg.upstreamPort ?? DOCKER_UPSTREAM_PORT;
    const sockPath = cfg.dockerSocketPath ?? DOCKER_SOCKET_PATH;
    if (uHost && uPort > 0) {
        return net.connect({ host: uHost, port: uPort });
    }
    return net.connect({ path: sockPath });
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function sendRawSocketError(socket, statusCode, message) {
    if (socket.destroyed) return;
    const body = JSON.stringify({ message });
    socket.write(
        `HTTP/1.1 ${statusCode} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
    );
    socket.destroy();
}

/**
 * Inspects a container against the real Docker socket to ensure it has label collabspace=true.
 * @returns {Promise<{allowed: boolean, statusCode: number, reason?: string}>}
 */
function verifyCollabspaceContainer(containerId, cfg = {}) {
    return new Promise((resolve) => {
        if (!CONTAINER_ID_RE.test(containerId)) {
            return resolve({ allowed: false, statusCode: 400, reason: 'Invalid container identifier' });
        }

        const reqOpts = getUpstreamConnectOptions(`/containers/${encodeURIComponent(containerId)}/json`, 'GET', {}, cfg);
        const upstreamReq = http.request(reqOpts, (upstreamRes) => {
            let raw = '';
            upstreamRes.on('data', (chunk) => {
                if (raw.length < 1024 * 1024) raw += chunk.toString('utf8');
            });
            upstreamRes.on('end', () => {
                if (upstreamRes.statusCode === 404) {
                    return resolve({ allowed: false, statusCode: 404, reason: `No such container: ${containerId}` });
                }
                if (upstreamRes.statusCode !== 200) {
                    return resolve({
                        allowed: false,
                        statusCode: upstreamRes.statusCode || 502,
                        reason: 'Failed to inspect container labels on upstream Docker daemon',
                    });
                }
                try {
                    const info = JSON.parse(raw);
                    const labelVal = info?.Config?.Labels?.collabspace;
                    if (labelVal === 'true') {
                        return resolve({ allowed: true, statusCode: 200 });
                    }
                    return resolve({
                        allowed: false,
                        statusCode: 403,
                        reason: 'Forbidden: target container does not carry label collabspace=true',
                    });
                } catch {
                    return resolve({
                        allowed: false,
                        statusCode: 502,
                        reason: 'Malformed inspect payload from Docker daemon',
                    });
                }
            });
        });

        upstreamReq.setTimeout(5000, () => {
            upstreamReq.destroy(new Error('Upstream inspect timeout'));
        });

        upstreamReq.on('error', (err) => {
            resolve({
                allowed: false,
                statusCode: 502,
                reason: `Docker upstream error: ${err.message}`,
            });
        });

        upstreamReq.end();
    });
}

/**
 * Validates POST /containers/create payload against CollabSpace sandbox policy.
 * Rejects unlabelled containers, unapproved images, host bind mounts, host namespaces, and privileges.
 */
function validateContainerCreate(bodyObj, queryName) {
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
        return 'Container create payload must be a JSON object';
    }

    if (queryName && !/^\/?collabspace-[a-zA-Z0-9_.-]+$/.test(queryName)) {
        return 'Container name must start with collabspace-';
    }

    const labels = bodyObj.Labels || {};
    if (labels.collabspace !== 'true') {
        return 'Container must include label collabspace=true';
    }

    if (!bodyObj.Image || !ALLOWED_IMAGES.has(bodyObj.Image)) {
        return `Image "${bodyObj.Image || ''}" is not in the CollabSpace sandbox allowlist`;
    }

    const hc = bodyObj.HostConfig || {};
    if (hc.Privileged === true) {
        return 'Privileged containers are forbidden';
    }

    if (hc.NetworkMode !== 'none') {
        return 'HostConfig.NetworkMode must be "none"';
    }

    if (hc.ReadonlyRootfs !== true) {
        return 'HostConfig.ReadonlyRootfs must be true';
    }

    const securityOpts = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt : [];
    const hasNoNewPrivs = securityOpts.some(
        (opt) => opt === 'no-new-privileges' || opt === 'no-new-privileges:true'
    );
    if (!hasNoNewPrivs) {
        return 'HostConfig.SecurityOpt must enable no-new-privileges';
    }

    const capDrop = Array.isArray(hc.CapDrop) ? hc.CapDrop : [];
    if (!capDrop.includes('ALL')) {
        return 'HostConfig.CapDrop must include "ALL"';
    }

    if (Array.isArray(hc.CapAdd) && hc.CapAdd.length > 0) {
        return 'HostConfig.CapAdd is forbidden';
    }

    for (const nsKey of ['PidMode', 'IpcMode', 'UsernsMode', 'UTSMode', 'CgroupnsMode']) {
        if (hc[nsKey] && hc[nsKey] === 'host') {
            return `HostConfig.${nsKey}="host" is forbidden`;
        }
    }

    if (Array.isArray(hc.Binds) && hc.Binds.length > 0 && !ALLOW_HOST_BIND_MOUNTS) {
        return 'HostConfig.Binds host path mounts are forbidden by socket proxy; use named volume mounts';
    }

    if (Array.isArray(hc.Mounts)) {
        for (const m of hc.Mounts) {
            if (!m || typeof m !== 'object') return 'Malformed HostConfig.Mounts entry';
            if (m.Type === 'bind') {
                if (!ALLOW_HOST_BIND_MOUNTS) {
                    return 'Bind mounts are forbidden by socket proxy; configure SANDBOX_VOLUME';
                }
            } else if (m.Type === 'volume') {
                if (ALLOWED_SANDBOX_VOLUME && m.Source !== ALLOWED_SANDBOX_VOLUME) {
                    return `Volume mount "${m.Source}" is not permitted (expected "${ALLOWED_SANDBOX_VOLUME}")`;
                }
            } else if (m.Type !== 'tmpfs') {
                return `Mount type "${m.Type}" is not permitted`;
            }
        }
    }

    return null;
}

/**
 * Forces label=collabspace=true on GET /containers/json filter queries.
 */
function injectCollabspaceListFilter(parsedUrl) {
    const query = { ...(parsedUrl.query || {}) };
    let filters = {};
    if (query.filters) {
        try {
            filters = JSON.parse(String(query.filters));
        } catch {
            filters = {};
        }
    }
    const existingLabels = Array.isArray(filters.label)
        ? filters.label
        : filters.label
            ? [String(filters.label)]
            : [];
    if (!existingLabels.includes('collabspace=true')) {
        existingLabels.push('collabspace=true');
    }
    filters.label = existingLabels;
    query.filters = JSON.stringify(filters);

    const qs = new URLSearchParams(query).toString();
    return qs ? `${parsedUrl.pathname}?${qs}` : parsedUrl.pathname;
}

function forwardHttpRequest(req, res, targetPath, bodyBuffer = null, cfg = {}) {
    const headers = { ...req.headers };
    if (bodyBuffer !== null) {
        headers['content-length'] = String(bodyBuffer.length);
    }

    const reqOpts = getUpstreamConnectOptions(targetPath, req.method, headers, cfg);
    const upstreamReq = http.request(reqOpts, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
            sendJson(res, 502, { message: `Docker socket proxy upstream error: ${err.message}` });
        } else {
            res.destroy();
        }
    });

    if (bodyBuffer !== null) {
        upstreamReq.end(bodyBuffer);
    } else {
        req.pipe(upstreamReq);
    }
}

function matchContainerAction(strippedPath) {
    // Matches:
    //   /containers/<id>/json
    //   /containers/<id>/start
    //   /containers/<id>/kill
    //   /containers/<id>/wait
    //   /containers/<id>/attach
    //   /containers/<id>/logs
    //   /containers/<id>
    const m = /^\/containers\/([^/]+)(?:\/(json|start|kill|wait|attach|logs))?$/.exec(strippedPath);
    if (!m) return null;
    return { id: decodeURIComponent(m[1]), action: m[2] || '' };
}

function createSocketProxyServer(cfg = {}) {
    const server = http.createServer(async (req, res) => {
        const parsed = url.parse(req.url || '/', true);
        const strippedPath = stripVersionPrefix(parsed.pathname || '/');
        const method = (req.method || 'GET').toUpperCase();

        // 1. Metadata & liveness probes required by Docker CLI
        if ((method === 'GET' || method === 'HEAD') &&
            (strippedPath === '/_ping' || strippedPath === '/version' || strippedPath === '/info')) {
            return forwardHttpRequest(req, res, req.url, null, cfg);
        }

        // 2. Scoped container listing: always inject label=collabspace=true
        if (method === 'GET' && strippedPath === '/containers/json') {
            const scopedUrl = injectCollabspaceListFilter(parsed);
            return forwardHttpRequest(req, res, scopedUrl, null, cfg);
        }

        // 3. Container creation: inspect JSON body and enforce sandbox hardening + label
        if (method === 'POST' && strippedPath === '/containers/create') {
            const chunks = [];
            let total = 0;
            req.on('data', (chunk) => {
                total += chunk.length;
                if (total > MAX_CREATE_BODY_BYTES) {
                    req.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (total > MAX_CREATE_BODY_BYTES) {
                    return sendJson(res, 413, { message: 'Container create payload too large' });
                }
                const rawBody = Buffer.concat(chunks);
                let parsedBody;
                try {
                    parsedBody = JSON.parse(rawBody.toString('utf8'));
                } catch {
                    return sendJson(res, 400, { message: 'Invalid JSON in container create body' });
                }

                const violation = validateContainerCreate(parsedBody, parsed.query?.name);
                if (violation) {
                    return sendJson(res, 403, { message: `Forbidden by socket proxy: ${violation}` });
                }

                return forwardHttpRequest(req, res, req.url, rawBody, cfg);
            });
            return;
        }

        // 4. Scoped per-container lifecycle operations (only on collabspace=true containers)
        const target = matchContainerAction(strippedPath);
        if (target) {
            const { id, action } = target;
            const allowedMethod =
                (method === 'GET' && (action === 'json' || action === 'logs')) ||
                (method === 'POST' && (action === 'start' || action === 'kill' || action === 'wait' || action === 'attach')) ||
                (method === 'DELETE' && action === '');

            if (!allowedMethod) {
                return sendJson(res, 403, {
                    message: `Forbidden by socket proxy: ${method} ${strippedPath} is not permitted`,
                });
            }

            const check = await verifyCollabspaceContainer(id, cfg);
            if (!check.allowed) {
                return sendJson(res, check.statusCode, { message: check.reason });
            }

            return forwardHttpRequest(req, res, req.url, null, cfg);
        }

        // Default deny for everything else (/exec, /images, /volumes, /networks, /build, /swarm, etc.)
        return sendJson(res, 403, {
            message: `Forbidden by socket proxy: ${method} ${strippedPath} is outside CollabSpace least-privilege allowlist`,
        });
    });

    // Support Docker CLI HTTP/TCP Upgrade for `POST /containers/{id}/attach` (stdin/stdout/stderr streaming)
    server.on('upgrade', async (req, clientSocket, head) => {
        const parsed = url.parse(req.url || '/', true);
        const strippedPath = stripVersionPrefix(parsed.pathname || '/');
        const method = (req.method || 'GET').toUpperCase();
        const target = matchContainerAction(strippedPath);

        if (!target || method !== 'POST' || target.action !== 'attach') {
            return sendRawSocketError(clientSocket, 403, 'Forbidden upgrade endpoint');
        }

        const check = await verifyCollabspaceContainer(target.id, cfg);
        if (!check.allowed) {
            return sendRawSocketError(clientSocket, check.statusCode, check.reason);
        }

        const upstream = openRawUpstreamSocket(cfg);
        upstream.on('connect', () => {
            let headerLines = `${method} ${req.url} HTTP/${req.httpVersion}\r\n`;
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
                headerLines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
            }
            headerLines += '\r\n';
            upstream.write(headerLines);
            if (head && head.length > 0) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });

        upstream.on('error', (err) => {
            sendRawSocketError(clientSocket, 502, `Docker upgrade proxy error: ${err.message}`);
        });

        clientSocket.on('error', () => upstream.destroy());
    });

    return server;
}

if (require.main === module) {
    const server = createSocketProxyServer();
    server.listen(PORT, LISTEN_HOST, () => {
        console.log(`CollabSpace scoped Docker socket proxy listening on ${LISTEN_HOST}:${PORT}`);
        console.log(`  Upstream: ${DOCKER_UPSTREAM_HOST ? `${DOCKER_UPSTREAM_HOST}:${DOCKER_UPSTREAM_PORT}` : DOCKER_SOCKET_PATH}`);
        console.log(`  Allowed images: ${Array.from(ALLOWED_IMAGES).join(', ')}`);
        console.log(`  Allowed volume: ${ALLOWED_SANDBOX_VOLUME || '(any)'}`);
    });
}

module.exports = {
    createSocketProxyServer,
    validateContainerCreate,
    injectCollabspaceListFilter,
    matchContainerAction,
    stripVersionPrefix,
};
