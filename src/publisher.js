'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { delay } = require('./network');

/**
 * 创建一个调用 `git -C <cwd> ...` 的执行器。
 * 返回值不会在非零退出码时 reject，而是 { code, stdout, stderr, timedOut }。
 */
function createGitRunner({ cwd, timeoutMs = 60000, env = {} }) {
    return function runGit(args, options = {}) {
        return new Promise((resolve) => {
            execFile(
                'git',
                ['-C', cwd, ...args],
                {
                    timeout: options.timeoutMs ?? timeoutMs,
                    maxBuffer: 16 * 1024 * 1024,
                    windowsHide: true,
                    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
                },
                (error, stdout, stderr) => {
                    let code = 0;
                    let timedOut = false;
                    let signal = null;
                    if (error) {
                        signal = error.signal || null;
                        timedOut = Boolean(error.killed) || signal !== null;
                        code = Number.isInteger(error.code) ? error.code : 1;
                    }
                    resolve({
                        code,
                        stdout: String(stdout || ''),
                        stderr: String(stderr || ''),
                        timedOut,
                        signal,
                    });
                },
            );
        });
    };
}

function firstLine(text, maxLength = 500) {
    const line = String(text || '').trim().split(/\r?\n/).find((item) => item.trim()) || '';
    return line.length > maxLength ? `${line.slice(0, maxLength)}…` : line;
}

function describeFailure(result) {
    const detail = firstLine(result.stderr) || firstLine(result.stdout);
    if (result.timedOut) return detail ? `执行超时：${detail}` : 'git 命令执行超时';
    return detail || `git 退出码 ${result.code}`;
}

function relativePathForGit(file, cwd) {
    const relative = path.relative(cwd, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`urlFile（${file}）不在 git 工作目录（${cwd}）内，请检查 urlFile 或 git.cwd`);
    }
    return relative.split(path.sep).join('/');
}

/**
 * 执行一轮 add → (有变化才 commit) → push。
 * 只提交 url 文件本身，不会把用户已 stage 的其它改动一起提交。
 */
async function publishOnce({ file, git, runGit }) {
    const relPath = relativePathForGit(file, git.cwd);

    const inside = await runGit(['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
        return { ok: false, error: `git.cwd 不是 git 仓库：${git.cwd}（${describeFailure(inside)}）` };
    }

    const remote = await runGit(['remote', 'get-url', git.remote]);
    if (remote.code !== 0) {
        return {
            ok: false,
            error: `未找到 git remote "${git.remote}"，请先执行 git remote add ${git.remote} <仓库地址>（${describeFailure(remote)}）`,
        };
    }

    let result = await runGit(['add', '--', relPath]);
    if (result.code !== 0) {
        return { ok: false, error: `git add ${relPath} 失败：${describeFailure(result)}` };
    }

    // --quiet 在“暂存区与 HEAD 一致”时退出码为 0，有差异时为 1
    result = await runGit(['diff', '--cached', '--quiet', '--', relPath]);
    if (result.code !== 0 && result.code !== 1) {
        return { ok: false, error: `git diff 检查失败：${describeFailure(result)}` };
    }

    let committed = false;
    if (result.code === 1) {
        result = await runGit(['commit', '-m', git.message, '--', relPath]);
        if (result.code !== 0) {
            return { ok: false, error: `git commit 失败：${describeFailure(result)}` };
        }
        committed = true;
    }

    let branch = git.branch;
    if (!branch) {
        const current = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (current.code !== 0 || !current.stdout.trim()) {
            return {
                ok: false,
                error: '无法确定当前分支（可能是 detached HEAD）。请切回分支，或在配置里设置 git.branch。',
            };
        }
        branch = current.stdout.trim();
    }

    result = await runGit(['push', '--set-upstream', git.remote, `HEAD:refs/heads/${branch}`], {
        timeoutMs: git.timeoutMs,
    });
    if (result.code !== 0) {
        return { ok: false, error: `git push ${git.remote} ${branch} 失败：${describeFailure(result)}` };
    }

    let commit = '';
    const head = await runGit(['rev-parse', '--short', 'HEAD']);
    if (head.code === 0) commit = head.stdout.trim();

    return {
        ok: true,
        committed,
        branch,
        remote: git.remote,
        file: relPath,
        commit,
    };
}

/**
 * 把 urlFile 提交并推送到 GitHub，失败时按配置重试。
 * @returns {{ok: boolean, attempts: number, error?: string, committed?: boolean, branch?: string, commit?: string}}
 */
async function publishUrlFile(options) {
    const {
        file,
        git,
        log = null,
        shouldStop = () => false,
        runGit = createGitRunner({ cwd: git.cwd, timeoutMs: git.timeoutMs }),
        sleep = delay,
    } = options;

    if (typeof file !== 'string' || !file) throw new TypeError('publishUrlFile: 缺少 file');
    if (!git || !git.cwd) throw new TypeError('publishUrlFile: 缺少 git 配置');
    if (!Number.isInteger(git.maxAttempts) || git.maxAttempts < 1) {
        throw new TypeError('publishUrlFile: git.maxAttempts 必须 >= 1');
    }

    let lastError = '未知错误';
    for (let attempt = 1; attempt <= git.maxAttempts; attempt += 1) {
        if (shouldStop()) return { ok: false, attempts: attempt - 1, error: '已停止，放弃推送' };

        // eslint-disable-next-line no-await-in-loop
        const result = await publishOnce({ file, git, runGit });
        if (result.ok) {
            if (log) {
                if (result.committed) {
                    log.info(`已提交并推送 ${result.file} → ${result.remote}/${result.branch}${result.commit ? `（${result.commit}）` : ''}`);
                } else {
                    log.info(`${result.file} 没有新变化，已确认推送到 ${result.remote}/${result.branch}`);
                }
            }
            return { ...result, attempts: attempt };
        }

        lastError = result.error;
        if (log) log.warn(`Git 推送失败（${attempt}/${git.maxAttempts}）：${result.error}`);
        if (attempt < git.maxAttempts && git.retryDelayMs > 0) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(git.retryDelayMs);
        }
    }

    if (log) log.error(`Git 推送地址失败，已尝试 ${git.maxAttempts} 次：${lastError}`);
    return { ok: false, attempts: git.maxAttempts, error: lastError };
}

module.exports = {
    createGitRunner,
    publishOnce,
    publishUrlFile,
    relativePathForGit,
};
