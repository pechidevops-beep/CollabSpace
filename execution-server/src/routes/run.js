const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const {
    createTempDir,
    writeFiles,
    cleanup,
    MAX_FILES,
    MAX_SINGLE_FILE_BYTES,
    MAX_TOTAL_BYTES,
} = require('../utils/fileSystem');
const javaExecutor = require('../executor/javaExecutor');
const pythonExecutor = require('../executor/pythonExecutor');
const { rateLimiter } = require('../middleware/rateLimiter');
const { concurrencyLimiter } = require('../middleware/concurrency');
const {
    buildExecutionCacheKey,
    containsNonDeterministicApi,
    getCachedExecution,
    setCachedExecution,
} = require('../utils/cache');

// In-flight single-flight coalescing: cacheKey -> Promise<result>
const inFlightExecutions = new Map();

function runMiddleware(mw, req, res) {
    return new Promise((resolve, reject) => {
        mw(req, res, (err) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

/**
 * POST /api/run
 * Protected by: requireAuth, rateLimiter, executionCache + coalescing, concurrencyLimiter
 * Body: { language: "java"|"python", files: [{ path, content }], stdin?: string, entryFile?: string }
 * Returns: { stdout, stderr, exitCode, executionTime, status, cached }
 */
router.post('/', rateLimiter, async (req, res) => {
    const { language, files, stdin, entryFile } = req.body;

    // ── Validation ──
    if (!language || !files || !Array.isArray(files) || files.length === 0) {
        return res.status(400).json({
            error: 'Invalid request: language and files are required.',
            stdout: '',
            stderr: 'Invalid request: language and files are required.',
            exitCode: 1,
            executionTime: 0,
            status: 'compile_error',
        });
    }

    // File count limit
    if (files.length > MAX_FILES) {
        return res.status(400).json({
            error: `File limit exceeded: received ${files.length} files (maximum ${MAX_FILES}).`,
            stdout: '',
            stderr: `File count limit exceeded: ${files.length}/${MAX_FILES}`,
            exitCode: 1,
            executionTime: 0,
            status: 'compile_error',
        });
    }

    // Per-file and total size validation before touching disk
    let totalBytes = 0;
    for (const f of files) {
        if (!f || typeof f.path !== 'string') {
            return res.status(400).json({
                error: 'Invalid file entry: path is required.',
                stdout: '',
                stderr: 'Invalid file entry: path is required.',
                exitCode: 1,
                executionTime: 0,
                status: 'compile_error',
            });
        }
        const contentStr = typeof f.content === 'string' ? f.content : String(f.content || '');
        const byteLen = Buffer.byteLength(contentStr, 'utf8');
        if (byteLen > MAX_SINGLE_FILE_BYTES) {
            return res.status(400).json({
                error: `File "${f.path}" exceeds size limit of ${MAX_SINGLE_FILE_BYTES / 1024} KB.`,
                stdout: '',
                stderr: `File "${f.path}" too large (${Math.round(byteLen / 1024)} KB).`,
                exitCode: 1,
                executionTime: 0,
                status: 'compile_error',
            });
        }
        totalBytes += byteLen;
        if (totalBytes > MAX_TOTAL_BYTES) {
            return res.status(400).json({
                error: `Total files size exceeds limit of ${MAX_TOTAL_BYTES / (1024 * 1024)} MB.`,
                stdout: '',
                stderr: `Total project size too large (${Math.round(totalBytes / 1024)} KB).`,
                exitCode: 1,
                executionTime: 0,
                status: 'compile_error',
            });
        }
    }

    const lang = language.toLowerCase();
    if (!['java', 'python'].includes(lang)) {
        return res.status(400).json({
            error: `Unsupported language: "${language}". Supported: java, python.`,
            stdout: '',
            stderr: `Unsupported language: "${language}". Docker executor supports: java, python.`,
            exitCode: 1,
            executionTime: 0,
            status: 'compile_error',
        });
    }

    // ── Deterministic Execution Cache Check (bypasses Docker & concurrency queue on hit) ──
    const executionContext = String(
        req.body?.context || req.headers['x-execution-context'] || ''
    ).trim().toLowerCase();
    const isAssignmentOrGrading =
        ['assignment', 'grading', 'assessment'].includes(executionContext) ||
        Boolean(req.body?.assignmentId || req.body?.grading) ||
        /(?:assignment|grading)/i.test(String(req.originalUrl || ''));
    const noCacheRequested =
        req.body?.noCache === true ||
        String(req.body?.noCache || '').toLowerCase() === 'true' ||
        String(req.headers['cache-control'] || '').toLowerCase().includes('no-cache') ||
        String(req.headers['x-bypass-cache'] || '').toLowerCase() === 'true';
    const hasNonDeterministicCode = containsNonDeterministicApi(files);
    const bypassCache = isAssignmentOrGrading || noCacheRequested || hasNonDeterministicCode;

    const cacheKey = buildExecutionCacheKey({ language: lang, files, stdin, entryFile });
    if (!bypassCache) {
        const cachedResult = await getCachedExecution(cacheKey);
        if (cachedResult) {
            res.setHeader('X-Cache', 'HIT');
            return res.json({
                ...cachedResult,
                cached: true,
            });
        }

        // Single-flight coalescing: if an identical run is already executing, await it
        const existingPromise = inFlightExecutions.get(cacheKey);
        if (existingPromise) {
            try {
                const coalescedResult = await existingPromise;
                if (res.writableEnded) return;
                if (['ok', 'compile_error'].includes(coalescedResult?.status)) {
                    res.setHeader('X-Cache', 'HIT');
                    return res.json({
                        ...coalescedResult,
                        cached: true,
                    });
                }
            } catch {
                // Fall through to execute independently
            }
        }
    }

    // ── Concurrency Slot Acquisition (only on cache miss) ──
    await runMiddleware(concurrencyLimiter, req, res);
    if (res.writableEnded || res.headersSent) {
        return;
    }

    const runId = uuidv4();
    let tempDir = null;

    // Cancellation support: kill container if client closes connection
    const abortController = new AbortController();
    req.on('close', () => {
        if (!res.writableEnded) {
            abortController.abort();
        }
    });

    const executePromise = (async () => {
        try {
            // 1. Create isolated temp directory
            tempDir = await createTempDir(runId);

            // 2. Write all project files recreating folder structure (with Java class name canonicalization)
            await writeFiles(tempDir, files);

            // 3. Execute inside Docker
            let result;
            if (lang === 'java') {
                result = await javaExecutor.run(tempDir, {
                    stdin,
                    runId,
                    signal: abortController.signal,
                    entryFile,
                });
            } else {
                result = await pythonExecutor.run(tempDir, files, {
                    stdin,
                    runId,
                    signal: abortController.signal,
                    entryFile,
                });
            }

            if (!bypassCache) {
                await setCachedExecution(cacheKey, result);
            }

            return result;
        } finally {
            if (tempDir) {
                await cleanup(tempDir);
            }
        }
    })();

    if (!bypassCache) {
        inFlightExecutions.set(cacheKey, executePromise);
    }

    try {
        const result = await executePromise;
        if (res.writableEnded) return;

        res.setHeader('X-Cache', bypassCache ? 'BYPASS' : 'MISS');
        return res.json({
            ...result,
            cached: false,
        });
    } catch (err) {
        if (res.writableEnded) return;
        console.error(`[${runId}] Execution error:`, err.message);
        return res.status(500).json({
            error: err.message || 'Internal execution error.',
            stdout: '',
            stderr: err.message || 'Internal execution error.',
            exitCode: 1,
            executionTime: 0,
            status: 'error',
        });
    } finally {
        if (inFlightExecutions.get(cacheKey) === executePromise) {
            inFlightExecutions.delete(cacheKey);
        }
    }
});

module.exports = router;
