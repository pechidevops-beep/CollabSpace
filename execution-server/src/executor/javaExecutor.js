const fs = require('fs');
const path = require('path');
const { dockerRun, checkDockerAvailable, COMPILE_TIMEOUT_MS, RUN_TIMEOUT_MS } = require('../utils/docker');
const { isLocalDevFallbackAllowed, runLocalProcess } = require('../utils/localFallback');
const { stripCommentsAndStrings, getJavaCanonicalPath } = require('../utils/fileSystem');

const JAVA_IMAGE = process.env.JAVA_IMAGE || 'collabspace-java';

// Allowlist regex for fully-qualified Java class names
const JAVA_CLASS_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$/;

function extractMainClassFromFile(filePath) {
    let content;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch {
        return null;
    }

    const sanitized = stripCommentsAndStrings(content);
    if (!/\bpublic\s+static\s+void\s+main\s*\(/.test(sanitized)) return null;

    const packageMatch = sanitized.match(/^\s*package\s+([\w.]+)\s*;/m);
    const pkg = packageMatch ? packageMatch[1] : null;

    const classMatch = sanitized.match(
        /\b(?:public\s+)?(?:(?:final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|record)\s+([A-Za-z0-9_$]+)/
    );
    if (!classMatch) return null;

    const className = classMatch[1];
    const fullClassName = pkg ? `${pkg}.${className}` : className;
    return JAVA_CLASS_RE.test(fullClassName) ? fullClassName : null;
}

/**
 * Detects the main class (containing public static void main) from Java source files.
 * Prioritizes `preferredEntry` if provided and valid.
 *
 * @param {string} tempDir - Root temp directory
 * @param {string|null} [preferredEntry] - Optional relative path of active .java file
 * @returns {string|null} - Fully qualified main class name or null
 */
function detectMainClass(tempDir, preferredEntry = null) {
    const javaFiles = findJavaFiles(tempDir);

    if (preferredEntry && typeof preferredEntry === 'string' && preferredEntry.endsWith('.java')) {
        const normalizedPref = preferredEntry.replace(/\\/g, '/').replace(/^\/+/, '');
        const directPath = path.resolve(tempDir, normalizedPref);
        if (fs.existsSync(directPath)) {
            const cls = extractMainClassFromFile(directPath);
            if (cls) return cls;
        }
        // Check canonicalized path (e.g., jav.java -> HelloWorld.java)
        const matchingByBase = javaFiles.find(fp => {
            try {
                const content = fs.readFileSync(fp, 'utf8');
                const canonical = getJavaCanonicalPath(normalizedPref, content);
                return path.resolve(tempDir, canonical) === path.resolve(fp);
            } catch {
                return false;
            }
        });
        if (matchingByBase) {
            const cls = extractMainClassFromFile(matchingByBase);
            if (cls) return cls;
        }
    }

    for (const filePath of javaFiles) {
        const cls = extractMainClassFromFile(filePath);
        if (cls) return cls;
    }

    return null;
}

/**
 * Recursively find all .java files under tempDir
 */
function findJavaFiles(dir) {
    const results = [];
    try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                results.push(...findJavaFiles(fullPath));
            } else if (entry.name.endsWith('.java')) {
                results.push(fullPath);
            }
        }
    } catch { /* ignore */ }
    return results;
}

/**
 * Run a Java multi-file project inside Docker with separate compile and run steps.
 * Includes standard Java 17 SE APIs and bundled libraries under /opt/java-libs/*.
 *
 * @param {string} tempDir - Absolute path to temp directory containing project files
 * @param {Object} [options]
 * @param {string} [options.stdin]
 * @param {string} [options.runId]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.entryFile]
 * @returns {Promise<{stdout, stderr, exitCode, executionTime, status}>}
 */
async function run(tempDir, options = {}) {
    const { stdin, runId, signal, entryFile } = options;
    const mainClass = detectMainClass(tempDir, entryFile);

    if (!mainClass) {
        return {
            stdout: '',
            stderr: 'Could not find a main class.\n\nMake sure one of your .java files contains:\n  public static void main(String[] args)',
            exitCode: 1,
            executionTime: 0,
            status: 'compile_error',
        };
    }

    if (!JAVA_CLASS_RE.test(mainClass)) {
        return {
            stdout: '',
            stderr: `Invalid Java class name: "${mainClass}".`,
            exitCode: 1,
            executionTime: 0,
            status: 'compile_error',
        };
    }

    // Create a host outDir for compiled .class files (world-writable so non-root sandbox user can write on Linux)
    const outDir = path.join(tempDir, '.collabspace_out');
    fs.mkdirSync(outDir, { recursive: true, mode: 0o777 });
    try {
        fs.chmodSync(outDir, 0o777);
    } catch { /* ignore on non-POSIX filesystems */ }

    const dockerReady = process.env.NODE_ENV === 'test' ? true : await checkDockerAvailable();
    if (!dockerReady && isLocalDevFallbackAllowed()) {
        const javaFiles = findJavaFiles(tempDir);
        if (javaFiles.length === 0) {
            return {
                stdout: '',
                stderr: 'No .java files found.',
                exitCode: 1,
                executionTime: 0,
                status: 'compile_error',
            };
        }

        const compileResult = await runLocalProcess({
            command: 'javac',
            args: ['-d', outDir, ...javaFiles],
            cwd: tempDir,
            timeoutMs: COMPILE_TIMEOUT_MS,
            signal,
            isCompile: true,
        });

        if (compileResult.status === 'cancelled') return compileResult;
        if (compileResult.status === 'timeout') {
            return { ...compileResult, status: 'timeout', stderr: 'Compilation timed out.\n' + compileResult.stderr };
        }
        if (compileResult.exitCode !== 0) {
            return { ...compileResult, status: 'compile_error' };
        }

        const cpSep = process.platform === 'win32' ? ';' : ':';
        const execResult = await runLocalProcess({
            command: 'java',
            args: ['-XX:+UseSerialGC', '-Xmx384m', '-cp', `${outDir}${cpSep}${tempDir}`, mainClass],
            cwd: tempDir,
            stdin,
            timeoutMs: RUN_TIMEOUT_MS,
            signal,
            isCompile: false,
        });

        return {
            ...execResult,
            executionTime: compileResult.executionTime + execResult.executionTime,
        };
    }

    const normalizedOutDir = outDir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1');
    const sandboxVolume = process.env.SANDBOX_VOLUME;
    const sandboxTmpDir = (process.env.SANDBOX_TMP_DIR || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const useVolumeSubpath = sandboxVolume && sandboxTmpDir && normalizedOutDir.startsWith(`${sandboxTmpDir}/`);
    const outSubpath = useVolumeSubpath ? normalizedOutDir.slice(sandboxTmpDir.length + 1) : null;

    const compileOutMount = useVolumeSubpath
        ? `--mount=type=volume,source=${sandboxVolume},target=/out,volume-subpath=${outSubpath}`
        : `${normalizedOutDir}:/out:rw`;
    const execOutMount = useVolumeSubpath
        ? `--mount=type=volume,source=${sandboxVolume},target=/out,volume-subpath=${outSubpath},readonly`
        : `${normalizedOutDir}:/out:ro`;

    // ── STEP 1: Compile ────────────────────────────────────────────────────────
    const compileCmd = [
        'find /app -name "*.java" > /tmp/sources.txt',
        'javac -cp "/opt/java-libs/*" -d /out @/tmp/sources.txt',
    ].join(' && ');

    const compileResult = await dockerRun(JAVA_IMAGE, tempDir, compileCmd, {
        timeoutMs: COMPILE_TIMEOUT_MS,
        runId: `${runId || 'run'}-compile`,
        signal,
        shell: true,
        isCompile: true,
        extraMounts: [compileOutMount],
    });

    if (compileResult.status === 'cancelled') {
        return compileResult;
    }

    if (compileResult.status === 'timeout') {
        return {
            ...compileResult,
            status: 'timeout',
            stderr: 'Compilation timed out.\n' + compileResult.stderr,
        };
    }

    if (compileResult.exitCode !== 0) {
        return {
            ...compileResult,
            status: 'compile_error',
        };
    }

    // ── STEP 2: Run ────────────────────────────────────────────────────────────
    const runCmd = `java -XX:+UseSerialGC -Xmx384m -cp "/out:/app:/opt/java-libs/*" ${mainClass}`;

    const execResult = await dockerRun(JAVA_IMAGE, tempDir, runCmd, {
        stdin,
        timeoutMs: RUN_TIMEOUT_MS,
        runId: `${runId || 'run'}-exec`,
        signal,
        shell: true,
        isCompile: false,
        extraMounts: [execOutMount], // Read-only during execution
    });

    return {
        ...execResult,
        executionTime: compileResult.executionTime + execResult.executionTime,
    };
}

module.exports = { run, detectMainClass, JAVA_CLASS_RE };
