'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createGitRunner, relativePathForGit } = require('./publisher');
const { canConnect } = require('./network');

const INSTALL_HINTS = {
    cloudflared: '安装 cloudflared：https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
    'redis-server': '安装 Redis：Ubuntu/Debian 可执行 sudo apt install redis-server',
    git: '安装 Git：https://git-scm.com/downloads',
    node: '安装 Node.js（>= 18.17）：https://nodejs.org/',
};

function isWindows() {
    return process.platform === 'win32';
}

function isExecutableFile(file) {
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) return false;
        if (!isWindows()) fs.accessSync(file, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function resolveExecutable(command, cwd, env) {
    if (!command) return null;
    const hasSeparator = command.includes('/') || command.includes('\\');
    if (hasSeparator) {
        const absolute = path.isAbsolute(command) ? command : path.resolve(cwd, command);
        return isExecutableFile(absolute) ? absolute : null;
    }

    const pathValue = env.PATH || env.Path || '';
    const extensions = isWindows()
        ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    const directories = String(pathValue).split(path.delimiter).filter(Boolean);

    for (const directory of directories) {
        for (const extension of extensions) {
            let file = path.join(directory, command);
            if (extension && !file.toLowerCase().endsWith(extension.toLowerCase())) file += extension;
            if (isExecutableFile(file)) return file;
        }
    }
    return null;
}

/**
 * 取 shell 命令行里的第一个可执行文件。跳过形如 FOO=bar 的环境变量前缀。
 * 带管道、&& 等 shell 语法的命令标记为 uncertain，doctor 只做提示不判失败。
 */
function parseShellCommand(line) {
    let rest = String(line || '').trim();
    for (;;) {
        const match = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|\S*)\s+/);
        if (!match) break;
        rest = rest.slice(match[0].length);
    }

    let token = null;
    let after = '';
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
        const end = rest.indexOf(quote, 1);
        if (end !== -1) {
            token = rest.slice(1, end);
            after = rest.slice(end + 1);
        }
    }
    if (token === null) {
        const match = rest.match(/^(\S+)([\s\S]*)$/);
        if (!match) return null;
        token = match[1];
        after = match[2];
    }
    return { token, uncertain: /[|&;<>`$()]/.test(after) };
}

function sanitizeRemote(url) {
    return String(url).replace(/\/\/[^/@\s]+@/, '//***@');
}

async function runDoctor(config, options = {}) {
    const write = options.write || ((line = '') => process.stdout.write(`${line}\n`));
    let failures = 0;
    let warnings = 0;

    const ok = (message) => write(`[ok]   ${message}`);
    const fail = (message, hint) => {
        failures += 1;
        write(`[fail] ${message}`);
        if (hint) write(`       ${hint}`);
    };
    const warn = (message) => {
        warnings += 1;
        write(`[warn] ${message}`);
    };

    write(`tunnel-deploy doctor  ${require('../package.json').version}`);
    write(`配置文件：${config.configFile || '(内存配置)'}`);
    write(`项目目录：${config.rootDir}`);
    write('');

    // Node 版本
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major > 18 || (major === 18 && minor >= 17)) ok(`Node.js v${process.versions.node}`);
    else fail(`Node.js v${process.versions.node} 过旧，需要 >= 18.17`, INSTALL_HINTS.node);

    // 各服务的可执行文件
    const sharedEnv = { ...process.env, ...config.env };
    const services = [];
    if (config.redis) services.push(['redis', config.redis, 'redis-server']);
    if (config.worker) services.push(['worker', config.worker, null]);
    services.push(['server', config.server, null]);
    if (config.tunnel) services.push(['cloudflared', config.tunnel, 'cloudflared']);

    for (const [name, spec, defaultBinary] of services) {
        const env = { ...sharedEnv, ...spec.env };
        let token;
        let uncertain = false;
        if (spec.args === null) {
            const parsed = parseShellCommand(spec.command);
            if (!parsed) {
                fail(`${name}：无法解析启动命令 ${JSON.stringify(spec.command)}`);
                continue;
            }
            token = parsed.token;
            uncertain = parsed.uncertain;
        } else {
            token = spec.command;
        }

        if (uncertain) {
            warn(`${name}：启动命令含 shell 语法，跳过可执行文件检查（${spec.command}）`);
            continue;
        }

        const resolved = resolveExecutable(token, spec.cwd, env);
        if (resolved) {
            ok(`${name} 可执行文件：${token} → ${resolved}`);
        } else {
            const hint = INSTALL_HINTS[token] || INSTALL_HINTS[defaultBinary];
            fail(`${name}：找不到可执行文件 "${token}"`, hint || `请确认它已安装并在 PATH 中，或修改 ${name} 的 command`);
        }
    }

    if (config.git) {
        write('');
        write('Git 发布前检查：');
        const git = config.git;
        const runGit = createGitRunner({ cwd: git.cwd, timeoutMs: 15000 });

        const inside = await runGit(['rev-parse', '--is-inside-work-tree']);
        if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
            fail(`git.cwd 不是 git 仓库：${git.cwd}`, '可先执行 git init，或在配置里设置 git.cwd');
        } else {
            ok(`git 仓库：${git.cwd}`);

            const remote = await runGit(['remote', 'get-url', git.remote]);
            if (remote.code !== 0) {
                fail(`未找到 git remote "${git.remote}"`, `git remote add ${git.remote} <GitHub 仓库地址>`);
            } else {
                ok(`git remote "${git.remote}"：${sanitizeRemote(remote.stdout.trim())}`);
            }

            let branch = git.branch;
            if (!branch) {
                const current = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD']);
                if (current.code !== 0 || !current.stdout.trim()) {
                    fail('当前处于 detached HEAD，且没有配置 git.branch', '切回一个分支，或在配置里设置 git.branch');
                } else {
                    branch = current.stdout.trim();
                    ok(`当前分支：${branch}`);
                }
            } else {
                ok(`推送目标分支：${branch}`);
            }

            const identityName = await runGit(['config', 'user.name']);
            const identityEmail = await runGit(['config', 'user.email']);
            if (identityName.code !== 0 || identityEmail.code !== 0 || !identityName.stdout.trim() || !identityEmail.stdout.trim()) {
                fail('未配置 git 提交身份（user.name / user.email）', 'git config --global user.name "名字" && git config --global user.email "邮箱"');
            } else {
                ok(`git 提交身份：${identityName.stdout.trim()} <${identityEmail.stdout.trim()}>`);
            }

            let relative = null;
            try {
                relative = relativePathForGit(config.urlFile, git.cwd);
            } catch (error) {
                fail(error.message);
            }

            if (relative) {
                const ignored = await runGit(['check-ignore', '-q', '--', relative]);
                if (ignored.code === 0) {
                    fail(`${relative} 被 .gitignore 忽略了，git add 会失败`, '请从 .gitignore 中移除该文件，或把 urlFile 换到未被忽略的路径');
                } else {
                    ok(`${relative} 可以被 git 跟踪`);
                }

                if (branch && relative) {
                    const tree = await runGit(['ls-tree', '-r', '--name-only', branch, '--', relative]);
                    if (tree.code === 0 && tree.stdout.trim() === '') {
                        warn(`分支 ${branch} 里还没有 ${relative}，首次推送会自动创建它`);
                    }
                }
            }

            const gitBinary = resolveExecutable('git', git.cwd, sharedEnv);
            if (!gitBinary) fail('找不到 git 可执行文件', INSTALL_HINTS.git);
        }
    } else {
        write('');
        write('[info] 未启用 Git 发布（只写 urlFile）。需要时在配置里加入 git 段。');
    }

    // 端口占用只警告，不判失败：可能正好是正在运行的旧实例
    write('');
    write('端口检查：');
    const ports = [];
    if (config.redis) ports.push(['Redis', config.redis.port]);
    if (config.server.waitForReady && config.server.readyPort) ports.push(['server', config.server.readyPort]);
    if (config.tunnel) ports.push(['cloudflared metrics', config.tunnel.metricsPort]);

    for (const [label, port] of ports) {
        // eslint-disable-next-line no-await-in-loop
        const inUse = await canConnect('127.0.0.1', port, 300);
        if (inUse) warn(`${label} 端口 ${port} 已被占用（如果旧实例正在运行，请先停止；否则请修改配置端口）`);
        else ok(`${label} 端口 ${port} 当前空闲`);
    }

    write('');
    if (failures === 0) {
        write(`检查通过${warnings ? `（${warnings} 个警告）` : ''}。现在可以运行 tunnel-deploy start`);
        return 0;
    }
    write(`检查未通过：${failures} 项失败，${warnings} 个警告。请先解决上面的 [fail] 项。`);
    return 1;
}

module.exports = { runDoctor, resolveExecutable, parseShellCommand, sanitizeRemote };
