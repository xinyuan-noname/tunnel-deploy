'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadConfig } = require('../src/config');
const { tempDir } = require('./helpers');

const BIN = path.join(__dirname, '..', 'bin', 'tunnel-deploy.js');

function runCli(cwd, args) {
    return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

test('CLI --version 与 --help', () => {
    const dir = tempDir('tunnel-deploy-cli-');
    const version = runCli(dir, ['--version']);
    assert.equal(version.status, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);

    const help = runCli(dir, ['help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /tunnel-deploy start/);
    assert.match(help.stdout, /--config/);
});

test('CLI init 生成可用配置，并拒绝覆盖已有文件', async () => {
    const dir = tempDir('tunnel-deploy-cli-');
    const first = runCli(dir, ['init']);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /已生成配置/);

    const file = path.join(dir, 'tunnel-deploy.config.js');
    assert.equal(fs.existsSync(file), true);
    const config = await loadConfig({ cwd: dir, env: {} });
    assert.equal(config.server.command, 'node server.js');
    assert.equal(config.worker.command, 'node worker.js');
    assert.equal(config.redis.port, 6391);
    assert.equal(config.tunnel.health.enabled, true);
    assert.equal(config.git, null); // 模板默认 git.enabled = false

    const second = runCli(dir, ['init']);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /已存在/);

    const forced = runCli(dir, ['init', '--force']);
    assert.equal(forced.status, 0, forced.stderr);
});

test('CLI start 找不到配置时给出可操作错误并退出 1', () => {
    const dir = tempDir('tunnel-deploy-cli-');
    const result = runCli(dir, ['start']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未找到配置文件/);
    assert.match(result.stderr, /tunnel-deploy init/);
});

test('CLI 未知选项/命令返回非零', () => {
    const dir = tempDir('tunnel-deploy-cli-');
    const badOption = runCli(dir, ['start', '--nope']);
    assert.equal(badOption.status, 1);
    assert.match(badOption.stderr, /未知选项/);

    const badCommand = runCli(dir, ['frobnicate']);
    assert.equal(badCommand.status, 1);
    assert.match(badCommand.stderr, /未知命令/);
});
