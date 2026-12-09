const net = require('net');

/**
 * Lightweight zero-dependency Redis RESP2 client over TCP.
 * Designed for distributed rate limiting and response caching with fast
 * timeouts and graceful fallback when Redis is unavailable.
 */

function encodeCommand(args) {
    let out = `*${args.length}\r\n`;
    for (const arg of args) {
        const str = String(arg);
        const bytes = Buffer.byteLength(str, 'utf8');
        out += `$${bytes}\r\n${str}\r\n`;
    }
    return Buffer.from(out, 'utf8');
}

class RespParser {
    constructor() {
        this.buffer = Buffer.alloc(0);
    }

    append(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
    }

    /**
     * Attempts to parse one complete RESP2 value from buffer.
     * Returns { value, complete: true } or { complete: false }.
     */
    next() {
        const parsed = this._parseAt(0);
        if (!parsed.complete) return { complete: false };
        this.buffer = this.buffer.subarray(parsed.offset);
        return { complete: true, value: parsed.value };
    }

    _readLine(offset) {
        const idx = this.buffer.indexOf('\r\n', offset);
        if (idx === -1) return null;
        return {
            line: this.buffer.toString('utf8', offset, idx),
            nextOffset: idx + 2,
        };
    }

    _parseAt(offset) {
        if (offset >= this.buffer.length) return { complete: false };
        const prefix = String.fromCharCode(this.buffer[offset]);

        if (prefix === '+' || prefix === '-' || prefix === ':') {
            const lineRes = this._readLine(offset + 1);
            if (!lineRes) return { complete: false };
            if (prefix === '-') {
                const err = new Error(lineRes.line);
                return { complete: true, value: err, isError: true, offset: lineRes.nextOffset };
            }
            if (prefix === ':') {
                return { complete: true, value: parseInt(lineRes.line, 10), offset: lineRes.nextOffset };
            }
            return { complete: true, value: lineRes.line, offset: lineRes.nextOffset };
        }

        if (prefix === '$') {
            const lineRes = this._readLine(offset + 1);
            if (!lineRes) return { complete: false };
            const len = parseInt(lineRes.line, 10);
            if (len === -1) {
                return { complete: true, value: null, offset: lineRes.nextOffset };
            }
            const endOffset = lineRes.nextOffset + len;
            if (this.buffer.length < endOffset + 2) return { complete: false };
            const val = this.buffer.toString('utf8', lineRes.nextOffset, endOffset);
            return { complete: true, value: val, offset: endOffset + 2 };
        }

        if (prefix === '*') {
            const lineRes = this._readLine(offset + 1);
            if (!lineRes) return { complete: false };
            const count = parseInt(lineRes.line, 10);
            if (count === -1) {
                return { complete: true, value: null, offset: lineRes.nextOffset };
            }
            const items = [];
            let cur = lineRes.nextOffset;
            for (let i = 0; i < count; i++) {
                const itemRes = this._parseAt(cur);
                if (!itemRes.complete) return { complete: false };
                items.push(itemRes.value);
                cur = itemRes.offset;
            }
            return { complete: true, value: items, offset: cur };
        }

        return { complete: false };
    }
}

function parseRedisUrl(urlString) {
    const url = new URL(urlString);
    return {
        host: url.hostname || '127.0.0.1',
        port: parseInt(url.port || '6379', 10),
        password: url.password ? decodeURIComponent(url.password) : null,
        db: url.pathname && url.pathname.length > 1 ? parseInt(url.pathname.slice(1), 10) : 0,
    };
}

class RedisClient {
    constructor(redisUrl, { timeoutMs = 1500 } = {}) {
        this.redisUrl = redisUrl;
        this.config = parseRedisUrl(redisUrl);
        this.timeoutMs = timeoutMs;
        this.socket = null;
        this.parser = new RespParser();
        this.pending = [];
        this.connectingPromise = null;
    }

    async _ensureConnected() {
        if (this.socket && !this.socket.destroyed && this.socket.writable) {
            return;
        }
        if (this.connectingPromise) {
            return this.connectingPromise;
        }

        this.connectingPromise = new Promise((resolve, reject) => {
            const socket = net.createConnection({
                host: this.config.host,
                port: this.config.port,
            });
            let settled = false;
            const parser = new RespParser();

            const connectTimer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    socket.destroy();
                    reject(new Error(`Redis connection timed out (${this.config.host}:${this.config.port})`));
                }
            }, this.timeoutMs);

            socket.on('connect', async () => {
                clearTimeout(connectTimer);
                this.socket = socket;
                this.parser = parser;
                try {
                    if (this.config.password) {
                        await this._sendRaw(['AUTH', this.config.password]);
                    }
                    if (this.config.db && this.config.db > 0) {
                        await this._sendRaw(['SELECT', this.config.db]);
                    }
                    settled = true;
                    resolve();
                } catch (err) {
                    settled = true;
                    socket.destroy();
                    reject(err);
                }
            });

            socket.on('data', (chunk) => {
                this.parser.append(chunk);
                while (this.pending.length > 0) {
                    const res = this.parser.next();
                    if (!res.complete) break;
                    const waiter = this.pending.shift();
                    clearTimeout(waiter.timer);
                    if (res.value instanceof Error) {
                        waiter.reject(res.value);
                    } else {
                        waiter.resolve(res.value);
                    }
                }
            });

            const onDrop = (err) => {
                clearTimeout(connectTimer);
                const dropErr = err || new Error('Redis connection closed');
                while (this.pending.length > 0) {
                    const waiter = this.pending.shift();
                    clearTimeout(waiter.timer);
                    waiter.reject(dropErr);
                }
                if (this.socket === socket) {
                    this.socket = null;
                }
                if (!settled) {
                    settled = true;
                    reject(dropErr);
                }
            };

            socket.on('error', onDrop);
            socket.on('close', () => onDrop());
        }).finally(() => {
            this.connectingPromise = null;
        });

        return this.connectingPromise;
    }

    _sendRaw(args) {
        return new Promise((resolve, reject) => {
            if (!this.socket || this.socket.destroyed || !this.socket.writable) {
                return reject(new Error('Redis socket is not connected'));
            }
            const timer = setTimeout(() => {
                const idx = this.pending.findIndex(p => p.resolve === resolve);
                if (idx !== -1) this.pending.splice(idx, 1);
                reject(new Error(`Redis command timed out: ${args[0]}`));
            }, this.timeoutMs);

            this.pending.push({ resolve, reject, timer });
            this.socket.write(encodeCommand(args));
        });
    }

    async command(...args) {
        await this._ensureConnected();
        return this._sendRaw(args);
    }

    async ping() {
        return this.command('PING');
    }

    async get(key) {
        return this.command('GET', key);
    }

    async set(key, value, ttlMs) {
        if (ttlMs && ttlMs > 0) {
            return this.command('SET', key, value, 'PX', Math.ceil(ttlMs));
        }
        return this.command('SET', key, value);
    }

    async del(key) {
        return this.command('DEL', key);
    }

    async eval(script, keys = [], args = []) {
        return this.command('EVAL', script, keys.length, ...keys, ...args);
    }

    close() {
        if (this.socket) {
            this.socket.destroy();
            this.socket = null;
        }
    }
}

let sharedClient = null;
let sharedClientUrl = null;

function getRedisClient() {
    const url = process.env.REDIS_URL;
    if (!url) return null;
    if (!sharedClient || sharedClientUrl !== url) {
        if (sharedClient) sharedClient.close();
        sharedClient = new RedisClient(url);
        sharedClientUrl = url;
    }
    return sharedClient;
}

function resetRedisClient() {
    if (sharedClient) {
        sharedClient.close();
        sharedClient = null;
        sharedClientUrl = null;
    }
}

module.exports = {
    RedisClient,
    RespParser,
    encodeCommand,
    parseRedisUrl,
    getRedisClient,
    resetRedisClient,
};
