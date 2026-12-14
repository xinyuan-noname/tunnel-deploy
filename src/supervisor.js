'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createLogger } = require('./logger');
const { LineBuffer, extractTunnelUrl } = require('./tunnel');
const { waitForPort } = require('./network');
const { createHealthMonitor } = require('./health');
const { publishUrlFile } = require('./publisher');

function writeUrlFile(file, url) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, url, 'utf8');
    try {
        fs.renameSync(tmp, file);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // ignore
        }
        fs.writeFileSync(file, url, 'utf8');
    }
}

function isAlive(child) {
    return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

async function waitForExit(children, timeoutMs) {
    const alive = children.filter(isAlive);
    if (alive.length === 0) return true;

    let timer = null;
    await Promise.race([
        Promise.all(alive.map((child) => new Promise((resolve) => child.once('exit', resolve)))),
        new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
        }),
    ]);
    if (timer) clearTimeout(timer);
    return children.every((child) => !isAlive(child));
}

/**
 * 进程编排器：
 *   redis → (等待端口) → worker → server → (等待端口) → cloudflared
 * cloudflared 输出公网地址后：写 urlFile → 推送 GitHub（可选）→ 定时健康检查。
 *
 * 事件：
 *   'starting'、'started'、'url' (url)、'unhealthy' (url)、'stopped' ({reason, code})
 */
class DeploySupervisor extends EventEmitter {
    constructor(config, options = {}) {
        super();
        this.config = config;
        this.spawnImpl = options.spawn || spawn;
        this.fetchImpl = options.fetch || globalThis.fetch;
        this.logger = options.logger || createLogger(config.log);
        this._ownsLogger = !options.logger;
        this._logScopes = new Map();

        this.states = new Map();
        this._buildStates();

        this.stopping = false;
        this.started = false;
        this.currentUrl = null;
        this.lastPublishedUrl = null;
        this._stopPromise = null;
        this._health = null;
        this._urlChain = Promise.resolve();
    }

    _buildStates() {
        const add = (name, spec) => {
            this.states.set(name, {
                name,
                spec,
                child: null,
                detached: false,
                generation: 0,
                restartTimes: [],
                restartTimer: null,
                lastUrl: null,
            });
        };
        if (this.config.redis) add('redis', this.config.redis);
        if (this.config.worker) add('worker', this.config.worker);
        add('server', this.config.server);
        if (this.config.tunnel) add('cloudflared', this.config.tunnel);
    }

    _logFor(name) {
        if (!this._logScopes.has(name)) this._logScopes.set(name, this.logger.scope(name));
        return this._logScopes.get(name);
    }

    get publicUrl() {
        return this.currentUrl;
    }

    _enabledNames() {
        return [...this.states.keys()];
    }

    /**
     * 启动所有服务。会等到 Redis（如启用）和 server 的端口就绪后，
     * 才启动 cloudflared，避免隧道刚建立时后端还没起来。
     */
    async start() {
        if (this.started) throw new Error('DeploySupervisor 已经启动过了');
        this.started = true;
        this.emit('starting');

        const names = this._enabledNames();
        this.logger.info(`启动 ${this.config.name}：${names.join(' → ')}`);

        try {
            if (this.config.redis) {
                fs.mkdirSync(this.config.redis.dataDir, { recursive: true });
                this._spawnService('redis');
                if (this.config.redis.waitForReady) {
                    const state = await waitForPort(this.config.redis.port, {
                        host: '127.0.0.1',
                        timeoutMs: this.config.readyTimeoutMs,
                        isStopped: () => this.stopping,
                    });
                    if (state === 'stopped') return;
                    if (state === 'timeout') {
                        this.logger.error(`等待 Redis 端口 ${this.config.redis.port} 就绪超时（${this.config.readyTimeoutMs}ms）`);
                        await this.stop('REDIS_NOT_READY', 1);
                        return;
                    }
                    this.logger.info(`Redis 已就绪：127.0.0.1:${this.config.redis.port}`);
                }
            }

            if (this.config.worker) this._spawnService('worker');
            this._spawnService('server');

            if (this.config.server.waitForReady) {
                const { readyHost, readyPort } = this.config.server;
                const state = await waitForPort(readyPort, {
                    host: readyHost,
                    timeoutMs: this.config.readyTimeoutMs,
                    isStopped: () => this.stopping,
                });
                if (state === 'stopped') return;
                if (state === 'timeout') {
                    this.logger.error(`等待 server 端口 ${readyPort} 就绪超时（${this.config.readyTimeoutMs}ms）`);
                    await this.stop('SERVER_NOT_READY', 1);
                    return;
                }
                this.logger.info(`server 已就绪：${readyHost}:${readyPort}`);
            }

            if (this.stopping) return;

            if (this.config.tunnel) {
                this._spawnService('cloudflared');
                this.logger.info('所有服务已启动，等待 cloudflared 输出公网地址…');
            } else {
                this.logger.info('所有服务已启动（未启用 cloudflared）');
            }
            this.emit('started');
        } catch (error) {
            this.logger.error(`启动失败：${error.stack || error.message}`);
            await this.stop('START_ERROR', 1);
        }
    }

    _spawnService(name) {
        const st = this.states.get(name);
        if (!st || this.stopping) return;

        const spec = st.spec;
        const useShell = spec.args === null;
        const log = this._logFor(name);

        let child;
        try {
            child = this.spawnImpl(spec.command, useShell ? [] : spec.args, {
                cwd: spec.cwd,
                env: { ...process.env, ...this.config.env, ...spec.env },
                stdio: ['ignore', 'pipe', 'pipe'],
                shell: useShell,
                detached: process.platform !== 'win32',
                windowsHide: true,
            });
        } catch (error) {
            log.error(`启动进程失败：${error.message}`);
            this._onServiceExit(name, { code: null, signal: null, error });
            return;
        }

        st.child = child;
        st.detached = process.platform !== 'win32';
        st.generation += 1;
        const generation = st.generation;

        let handled = false;
        const handleGone = (info) => {
            if (handled) return;
            handled = true;
            if (st.generation === generation) st.child = null;
            this._onServiceExit(name, info);
        };

        child.once('error', (error) => {
            log.error(`进程错误：${error.message}`);
            handleGone({ code: null, signal: null, error });
        });
        child.once('close', (code, signal) => {
            handleGone({ code, signal });
        });

        if (child.stdout) {
            this._attachOutput(name, child.stdout, (line) => {
                if (line.length > 0) log.info(line);
            });
        }
        if (child.stderr) {
            this._attachOutput(name, child.stderr, (line) => {
                if (line.length === 0) return;
                log.info(line);
                if (name === 'cloudflared') this._maybeTunnelUrl(line, st);
            });
        }
    }

    _attachOutput(name, stream, onLine) {
        const splitter = new LineBuffer(onLine);
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => splitter.push(chunk));
        stream.on('end', () => splitter.flush());
        stream.on('error', (error) => this._logFor(name).warn(`读取输出失败：${error.message}`));
    }

    _maybeTunnelUrl(line, st) {
        const url = extractTunnelUrl(line);
        if (!url) return;
        if (st.lastUrl === url) return;
        st.lastUrl = url;
        this._queueUrl(url);
    }

    _queueUrl(url) {
        this.currentUrl = url;
        this.emit('url:found', url);
        this._urlChain = this._urlChain
            .then(() => this._processUrl(url))
            .catch((error) => {
                this.logger.error(`处理公网地址失败：${error.stack || error.message}`);
                return this.stop('URL_ERROR', 1).catch(() => undefined);
            });
    }

    async _processUrl(url) {
        if (this.stopping) return;

        this.logger.info(`🌐 公网地址：${url}`);
        try {
            writeUrlFile(this.config.urlFile, url);
        } catch (error) {
            this.logger.error(`写入 ${this.config.urlFile} 失败：${error.message}`);
            await this.stop('WRITE_URL_FAILED', 1);
            return;
        }
        this.logger.info(`已写入 ${this.config.urlFile}`);
        this.emit('url', url);

        if (this.config.git) {
            const result = await publishUrlFile({
                file: this.config.urlFile,
                git: this.config.git,
                log: this.logger.scope('git'),
                shouldStop: () => this.stopping,
            });
            if (this.stopping) return;
            if (!result.ok) {
                this.logger.error('Git 推送地址失败');
                if (this.config.git.required) {
                    await this.stop('GIT_ERROR', 1);
                    return;
                }
            } else {
                this.logger.info('Git 推送地址成功');
                this.lastPublishedUrl = url;
            }
        }

        if (this.stopping) return;
        // 推送期间隧道可能已经重启并产生新地址，旧地址不要挂健康检查
        if (this.currentUrl !== url) return;
        const tunnelState = this.states.get('cloudflared');
        if (!tunnelState || !tunnelState.child) return;

        this._startHealth(url);
    }

    _startHealth(url) {
        this._stopHealth();
        const health = this.config.tunnel && this.config.tunnel.health;
        if (!health || !health.enabled) return;

        this._health = createHealthMonitor({
            ...health,
            baseUrl: url,
            fetchImpl: this.fetchImpl,
            log: this.logger.scope('health'),
            onUnhealthy: ({ failures, detail }) => {
                this.logger.error(`健康检查连续失败 ${failures} 次（${detail}），重启 cloudflared 以获取新地址`);
                this.emit('unhealthy', url);
                this._stopHealth();
                const st = this.states.get('cloudflared');
                if (st && st.child) this._killService(st, 'SIGTERM');
            },
        });
        this._health.start();
    }

    _stopHealth() {
        if (!this._health) return;
        try {
            this._health.stop();
        } finally {
            this._health = null;
        }
    }

    _onServiceExit(name, info = {}) {
        const st = this.states.get(name);
        if (!st) return;

        if (name === 'cloudflared') {
            this._stopHealth();
            st.lastUrl = null;
            this.currentUrl = null;
        }

        // 主动关闭过程中产生的退出事件不需要重启
        if (this.stopping) return;

        const log = this._logFor(name);
        const detail = info.error
            ? info.error.message
            : `code=${info.code ?? 'null'} signal=${info.signal ?? 'null'}`;
        log.warn(`进程退出（${detail}）`);

        const now = Date.now();
        const { windowMs, delayMs, max } = this.config.restart;
        st.restartTimes = st.restartTimes.filter((time) => now - time < windowMs);
        const maxRestarts = max[name] ?? 0;

        if (st.restartTimes.length >= maxRestarts) {
            log.error(`${Math.round(windowMs / 1000)}s 内已重启 ${maxRestarts} 次，停止整个服务栈`);
            void this.stop('TOO_MANY_RESTARTS', 1).catch(() => undefined);
            return;
        }

        st.restartTimes.push(now);
        log.warn(`${delayMs}ms 后重启（${windowMs / 1000}s 窗口内第 ${st.restartTimes.length}/${maxRestarts} 次重启）`);
        st.restartTimer = setTimeout(() => {
            st.restartTimer = null;
            if (!this.stopping) this._spawnService(name);
        }, delayMs);
    }

    _killService(st, signal) {
        const child = st.child;
        if (!child) return;

        try {
            if (process.platform !== 'win32' && st.detached && child.pid) {
                // detached 后子进程是新的进程组组长，负 pid 可以连同 npm/nodemon 派生的子进程一起结束
                process.kill(-child.pid, signal);
            } else {
                child.kill(signal);
            }
        } catch (error) {
            if (error.code !== 'ESRCH') {
                try {
                    child.kill(signal);
                } catch {
                    // ignore
                }
            }
        }
    }

    /**
     * 停止整个服务栈：先 SIGTERM，超时再 SIGKILL。
     * 可重复调用，返回同一个 Promise。
     */
    stop(reason = 'STOP', code = 0) {
        if (this._stopPromise) return this._stopPromise;
        this.stopping = true;
        this.logger.info(`开始关闭服务栈（${reason}）…`);

        this._stopPromise = (async () => {
            this._stopHealth();

            const children = [];
            for (const st of this.states.values()) {
                if (st.restartTimer) {
                    clearTimeout(st.restartTimer);
                    st.restartTimer = null;
                }
                if (st.child) {
                    this._killService(st, 'SIGTERM');
                    children.push(st.child);
                }
            }

            const allExited = await waitForExit(children, this.config.shutdownTimeoutMs);
            if (!allExited) {
                const stubborn = [...this.states.values()].filter((st) => isAlive(st.child));
                if (stubborn.length > 0) {
                    this.logger.warn(`等待进程退出超时，强制结束：${stubborn.map((st) => st.name).join(', ')}`);
                    for (const st of stubborn) this._killService(st, 'SIGKILL');
                    await waitForExit(stubborn.map((st) => st.child), 1000);
                }
            }

            for (const st of this.states.values()) st.child = null;
            this.logger.info(`服务栈已停止（${reason}）`);
            this.emit('stopped', { reason, code });
            if (this._ownsLogger) await this.logger.close();
            return { reason, code };
        })();

        return this._stopPromise;
    }
}

module.exports = { DeploySupervisor, writeUrlFile, waitForExit };
