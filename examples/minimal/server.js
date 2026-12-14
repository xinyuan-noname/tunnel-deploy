'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { command } = require('./redis-lite');

const port = Number(process.env.PORT || 3100);
const redisPort = Number(process.env.REDIS_PORT || 6392);
const urlFile = path.join(__dirname, 'url.txt');
const startedAt = Date.now();

function readPublicUrl() {
    try {
        return fs.readFileSync(urlFile, 'utf8').trim();
    } catch {
        return '';
    }
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function page(publicUrl) {
    const linkText = publicUrl || '尚未生成（cloudflared 启动后会自动写入 url.txt）';
    const link = publicUrl
        ? `<a href="${escapeHtml(publicUrl)}" target="_blank" rel="noreferrer">${escapeHtml(linkText)}</a>`
        : escapeHtml(linkText);
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>tunnel-deploy demo</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 48px auto; padding: 0 20px; line-height: 1.7; color: #1f2937; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; margin-top: 20px; }
    a { color: #2563eb; word-break: break-all; }
  </style>
</head>
<body>
  <h1>tunnel-deploy 示例应用</h1>
  <p>这个页面由 <code>server.js</code> 提供；Redis 计数由 <code>worker.js</code> 定期累加。</p>
  <div class="card">
    <div><strong>当前公网地址</strong></div>
    <div>${link}</div>
    <p>Redis 里的 worker 心跳计数：<strong id="ticks">加载中…</strong></p>
  </div>
  <script>
    fetch('/api/ticks').then(r => r.json()).then(data => {
      document.getElementById('ticks').textContent = data.error ? ('Redis 不可用：' + data.error) : data.ticks;
    }).catch(error => {
      document.getElementById('ticks').textContent = '读取失败：' + error.message;
    });
  </script>
</body>
</html>`;
}

const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;

    if (pathname === '/health') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, uptime: Math.floor((Date.now() - startedAt) / 1000) }));
        return;
    }

    if (pathname === '/api/ticks') {
        try {
            const ticks = await command({ port: redisPort }, ['GET', 'demo:ticks']);
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ ticks: Number(ticks || 0) }));
        } catch (error) {
            response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ error: error.message }));
        }
        return;
    }

    if (pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(page(readPublicUrl()));
        return;
    }

    response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, () => {
    console.log(`[demo-server] 已启动：http://localhost:${port}（Redis 端口 ${redisPort}）`);
});

function shutdown() {
    console.log('[demo-server] 正在停止…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
