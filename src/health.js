'use strict';

function buildHealthUrl(baseUrl, healthPath = '/') {
    const base = String(baseUrl).replace(/\/+$/, '');
    const pathname = String(healthPath || '/');
    return `${base}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
}

/**
 * 定期通过公网地址访问健康检查接口。
 * 连续失败 maxFailures 次后调用 onUnhealthy（supervisor 会杀掉 cloudflared 换一条新隧道）。
 *
 * okStatuses 为 null 时，任何 <500 的 HTTP 响应都算“隧道连通”；
 * 配置了数组（例如 [200, 429]）则要求状态码严格匹配。
 */
function createHealthMonitor(options) {
    const {
        baseUrl,
        path = '/',
        intervalMs = 30000,
        initialDelayMs = intervalMs,
        timeoutMs = 5000,
        maxFailures = 10,
        okStatuses = null,
        fetchImpl = globalThis.fetch,
        log = null,
        onUnhealthy = () => {},
    } = options || {};

    if (typeof fetchImpl !== 'function') {
        throw new TypeError('当前 Node.js 没有可用的 fetch（需要 Node.js >= 18.17）');
    }
    if (!baseUrl) throw new TypeError('createHealthMonitor: 缺少 baseUrl');

    const url = buildHealthUrl(baseUrl, path);
    let timer = null;
    let stopped = false;
    let started = false;
    let checking = false;
    let failures = 0;

    function isOk(status) {
        if (Array.isArray(okStatuses)) return okStatuses.includes(status);
        return Number.isInteger(status) && status >= 100 && status < 500;
    }

    async function checkOnce() {
        if (checking || stopped) return { skipped: true };
        checking = true;

        let ok = false;
        let detail;
        try {
            const response = await fetchImpl(url, {
                method: 'GET',
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
                headers: { 'user-agent': 'tunnel-deploy/1.0' },
            });
            const status = response.status;
            ok = isOk(status);
            detail = `HTTP ${status}`;
            // 释放连接，避免 keep-alive 挂住进程
            try {
                if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
            } catch {
                // ignore
            }
        } catch (error) {
            if (error && error.name === 'TimeoutError') detail = `超时 ${timeoutMs}ms`;
            else detail = (error && error.cause && error.cause.code) || (error && error.message) || String(error);
        } finally {
            checking = false;
        }

        if (ok) {
            if (failures > 0 && log) log.info(`健康检查恢复正常（之前连续失败 ${failures} 次）`);
            failures = 0;
            return { ok: true, detail };
        }

        failures += 1;
        if (log) log.warn(`健康检查失败 ${failures}/${maxFailures}：${url} → ${detail}`);

        if (failures >= maxFailures) {
            stopped = true;
            if (timer) clearTimeout(timer);
            timer = null;
            if (log) log.error(`健康检查连续失败 ${maxFailures} 次，认为隧道已不可用`);
            try {
                onUnhealthy({ url, failures, detail });
            } catch (error) {
                if (log) log.error(`onUnhealthy 回调执行失败：${error.message}`);
            }
        }
        return { ok: false, detail, failures };
    }

    function schedule(ms) {
        if (stopped) return;
        timer = setTimeout(async () => {
            timer = null;
            if (stopped) return;
            await checkOnce();
            if (!stopped) schedule(intervalMs);
        }, ms);
    }

    return {
        url,
        start() {
            if (stopped || started) return;
            started = true;
            schedule(initialDelayMs);
        },
        stop() {
            stopped = true;
            if (timer) clearTimeout(timer);
            timer = null;
        },
        checkOnce,
        get failures() {
            return failures;
        },
        get stopped() {
            return stopped;
        },
    };
}

module.exports = { createHealthMonitor, buildHealthUrl };
