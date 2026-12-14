'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHealthMonitor, buildHealthUrl } = require('../src/health');

test('buildHealthUrl 正确处理斜杠', () => {
    assert.equal(buildHealthUrl('https://demo.trycloudflare.com', '/health'), 'https://demo.trycloudflare.com/health');
    assert.equal(buildHealthUrl('https://demo.trycloudflare.com/', 'health'), 'https://demo.trycloudflare.com/health');
    assert.equal(buildHealthUrl('https://demo.trycloudflare.com', '/'), 'https://demo.trycloudflare.com/');
    assert.equal(buildHealthUrl('https://demo.trycloudflare.com', ''), 'https://demo.trycloudflare.com/');
});

test('默认判定：任何 <500 的 HTTP 响应都算隧道连通', async () => {
    const statuses = [200, 404, 302, 429, 500];
    let index = 0;
    const calls = [];
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        path: '/health',
        maxFailures: 10,
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            return { status: statuses[index++] };
        },
    });

    const first = await monitor.checkOnce();
    assert.equal(first.ok, true);
    assert.equal(first.detail, 'HTTP 200');
    assert.equal(calls[0].url, 'https://demo.trycloudflare.com/health');
    assert.equal(calls[0].options.redirect, 'manual');

    assert.equal((await monitor.checkOnce()).ok, true); // 404
    assert.equal((await monitor.checkOnce()).ok, true); // 302
    assert.equal((await monitor.checkOnce()).ok, true); // 429
    assert.equal((await monitor.checkOnce()).ok, false); // 500
    assert.equal(monitor.failures, 1);
});

test('okStatuses 配置后严格匹配状态码', async () => {
    const statuses = [404, 429, 200];
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        path: '/test',
        maxFailures: 10,
        okStatuses: [200, 429],
        fetchImpl: async () => ({ status: statuses.shift() }),
    });
    assert.equal((await monitor.checkOnce()).ok, false);
    assert.equal((await monitor.checkOnce()).ok, true);
    assert.equal(monitor.failures, 0);
    assert.equal((await monitor.checkOnce()).ok, true);
});

test('连续失败达到 maxFailures 后触发 onUnhealthy 一次并停止', async () => {
    let calls = 0;
    let unhealthy = 0;
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        path: '/health',
        maxFailures: 2,
        fetchImpl: async () => {
            calls += 1;
            return { status: 503 };
        },
        onUnhealthy: () => {
            unhealthy += 1;
        },
    });

    const first = await monitor.checkOnce();
    assert.deepEqual(first, { ok: false, detail: 'HTTP 503', failures: 1 });
    assert.equal(unhealthy, 0);
    assert.equal(monitor.stopped, false);

    const second = await monitor.checkOnce();
    assert.deepEqual(second, { ok: false, detail: 'HTTP 503', failures: 2 });
    assert.equal(unhealthy, 1);
    assert.equal(monitor.stopped, true);
    assert.equal(calls, 2);

    const third = await monitor.checkOnce();
    assert.equal(third.skipped, true);
    assert.equal(calls, 2);
    assert.equal(unhealthy, 1);
});

test('成功一次后失败计数清零', async () => {
    const statuses = [502, 502, 200, 502, 502];
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        maxFailures: 3,
        fetchImpl: async () => ({ status: statuses.shift() }),
    });
    await monitor.checkOnce();
    assert.equal(monitor.failures, 1);
    await monitor.checkOnce();
    assert.equal(monitor.failures, 2);
    await monitor.checkOnce(); // 200 → 计数清零
    assert.equal(monitor.failures, 0);
    await monitor.checkOnce(); // 502
    assert.equal(monitor.failures, 1);
    await monitor.checkOnce(); // 502，但还没到 maxFailures=3
    assert.equal(monitor.failures, 2);
    assert.equal(monitor.stopped, false);
});

test('fetch 抛异常/超时也计为失败', async () => {
    const errors = [
        Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
        Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }),
    ];
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        maxFailures: 2,
        fetchImpl: async () => {
            throw errors.shift();
        },
    });
    const a = await monitor.checkOnce();
    assert.equal(a.ok, false);
    assert.match(a.detail, /超时/);
    const b = await monitor.checkOnce();
    assert.equal(b.ok, false);
    assert.equal(b.detail, 'ECONNRESET');
    assert.equal(monitor.failures, 2);
});

test('定时器：到点检查并在连续失败后回调', async () => {
    let unhealthy;
    const monitor = createHealthMonitor({
        baseUrl: 'https://demo.trycloudflare.com',
        path: '/health',
        intervalMs: 20,
        initialDelayMs: 5,
        maxFailures: 3,
        fetchImpl: async () => ({ status: 502 }),
        onUnhealthy: () => {
            if (unhealthy) unhealthy();
        },
    });

    await new Promise((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error('健康检查定时器没有触发 onUnhealthy')), 2000);
        unhealthy = () => {
            clearTimeout(guard);
            resolve();
        };
        monitor.start();
    });
    assert.equal(monitor.stopped, true);
    assert.equal(monitor.failures, 3);
});
