'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveConfig } = require('../src/config');
const { DeploySupervisor } = require('../src/supervisor');
const { createLogger } = require('../src/logger');
const {
    tempDir,
    setupGitRemote,
    remoteFile,
    git,
    freePort,
    delay,
    waitFor,
    isProcessAlive,
    readPid,
    writeExecutable,
} = require('./helpers');

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`超时（${ms}ms）：${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createTestLogger(dir) {
    return createLogger({
        file: dir ? path.join(dir, 'logs', 'test.log') : null,
        console: process.env.TUNNEL_DEPLOY_TEST_DEBUG === '1',
        level: 'debug',
    });
}

test('完整链路：server + worker + 假 cloudflared → url.txt → 推送到 git 远端 → 退出清理子进程', async (t) => {
    const workDir = tempDir('tunnel-deploy-supervisor-');
    const remoteDir = setupGitRemote(workDir);
    const binDir = path.join(workDir, 'bin', 'fake-bin');

    fs.writeFileSync(path.join(workDir, 'server.js'), [
        "'use strict';",
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const port = Number(process.env.PORT);',
        "fs.writeFileSync(path.join(__dirname, 'server.pid'), String(process.pid));",
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end('{\"ok\":true}');",
        '    return;',
        '  }',
        '  res.writeHead(404);',
        "  res.end('not found');",
        '});',
        "server.listen(port, '127.0.0.1', () => console.log('fake server ready ' + port));",
    ].join('\n'));
    fs.writeFileSync(path.join(workDir, 'worker.js'), [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "fs.writeFileSync(path.join(__dirname, 'worker.pid'), String(process.pid));",
        "setInterval(() => console.log('fake worker tick'), 1000);",
    ].join('\n'));

    writeExecutable(path.join(binDir, 'cloudflared'), [
        '#!/usr/bin/env node',
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const dir = path.join(__dirname, '..', '..');",
        "fs.writeFileSync(path.join(dir, 'tunnel-args.json'), JSON.stringify(process.argv.slice(2)));",
        "fs.writeFileSync(path.join(dir, 'tunnel.pid'), String(process.pid));",
        "console.error('2026-12-15T00:00:00Z INF |  https://integration-test-one.trycloudflare.com  |');",
        'setInterval(() => {}, 1000);',
    ].join('\n'));

    const serverPort = await freePort();
    const metricsPort = await freePort();
    const config = resolveConfig({
        name: 'supervisor-integration',
        server: { command: 'node server.js', env: { PORT: String(serverPort) } },
        worker: 'node worker.js',
        redis: false,
        tunnel: { target: `http://localhost:${serverPort}`, metricsPort, health: { enabled: false } },
        urlFile: 'url.txt',
        git: {
            enabled: true,
            remote: 'origin',
            branch: 'main',
            message: 'test: update public url',
            maxAttempts: 3,
            retryDelayMs: 20,
            timeoutMs: 20000,
        },
        restart: { windowMs: 60000, delayMs: 100, max: { server: 3, worker: 3, cloudflared: 3 } },
        readyTimeoutMs: 10000,
        shutdownTimeoutMs: 2000,
        env: { PATH: `${binDir}:${process.env.PATH}` },
        log: { file: null, console: false },
    }, { baseDir: workDir, env: {} });

    const logger = createTestLogger(workDir);
    const supervisor = new DeploySupervisor(config, { logger });
    t.after(async () => {
        await supervisor.stop('TEST_CLEANUP', 0).catch(() => {});
        await logger.close();
    });

    const stoppedEvents = [];
    supervisor.on('stopped', (event) => stoppedEvents.push(event));
    const urlPromise = new Promise((resolve) => supervisor.once('url', resolve));
    await supervisor.start();
    const url = await withTimeout(urlPromise, 15000, '等待 url 事件');

    assert.equal(url, 'https://integration-test-one.trycloudflare.com');
    assert.equal(supervisor.publicUrl, url);
    assert.equal(fs.readFileSync(path.join(workDir, 'url.txt'), 'utf8'), url);

    const tunnelArgs = JSON.parse(fs.readFileSync(path.join(workDir, 'tunnel-args.json'), 'utf8'));
    assert.equal(tunnelArgs[0], 'tunnel');
    assert.equal(tunnelArgs[tunnelArgs.indexOf('--url') + 1], `http://localhost:${serverPort}`);
    assert.equal(tunnelArgs[tunnelArgs.indexOf('--metrics') + 1], `127.0.0.1:${metricsPort}`);
    assert.equal(tunnelArgs[tunnelArgs.indexOf('--protocol') + 1], 'http2');

    const response = await fetch(`http://127.0.0.1:${serverPort}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });

    const serverPid = readPid(path.join(workDir, 'server.pid'));
    const workerPid = readPid(path.join(workDir, 'worker.pid'));
    const tunnelPid = readPid(path.join(workDir, 'tunnel.pid'));
    for (const pid of [serverPid, workerPid, tunnelPid]) assert.equal(isProcessAlive(pid), true, `pid ${pid} 应该存活`);

    const pushed = await waitFor(() => {
        const content = remoteFile(remoteDir, 'main', 'url.txt');
        return content === url ? content : null;
    }, { timeoutMs: 15000 });
    assert.equal(pushed, url);
    assert.equal(git(workDir, ['log', '-1', '--pretty=%s']).trim(), 'test: update public url');

    const result = await supervisor.stop('TEST_DONE', 0);
    assert.deepEqual(result, { reason: 'TEST_DONE', code: 0 });
    assert.equal(supervisor.stopping, true);
    assert.equal(stoppedEvents.length, 1);
    assert.deepEqual(stoppedEvents[0], { reason: 'TEST_DONE', code: 0 });

    await waitFor(() => [serverPid, workerPid, tunnelPid].every((pid) => !isProcessAlive(pid)), { timeoutMs: 5000 });
    await delay(300);
    assert.deepEqual([serverPid, workerPid, tunnelPid].map(isProcessAlive), [false, false, false]);
});

test('重启策略：server 连续崩溃达到 max 次后停止整个服务栈', async (t) => {
    const workDir = tempDir('tunnel-deploy-restart-');
    const crashLog = path.join(workDir, 'crashes.log');
    fs.writeFileSync(path.join(workDir, 'crash.js'), [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "fs.appendFileSync(path.join(__dirname, 'crashes.log'), String(process.pid) + '\\n');",
        'process.exit(1);',
    ].join('\n'));

    const config = resolveConfig({
        name: 'restart-test',
        server: 'node crash.js',
        redis: false,
        tunnel: false,
        restart: { windowMs: 60000, delayMs: 40, max: { server: 2 } },
        shutdownTimeoutMs: 1000,
        log: { file: null, console: false },
    }, { baseDir: workDir, env: {} });

    const logger = createTestLogger(workDir);
    const supervisor = new DeploySupervisor(config, { logger });
    t.after(async () => {
        await supervisor.stop('TEST_CLEANUP', 0).catch(() => {});
        await logger.close();
    });

    const stoppedPromise = new Promise((resolve) => supervisor.once('stopped', resolve));
    await supervisor.start();
    const event = await withTimeout(stoppedPromise, 8000, '等待崩溃循环结束');

    assert.equal(event.reason, 'TOO_MANY_RESTARTS');
    assert.equal(event.code, 1);

    const pids = fs.readFileSync(crashLog, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.equal(pids.length, 3, '初始启动 1 次 + 允许重启 2 次');
});

test('健康检查连续失败会杀掉 cloudflared，重启后写入了新的 url 并重新开始检查', async (t) => {
    const workDir = tempDir('tunnel-deploy-health-');
    const binDir = path.join(workDir, 'fake-bin');

    fs.writeFileSync(path.join(workDir, 'hold.js'), [
        "'use strict';",
        'setInterval(() => {}, 1000);',
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGINT', () => process.exit(0));",
    ].join('\n'));

    writeExecutable(path.join(binDir, 'cloudflared'), [
        '#!/usr/bin/env node',
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const dir = path.join(__dirname, '..');",
        "const countFile = path.join(dir, 'runs.txt');",
        'let runs = 0;',
        "try { runs = Number(fs.readFileSync(countFile, 'utf8')) || 0; } catch {}",
        'runs += 1;',
        "fs.writeFileSync(countFile, String(runs));",
        "const words = ['one', 'two', 'three', 'four', 'five'];",
        "const word = words[runs - 1] || String(runs);",
        "console.error('2026-12-15T00:00:00Z INF |  https://health-test-' + word + '.trycloudflare.com  |');",
        'setInterval(() => {}, 1000);',
    ].join('\n'));

    const metricsPort = await freePort();
    const config = resolveConfig({
        name: 'health-test',
        server: { command: 'node hold.js', waitForReady: false },
        redis: false,
        tunnel: {
            target: 'http://localhost:3000',
            metricsPort,
            health: {
                enabled: true,
                path: '/health',
                intervalMs: 20,
                initialDelayMs: 5,
                timeoutMs: 500,
                maxFailures: 2,
            },
        },
        restart: { windowMs: 60000, delayMs: 40, max: { cloudflared: 5 } },
        shutdownTimeoutMs: 1000,
        env: { PATH: `${binDir}:${process.env.PATH}` },
        log: { file: null, console: false },
    }, { baseDir: workDir, env: {} });

    const fetchedUrls = [];
    const fakeFetch = async (url) => {
        fetchedUrls.push(url);
        return { status: url.includes('health-test-one') ? 500 : 200 };
    };

    const logger = createTestLogger(workDir);
    const supervisor = new DeploySupervisor(config, { logger, fetch: fakeFetch });
    t.after(async () => {
        await supervisor.stop('TEST_CLEANUP', 0).catch(() => {});
        await logger.close();
    });

    const urls = [];
    const unhealthy = [];
    supervisor.on('url', (url) => urls.push(url));
    supervisor.on('unhealthy', (url) => unhealthy.push(url));

    await supervisor.start();
    await waitFor(() => urls.length >= 2, { timeoutMs: 10000 });

    assert.equal(urls[0], 'https://health-test-one.trycloudflare.com');
    assert.equal(urls[1], 'https://health-test-two.trycloudflare.com');
    assert.deepEqual(unhealthy, [urls[0]]);
    assert.equal(fs.readFileSync(path.join(workDir, 'url.txt'), 'utf8'), urls[1]);
    await waitFor(() => fetchedUrls.some((url) => url.includes('health-test-two')), { timeoutMs: 3000 });

    const runs = Number(fs.readFileSync(path.join(workDir, 'runs.txt'), 'utf8'));
    assert.equal(runs, 2);

    await supervisor.stop('TEST_DONE', 0);
});
