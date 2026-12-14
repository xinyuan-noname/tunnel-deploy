'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

const CONFIG_FILENAMES = [
    'tunnel-deploy.config.js',
    'tunnel-deploy.config.cjs',
    'tunnel-deploy.config.json',
    'deploy.config.js',
    'deploy.config.cjs',
    'deploy.config.json',
];

const DEFAULT_RESTARTS = { redis: 5, server: 3, worker: 5, cloudflared: 5 };

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectObject(value, label) {
    if (!isObject(value)) throw new ConfigError(`${label} 必须是一个对象`);
    return value;
}

function toNumber(value, label) {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number)) throw new ConfigError(`${label} 必须是数字，当前为 ${JSON.stringify(value)}`);
    return number;
}

function positiveInt(value, label, { min = 1 } = {}) {
    const number = toNumber(value, label);
    if (!Number.isInteger(number) || number < min) {
        throw new ConfigError(`${label} 必须是 >= ${min} 的整数，当前为 ${JSON.stringify(value)}`);
    }
    return number;
}

function portNumber(value, label) {
    const number = positiveInt(value, label);
    if (number > 65535) throw new ConfigError(`${label} 必须在 1-65535 之间`);
    return number;
}

function nonNegativeNumber(value, label) {
    const number = toNumber(value, label);
    if (number < 0) throw new ConfigError(`${label} 不能小于 0`);
    return number;
}

function normalizeArgs(args, label) {
    if (args === null) return null; // 显式使用 shell 模式
    if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) {
        throw new ConfigError(`${label}.args 必须是字符串数组（或 null 表示 shell 模式）`);
    }
    return args.slice();
}

function normalizeEnv(env, label) {
    if (env === undefined || env === null) return {};
    expectObject(env, label);
    const result = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || value === null) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new ConfigError(`${label}.${key} 不是合法的环境变量名`);
        }
        result[key] = String(value);
    }
    return result;
}

/**
 * 统一进程描述：
 * - command 是完整命令行且不提供 args 时，用 shell 执行（方便写 "node src/app.js"）
 * - 提供了 args 时，command 是可执行文件名，直接 exec（不经过 shell）
 * - args === null 也表示走 shell
 */
function normalizeService(value, label, options = {}) {
    const { rootDir, defaultCommand, defaultArgs } = options;
    let input = value;
    if (typeof input === 'string') input = { command: input };
    expectObject(input, label);

    const command = input.command ?? defaultCommand;
    if (typeof command !== 'string' || command.trim() === '') {
        throw new ConfigError(`${label}.command 必须是非空字符串（或直接把 ${label} 写成命令字符串）`);
    }

    let args;
    if (Object.prototype.hasOwnProperty.call(input, 'args')) {
        args = normalizeArgs(input.args, label);
    } else if (defaultArgs !== undefined) {
        args = normalizeArgs(defaultArgs, label);
    } else {
        args = null; // 走 shell，把 command 当成完整命令行
    }

    if (input.cwd !== undefined && typeof input.cwd !== 'string') {
        throw new ConfigError(`${label}.cwd 必须是字符串`);
    }
    const cwd = path.resolve(rootDir, input.cwd || '.');

    return {
        command: command.trim(),
        args,
        cwd,
        env: normalizeEnv(input.env, `${label}.env`),
    };
}

function localTarget(target) {
    let url;
    try {
        url = new URL(target);
    } catch {
        throw new ConfigError(`tunnel.target 不是合法 URL：${JSON.stringify(target)}（示例：http://localhost:3000）`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new ConfigError('tunnel.target 必须是 http:// 或 https:// 地址');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    if (!isLocal) return null;
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    return { host: hostname, port };
}

function normalizeHealth(value) {
    if (value === false) return { enabled: false };
    const cfg = value === undefined || value === null ? {} : expectObject(value, 'tunnel.health');
    const intervalMs = positiveInt(cfg.intervalMs ?? 30000, 'tunnel.health.intervalMs');

    let okStatuses = null;
    if (cfg.okStatuses !== undefined && cfg.okStatuses !== null) {
        if (!Array.isArray(cfg.okStatuses) || cfg.okStatuses.some((s) => !Number.isInteger(s) || s < 100 || s > 599)) {
            throw new ConfigError('tunnel.health.okStatuses 必须是 HTTP 状态码数组（例如 [200, 429]），留空表示任何 <500 的响应都算成功');
        }
        okStatuses = cfg.okStatuses.slice();
    }

    return {
        enabled: cfg.enabled !== false,
        path: typeof cfg.path === 'string' && cfg.path ? cfg.path : '/',
        intervalMs,
        initialDelayMs: nonNegativeNumber(cfg.initialDelayMs ?? intervalMs, 'tunnel.health.initialDelayMs'),
        timeoutMs: positiveInt(cfg.timeoutMs ?? 5000, 'tunnel.health.timeoutMs'),
        maxFailures: positiveInt(cfg.maxFailures ?? 10, 'tunnel.health.maxFailures'),
        okStatuses,
    };
}

function normalizeRedis(value, { env, rootDir }) {
    if (value === undefined || value === null || value === false) return null;
    const cfg = value === true ? {} : expectObject(value, 'redis');
    if (cfg.enabled === false) return null;

    const port = portNumber(env.PORT_REDIS || cfg.port || 6391, 'redis.port');
    const dataDir = path.resolve(rootDir, cfg.dir || '.tunnel-deploy/redis');

    const args = cfg.args !== undefined
        ? normalizeArgs(cfg.args, 'redis')
        : [
            '--port', String(port),
            '--bind', '127.0.0.1',
            '--protected-mode', 'yes',
            '--appendonly', 'yes',
            '--dir', dataDir,
            '--loglevel', 'notice',
            '--maxmemory', '256mb',
            '--maxmemory-policy', 'allkeys-lru',
        ];

    const service = normalizeService(
        { ...cfg, args, command: cfg.command || 'redis-server' },
        'redis',
        { rootDir },
    );

    return {
        ...service,
        port,
        dataDir,
        waitForReady: cfg.waitForReady !== false,
    };
}

function normalizeTunnel(value, { env, rootDir }) {
    if (value === false) return null;
    const cfg = value === undefined || value === true ? {} : expectObject(value, 'tunnel');
    if (cfg.enabled === false) return null;

    const target = cfg.target !== undefined
        ? String(cfg.target)
        : `http://localhost:${portNumber(env.PORT || 3000, 'PORT')}`;

    const targetInfo = localTarget(target);
    const metricsPort = portNumber(
        env.PORT_CLOUDFLARED_METRICS || cfg.metricsPort || 49999,
        'tunnel.metricsPort',
    );
    const protocol = cfg.protocol === undefined ? 'http2' : String(cfg.protocol);

    const args = cfg.args !== undefined
        ? normalizeArgs(cfg.args, 'tunnel')
        : [
            'tunnel',
            '--url', target,
            '--metrics', `127.0.0.1:${metricsPort}`,
            '--protocol', protocol,
        ];

    const service = normalizeService(
        { ...cfg, args, command: cfg.command || 'cloudflared' },
        'tunnel',
        { rootDir },
    );

    return {
        ...service,
        target,
        metricsPort,
        protocol,
        localTarget: targetInfo,
        health: normalizeHealth(cfg.health),
    };
}

function normalizeGit(value, { env, rootDir }) {
    if (value === undefined || value === null || value === false) return null;
    const cfg = value === true ? {} : expectObject(value, 'git');
    if (cfg.enabled === false) return null;

    const branch = env.GIT_BRANCH || env.GIT_BRACH || cfg.branch || null;

    return {
        cwd: path.resolve(rootDir, cfg.cwd || '.'),
        remote: String(cfg.remote || 'origin'),
        branch: branch ? String(branch) : null,
        message: String(cfg.message || 'chore: update public url'),
        maxAttempts: positiveInt(cfg.maxAttempts ?? 5, 'git.maxAttempts'),
        retryDelayMs: nonNegativeNumber(cfg.retryDelayMs ?? 3000, 'git.retryDelayMs'),
        timeoutMs: positiveInt(cfg.timeoutMs ?? 60000, 'git.timeoutMs'),
        required: cfg.required !== false,
    };
}

function normalizeRestart(value) {
    const cfg = value === undefined || value === null ? {} : expectObject(value, 'restart');
    const max = { ...DEFAULT_RESTARTS };
    if (cfg.max !== undefined) {
        if (typeof cfg.max === 'number') {
            for (const key of Object.keys(max)) max[key] = positiveInt(cfg.max, 'restart.max', { min: 0 });
        } else {
            const perService = expectObject(cfg.max, 'restart.max');
            for (const key of Object.keys(max)) {
                if (perService[key] !== undefined) {
                    max[key] = positiveInt(perService[key], `restart.max.${key}`, { min: 0 });
                }
            }
        }
    }
    return {
        windowMs: positiveInt(cfg.windowMs ?? 60000, 'restart.windowMs'),
        delayMs: nonNegativeNumber(cfg.delayMs ?? 5000, 'restart.delayMs'),
        max,
    };
}

function normalizeLog(value, { rootDir, env }) {
    if (value === false) return { file: null, console: false, level: 'info' };
    const cfg = value === undefined || value === null ? {} : expectObject(value, 'log');
    let file = cfg.file === undefined ? 'logs/deploy.log' : cfg.file;
    if (file === false || file === null || file === '') file = null;
    else file = path.resolve(rootDir, String(file));

    const level = String(cfg.level || env.TUNNEL_DEPLOY_LOG_LEVEL || 'info');
    if (!['debug', 'info', 'warn', 'error'].includes(level)) {
        throw new ConfigError('log.level 只能是 debug / info / warn / error');
    }
    return { file, console: cfg.console !== false, level };
}

function readPackageName(rootDir) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
        if (typeof pkg.name === 'string' && pkg.name) return pkg.name;
    } catch {
        // 没有 package.json 或格式错误时退回目录名
    }
    return null;
}

/**
 * 把用户配置补全默认值、转成绝对路径，并做基础校验。
 */
function resolveConfig(raw, options = {}) {
    const { baseDir = process.cwd(), env = process.env } = options;
    if (!isObject(raw)) throw new ConfigError('配置必须导出对象（module.exports = {...} 或 export default {...}）');

    const rootDir = path.resolve(baseDir, raw.cwd || '.');
    const serverRaw = raw.server;
    if (serverRaw === undefined || serverRaw === null || serverRaw === false) {
        throw new ConfigError('缺少 server 配置：至少需要 server（可写成 "node server.js"，或 { command: "node", args: ["server.js"] }）');
    }

    const server = normalizeService(serverRaw, 'server', { rootDir });
    const serverCfg = typeof serverRaw === 'string' ? {} : serverRaw;

    const worker = raw.worker === undefined || raw.worker === null || raw.worker === false
        ? null
        : normalizeService(raw.worker, 'worker', { rootDir });

    const redis = normalizeRedis(raw.redis, { env, rootDir });
    const tunnel = normalizeTunnel(raw.tunnel, { env, rootDir });
    const git = normalizeGit(raw.git, { env, rootDir });

    // 服务就绪探测端口：优先显式配置，否则从 tunnel.target 推导本机端口
    let readyPort = serverCfg.readyPort === undefined ? null : portNumber(serverCfg.readyPort, 'server.readyPort');
    let readyHost = typeof serverCfg.readyHost === 'string' ? serverCfg.readyHost : null;
    if (readyPort === null && tunnel && tunnel.localTarget) {
        readyPort = tunnel.localTarget.port;
        readyHost = readyHost || tunnel.localTarget.host;
    }
    if (readyPort !== null && !readyHost) readyHost = '127.0.0.1';
    server.readyHost = readyHost || '127.0.0.1';
    server.readyPort = readyPort;
    server.waitForReady = serverCfg.waitForReady !== false && readyPort !== null;

    const urlFile = path.resolve(rootDir, raw.urlFile || 'url.txt');
    const name = typeof raw.name === 'string' && raw.name
        ? raw.name
        : readPackageName(rootDir) || path.basename(rootDir);

    return {
        name,
        rootDir,
        server,
        worker,
        redis,
        tunnel,
        git,
        urlFile,
        restart: normalizeRestart(raw.restart),
        readyTimeoutMs: positiveInt(raw.readyTimeoutMs ?? 30000, 'readyTimeoutMs'),
        shutdownTimeoutMs: positiveInt(raw.shutdownTimeoutMs ?? 5000, 'shutdownTimeoutMs'),
        env: normalizeEnv(raw.env, 'env'),
        log: normalizeLog(raw.log, { rootDir, env }),
        configFile: options.configFile || null,
    };
}

function findConfigFile(options = {}) {
    const { cwd = process.cwd(), configFile, env = process.env } = options;
    const given = configFile || env.TUNNEL_DEPLOY_CONFIG || env.TD_CONFIG;
    if (given) {
        const absolute = path.resolve(cwd, given);
        if (!fs.existsSync(absolute)) throw new ConfigError(`配置文件不存在：${absolute}`);
        return absolute;
    }
    for (const filename of CONFIG_FILENAMES) {
        const candidate = path.join(cwd, filename);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
}

/**
 * 读取配置文件。支持 .js / .cjs（CommonJS 或 ESM 的 export default）与 .json。
 * 返回已经补全默认值的配置。
 */
async function loadConfig(options = {}) {
    const { cwd = process.cwd(), configFile, env = process.env } = options;
    const file = findConfigFile({ cwd, configFile, env });
    if (!file) {
        throw new ConfigError(
            '未找到配置文件。请在项目根目录创建 tunnel-deploy.config.js，或运行 `tunnel-deploy init` 生成模板' +
            '（也支持 deploy.config.js / tunnel-deploy.config.json）。',
        );
    }

    let raw;
    if (path.extname(file).toLowerCase() === '.json') {
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        } catch (error) {
            throw new ConfigError(`读取配置文件失败：${error.message}`);
        }
        try {
            raw = JSON.parse(text);
        } catch (error) {
            throw new ConfigError(`解析 JSON 配置失败：${error.message}`);
        }
    } else {
        let mod;
        try {
            // 加上时间戳避免同一进程内编辑配置后仍读到旧模块
            mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
        } catch (error) {
            throw new ConfigError(`加载配置文件失败：${error.message}`);
        }
        raw = mod.default !== undefined ? mod.default : mod;
    }

    return resolveConfig(raw, { baseDir: path.dirname(file), env, configFile: file });
}

module.exports = {
    ConfigError,
    CONFIG_FILENAMES,
    findConfigFile,
    loadConfig,
    resolveConfig,
    localTarget,
};
