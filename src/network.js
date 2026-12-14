'use strict';

const net = require('node:net');

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryConnect(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(ok);
        };
        socket.setTimeout(timeoutMs, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

/**
 * 尝试连接目标端口。host 为 localhost 时同时尝试 IPv4 与 IPv6，
 * 避免服务器只监听 ::1 或只监听 127.0.0.1 时误判未就绪。
 */
async function canConnect(host, port, timeoutMs = 800) {
    const hosts = host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
    for (const candidate of hosts) {
        // eslint-disable-next-line no-await-in-loop
        if (await tryConnect(candidate, port, timeoutMs)) return true;
    }
    return false;
}

/**
 * 轮询等待端口可连接。
 * @returns {Promise<'ready'|'timeout'|'stopped'>}
 */
async function waitForPort(port, options = {}) {
    const {
        host = '127.0.0.1',
        timeoutMs = 30000,
        intervalMs = 250,
        isStopped = () => false,
    } = options;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (isStopped()) return 'stopped';
        const remaining = Math.max(100, Math.min(1000, deadline - Date.now()));
        // eslint-disable-next-line no-await-in-loop
        if (await canConnect(host, port, remaining)) return 'ready';
        if (isStopped()) return 'stopped';
        // eslint-disable-next-line no-await-in-loop
        await delay(Math.max(0, Math.min(intervalMs, deadline - Date.now())));
    }
    return isStopped() ? 'stopped' : 'timeout';
}

module.exports = { delay, tryConnect, canConnect, waitForPort };
