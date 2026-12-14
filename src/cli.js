'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { loadConfig, ConfigError } = require('./config');
const { createLogger, installConsoleGuards } = require('./logger');
const { DeploySupervisor } = require('./supervisor');
const { runDoctor } = require('./doctor');
const { writeConfigTemplate } = require('./template');

installConsoleGuards();

const HELP = `tunnel-deploy ${pkg.version} — 把小项目一键部署到公网

用法:
  tunnel-deploy <command> [options]

命令:
  start              启动 redis / worker / server / cloudflared，写 url.txt 并按配置推送 GitHub
  doctor             检查可执行文件、git 配置、端口占用等
  init               在当前目录生成 tunnel-deploy.config.js
  help               显示帮助

选项:
  -c, --config <path>   指定配置文件（默认在当前目录查找 tunnel-deploy.config.* / deploy.config.*）
  -f, --force           init 时覆盖已存在的配置文件
      --no-git          start / doctor 时临时禁用 Git 推送
  -h, --help            显示帮助
  -v, --version         显示版本号

配置里的服务:
  server             必填。你的服务端启动命令
  worker             可选。常驻后台进程
  redis              可选。不写就不启动；写了会启动 redis-server 并等待端口就绪
  tunnel             默认开启。cloudflared quick tunnel；tunnel: false 可关闭
  git                可选。配置后把 url.txt 提交并 push 到远端分支

环境变量:
  TUNNEL_DEPLOY_CONFIG / TD_CONFIG   配置文件路径
  PORT_REDIS                         覆盖 redis.port
  PORT_CLOUDFLARED_METRICS           覆盖 tunnel.metricsPort
  GIT_BRANCH / GIT_BRACH             覆盖 git.branch（后者兼容旧 server 项目的拼写）
  TUNNEL_DEPLOY_LOG_LEVEL            日志级别：debug / info / warn / error

示例:
  npx tunnel-deploy init
  npx tunnel-deploy doctor
  npx tunnel-deploy start
`;

function parseArgv(argv) {
    const tokens = argv.slice(2);
    const options = {
        command: null,
        config: null,
        force: false,
        noGit: false,
        help: false,
        version: false,
    };

    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === '--help' || token === '-h') options.help = true;
        else if (token === '--version' || token === '-v') options.version = true;
        else if (token === '--force' || token === '-f') options.force = true;
        else if (token === '--no-git') options.noGit = true;
        else if (token === '--config' || token === '-c') {
            const value = tokens[index + 1];
            if (!value) throw new ConfigError(`${token} 后面需要配置文件路径`);
            options.config = value;
            index += 1;
        } else if (token.startsWith('--config=')) {
            const value = token.slice('--config='.length);
            if (!value) throw new ConfigError('--config= 后面需要配置文件路径');
            options.config = value;
        } else if (token.startsWith('-')) {
            throw new ConfigError(`未知选项：${token}`);
        } else if (!options.command) {
            options.command = token;
        } else {
            throw new ConfigError(`多余的参数：${token}`);
        }
    }
    return options;
}

async function runInit(options) {
    const cwd = process.cwd();
    const target = options.config
        ? path.resolve(cwd, options.config)
        : path.join(cwd, 'tunnel-deploy.config.js');

    let file;
    try {
        file = writeConfigTemplate(target, { force: options.force });
    } catch (error) {
        process.stderr.write(`生成配置失败：${error.message}\n`);
        return 1;
    }

    process.stdout.write(`已生成配置：${file}\n\n`);
    process.stdout.write('下一步：\n');
    process.stdout.write('  1. 修改 server / worker 的启动命令、端口和 tunnel.target\n');
    process.stdout.write('  2. 运行 tunnel-deploy doctor 检查依赖与配置\n');
    process.stdout.write('  3. 运行 tunnel-deploy start 启动（Ctrl+C 停止）\n');
    process.stdout.write('  4. 想自动推送 url.txt：git remote add origin <仓库地址>，再把配置里的 git.enabled 改成 true\n');
    return 0;
}

async function runDoctorCommand(options) {
    let config;
    try {
        config = await loadConfig({ cwd: process.cwd(), configFile: options.config });
    } catch (error) {
        if (error instanceof ConfigError) {
            process.stderr.write(`配置错误：${error.message}\n`);
            return 1;
        }
        throw error;
    }
    if (options.noGit) config.git = null;
    return runDoctor(config);
}

async function runStart(options) {
    let config;
    try {
        config = await loadConfig({ cwd: process.cwd(), configFile: options.config });
    } catch (error) {
        if (error instanceof ConfigError) {
            process.stderr.write(`配置错误：${error.message}\n`);
            return 1;
        }
        throw error;
    }
    if (options.noGit) config.git = null;

    const logger = createLogger(config.log);
    logger.info(`使用配置：${config.configFile}`);
    logger.info(`项目：${config.name}`);
    logger.info(`urlFile：${config.urlFile}${config.git ? '' : '（未启用 Git 推送）'}`);
    if (config.git) {
        logger.info(
            `Git 发布：${config.git.remote}${config.git.branch ? `/${config.git.branch}` : '（当前分支）'}；` +
            `最多尝试 ${config.git.maxAttempts} 次${config.git.required ? '' : '（失败不退出）'}`,
        );
    }

    const supervisor = new DeploySupervisor(config, { logger });
    let exiting = false;

    supervisor.once('stopped', ({ code }) => {
        if (exiting) return;
        exiting = true;
        logger.close().finally(() => {
            process.exit(code);
        });
    });

    const onSignal = (signal) => {
        logger.info(`收到 ${signal}，正在停止…`);
        supervisor.stop(signal, 0).catch((error) => {
            logger.error(`停止失败：${error.stack || error.message}`);
            process.exit(1);
        });
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);

    const onUnexpected = (label) => (error) => {
        logger.error(`${label}：${(error && error.stack) || error}`);
        supervisor.stop(label, 1).catch(() => process.exit(1));
    };
    process.on('unhandledRejection', onUnexpected('UNHANDLED_REJECTION'));
    process.on('uncaughtException', onUnexpected('UNCAUGHT_EXCEPTION'));

    try {
        await supervisor.start();
    } catch (error) {
        logger.error(`启动失败：${error.stack || error.message}`);
        await supervisor.stop('START_ERROR', 1);
        return 1;
    }
    return 0;
}

async function main(argv = process.argv) {
    let options;
    try {
        options = parseArgv(argv);
    } catch (error) {
        process.stderr.write(`${error.message}\n\n${HELP}`);
        return 1;
    }

    if (options.version) {
        process.stdout.write(`${pkg.version}\n`);
        return 0;
    }

    const rawCommand = options.command;
    if (!rawCommand || rawCommand === 'help') {
        process.stdout.write(HELP);
        return rawCommand ? 0 : options.help ? 0 : 1;
    }
    if (options.help) {
        process.stdout.write(HELP);
        return 0;
    }

    const aliases = { up: 'start', run: 'start', check: 'doctor' };
    const command = aliases[rawCommand] || rawCommand;

    if (command === 'init') return runInit(options);
    if (command === 'doctor') return runDoctorCommand(options);
    if (command === 'start') return runStart(options);

    process.stderr.write(`未知命令：${rawCommand}\n\n${HELP}`);
    return 1;
}

module.exports = { main, parseArgv, HELP };
