'use strict';

const { command } = require('./redis-lite');

const redisPort = Number(process.env.REDIS_PORT || 6392);
const intervalMs = Number(process.env.WORKER_INTERVAL_MS || 5000);

let stopping = false;
let timer = null;

async function tick() {
    try {
        const ticks = await command({ port: redisPort }, ['INCR', 'demo:ticks']);
        console.log(`[demo-worker] 心跳计数 ticks=${ticks}`);
    } catch (error) {
        console.error(`[demo-worker] Redis 不可用：${error.message}`);
    }
    if (!stopping) timer = setTimeout(tick, intervalMs);
}

function shutdown() {
    stopping = true;
    if (timer) clearTimeout(timer);
    console.log('[demo-worker] 正在停止…');
    process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

console.log(`[demo-worker] 已启动（Redis 端口 ${redisPort}，每 ${intervalMs}ms 累加一次）`);
tick();
