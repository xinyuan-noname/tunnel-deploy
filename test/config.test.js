'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveConfig, loadConfig, findConfigFile, ConfigError } = require('../src/config');

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-deploy-config-'));
}

test('最小配置：只有 server，默认启用隧道、关闭 redis/git', () => {
    const dir = tempDir();
    const config = resolveConfig({ server: 'node app.js' }, { baseDir: dir, env: {} });

    assert.equal(config.server.command, 'node app.js');
    assert.equal(config.server.args, null);
    assert.equal(config.server.cwd, dir);
    assert.equal(config.worker, null);
    assert.equal(config.redis, null);
    assert.equal(config.git, null);

    assert.equal(config.tunnel.target, 'http://localhost:3000');
    assert.equal(config.tunnel.command, 'cloudflared');
    assert.deepEqual(config.tunnel.args, [
        'tunnel', '--url', 'http://localhost:3000', '--metrics', '127.0.0.1:49999', '--protocol', 'http2',
    ]);
    assert.equal(config.tunnel.health.enabled, true);
    assert.equal(config.tunnel.health.path, '/');
    assert.equal(config.tunnel.health.okStatuses, null);
    assert.equal(config.tunnel.health.intervalMs, 30000);
    assert.equal(config.tunnel.health.maxFailures, 10);

    assert.equal(config.server.waitForReady, true);
    assert.equal(config.server.readyHost, 'localhost');
    assert.equal(config.server.readyPort, 3000);
    assert.equal(config.urlFile, path.join(dir, 'url.txt'));
    assert.equal(config.restart.windowMs, 60000);
    assert.equal(config.restart.delayMs, 5000);
    assert.deepEqual(config.restart.max, { redis: 5, server: 3, worker: 5, cloudflared: 5 });
    assert.equal(config.log.file, path.join(dir, 'logs', 'deploy.log'));
});

test('字符串简写与 {command,args} 两种服务写法', () => {
    const dir = tempDir();
    const config = resolveConfig({
        server: { command: process.execPath, args: ['src/server.js'], cwd: 'app', env: { PORT: 4000 } },
        worker: 'node src/worker.js',
        redis: true,
        tunnel: false,
    }, { baseDir: dir, env: {} });

    assert.equal(config.server.args[0], 'src/server.js');
    assert.equal(config.server.cwd, path.join(dir, 'app'));
    assert.equal(config.server.env.PORT, '4000');
    assert.equal(config.worker.args, null);
    assert.equal(config.worker.command, 'node src/worker.js');
    assert.equal(config.redis.port, 6391);
    assert.equal(config.redis.dataDir, path.join(dir, '.tunnel-deploy', 'redis'));
    assert.equal(config.tunnel, null);
    assert.equal(config.server.waitForReady, false);
});

test('redis 默认参数沿用原 server 项目的内存/AOF 策略并只绑定本机', () => {
    const dir = tempDir();
    const config = resolveConfig({ server: 'node app.js', redis: { port: 6400 } }, { baseDir: dir, env: {} });
    const args = config.redis.args;

    assert.equal(args[args.indexOf('--port') + 1], '6400');
    assert.equal(args[args.indexOf('--bind') + 1], '127.0.0.1');
    assert.equal(args[args.indexOf('--maxmemory') + 1], '256mb');
    assert.equal(args[args.indexOf('--maxmemory-policy') + 1], 'allkeys-lru');
    assert.equal(args[args.indexOf('--appendonly') + 1], 'yes');
    assert.equal(args[args.indexOf('--dir') + 1], config.redis.dataDir);
    assert.ok(args.includes('--protected-mode'));
});

test('环境变量兼容旧 server 项目的 .env 变量名', () => {
    const dir = tempDir();
    const config = resolveConfig({
        server: 'node app.js',
        worker: 'node worker.js',
        redis: { port: 6391 },
        tunnel: { metricsPort: 49999 },
        git: { branch: 'main' },
    }, {
        baseDir: dir,
        env: {
            PORT: '4567',
            PORT_REDIS: '6380',
            PORT_CLOUDFLARED_METRICS: '49998',
            GIT_BRACH: 'prod',
        },
    });

    assert.equal(config.tunnel.target, 'http://localhost:4567');
    assert.equal(config.redis.port, 6380);
    assert.equal(config.tunnel.metricsPort, 49998);
    assert.ok(config.tunnel.args.includes('127.0.0.1:49998'));
    assert.equal(config.git.branch, 'prod');
    assert.equal(config.git.remote, 'origin');
    assert.equal(config.git.maxAttempts, 5);
    assert.equal(config.git.message, 'chore: update public url');
    assert.equal(config.git.required, true);
});

test('GIT_BRANCH 优先于配置，显式关闭的开关仍然生效', () => {
    const dir = tempDir();
    const config = resolveConfig({
        server: 'node app.js',
        redis: { enabled: false },
        worker: false,
        tunnel: { enabled: false },
        git: { enabled: false, branch: 'dev' },
    }, { baseDir: dir, env: { GIT_BRANCH: 'release' } });

    assert.equal(config.redis, null);
    assert.equal(config.worker, null);
    assert.equal(config.tunnel, null);
    assert.equal(config.git, null);
});

test('tunnel.target 是本机地址时推导 server 就绪端口，远端地址不等待', () => {
    const dir = tempDir();
    const local = resolveConfig({
        server: 'node app.js',
        tunnel: { target: 'http://127.0.0.1:4600' },
    }, { baseDir: dir, env: {} });
    assert.equal(local.server.readyHost, '127.0.0.1');
    assert.equal(local.server.readyPort, 4600);

    const remote = resolveConfig({
        server: 'node app.js',
        tunnel: { target: 'https://example.com' },
    }, { baseDir: dir, env: {} });
    assert.equal(remote.tunnel.localTarget, null);
    assert.equal(remote.server.waitForReady, false);
    assert.equal(remote.server.readyPort, null);

    const explicit = resolveConfig({
        server: { command: 'node app.js', readyPort: 4601 },
        tunnel: false,
    }, { baseDir: dir, env: {} });
    assert.equal(explicit.server.readyPort, 4601);
    assert.equal(explicit.server.waitForReady, true);
});

test('git 的 cwd 与 urlFile 相对 rootDir 解析', () => {
    const dir = tempDir();
    const config = resolveConfig({
        cwd: 'workspace',
        server: 'node app.js',
        urlFile: 'pointer/url.txt',
        git: { cwd: 'pointer', branch: 'main', required: false, maxAttempts: 2, retryDelayMs: 0 },
    }, { baseDir: dir, env: {} });

    assert.equal(config.rootDir, path.join(dir, 'workspace'));
    assert.equal(config.urlFile, path.join(dir, 'workspace', 'pointer', 'url.txt'));
    assert.equal(config.git.cwd, path.join(dir, 'workspace', 'pointer'));
    assert.equal(config.git.branch, 'main');
    assert.equal(config.git.required, false);
    assert.equal(config.git.maxAttempts, 2);
    assert.equal(config.git.retryDelayMs, 0);
});

test('健康检查配置', () => {
    const dir = tempDir();
    const config = resolveConfig({
        server: 'node app.js',
        tunnel: {
            health: {
                path: '/health',
                intervalMs: 1000,
                initialDelayMs: 10,
                timeoutMs: 200,
                maxFailures: 2,
                okStatuses: [200, 429],
            },
        },
    }, { baseDir: dir, env: {} });
    assert.deepEqual(config.tunnel.health, {
        enabled: true,
        path: '/health',
        intervalMs: 1000,
        initialDelayMs: 10,
        timeoutMs: 200,
        maxFailures: 2,
        okStatuses: [200, 429],
    });

    const disabled = resolveConfig({ server: 'node app.js', tunnel: { health: false } }, { baseDir: dir, env: {} });
    assert.deepEqual(disabled.tunnel.health, { enabled: false });
});

test('非法配置给出明确错误', () => {
    const dir = tempDir();
    assert.throws(() => resolveConfig({}, { baseDir: dir, env: {} }), /缺少 server 配置/);
    assert.throws(() => resolveConfig({ server: 'node app.js', tunnel: { target: 'not-a-url' } }, { baseDir: dir, env: {} }), /不是合法 URL/);
    assert.throws(() => resolveConfig({ server: { command: 'node', args: 'app.js' } }, { baseDir: dir, env: {} }), /args 必须是字符串数组/);
    assert.throws(() => resolveConfig({ server: 'node app.js', redis: { port: 70000 } }, { baseDir: dir, env: {} }), /1-65535/);
    assert.throws(() => resolveConfig({ server: 'node app.js', tunnel: { health: { okStatuses: [99] } } }, { baseDir: dir, env: {} }), /okStatuses/);
    assert.throws(() => resolveConfig({ server: 'node app.js', log: { level: 'verbose' } }, { baseDir: dir, env: {} }), /log.level/);
    assert.throws(() => resolveConfig({ server: 'node app.js', env: { 'A-B': 'x' } }, { baseDir: dir, env: {} }), /环境变量名/);
});

test('loadConfig 读取 CommonJS / JSON / ESM 配置并解析路径', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'tunnel-deploy.config.js'), 'module.exports = { server: "node app.js", urlFile: "pub/url.txt" };\n');
    const cjs = await loadConfig({ cwd: dir, env: {} });
    assert.equal(cjs.server.command, 'node app.js');
    assert.equal(cjs.urlFile, path.join(dir, 'pub', 'url.txt'));
    assert.ok(cjs.configFile.endsWith('tunnel-deploy.config.js'));

    const jsonDir = tempDir();
    fs.writeFileSync(path.join(jsonDir, 'deploy.config.json'), JSON.stringify({ server: { command: 'node', args: ['a.js'] } }));
    const json = await loadConfig({ cwd: jsonDir, env: {} });
    assert.deepEqual(json.server.args, ['a.js']);
    assert.ok(json.configFile.endsWith('deploy.config.json'));

    const esmDir = tempDir();
    fs.writeFileSync(path.join(esmDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(path.join(esmDir, 'tunnel-deploy.config.js'), 'export default { server: "node app.js", name: "esm-app" };\n');
    const esm = await loadConfig({ cwd: esmDir, env: {} });
    assert.equal(esm.name, 'esm-app');
    assert.equal(esm.server.command, 'node app.js');
});

test('findConfigFile 找不到时返回 null，找不到指定路径时报错', async () => {
    const dir = tempDir();
    assert.equal(findConfigFile({ cwd: dir, env: {} }), null);
    assert.throws(() => findConfigFile({ cwd: dir, configFile: 'missing.js', env: {} }), ConfigError);
    fs.writeFileSync(path.join(dir, 'deploy.config.cjs'), 'module.exports = { server: "node app.js" };');
    assert.equal(findConfigFile({ cwd: dir, env: {} }), path.join(dir, 'deploy.config.cjs'));
    // 显式 configFile / TD_CONFIG 优先于自动发现
    const other = path.join(dir, 'other.js');
    fs.writeFileSync(other, 'module.exports = { server: "node x.js" };');
    assert.equal(findConfigFile({ cwd: dir, configFile: 'other.js', env: {} }), other);
    assert.equal(findConfigFile({ cwd: dir, env: { TD_CONFIG: 'other.js' } }), other);
    await assert.rejects(() => loadConfig({ cwd: tempDir(), env: {} }), /未找到配置文件/);
});
