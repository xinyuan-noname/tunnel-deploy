'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractTunnelUrl, stripAnsi, LineBuffer } = require('../src/tunnel');

test('extractTunnelUrl 从 cloudflared 的快速隧道输出里提取地址', () => {
    const line = '2026-12-15T00:00:00Z INF |  https://incredible-protected-excited-publisher.trycloudflare.com                          |';
    assert.equal(
        extractTunnelUrl(line),
        'https://incredible-protected-excited-publisher.trycloudflare.com',
    );
});

test('extractTunnelUrl 能处理 ANSI 颜色、行尾等边界', () => {
    assert.equal(
        extractTunnelUrl('\u001b[32mhttps://chunk-test-one-two.trycloudflare.com\u001b[0m\r'),
        'https://chunk-test-one-two.trycloudflare.com',
    );
    assert.equal(
        extractTunnelUrl('Visit it at https://plain-name.trycloudflare.com now'),
        'https://plain-name.trycloudflare.com',
    );
    assert.equal(extractTunnelUrl('https://plain-name.trycloudflare.com'), 'https://plain-name.trycloudflare.com');
});

test('extractTunnelUrl 忽略非 quick tunnel 地址', () => {
    assert.equal(extractTunnelUrl('https://example.com'), null);
    assert.equal(extractTunnelUrl('https://api.trycloudflare.com/v4/foo'), null);
    assert.equal(extractTunnelUrl('http://foo.trycloudflare.com'), null);
    assert.equal(extractTunnelUrl(''), null);
    assert.equal(extractTunnelUrl('not a url'), null);
});

test('stripAnsi 去掉颜色控制符', () => {
    assert.equal(stripAnsi('\u001b[31mred\u001b[0m text'), 'red text');
});

test('LineBuffer 能拼接跨 chunk 被截断的 URL', () => {
    const lines = [];
    const buffer = new LineBuffer((line) => lines.push(line));
    buffer.push('hello\nINF |  https://very-long-name-');
    buffer.push('split-across-chunks.trycloudflare.com  |\nnext\r\nlast-without-newline');
    buffer.flush();

    assert.deepEqual(lines, [
        'hello',
        'INF |  https://very-long-name-split-across-chunks.trycloudflare.com  |',
        'next',
        'last-without-newline',
    ]);
    assert.equal(
        extractTunnelUrl(lines[1]),
        'https://very-long-name-split-across-chunks.trycloudflare.com',
    );
});

test('LineBuffer 支持空行与多次 flush', () => {
    const lines = [];
    const buffer = new LineBuffer((line) => lines.push(line));
    buffer.push('\n\n');
    buffer.flush();
    buffer.flush();
    assert.deepEqual(lines, ['', '']);
});
