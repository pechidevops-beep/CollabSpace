const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const {
    MAX_OUTPUT_BYTES,
    HARD_OUTPUT_LIMIT_BYTES,
    COMPILE_TIMEOUT_MS,
    RUN_TIMEOUT_MS,
} = require('./docker');

function isRunningInContainer() {
    if (process.env.RUNNING_IN_DOCKER === 'true' || process.env.RUNNING_IN_DOCKER === '1') {
        return true;
    }
    if (process.env.SANDBOX_VOLUME) {
        return true;
    }
    try {
        return fs.existsSync('/.dockerenv');
    } catch {
        return false;
    }
}

/**
 * Local host execution fallback is strictly limited to NODE_ENV === 'development'
 * with explicit opt-in ALLOW_UNSAFE_LOCAL_EXEC=true when Docker is not running
 * locally. It is NEVER enabled in production, test, or Docker/Compose containers.
 */
function isLocalDevFallbackAllowed() {
    if (isRunningInContainer()) {
        return false;
    }
    return (
        process.env.NODE_ENV === 'development' &&
        process.env.ALLOW_UNSAFE_LOCAL_EXEC === 'true' &&
        process.env.ALLOW_LOCAL_FALLBACK !== 'false'
    );
}

let cachedPythonBin = null;
function resolvePythonBin() {
    if (cachedPythonBin) return cachedPythonBin;
    for (const candidate of ['python', 'python3', 'py']) {
        try {
            const res = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 2000 });
            if (res.status === 0) {
                cachedPythonBin = candidate;
                return candidate;
            }
        } catch { /* try next */ }
    }
    return 'python3';
}

function killProcessTree(proc) {
    if (!proc || !proc.pid) return;
    if (process.platform === 'win32') {
        try {
            spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
            return;
        } catch { /* fall back */ }
    }
    try {
        proc.kill('SIGKILL');
    } catch { /* ignore */ }
}

/**
 * Executes a local development subprocess with timeout, cancellation, and output limits.
 */
function runLocalProcess({
    command,
    args,
    cwd,
    stdin,
    timeoutMs,
    signal,
    env = {},
    isCompile = false,
}) {
    const effectiveTimeout = timeoutMs || (isCompile ? COMPILE_TIMEOUT_MS : RUN_TIMEOUT_MS);

    return new Promise((resolve) => {
        const startTime = Date.now();
        let stdout = '';
        let stderr = '';
        let totalOutputBytes = 0;
        let outputTruncated = false;
        let killed = false;
        let killReason = null;
        let settled = false;

        const proc = spawn(command, args, {
            cwd,
            env: { ...process.env, ...env },
            shell: false,
            windowsHide: true,
        });

        function finish(finalStatus, exitCode) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
                stdout: stdout.trimEnd(),
                stderr: stderr.trimEnd(),
                exitCode,
                executionTime: Date.now() - startTime,
                status: finalStatus,
            });
        }

        if (signal) {
            if (signal.aborted) {
                killed = true;
                killReason = 'client_cancel';
                killProcessTree(proc);
                finish('cancelled', 130);
                return;
            }
            signal.addEventListener('abort', () => {
                if (!killed) {
                    killed = true;
                    killReason = 'client_cancel';
                    killProcessTree(proc);
                }
            }, { once: true });
        }

        if (stdin) {
            try {
                proc.stdin.write(stdin);
                proc.stdin.end();
            } catch { /* ignore */ }
        } else {
            try {
                proc.stdin.end();
            } catch { /* ignore */ }
        }

        function handleOutput(chunk, isStderr) {
            totalOutputBytes += chunk.length;
            if (totalOutputBytes > HARD_OUTPUT_LIMIT_BYTES) {
                if (!killed) {
                    killed = true;
                    killReason = 'output_limit';
                    stderr += '\n[Execution terminated: exceeded maximum output limit of 1 MB]';
                    killProcessTree(proc);
                }
                return;
            }

            const currentTotal = stdout.length + stderr.length;
            if (currentTotal + chunk.length > MAX_OUTPUT_BYTES) {
                if (!outputTruncated) {
                    outputTruncated = true;
                    const remaining = Math.max(0, MAX_OUTPUT_BYTES - currentTotal);
                    const slice = chunk.slice(0, remaining).toString('utf8');
                    if (isStderr) {
                        stderr += slice + '\n[Output truncated: exceeded 256 KB limit]';
                    } else {
                        stdout += slice + '\n[Output truncated: exceeded 256 KB limit]';
                    }
                }
            } else {
                if (isStderr) stderr += chunk.toString('utf8');
                else stdout += chunk.toString('utf8');
            }
        }

        proc.stdout.on('data', (c) => handleOutput(c, false));
        proc.stderr.on('data', (c) => handleOutput(c, true));

        const timer = setTimeout(() => {
            if (!killed) {
                killed = true;
                killReason = 'timeout';
                killProcessTree(proc);
                stderr += `\n⏱ Execution timed out after ${effectiveTimeout / 1000}s`;
            }
        }, effectiveTimeout);

        proc.on('close', (code) => {
            const rawCode = killed ? (killReason === 'timeout' ? 124 : 137) : (code ?? 1);
            let status;
            if (killed && killReason === 'timeout') status = 'timeout';
            else if (killed && killReason === 'output_limit') status = 'output_limit';
            else if (killed && killReason === 'client_cancel') status = 'cancelled';
            else if (rawCode === 0) status = 'ok';
            else if (isCompile) status = 'compile_error';
            else status = 'error';
            finish(status, rawCode);
        });

        proc.on('error', (err) => {
            if (!stderr && err?.message) {
                stderr = `Failed to run "${command}": ${err.message}`;
            }
            finish('error', 1);
        });
    });
}

module.exports = {
    isLocalDevFallbackAllowed,
    isRunningInContainer,
    resolvePythonBin,
    runLocalProcess,
};
