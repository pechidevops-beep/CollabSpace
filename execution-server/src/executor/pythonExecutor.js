const path = require('path');
const { dockerRun, checkDockerAvailable, COMPILE_TIMEOUT_MS, RUN_TIMEOUT_MS } = require('../utils/docker');
const { isLocalDevFallbackAllowed, resolvePythonBin, runLocalProcess } = require('../utils/localFallback');

const PYTHON_IMAGE = process.env.PYTHON_IMAGE || 'collabspace-python';

// Allowlist regex for Python filenames: alphanumeric, dashes, underscores, and forward slashes, ending with .py
const SAFE_PY_FILENAME_RE = /^[a-zA-Z0-9_\-]+(?:\/[a-zA-Z0-9_\-]+)*\.py$/;

/**
 * Validates and detects the Python entry point file.
 * Priority: preferredEntry (if valid .py in project) > main.py > app.py > run.py > index.py > first valid .py file found
 *
 * @param {Array<{path: string, content: string}>} files
 * @param {string|null} [preferredEntry]
 * @returns {string} - Relative path to the entry file (e.g., "main.py" or "src/main.py")
 */
function detectEntryPoint(files, preferredEntry = null) {
    if (!Array.isArray(files) || files.length === 0) {
        throw new Error('No files provided for execution.');
    }

    const pyFiles = files
        .filter(f => f && typeof f.path === 'string' && f.path.endsWith('.py'))
        .map(f => f.path.replace(/\\/g, '/').replace(/^\/+/, ''));

    if (pyFiles.length === 0) {
        throw new Error('No .py file found in project.');
    }

    // Validate every .py file candidate against allowlist
    for (const pyFile of pyFiles) {
        if (!SAFE_PY_FILENAME_RE.test(pyFile)) {
            throw new Error(
                `Invalid Python filename "${pyFile}". ` +
                'Filenames must contain only alphanumeric characters, dashes, underscores, and forward slashes, and end with .py.'
            );
        }
    }

    if (preferredEntry && typeof preferredEntry === 'string') {
        const normalizedPref = preferredEntry.replace(/\\/g, '/').replace(/^\/+/, '');
        if (pyFiles.includes(normalizedPref)) {
            return normalizedPref;
        }
    }

    const priority = ['main.py', 'app.py', 'run.py', 'index.py'];

    // Check priority names at repo root first
    for (const name of priority) {
        if (pyFiles.includes(name)) return name;
    }

    // Check priority names anywhere (e.g., src/main.py)
    for (const name of priority) {
        const found = pyFiles.find(f => path.basename(f) === name);
        if (found) return found;
    }

    // Fall back to the first .py file
    const chosen = pyFiles[0];
    if (!SAFE_PY_FILENAME_RE.test(chosen)) {
        throw new Error(`Invalid entry point filename: "${chosen}".`);
    }
    return chosen;
}

const PY_BOOTSTRAP = [
    'import ast, os, sys, traceback',
    'p = sys.argv[1]',
    'try:',
    '    with open(p, "rb") as f:',
    '        ast.parse(f.read(), filename=p)',
    'except SyntaxError:',
    '    traceback.print_exc()',
    '    sys.exit(126)',
    'os.execv(sys.executable, [sys.executable, "-u", p])',
].join('\n');

/**
 * Run a Python multi-file project inside a single hardened Docker container.
 * Performs fast in-process ast.parse syntax check (exit 126 -> compile_error)
 * then replaces process via os.execv with `python3 -u /app/<entryPoint>`.
 *
 * @param {string} tempDir - Absolute path to temp directory
 * @param {Array<{path: string, content: string}>} files - All project files
 * @param {Object} [options]
 * @param {string} [options.stdin]
 * @param {string} [options.runId]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.entryFile]
 * @returns {Promise<{stdout, stderr, exitCode, executionTime, status}>}
 */
async function run(tempDir, files, options = {}) {
    const { stdin, runId, signal, entryFile } = options;
    const entryPoint = detectEntryPoint(files, entryFile);
    const timeoutMs = options.timeoutMs || Math.max(RUN_TIMEOUT_MS, Math.min(COMPILE_TIMEOUT_MS, RUN_TIMEOUT_MS));

    let execResult;
    const dockerReady = process.env.NODE_ENV === 'test' ? true : await checkDockerAvailable();
    if (!dockerReady && isLocalDevFallbackAllowed()) {
        const pyBin = resolvePythonBin();
        const localEntry = path.resolve(tempDir, entryPoint);
        execResult = await runLocalProcess({
            command: pyBin,
            args: ['-u', '-c', PY_BOOTSTRAP, localEntry],
            cwd: tempDir,
            stdin,
            timeoutMs,
            signal,
            env: {
                PYTHONPATH: tempDir,
                PYTHONDONTWRITEBYTECODE: '1',
                MPLBACKEND: 'Agg',
                OPENBLAS_NUM_THREADS: '1',
                OMP_NUM_THREADS: '1',
            },
        });
    } else {
        const argv = ['python3', '-u', '-c', PY_BOOTSTRAP, `/app/${entryPoint}`];
        execResult = await dockerRun(PYTHON_IMAGE, tempDir, argv, {
            stdin,
            timeoutMs,
            runId: `${runId || 'run'}-exec`,
            signal,
            isCompile: false,
            env: {
                PYTHONPATH: '/app',
                PYTHONDONTWRITEBYTECODE: '1',
                PYTHONPYCACHEPREFIX: '/tmp/pycache',
                HOME: '/tmp',
                MPLCONFIGDIR: '/tmp/matplotlib',
                MPLBACKEND: 'Agg',
                OPENBLAS_NUM_THREADS: '1',
                OMP_NUM_THREADS: '1',
                NUMEXPR_NUM_THREADS: '1',
            },
        });
    }

    if (execResult.exitCode === 126) {
        return {
            ...execResult,
            exitCode: 1,
            status: 'compile_error',
        };
    }

    return execResult;
}

module.exports = { run, detectEntryPoint, SAFE_PY_FILENAME_RE };
