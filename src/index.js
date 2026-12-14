'use strict';

const pkg = require('../package.json');
const { createLogger } = require('./logger');
const { DeploySupervisor, writeUrlFile } = require('./supervisor');
const { createHealthMonitor, buildHealthUrl } = require('./health');
const { extractTunnelUrl, stripAnsi, LineBuffer } = require('./tunnel');
const { publishUrlFile, publishOnce, createGitRunner } = require('./publisher');
const { waitForPort, canConnect, delay } = require('./network');
const {
    loadConfig,
    resolveConfig,
    findConfigFile,
    ConfigError,
    CONFIG_FILENAMES,
} = require('./config');

module.exports = {
    version: pkg.version,
    // 配置
    loadConfig,
    resolveConfig,
    findConfigFile,
    ConfigError,
    CONFIG_FILENAMES,
    // 进程编排
    DeploySupervisor,
    writeUrlFile,
    // 健康检查
    createHealthMonitor,
    buildHealthUrl,
    // tunnel 地址解析
    extractTunnelUrl,
    stripAnsi,
    LineBuffer,
    // git 发布
    publishUrlFile,
    publishOnce,
    createGitRunner,
    // 工具
    createLogger,
    waitForPort,
    canConnect,
    delay,
};
