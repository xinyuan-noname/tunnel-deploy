'use strict';

// 去掉 cloudflared / 终端可能输出的 ANSI 颜色控制序列
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

// cloudflared quick tunnel 输出的地址形如：
//   https://incredible-protected-excited-publisher.trycloudflare.com
// trycloudflare.com 下也可能出现 api. 之类的子域，这里不把它们当作隧道地址。
const QUICK_TUNNEL_RE = /https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com\b/i;
const IGNORED_SUBDOMAINS = new Set(['api', 'www', 'developers', 'cloudflare']);

function stripAnsi(input) {
    return String(input).replace(ANSI_RE, '');
}

/**
 * 从任意一行输出中提取 quick tunnel 的 https 地址。
 * 一行里多次出现时返回第一个有效地址；找不到返回 null。
 */
function extractTunnelUrl(text) {
    const line = stripAnsi(text);
    const match = line.match(QUICK_TUNNEL_RE);
    if (!match) return null;

    let parsed;
    try {
        parsed = new URL(match[0]);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:') return null;

    const firstLabel = parsed.hostname.split('.')[0].toLowerCase();
    if (IGNORED_SUBDOMAINS.has(firstLabel)) return null;

    return parsed.origin;
}

/**
 * 按行切分流式输出。URL 可能在任意字节位置被拆成多个 chunk，
 * 所以必须先把行拼完整再做正则匹配。
 */
class LineBuffer {
    constructor(onLine, options = {}) {
        this.onLine = onLine;
        this.maxLength = options.maxLength || 1024 * 1024;
        this.buffer = '';
    }

    push(chunk) {
        this.buffer += chunk;
        let index;
        while ((index = this.buffer.indexOf('\n')) !== -1) {
            let line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            this.onLine(line);
        }
        if (this.buffer.length > this.maxLength) {
            // 没有换行的超长输出：丢掉最旧的部分，避免内存无限增长
            this.onLine(this.buffer);
            this.buffer = '';
        }
    }

    flush() {
        if (!this.buffer) return;
        let line = this.buffer;
        this.buffer = '';
        if (line.endsWith('\r')) line = line.slice(0, -1);
        this.onLine(line);
    }
}

module.exports = { extractTunnelUrl, stripAnsi, LineBuffer, QUICK_TUNNEL_RE };
