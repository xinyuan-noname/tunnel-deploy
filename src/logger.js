'use strict';

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const guardedStreams = new WeakSet();
const brokenStreams = new WeakSet();

function formatArgs(args) {
    return args
        .map((arg) => (typeof arg === 'string' ? arg : util.inspect(arg, { depth: 5, colors: false, breakLength: Infinity })))
        .join(' ');
}

/**
 * stdout / stderr 是管道时，下游关闭（例如 `| head`、被后台任务管理器切断）会产生 EPIPE。
 * 给输出流装上 error 监听并记住已损坏的流，日志写入失败不应该让部署进程崩溃或死循环。
 */
function guardStream(stream) {
    if (!stream || typeof stream.on !== 'function' || guardedStreams.has(stream)) return;
    guardedStreams.add(stream);
    stream.on('error', () => {
        brokenStreams.add(stream);
    });
}

function installConsoleGuards() {
    guardStream(process.stdout);
    guardStream(process.stderr);
}

function consoleWrite(stream, text) {
    if (!stream) return;
    guardStream(stream);
    if (brokenStreams.has(stream) || stream.destroyed || stream.writableEnded) return;
    try {
        stream.write(text, (error) => {
            if (error) brokenStreams.add(stream);
        });
    } catch {
        brokenStreams.add(stream);
    }
}

/**
 * 一个零依赖的小日志器：同时写控制台和文件。
 * createLogger({ file: 'logs/deploy.log', console: true, level: 'info' })
 */
function createLogger(options = {}) {
    const { file = null, console: consoleEnabled = true, level = 'info' } = options;
    const threshold = LEVELS[level] ?? LEVELS.info;
    let stream = null;
    let closed = false;

    if (file) {
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            stream = fs.createWriteStream(file, { flags: 'a' });
            stream.on('error', (error) => {
                if (consoleEnabled) consoleWrite(process.stderr, `[tunnel-deploy] 写日志文件失败: ${error.message}\n`);
                stream = null;
            });
        } catch (error) {
            if (consoleEnabled) consoleWrite(process.stderr, `[tunnel-deploy] 打开日志文件失败: ${error.message}\n`);
            stream = null;
        }
    }

    function write(levelName, scopeName, args) {
        if (closed) return;
        if (LEVELS[levelName] < threshold) return;
        const timestamp = new Date().toISOString();
        const scope = scopeName ? ` [${scopeName}]` : '';
        const prefix = `${timestamp} [${levelName.toUpperCase()}]${scope}`;
        const message = formatArgs(args);
        const output = String(message)
            .split(/\r?\n/)
            .map((line) => `${prefix} ${line}`)
            .join('\n');

        if (stream && !closed) {
            try {
                stream.write(`${output}\n`);
            } catch {
                stream = null;
            }
        }
        if (consoleEnabled) {
            if (levelName === 'error' || levelName === 'warn') consoleWrite(process.stderr, `${output}\n`);
            else consoleWrite(process.stdout, `${output}\n`);
        }
    }

    function make(scopeName) {
        return {
            level,
            debug: (...args) => write('debug', scopeName, args),
            info: (...args) => write('info', scopeName, args),
            warn: (...args) => write('warn', scopeName, args),
            error: (...args) => write('error', scopeName, args),
            scope: (childScope) => make(scopeName ? `${scopeName}:${childScope}` : childScope),
            close,
        };
    }

    async function close() {
        if (closed) return;
        closed = true;
        if (!stream) return;
        const current = stream;
        stream = null;
        await new Promise((resolve) => current.end(resolve));
    }

    return make(null);
}

module.exports = { createLogger, LEVELS, installConsoleGuards };
