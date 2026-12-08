const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { v4: uuidv4 } = require('uuid');

const { isLocalDevFallbackAllowed, isRunningInContainer, resolvePythonBin, runLocalProcess } = require('../src/utils/localFallback');
const { validateServerEnvironment } = require('../src/index');
const javaExecutor = require('../src/executor/javaExecutor');
const pythonExecutor = require('../src/executor/pythonExecutor');
const { createTempDir, writeFiles, cleanup } = require('../src/utils/fileSystem');

test('localFallback: requires ALLOW_UNSAFE_LOCAL_EXEC=true + NODE_ENV=development and refuses prod/test/Docker', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_LOCAL_FALLBACK;
    const prevUnsafe = process.env.ALLOW_UNSAFE_LOCAL_EXEC;
    const prevDocker = process.env.RUNNING_IN_DOCKER;
    const prevVol = process.env.SANDBOX_VOLUME;
    const prevTestAuth = process.env.ALLOW_TEST_AUTH;
    try {
        delete process.env.RUNNING_IN_DOCKER;
        delete process.env.SANDBOX_VOLUME;
        delete process.env.ALLOW_LOCAL_FALLBACK;
        process.env.ALLOW_TEST_AUTH = 'false';

        // 1. Disabled in production and test even with ALLOW_UNSAFE_LOCAL_EXEC=true
        process.env.ALLOW_UNSAFE_LOCAL_EXEC = 'true';
        process.env.NODE_ENV = 'production';
        assert.strictEqual(isLocalDevFallbackAllowed(), false);
        assert.throws(() => validateServerEnvironment(), /ALLOW_UNSAFE_LOCAL_EXEC/);

        process.env.NODE_ENV = 'test';
        assert.strictEqual(isLocalDevFallbackAllowed(), false);
        assert.throws(() => validateServerEnvironment(), /ALLOW_UNSAFE_LOCAL_EXEC/);

        // 2. Disabled in development unless ALLOW_UNSAFE_LOCAL_EXEC=true
        process.env.NODE_ENV = 'development';
        delete process.env.ALLOW_UNSAFE_LOCAL_EXEC;
        assert.strictEqual(isLocalDevFallbackAllowed(), false);

        process.env.ALLOW_UNSAFE_LOCAL_EXEC = 'false';
        assert.strictEqual(isLocalDevFallbackAllowed(), false);

        // 3. Enabled only when NODE_ENV=development AND ALLOW_UNSAFE_LOCAL_EXEC=true outside container
        process.env.ALLOW_UNSAFE_LOCAL_EXEC = 'true';
        assert.strictEqual(isLocalDevFallbackAllowed(), true);

        // 4. Refused inside Docker/Compose containers
        process.env.RUNNING_IN_DOCKER = 'true';
        assert.strictEqual(isRunningInContainer(), true);
        assert.strictEqual(isLocalDevFallbackAllowed(), false);
        assert.throws(() => validateServerEnvironment(), /inside Docker\/Compose/);

        delete process.env.RUNNING_IN_DOCKER;
        process.env.SANDBOX_VOLUME = 'collabspace-sandbox';
        assert.strictEqual(isLocalDevFallbackAllowed(), false);
        assert.throws(() => validateServerEnvironment(), /inside Docker\/Compose/);
    } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevTestAuth === undefined) delete process.env.ALLOW_TEST_AUTH;
        else process.env.ALLOW_TEST_AUTH = prevTestAuth;
        if (prevAllow === undefined) delete process.env.ALLOW_LOCAL_FALLBACK;
        else process.env.ALLOW_LOCAL_FALLBACK = prevAllow;
        if (prevUnsafe === undefined) delete process.env.ALLOW_UNSAFE_LOCAL_EXEC;
        else process.env.ALLOW_UNSAFE_LOCAL_EXEC = prevUnsafe;
        if (prevDocker === undefined) delete process.env.RUNNING_IN_DOCKER;
        else process.env.RUNNING_IN_DOCKER = prevDocker;
        if (prevVol === undefined) delete process.env.SANDBOX_VOLUME;
        else process.env.SANDBOX_VOLUME = prevVol;
    }
});

test('localFallback: runs Python stdlib, stdin, and multi-file modules in development mode', async () => {
    const pyBin = resolvePythonBin();
    const runId = uuidv4();
    const tempDir = await createTempDir(runId);

    try {
        await writeFiles(tempDir, [
            { path: 'helper.py', content: 'import math, json\ndef calc(n): return json.dumps({"sqrt": round(math.sqrt(n), 2)})' },
            { path: 'name.py', content: 'import sys\nfrom helper import calc\nval = int(sys.stdin.readline().strip())\nprint("PY_OK:" + calc(val))' },
        ]);

        const res = await runLocalProcess({
            command: pyBin,
            args: ['-u', path.join(tempDir, 'name.py')],
            cwd: tempDir,
            stdin: '16\n',
            env: { PYTHONPATH: tempDir, PYTHONDONTWRITEBYTECODE: '1' },
        });

        assert.strictEqual(res.status, 'ok');
        assert.strictEqual(res.exitCode, 0);
        assert.strictEqual(res.stdout, 'PY_OK:{"sqrt": 4.0}');
    } finally {
        await cleanup(tempDir);
    }
});

test('localFallback: compiles and runs Java stdlib (util/stream/time/math) and stdin in development mode', async () => {
    const runId = uuidv4();
    const tempDir = await createTempDir(runId);
    const outDir = path.join(tempDir, '.collabspace_out');
    fs.mkdirSync(outDir, { recursive: true });

    try {
        await writeFiles(tempDir, [
            {
                path: 'jav.java',
                content: `
import java.util.*;
import java.util.stream.*;
import java.math.BigInteger;
import java.time.LocalDate;

public class HelloWorld {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        String name = sc.hasNextLine() ? sc.nextLine() : "World";
        List<Integer> nums = List.of(1, 2, 3, 4);
        int sum = nums.stream().mapToInt(Integer::intValue).sum();
        BigInteger big = BigInteger.valueOf(2).pow(10);
        LocalDate d = LocalDate.of(2026, 12, 3);
        System.out.println("JAVA_OK:" + name + ":" + sum + ":" + big + ":" + d);
    }
}
`,
            },
        ]);

        const comp = await runLocalProcess({
            command: 'javac',
            args: ['-d', outDir, path.join(tempDir, 'HelloWorld.java')],
            cwd: tempDir,
            isCompile: true,
        });
        assert.strictEqual(comp.exitCode, 0, comp.stderr);

        const cpSep = process.platform === 'win32' ? ';' : ':';
        const run = await runLocalProcess({
            command: 'java',
            args: ['-cp', `${outDir}${cpSep}${tempDir}`, 'HelloWorld'],
            cwd: tempDir,
            stdin: 'CollabSpace\n',
        });

        assert.strictEqual(run.status, 'ok');
        assert.strictEqual(run.exitCode, 0);
        assert.strictEqual(run.stdout, 'JAVA_OK:CollabSpace:10:1024:2026-12-03');
    } finally {
        await cleanup(tempDir);
    }
});
