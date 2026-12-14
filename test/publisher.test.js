'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    publishUrlFile,
    publishOnce,
    createGitRunner,
    relativePathForGit,
} = require('../src/publisher');
const {
    git,
    tempDir,
    setupGitRemote,
    remoteFile,
    makeSilentLogger,
} = require('./helpers');

function gitConfig(workDir, overrides = {}) {
    return {
        cwd: workDir,
        remote: 'origin',
        branch: 'main',
        message: 'test: update public url',
        maxAttempts: 2,
        retryDelayMs: 0,
        timeoutMs: 20000,
        required: true,
        ...overrides,
    };
}

test('publishUrlFile：add → commit → push 到远端，重复地址不会产生空提交', async () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    const remoteDir = setupGitRemote(workDir);
    const file = path.join(workDir, 'url.txt');
    const log = makeSilentLogger();
    const config = gitConfig(workDir);

    fs.writeFileSync(file, 'https://one.trycloudflare.com');
    const first = await publishUrlFile({ file, git: config, log });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.committed, true);
    assert.equal(first.branch, 'main');
    assert.equal(first.remote, 'origin');
    assert.ok(first.commit);
    assert.equal(remoteFile(remoteDir, 'main', 'url.txt'), 'https://one.trycloudflare.com');

    const commitCount = Number(git(workDir, ['rev-list', '--count', 'HEAD']).trim());

    const second = await publishUrlFile({ file, git: config, log });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.committed, false);
    assert.equal(Number(git(workDir, ['rev-list', '--count', 'HEAD']).trim()), commitCount);

    fs.writeFileSync(file, 'https://two.trycloudflare.com');
    const third = await publishUrlFile({ file, git: config, log });
    assert.equal(third.ok, true, third.error);
    assert.equal(third.committed, true);
    assert.equal(remoteFile(remoteDir, 'main', 'url.txt'), 'https://two.trycloudflare.com');
    assert.equal(Number(git(workDir, ['rev-list', '--count', 'HEAD']).trim()), commitCount + 1);

    await log.close();
});

test('只提交 url 文件：不会把其他已经 staged 的改动带进提交', async () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    setupGitRemote(workDir);
    const file = path.join(workDir, 'url.txt');
    fs.writeFileSync(file, 'https://only-url.trycloudflare.com');

    fs.writeFileSync(path.join(workDir, 'other.txt'), 'do not commit me\n');
    git(workDir, ['add', 'other.txt']);

    const result = await publishUrlFile({ file, git: gitConfig(workDir), log: null });
    assert.equal(result.ok, true, result.error);

    const committedFiles = git(workDir, ['show', '--pretty=format:', '--name-only', 'HEAD'])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    assert.deepEqual(committedFiles, ['url.txt']);

    // other.txt 仍然留在暂存区，等待用户自己处理
    assert.equal(git(workDir, ['diff', '--cached', '--name-only']).trim(), 'other.txt');
});

test('push 失败会按 maxAttempts 重试，成功后返回尝试次数', async () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    const remoteDir = setupGitRemote(workDir);
    const file = path.join(workDir, 'url.txt');
    fs.writeFileSync(file, 'https://retry-success.trycloudflare.com');

    const baseRunner = createGitRunner({ cwd: workDir, timeoutMs: 20000 });
    let pushCalls = 0;
    const flakyRunner = async (args, options) => {
        if (args[0] === 'push') {
            pushCalls += 1;
            if (pushCalls <= 2) {
                return { code: 128, stdout: '', stderr: 'fatal: simulated network down', timedOut: false, signal: null };
            }
        }
        return baseRunner(args, options);
    };

    const sleeps = [];
    const result = await publishUrlFile({
        file,
        git: gitConfig(workDir, { maxAttempts: 4, retryDelayMs: 123 }),
        runGit: flakyRunner,
        sleep: async (ms) => {
            sleeps.push(ms);
        },
        log: null,
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.attempts, 3);
    assert.equal(pushCalls, 3);
    assert.deepEqual(sleeps, [123, 123]);
    assert.equal(remoteFile(remoteDir, 'main', 'url.txt'), 'https://retry-success.trycloudflare.com');
});

test('重试耗尽后返回失败原因', async () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    setupGitRemote(workDir);
    const file = path.join(workDir, 'url.txt');
    fs.writeFileSync(file, 'https://never-pushed.trycloudflare.com');

    const baseRunner = createGitRunner({ cwd: workDir, timeoutMs: 20000 });
    const alwaysFailPush = async (args, options) => {
        if (args[0] === 'push') {
            return { code: 128, stdout: '', stderr: 'fatal: remote rejected', timedOut: false, signal: null };
        }
        return baseRunner(args, options);
    };

    const sleeps = [];
    const result = await publishUrlFile({
        file,
        git: gitConfig(workDir, { maxAttempts: 3, retryDelayMs: 7 }),
        runGit: alwaysFailPush,
        sleep: async (ms) => {
            sleeps.push(ms);
        },
        log: null,
    });

    assert.equal(result.ok, false);
    assert.equal(result.attempts, 3);
    assert.match(result.error, /remote rejected/);
    assert.deepEqual(sleeps, [7, 7]);
});

test('没有配置 remote 时给出可操作的报错', async () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    setupGitRemote(workDir);
    git(workDir, ['remote', 'remove', 'origin']);
    const file = path.join(workDir, 'url.txt');
    fs.writeFileSync(file, 'https://no-remote.trycloudflare.com');

    const result = await publishUrlFile({
        file,
        git: gitConfig(workDir, { maxAttempts: 2, retryDelayMs: 1 }),
        sleep: async () => {},
        log: null,
    });
    assert.equal(result.ok, false);
    assert.equal(result.attempts, 2);
    assert.match(result.error, /未找到 git remote "origin"/);
});

test('relativePathForGit 拒绝 git 工作目录之外的文件', () => {
    const workDir = tempDir('tunnel-deploy-publish-');
    assert.equal(relativePathForGit(path.join(workDir, 'url.txt'), workDir), 'url.txt');
    assert.throws(() => relativePathForGit('/definitely/outside/url.txt', workDir), /不在 git 工作目录/);
});

test('publishOnce 在不是 git 仓库的目录里返回明确错误', async () => {
    const dir = tempDir('tunnel-deploy-publish-');
    const file = path.join(dir, 'url.txt');
    fs.writeFileSync(file, 'https://x.trycloudflare.com');
    const result = await publishOnce({
        file,
        git: gitConfig(dir),
        runGit: createGitRunner({ cwd: dir, timeoutMs: 10000 }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /不是 git 仓库/);
});
