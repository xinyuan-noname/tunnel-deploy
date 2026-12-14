'use strict';

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function formatArgs(args) {
    return args
        .map((arg) => (typeof arg === 'string' ? arg : util.inspect(arg, { depth: 5, colors: false, breakLength: Infinity })))
        .join(' ');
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
                if (consoleEnabled) process.stderr.write(`[tunnel-deploy] 写日志文件失败: ${error.message}\n`);
                stream = null;
            });
        } catch (error) {
            if (consoleEnabled) process.stderr.write(`[tunnel-deploy] 打开日志文件失败: ${error.message}\n`);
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

        if (stream && !closed) stream.write(`${output}\n`);
        if (consoleEnabled) {
            if (levelName === 'error' || levelName === 'warn') process.stderr.write(`${output}\n`);
            else process.stdout.write(`${output}\n`);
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

module.exports = { createLogger, LEVELS };
