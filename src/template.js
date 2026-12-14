'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_TEMPLATE = `// tunnel-deploy 配置文件（CommonJS；也支持 .cjs / .json 或 ESM 的 export default）
// 文档：https://github.com/xinyuan-noname/tunnel-deploy#配置说明

/** @type {import('tunnel-deploy').DeployConfig} */
module.exports = {
    // ---------- 你的应用（server 必填）----------
    // command 是完整命令行（经 shell 执行）；也可以写 { command: 'node', args: ['server.js'] }
    server: {
        command: 'node server.js',
        env: { PORT: '3000' }, // 改成你的服务实际监听的端口，并与下面的 tunnel.target 对齐
    },

    // 常驻 worker（可选；没有就删掉）
    worker: {
        command: 'node worker.js',
    },

    // Redis（可选；不需要就删掉这一节或写 redis: false）
    // 默认只绑定 127.0.0.1，数据放在 .tunnel-deploy/redis
    redis: {
        port: 6391,
    },

    // ---------- cloudflared quick tunnel（默认启用；不需要就写 tunnel: false）----------
    tunnel: {
        target: 'http://localhost:3000',
        // 健康检查默认开启：GET /，任何 <500 的响应都算隧道连通；连续 10 次失败会重启 cloudflared。
        // 如果你的应用有健康接口，建议收紧为：
        // health: { path: '/health', okStatuses: [200] },
        // 不需要健康检查就写：health: { enabled: false },
    },

    // 公网地址写入这个文件（相对本配置文件）
    urlFile: 'url.txt',

    // ---------- 自动把 url.txt 提交并推送到 GitHub（可选）----------
    // 启用前先准备好远端和凭据：
    //   git init && git remote add origin git@github.com:<用户>/<仓库>.git
    git: {
        enabled: false,
        remote: 'origin',
        branch: 'main', // 留空则使用当前分支
        message: 'chore: update public url',
    },

    // 日志（同时输出到终端）
    log: {
        file: 'logs/deploy.log',
    },
};
`;

function writeConfigTemplate(target, options = {}) {
    const { force = false } = options;
    const file = path.resolve(target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const flag = force ? 'w' : 'wx';
    try {
        fs.writeFileSync(file, CONFIG_TEMPLATE, { encoding: 'utf8', flag });
    } catch (error) {
        if (error.code === 'EEXIST') {
            const exists = new Error(`配置文件已存在：${file}（加 --force 可覆盖）`);
            exists.code = 'EEXIST';
            throw exists;
        }
        throw error;
    }
    return file;
}

module.exports = { CONFIG_TEMPLATE, writeConfigTemplate };
