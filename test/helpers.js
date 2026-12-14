'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { createLogger } = require('../src/logger');

const GIT_ENV = {
    GIT_AUTHOR_NAME: 'tunnel-deploy test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'tunnel-deploy test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_TERMINAL_PROMPT: '0',
};

function git(cwd, args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

function tempDir(prefix = 'tunnel-deploy-test-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 在 workDir 里初始化一个提交过 README 的 git 仓库，并在旁边建一个裸远端。
 * 返回远端目录。
 */
function setupGitRemote(workDir) {
    const remoteDir = path.join(path.dirname(workDir), `${path.basename(workDir)}-remote.git`);
    execFileSync('git', ['init', '--bare', remoteDir], { encoding: 'utf8', stdio: 'ignore' });

    git(workDir, ['init']);
    git(workDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(workDir, ['config', 'user.name', 'tunnel-deploy test']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'commit.gpgsign', 'false']);

    fs.writeFileSync(path.join(workDir, 'README.md'), '# fixture\n');
    git(workDir, ['add', 'README.md']);
    git(workDir, ['commit', '-m', 'initial commit']);
    git(workDir, ['remote', 'add', 'origin', remoteDir]);
    git(workDir, ['push', '-u', 'origin', 'HEAD:refs/heads/main']);
    return remoteDir;
}

function remoteFile(remoteDir, branch, file) {
    return git(path.dirname(remoteDir), ['--git-dir', remoteDir, 'show', `refs/heads/${branch}:${file}`]);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, options = {}) {
    const { timeoutMs = 8000, intervalMs = 50 } = options;
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            // eslint-disable-next-line no-await-in-loop
            const value = await predicate();
            if (value) return value;
        } catch (error) {
            lastError = error;
        }
        // eslint-disable-next-line no-await-in-loop
        await delay(intervalMs);
    }
    throw new Error(`waitFor 超时（${timeoutMs}ms）${lastError ? `：${lastError.message}` : ''}`);
}

function isProcessAlive(pid) {
    if (!pid || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

function readPid(file) {
    return Number(fs.readFileSync(file, 'utf8').trim());
}

function makeSilentLogger() {
    return createLogger({ file: null, console: false });
}

function writeExecutable(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    fs.chmodSync(file, 0o755);
    return file;
}

module.exports = {
    git,
    tempDir,
    setupGitRemote,
    remoteFile,
    freePort,
    delay,
    waitFor,
    isProcessAlive,
    readPid,
    makeSilentLogger,
    writeExecutable,
};
