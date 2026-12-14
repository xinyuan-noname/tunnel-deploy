'use strict';

/**
 * 最小示例：一个 HTTP 服务 + 一个 worker + Redis + cloudflared quick tunnel。
 * 使用不常见的端口，避免和已经在运行的项目冲突。
 *
 * @type {import('tunnel-deploy').DeployConfig}
 */
module.exports = {
    name: 'tunnel-deploy-demo',

    server: {
        command: 'node server.js',
        env: { PORT: '3100', REDIS_PORT: '6392' },
    },

    worker: {
        command: 'node worker.js',
        env: { REDIS_PORT: '6392' },
    },

    redis: {
        port: 6392,
    },

    tunnel: {
        target: 'http://localhost:3100',
        metricsPort: 49998,
        health: {
            enabled: true,
            path: '/health',
            okStatuses: [200],
            // 沿用原 server 项目的节奏：30s 检查一次、连续 10 次失败才换隧道。
            // 新 quick tunnel 的 DNS 可能需要几十秒才生效，别把首次等待/失败阈值设得太小。
            intervalMs: 30000,
            initialDelayMs: 30000,
            maxFailures: 10,
        },
    },

    urlFile: 'url.txt',

    // 示例不推 GitHub。复制到自己的项目后，先准备好 remote/凭据，再把 enabled 改成 true。
    git: {
        enabled: false,
        remote: 'origin',
        branch: 'main',
        message: 'chore: update demo public url',
    },

    restart: {
        windowMs: 60000,
        delayMs: 5000,
        max: { redis: 3, server: 3, worker: 3, cloudflared: 3 },
    },

    log: { file: 'logs/deploy.log' },
};
