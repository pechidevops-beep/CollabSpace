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
const MAX_MEMORY_BYTES = parseInt(process.env.MAX_MEMORY_BYTES || String(512 * 1024 * 1024), 10);
const MAX_NANO_CPUS = parseInt(process.env.MAX_NANO_CPUS || '1000000000', 10);
const MAX_PIDS_LIMIT = parseInt(process.env.MAX_PIDS_LIMIT || '64', 10);

// Default-deny allowlist of HostConfig keys emitted by hardened `docker run`.
// Every key present on HostConfig outside this set is rejected with 403.
const ALLOWED_HOST_CONFIG_KEYS = new Set([
    'AutoRemove',
    'Binds',
    'BlkioDeviceReadBps',
    'BlkioDeviceReadIOps',
    'BlkioDeviceWriteBps',
    'BlkioDeviceWriteIOps',
    'BlkioWeight',
    'BlkioWeightDevice',
    'CapAdd',
    'CapDrop',
    'Cgroup',
    'CgroupParent',
    'CgroupnsMode',
    'ConsoleSize',
    'ContainerIDFile',
    'CpuCount',
    'CpuPercent',
    'CpuPeriod',
    'CpuQuota',
    'CpuRealtimePeriod',
    'CpuRealtimeRuntime',
    'CpuShares',
    'CpusetCpus',
    'CpusetMems',
    'DeviceCgroupRules',
    'DeviceRequests',
    'Devices',
    'Dns',
    'DnsOptions',
    'DnsSearch',
    'ExtraHosts',
    'GroupAdd',
    'IOMaximumBandwidth',
    'IOMaximumIOps',
    'IpcMode',
    'Isolation',
    'Links',
    'LogConfig',
    'MaskedPaths',
    'Memory',
    'MemoryReservation',
    'MemorySwap',
    'MemorySwappiness',
    'Mounts',
    'NanoCpus',
    'NetworkMode',
    'OomKillDisable',
    'OomScoreAdj',
    'PidMode',
    'PidsLimit',
    'PortBindings',
    'Privileged',
    'PublishAllPorts',
    'ReadonlyPaths',
    'ReadonlyRootfs',
    'RestartPolicy',
    'SecurityOpt',
    'ShmSize',
    'Sysctls',
    'Tmpfs',
    'UTSMode',
    'Ulimits',
    'UsernsMode',
    'VolumeDriver',
    'VolumesFrom',
]);

const MUST_BE_EMPTY_COLLECTION_KEYS = [
    'Binds',
    'CapAdd',
    'Devices',
    'DeviceCgroupRules',
    'DeviceRequests',
    'Sysctls',
    'ExtraHosts',
    'GroupAdd',
    'VolumesFrom',
    'Links',
    'Dns',
    'DnsOptions',
    'DnsSearch',
    'PortBindings',
    'BlkioWeightDevice',
    'BlkioDeviceReadBps',
    'BlkioDeviceWriteBps',
    'BlkioDeviceReadIOps',
    'BlkioDeviceWriteIOps',
    'MaskedPaths',
    'ReadonlyPaths',
];

const MUST_BE_EMPTY_STRING_KEYS = [
    'ContainerIDFile',
    'VolumeDriver',
    'UsernsMode',
    'PidMode',
    'IpcMode',
    'UTSMode',
    'Cgroup',
    'CgroupParent',
    'Isolation',
    'CpusetCpus',
    'CpusetMems',
];

const MUST_BE_ZERO_KEYS = [
    'ShmSize',
    'CpuShares',
    'MemoryReservation',
    'CpuPeriod',
    'CpuQuota',
    'CpuRealtimePeriod',
    'CpuRealtimeRuntime',
    'CpuCount',
    'CpuPercent',
    'BlkioWeight',
    'OomScoreAdj',
    'IOMaximumIOps',
    'IOMaximumBandwidth',
];

const ALLOWED_SECURITY_OPTS = new Set([
    'no-new-privileges',
    'no-new-privileges:true',
    'no-new-privileges=true',
]);

function isEmptyCollection(val) {
    if (val === undefined || val === null) return true;
    if (Array.isArray(val)) return val.length === 0;
    if (typeof val === 'object') return Object.keys(val).length === 0;
    return false;
}

function validateNonRootUser(userVal) {
    if (typeof userVal !== 'string') return 'Container User must be a non-root user string';
    const trimmed = userVal.trim();
    if (!trimmed) return 'Container User is required and must be non-root';
    if (!/^[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?$/.test(trimmed)) {
        return `Invalid container User format "${trimmed}"`;
    }
    const [uid, gid] = trimmed.split(':');
    if (uid === '0' || uid.toLowerCase() === 'root') {
        return `Root user "${trimmed}" is forbidden`;
    }
    if (gid !== undefined && (gid === '0' || gid.toLowerCase() === 'root')) {
        return `Root group in User "${trimmed}" is forbidden`;
    }
    return null;
}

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
        return net.connect({ host: uHost, port: uPort, allowHalfOpen: true });
    }
    return net.connect({ path: sockPath, allowHalfOpen: true });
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
 * Validates POST /containers/create payload against CollabSpace default-deny sandbox policy.
 */
function validateContainerCreate(bodyObj, queryName, cfg = {}) {
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
        return 'Container create payload must be a JSON object';
    }

    if (queryName && !/^\/?collabspace-[a-zA-Z0-9_.-]+$/.test(queryName)) {
        return 'Container name must start with collabspace-';
    }

    const userErr = validateNonRootUser(bodyObj.User);
    if (userErr) return userErr;

    const labels = bodyObj.Labels || {};
    if (labels.collabspace !== 'true') {
        return 'Container must include label collabspace=true';
    }

    const rawRunId = typeof labels['collabspace.runId'] === 'string' ? labels['collabspace.runId'] : '';
    if (!/^[a-zA-Z0-9-]{2,64}(?:-compile|-exec)?$/.test(rawRunId)) {
        return 'Container must include a valid collabspace.runId label';
    }
    const baseRunRoot = `collabspace-${rawRunId.replace(/(?:-compile|-exec)$/, '')}`;

    const allowedImages = cfg.allowedImages || ALLOWED_IMAGES;
    if (!bodyObj.Image || !allowedImages.has(bodyObj.Image)) {
        return `Image "${bodyObj.Image || ''}" is not in the CollabSpace sandbox allowlist`;
    }

    const hc = bodyObj.HostConfig;
    if (!hc || typeof hc !== 'object' || Array.isArray(hc)) {
        return 'HostConfig object is required';
    }

    // 1. Default-deny: reject every unallowlisted HostConfig key
    for (const key of Object.keys(hc)) {
        if (!ALLOWED_HOST_CONFIG_KEYS.has(key)) {
            return `HostConfig.${key} is not in the default-deny allowlist`;
        }
    }

    // 2. Empty collections / dangerous capabilities, devices, sysctls, extrahosts
    for (const key of MUST_BE_EMPTY_COLLECTION_KEYS) {
        if (!isEmptyCollection(hc[key])) {
            return `HostConfig.${key} is forbidden`;
        }
    }

    // 3. Empty string namespace / cgroup fields
    for (const key of MUST_BE_EMPTY_STRING_KEYS) {
        if (hc[key] !== undefined && hc[key] !== null && hc[key] !== '') {
            return `HostConfig.${key} is forbidden`;
        }
    }
    if (hc.CgroupnsMode !== undefined && hc.CgroupnsMode !== null && hc.CgroupnsMode !== '' && hc.CgroupnsMode !== 'private') {
        return 'HostConfig.CgroupnsMode must be empty or private';
    }

    // 4. Boolean flags that must never be true
    if (hc.Privileged === true) return 'HostConfig.Privileged=true is forbidden';
    if (hc.PublishAllPorts === true) return 'HostConfig.PublishAllPorts=true is forbidden';
    if (hc.OomKillDisable === true) return 'HostConfig.OomKillDisable=true is forbidden';

    // 5. Numeric resource knobs that must remain zero/unset
    for (const key of MUST_BE_ZERO_KEYS) {
        if (hc[key] !== undefined && hc[key] !== null && hc[key] !== 0) {
            return `HostConfig.${key} cannot be set`;
        }
    }
    if (hc.MemorySwappiness !== undefined && hc.MemorySwappiness !== null && hc.MemorySwappiness !== -1 && hc.MemorySwappiness !== 0) {
        return 'HostConfig.MemorySwappiness cannot be customized';
    }
    if (hc.ConsoleSize !== undefined && hc.ConsoleSize !== null) {
        if (!Array.isArray(hc.ConsoleSize) || hc.ConsoleSize.some((n) => n !== 0)) {
            return 'HostConfig.ConsoleSize must be unset or [0, 0]';
        }
    }
    if (hc.RestartPolicy !== undefined && hc.RestartPolicy !== null) {
        const rp = hc.RestartPolicy;
        if ((rp.Name && rp.Name !== 'no') || (rp.MaximumRetryCount && rp.MaximumRetryCount !== 0)) {
            return 'HostConfig.RestartPolicy must be disabled ("no")';
        }
    }
    if (hc.LogConfig !== undefined && hc.LogConfig !== null) {
        const lc = hc.LogConfig;
        if ((lc.Type && lc.Type !== '') || (lc.Config && Object.keys(lc.Config).length > 0)) {
            return 'HostConfig.LogConfig cannot be customized';
        }
    }

    // 6. Mandatory runtime hardening
    if (hc.NetworkMode !== 'none') return 'HostConfig.NetworkMode must be "none"';
    if (hc.ReadonlyRootfs !== true) return 'HostConfig.ReadonlyRootfs must be true';

    const capDrop = Array.isArray(hc.CapDrop) ? hc.CapDrop : [];
    if (!capDrop.includes('ALL') || capDrop.some((c) => c !== 'ALL')) {
        return 'HostConfig.CapDrop must contain only "ALL"';
    }

    const securityOpts = Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt : [];
    if (securityOpts.length === 0) {
        return 'HostConfig.SecurityOpt must enable no-new-privileges';
    }
    for (const opt of securityOpts) {
        if (typeof opt !== 'string') {
            return 'HostConfig.SecurityOpt entries must be strings';
        }
        const lower = opt.trim().toLowerCase();
        if (/(^|[:=])unconfined$/.test(lower) || /^label[:=]disable$/.test(lower)) {
            return `Insecure SecurityOpt "${opt}" is forbidden`;
        }
        if (!ALLOWED_SECURITY_OPTS.has(lower)) {
            return `SecurityOpt "${opt}" is not allowlisted`;
        }
    }

    // 7. Strict upper bounds on Memory, MemorySwap, NanoCpus, PidsLimit
    const maxMem = cfg.maxMemoryBytes ?? MAX_MEMORY_BYTES;
    const maxNanoCpus = cfg.maxNanoCpus ?? MAX_NANO_CPUS;
    const maxPids = cfg.maxPidsLimit ?? MAX_PIDS_LIMIT;

    if (!Number.isInteger(hc.Memory) || hc.Memory <= 0 || hc.Memory > maxMem) {
        return `HostConfig.Memory must be between 1 and ${maxMem} bytes`;
    }
    if (!Number.isInteger(hc.MemorySwap) || hc.MemorySwap <= 0 || hc.MemorySwap > maxMem || hc.MemorySwap > hc.Memory) {
        return `HostConfig.MemorySwap must disable swap expansion (1..${hc.Memory} bytes)`;
    }
    if (!Number.isInteger(hc.NanoCpus) || hc.NanoCpus <= 0 || hc.NanoCpus > maxNanoCpus) {
        return `HostConfig.NanoCpus must be between 1 and ${maxNanoCpus}`;
    }
    if (!Number.isInteger(hc.PidsLimit) || hc.PidsLimit <= 0 || hc.PidsLimit > maxPids) {
        return `HostConfig.PidsLimit must be between 1 and ${maxPids}`;
    }

    // 8. Tmpfs restricted strictly to /tmp
    if (hc.Tmpfs !== undefined && hc.Tmpfs !== null) {
        if (typeof hc.Tmpfs !== 'object' || Array.isArray(hc.Tmpfs)) {
            return 'HostConfig.Tmpfs must be an object';
        }
        for (const [mountPath, opts] of Object.entries(hc.Tmpfs)) {
            if (mountPath !== '/tmp') {
                return `HostConfig.Tmpfs path "${mountPath}" is forbidden (only /tmp allowed)`;
            }
            if (typeof opts !== 'string' || !opts.includes('nosuid') || !opts.includes('nodev')) {
                return 'HostConfig.Tmpfs /tmp must include nosuid,nodev';
            }
        }
    }

    // 9. Mounts: named sandbox volume only, Subpath strictly confined to this run's directory
    const allowedVolume = cfg.allowedSandboxVolume ?? ALLOWED_SANDBOX_VOLUME;
    if (!Array.isArray(hc.Mounts) || hc.Mounts.length === 0) {
        return 'HostConfig.Mounts must specify scoped sandbox volume mount';
    }
    for (const m of hc.Mounts) {
        if (!m || typeof m !== 'object') return 'Malformed HostConfig.Mounts entry';
        if (m.Type !== 'volume') {
            return `Mount type "${m.Type}" is forbidden (only scoped volume mounts permitted)`;
        }
        if (m.Source !== allowedVolume) {
            return `Volume mount "${m.Source}" is not permitted (expected "${allowedVolume}")`;
        }
        if (m.Target !== '/app' && m.Target !== '/out') {
            return `Volume mount target "${m.Target}" is forbidden`;
        }
        if (m.Target === '/app' && m.ReadOnly !== true) {
            return '/app mount must be ReadOnly';
        }

        const subpath = m.VolumeOptions?.Subpath;
        if (typeof subpath !== 'string' || subpath.length === 0) {
            return 'VolumeOptions.Subpath is required and cannot be empty';
        }
        if (subpath.includes('\0') || subpath.includes('\\') || subpath.startsWith('/') || subpath.split('/').includes('..')) {
            return `Unsafe VolumeOptions.Subpath "${subpath}"`;
        }
        const expectedSubpath = m.Target === '/out' ? `${baseRunRoot}/.collabspace_out` : baseRunRoot;
        if (subpath !== expectedSubpath) {
            return `VolumeOptions.Subpath "${subpath}" escapes run directory "${expectedSubpath}"`;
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
        res.flushHeaders();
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
    } else if (req.readableEnded) {
        upstreamReq.end();
    } else {
        req.pipe(upstreamReq);
    }
}

function readSmallRequestBody(req, maxBytes = 65536) {
    return new Promise((resolve, reject) => {
        if (req.readableEnded) return resolve(Buffer.alloc(0));
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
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
    const server = http.createServer({ allowHalfOpen: true }, async (req, res) => {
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

                const violation = validateContainerCreate(parsedBody, parsed.query?.name, cfg);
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

            let preReadBody = null;
            if (action !== 'attach') {
                try {
                    preReadBody = await readSmallRequestBody(req);
                } catch {
                    return sendJson(res, 413, { message: 'Request body too large' });
                }
            }

            const check = await verifyCollabspaceContainer(id, cfg);
            if (!check.allowed) {
                return sendJson(res, check.statusCode, { message: check.reason });
            }

            return forwardHttpRequest(req, res, req.url, preReadBody, cfg);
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

        clientSocket.pause();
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
            clientSocket.resume();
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
