'use strict';

// 一个极简 Redis 客户端（RESP 协议），仅为演示“零依赖”也能用上 Redis。
// 真实项目里请直接用 ioredis / redis 等成熟客户端。
const net = require('node:net');

function encode(args) {
    const parts = [`*${args.length}\r\n`];
    for (const arg of args) {
        const text = String(arg);
        parts.push(`$${Buffer.byteLength(text)}\r\n${text}\r\n`);
    }
    return parts.join('');
}

function parseReply(buffer) {
    if (!buffer.length) return undefined;
    const headerEnd = buffer.indexOf('\r\n');
    if (headerEnd === -1) return undefined;

    const type = buffer[0];
    const header = buffer.slice(1, headerEnd);
    const rest = buffer.slice(headerEnd + 2);

    if (type === '+') return { value: header, rest };
    if (type === '-') throw new Error(`Redis 错误：${header}`);
    if (type === ':') return { value: Number(header), rest };
    if (type === '$') {
        const length = Number(header);
        if (length === -1) return { value: null, rest };
        if (Buffer.byteLength(rest, 'utf8') < length + 2) return undefined;
        const value = Buffer.from(rest, 'utf8').subarray(0, length).toString('utf8');
        return { value, rest: Buffer.from(rest, 'utf8').subarray(length + 2).toString('utf8') };
    }
    throw new Error(`不支持的 RESP 响应类型：${type}`);
}

function command(options, args) {
    const { port, host = '127.0.0.1', timeoutMs = 2000 } = options;
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        let buffer = '';
        let settled = false;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (error) reject(error);
            else resolve(value);
        };
        const timer = setTimeout(() => finish(new Error('Redis 请求超时')), timeoutMs);

        socket.setEncoding('utf8');
        socket.on('connect', () => socket.write(encode(args)));
        socket.on('data', (chunk) => {
            buffer += chunk;
            try {
                const reply = parseReply(buffer);
                if (reply !== undefined) finish(null, reply.value);
            } catch (error) {
                finish(error);
            }
        });
        socket.on('error', (error) => finish(error));
        socket.on('close', () => {
            if (!settled) finish(new Error('Redis 连接被关闭'));
        });
    });
}

module.exports = { command };
