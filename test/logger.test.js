'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

test('stdout 管道被下游关闭（EPIPE）时，日志器不会崩溃或死循环', async () => {
    const loggerPath = path.join(__dirname, '..', 'src', 'logger.js');
    const script = [
        `const { createLogger, installConsoleGuards } = require(${JSON.stringify(loggerPath)});`,
        'installConsoleGuards();',
        'const log = createLogger({ console: true });',
        "setInterval(() => log.info('tick'), 10);",
    ].join('\n');

    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
        stderr += chunk;
    });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('子进程没有输出')), 5000);
        child.stdout.once('data', () => {
            clearTimeout(timer);
            resolve();
        });
    });

    // 模拟 `| head` 或后台任务被中断：父进程关掉读端
    child.stdout.destroy();
    await new Promise((resolve) => setTimeout(resolve, 250));

    assert.equal(child.exitCode, null, `EPIPE 之后进程不应崩溃退出：${stderr}`);
    child.kill('SIGTERM');

    const result = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error('子进程没有在 SIGTERM 后退出')), 5000)),
    ]);
    assert.equal(stderr.includes('EPIPE'), false, stderr);
    assert.ok(result.code === null || result.code === 0, `exit code=${result.code}`);
});
