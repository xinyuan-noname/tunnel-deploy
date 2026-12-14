#!/usr/bin/env node
'use strict';

const { main } = require('../src/cli');

main(process.argv).then(
    (code) => {
        if (typeof code === 'number') process.exitCode = code;
    },
    (error) => {
        process.stderr.write(`tunnel-deploy 执行失败：${(error && error.stack) || error}\n`);
        process.exitCode = 1;
    },
);
