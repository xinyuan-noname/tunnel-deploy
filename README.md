# tunnel-deploy

[![npm version](https://img.shields.io/npm/v/tunnel-deploy.svg)](https://www.npmjs.com/package/tunnel-deploy)
[![test](https://github.com/xinyuan-noname/tunnel-deploy/actions/workflows/test.yml/badge.svg)](https://github.com/xinyuan-noname/tunnel-deploy/actions/workflows/test.yml)

> 把小项目一键跑起来、暴露到公网，并把公网地址自动推送到 GitHub。

`tunnel-deploy` 是从一个真实运行的 `server` 项目里抽出来的进程编排器。它把原来分散在
`src/process/*.js` 里的机制——启动 Redis、worker、server、cloudflared quick tunnel、
解析 `trycloudflare.com` 地址、写 `url.txt`、commit 并 push 到 GitHub、健康检查失败后换隧道——
合并成了一个无第三方依赖、可通过配置复用的工具。

```text
                     ┌──────────────────────────────┐
                     │        tunnel-deploy         │
  deploy.config ───▶ │  进程监管 / 重启 / 健康检查     │
                     └──────────────┬───────────────┘
                                    │
      ┌──────────┬──────────┬───────┴────┬──────────────┐
      ▼          ▼          ▼            ▼              ▼
   redis-server  worker    server     cloudflared    url.txt ──▶ git commit/push ──▶ GitHub
  （可选）       （可选）   （必填）   （默认启用）      │
                                                       └── 健康检查：公网 URL + health path
```

## 它做了什么

1. 启动 Redis（可选），等端口可连接。
2. 启动 worker（可选）和 server，等 server 监听端口就绪。
3. 启动 `cloudflared tunnel --url ...`，从 stderr 实时解析 `https://xxxx.trycloudflare.com`。
4. 把公网地址原子写入 `url.txt`（不带换行，和原项目一致）。
5. 如果配置了 `git`：`git add url.txt` → 有变化才 `git commit` → `git push`，失败自动重试。
6. 用公网地址做健康检查；连续失败就结束 cloudflared（并在限流内自动重启），新地址会再次写入并推送。
7. 任意进程异常退出时，在时间窗口内限流重启；超过上限或收到 `SIGINT` / `SIGTERM` 时，结束整个进程组。

**它不改你的应用代码。** server / worker 可以是任何语言、任何命令；只要 server 监听
`tunnel.target` 指向的本地端口，并提供一个健康检查响应即可。

## 环境要求

| 依赖 | 何时需要 | 说明 |
| --- | --- | --- |
| Node.js >= 18.17 | 总是 | 本工具本身无第三方 npm 依赖 |
| [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) | 默认启用 tunnel 时 | 生成 quick tunnel |
| redis-server | 配置了 `redis` 时 | 不需要 Redis 就不写 `redis` 段 |
| git + GitHub 凭据 | 配置了 `git` 时 | 需要有对应仓库的写权限 |

Ubuntu / Debian 可以参考：

```bash
# cloudflared：下载官方 .deb 后安装（以官网最新说明为准）
curl -L -o cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i cloudflared.deb

# 可选
sudo apt install redis-server
```

## 安装

```bash
# 作为项目 devDependency 安装（之后可用 npx tunnel-deploy）
npm install --save-dev tunnel-deploy

# 或者全局安装
npm install -g tunnel-deploy
```

安装后会有 `tunnel-deploy` / `tdeploy` 命令。也可以直接从 GitHub 安装：

```bash
npm install --save-dev github:xinyuan-noname/tunnel-deploy
```

或者克隆源码；本工具没有任何第三方 npm 依赖：

```bash
git clone git@github.com:xinyuan-noname/tunnel-deploy.git
cd tunnel-deploy
node bin/tunnel-deploy.js --help
```

## 快速开始

```bash
npx tunnel-deploy init      # 生成 tunnel-deploy.config.js 模板
# 编辑配置：server 命令、端口、健康检查路径……
npx tunnel-deploy doctor    # 检查依赖、git 配置、端口占用
npx tunnel-deploy start     # 启动全部服务
```

一个最小可用的配置：

```js
// tunnel-deploy.config.js
module.exports = {
  server: { command: 'node server.js', env: { PORT: '3000' } },
  worker: { command: 'node worker.js' },          // 可选，没有就删掉
  redis: { port: 6391 },                          // 可选，不需要就删掉
  tunnel: {
    target: 'http://localhost:3000',
    health: { path: '/health', okStatuses: [200] }, // 可选；不写默认检查 /，任何 <500 都算通
  },
  urlFile: 'url.txt',
  git: {
    enabled: true,                                // 未配置 git 时默认不推送
    remote: 'origin',
    branch: 'main',
    message: 'chore: update public url',
  },
};
```

启动后会看到类似日志：

```text
[INFO] 启动 my-app：redis → worker → server → cloudflared
[INFO] Redis 已就绪：127.0.0.1:6391
[INFO] server 已就绪：localhost:3000
[INFO] 🌐 公网地址：https://xxxx-xxxx-xxxx.trycloudflare.com
[INFO] 已写入 /path/to/my-app/url.txt
[INFO] [git] 已提交并推送 url.txt → origin/main（a1b2c3d）
[INFO] Git 推送地址成功
```

按 `Ctrl+C` 会停止整个服务栈。`--no-git` 可以在本次启动时临时关闭 Git 推送。

### 零依赖可运行的示例

仓库自带一个不依赖任何 npm 包的最小示例（HTTP 服务 + worker + Redis + cloudflared，端口特意用了
3100 / 6392 / 49998，避免和已有项目冲突）：

```bash
node bin/tunnel-deploy.js doctor --config examples/minimal/tunnel-deploy.config.js
node bin/tunnel-deploy.js start  --config examples/minimal/tunnel-deploy.config.js
```

打开生成的 `url.txt` 里的地址，能看到一个展示当前公网 URL 和 Redis 计数的页面；详见
[`examples/minimal/README.md`](examples/minimal/README.md)。
本仓库里的 [`examples/minimal/url.txt`](examples/minimal/url.txt) 是最近一次真实运行时由内置发布器
推送到 GitHub 的演示地址（Cloudflare quick tunnel 临时地址，随时可能失效或变化）。

## 把 `url.txt` 推到哪里：两种模式

### 模式 A：就放在项目仓库里

直接让 `git.cwd` 默认指向项目根目录。每次隧道地址变化会多一个只改 `url.txt` 的小提交。

### 模式 B：单独的“地址指针”仓库（原 server 项目的做法，推荐）

把专门存放公网地址的仓库克隆到项目旁边，比如 `../public-pointer`：

```js
module.exports = {
  server: { command: 'node src/app.js', env: { PORT: '3000' } },
  urlFile: '../public-pointer/url.txt',   // 相对配置文件解析
  tunnel: { target: 'http://localhost:3000' },
  git: {
    cwd: '../public-pointer',             // 在另一个仓库里 add/commit/push
    remote: 'origin',
    branch: 'prod',
    message: 'change url',
  },
};
```

这样项目源码仓库保持干净，而消费方可以长期读取一个固定地址获取当前公网入口：

```text
https://raw.githubusercontent.com/<user>/<pointer-repo>/<branch>/url.txt
```

原 server 项目使用的 `git-github.com-xinyuan-noname-asset` 仓库就是这种模式（该仓库只跟踪了
`url.txt`，分支 `prod`）。`raw.githubusercontent.com` 有缓存，对实时性要求高时可以追加
`?t=${Date.now()}` 之类的参数，或者改用 GitHub Contents API。

### 准备 GitHub 推送

```bash
# 1. 有权限写入目标仓库的凭据。推荐 SSH deploy key（勾选 Allow write access）
ssh-keygen -t ed25519 -C "deploy@my-app"          # 已有 key 可跳过
cat ~/.ssh/id_ed25519.pub                          # 加到仓库 Settings → Deploy keys
ssh -T git@github.com                              # 验证：Hi <user>!

# 2. 地址仓库（模式 B）要初始化好远端与提交身份
cd ../public-pointer
git remote add origin git@github.com:<user>/<pointer-repo>.git
git config user.name  "your-name"
git config user.email "you@example.com"
```

也可以用 HTTPS + `gh auth setup-git` 或个人访问令牌。`tunnel-deploy` 执行 git 时会设置
`GIT_TERMINAL_PROMPT=0`：认证不可用时会直接失败，不会卡在交互式密码输入。

注意点：

- `urlFile` **不能**被 `.gitignore` 忽略，`tunnel-deploy doctor` 会检查这一点。
- 推送的是 `HEAD:refs/heads/<branch>`；`branch` 不写则读取当前分支。
- 每次只提交 `urlFile` 这一个文件，不会顺手把暂存区里其它改动带进提交（仍会留在暂存区）。
- 没有变化时不产生空提交，但依然会 push（用于重试上次失败的推送）。
- 失败会按 `git.maxAttempts` / `git.retryDelayMs` 重试；仍失败则默认关闭整个服务栈（与旧实现一致）。
  不想因此下线，可以设置 `git.required: false`。

## 配置说明

配置文件默认在当前目录查找：`tunnel-deploy.config.js` / `.cjs` / `.json`，也支持
`deploy.config.js` / `.cjs` / `.json`。支持 CommonJS 的 `module.exports` 和 ESM 的 `export default`。
用 `--config <path>` 或环境变量 `TUNNEL_DEPLOY_CONFIG` / `TD_CONFIG` 指定。

所有相对路径都相对**配置文件所在目录**解析；`cwd` 可改这个基准目录。

### 顶层字段

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `name` | package.json 的 name 或目录名 | 日志里的项目名 |
| `cwd` | 配置文件所在目录 | 基准目录（rootDir） |
| `env` | `{}` | 注入所有子进程的额外环境变量 |
| `server` | **必填** | 服务端启动命令：字符串或 `{ command, args, cwd, env }` |
| `worker` | 未启用 | 常驻 worker，格式同 `server`；写 `false` 可禁用 |
| `redis` | 未启用 | Redis 配置；写 `true` 用默认值，写 `false` 禁用 |
| `tunnel` | 启用 | cloudflared quick tunnel；写 `false` 禁用 |
| `git` | 未启用 | 写 `true` 或一个对象启用；对象里 `enabled: false` 可禁用 |
| `urlFile` | `url.txt` | 公网地址写入的文件 |
| `restart` | 见下 | 重启限流配置 |
| `readyTimeoutMs` | `30000` | 等待 Redis / server 端口就绪的超时时间 |
| `shutdownTimeoutMs` | `5000` | 关闭时等待 SIGTERM 的宽限期，超时后 SIGKILL 进程组 |
| `log` | `{ file: 'logs/deploy.log', console: true, level: 'info' }` | 日志；`file: false` 不写文件，`log: false` 关闭全部日志 |

### 服务对象：`server` / `worker`

可以写成命令字符串，也可以写对象：

```js
server: 'node server.js'
server: { command: 'node', args: ['server.js'], cwd: '.', env: { PORT: '3000' } }
```

| 字段 | 说明 |
| --- | --- |
| `command` | 不提供 `args` 时，当作完整命令行经 shell 执行（可写 `nodemon src/app.js`）；提供 `args` 时是可执行文件名，直接 exec |
| `args` | 字符串数组，显式 argv；`null` 表示 shell 模式 |
| `cwd` | 工作目录，相对 rootDir，默认 rootDir |
| `env` | 该进程额外的环境变量 |

> server / worker 都按**常驻进程**对待：退出（即使退出码是 0）也会按重启策略重启。
> 一次性任务不适合直接当 worker。

### `redis`

```js
redis: { port: 6391 }   // 或 redis: true，或 redis: false
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 写 `false` 可禁用 |
| `port` | `PORT_REDIS` 或 `6391` | 监听端口；同时用于就绪探测 |
| `dir` | `.tunnel-deploy/redis` | AOF / RDB 数据目录，自动创建 |
| `command` | `redis-server` | 可执行文件 |
| `args` | 见下 | 提供时完全覆盖默认参数（要自己写 `--port` 等）；`port` 仍用于就绪探测 |
| `waitForReady` | `true` | 等待端口可连接后再启动 worker/server |

默认参数（比旧实现多了本机绑定和独立数据目录，更安全也不污染项目根目录）：

```text
redis-server --port 6391 --bind 127.0.0.1 --protected-mode yes \
  --appendonly yes --dir <rootDir>/.tunnel-deploy/redis \
  --loglevel notice --maxmemory 256mb --maxmemory-policy allkeys-lru
```

### `tunnel`

```js
tunnel: {
  target: 'http://localhost:3000',
  metricsPort: 49999,
  protocol: 'http2',
  health: { enabled: true, path: '/health', okStatuses: [200] },
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 写 `false` 禁用 |
| `target` | `http://localhost:${PORT || 3000}` | 要暴露的本地地址 |
| `metricsPort` | `PORT_CLOUDFLARED_METRICS` 或 `49999` | cloudflared metrics 的本地端口 |
| `protocol` | `http2` | cloudflared `--protocol` |
| `command` | `cloudflared` | 可执行文件 |
| `args` | 见下 | 提供时完全覆盖默认参数 |
| `health` | 见下 | 健康检查配置；写 `false` 关闭 |

默认参数（和旧实现一致）：

```text
cloudflared tunnel --url <target> --metrics 127.0.0.1:<metricsPort> --protocol http2
```

程序会逐行读取 cloudflared 的 stderr，匹配 `https://<name>.trycloudflare.com`，URL 跨多个
输出块被截断也能正确拼接。同一个隧道重复打印同一地址不会重复触发写入/推送。

#### `tunnel.health`

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否健康检查 |
| `path` | `/` | 追加在公网地址后的路径 |
| `intervalMs` | `30000` | 两次检查的间隔 |
| `initialDelayMs` | 等于 `intervalMs` | 拿到地址后第一次检查前的等待 |
| `timeoutMs` | `5000` | 单次请求超时 |
| `maxFailures` | `10` | 连续失败多少次后认为隧道不可用 |
| `okStatuses` | `null` | `null` = 任何 <500 的 HTTP 响应都算通；数组（如 `[200, 429]`）= 严格匹配 |

行为：拿到公网地址并完成（如果启用了）Git 推送后开始定时检查；一次成功会把失败计数清零；
连续失败达到 `maxFailures` 时结束 cloudflared，由重启策略重启它，新地址会重新写文件并推送。
新 quick tunnel 的 DNS 生效可能需要一两分钟，最初几次检查可能 ENOTFOUND；默认 `30s × 10 次`
留了足够余量。如果调小 `maxFailures` / `intervalMs`，请给 DNS 传播留出时间，否则会误杀刚拿到的隧道。
旧实现只认可 `200`/`429`；从旧项目迁移时设置 `health: { path: '/test', okStatuses: [200, 429] }`
即可保持等价。

> 默认“任何 <500 都算通”是为了让没有专门健康接口的小项目也能开箱使用（404 根路径不代表隧道坏了）。
> 如果你的 `/health` 会明确返回 500/503，建议写成 `okStatuses: [200]`。
> 不需要就写 `health: false`。

### `git`

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | 配置了 `git` 对象后为 `true` | `false` 禁用 |
| `cwd` | rootDir | git 仓库目录，可指向另一个“地址指针”仓库 |
| `remote` | `origin` | 远端名 |
| `branch` | 当前分支 | 远端分支；环境变量 `GIT_BRANCH` / `GIT_BRACH` 会覆盖 |
| `message` | `chore: update public url` | commit message |
| `maxAttempts` | `5` | 一轮推送最多尝试次数 |
| `retryDelayMs` | `3000` | 两次尝试的间隔 |
| `timeoutMs` | `60000` | 单次 git 命令超时 |
| `required` | `true` | 推送最终失败时是否关闭服务栈 |

### `restart`

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `windowMs` | `60000` | 重启计数窗口 |
| `delayMs` | `5000` | 进程退出后到重启的等待 |
| `max` | `{ redis: 5, server: 3, worker: 5, cloudflared: 5 }` | 窗口内最多自动重启次数；写一个数字则对所有服务生效，也可只写对象里的一部分键 |

语义：每个服务在 `windowMs` 内最多被自动重启 `max` 次；再退出就停止整个服务栈
（退出码 1）。`max: 0` 表示从不自动重启。cloudflared 被健康检查主动结束也算一次退出。
原 server 项目的 5 / 3 / 5 / 5 是这里的默认值。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `TUNNEL_DEPLOY_CONFIG` / `TD_CONFIG` | 配置文件路径 |
| `PORT_REDIS` | 覆盖 `redis.port`（仅在启用 redis 时） |
| `PORT_CLOUDFLARED_METRICS` | 覆盖 `tunnel.metricsPort` |
| `GIT_BRANCH` / `GIT_BRACH` | 覆盖 `git.branch`（后者兼容旧 server 项目的拼写） |
| `PORT` | 没有显式写 `tunnel.target` 时，用它拼默认目标 `http://localhost:$PORT` |
| `TUNNEL_DEPLOY_LOG_LEVEL` | 默认日志级别（也可在 `log.level` 里写） |

进程环境里其它变量（`NODE_ENV`、PATH 等）会原样传给子进程。**`.env` 不会自动加载**：
可以在配置顶部 `require('dotenv').config()`，或启动前用 shell 导入，或把需要的变量写进各服务的 `env`。

## 从原 `server` 项目迁移

原来的逻辑在 `src/process/index.js` 里串联，新的对应关系：

| 原 server 项目 | tunnel-deploy |
| --- | --- |
| `src/process/index.js` 的 `processes` Map、重启、退出 | `DeploySupervisor` + `restart` 配置 |
| `redis.process.js` | `redis` 段（默认参数一致） |
| `worker.process.js` | `worker.command` |
| `server.process.js` 的 nodemon | `server.command`（想热重启用 `nodemon src/app.js`） |
| `cloudflared.process.js`（spawn + URL 正则） | `tunnel` 段 + 内建 URL 解析 |
| `checker.process.js`（curl `/test`、10 次后杀 cloudflared） | `tunnel.health` |
| `git.process.js` + `utils/file.js` 的 `writeUrl` | `urlFile` + `git` 段 + 发布器 |
| `.env` 的 PORT / PORT_REDIS / PORT_CLOUDFLARED_METRICS / GIT_BRACH | 配置字段，或同名环境变量 |

迁移示例（结合旧 `.env` 的环境变量覆盖）：

```js
// 放在原 server 项目根目录即可：url.txt 仍写回原来的地址指针仓库
module.exports = {
  name: 'shine',
  server: { command: 'node src/app.js' },     // 原实现开发/生产都用 nodemon；生产建议直接 node
  worker: { command: 'node src/worker/index.js' },
  redis: { port: 6391 },
  tunnel: {
    target: 'http://localhost:3000',
    metricsPort: 49999,
    protocol: 'http2',
    health: { path: '/test', okStatuses: [200, 429] },  // 原 checker 的口径
  },
  urlFile: 'url.txt',
  git: {
    enabled: true,
    branch: 'prod',       // 可用 GIT_BRANCH / GIT_BRACH 覆盖
    message: 'change url',
  },
};
```

原实现里 `NODE_ENV=development` 时清空 Redis、截断日志这些**项目专属行为没有搬进来**；
需要的话可以自己做一个小脚本，或写进 `server.command`。原实现里的 `git.process.js` 存在回调不返回
导致 Promise 可能提前 resolve 的问题，新实现重写了发布器并补了测试：有变化才提交、没变化不制造
空提交、只提交 url 文件、错误信息完整。

## 编程 API

```js
const { loadConfig, createLogger, DeploySupervisor } = require('tunnel-deploy');

const config = await loadConfig();                 // 也可以 resolveConfig(raw, { baseDir })
const logger = createLogger(config.log);
const supervisor = new DeploySupervisor(config, { logger });

supervisor.on('url', (url) => console.log('公网地址：', url));
supervisor.on('unhealthy', (url) => console.log('健康检查失败：', url));
supervisor.on('stopped', ({ reason, code }) => {
  logger.close().finally(() => process.exit(code));
});

await supervisor.start();

process.once('SIGINT', () => supervisor.stop('SIGINT', 0));
```

导出的主要成员：

- `loadConfig` / `resolveConfig` / `findConfigFile` / `ConfigError`
- `DeploySupervisor`（事件：`starting`、`started`、`url:found`、`url`、`unhealthy`、`stopped`）
- `createLogger`
- `createHealthMonitor` / `buildHealthUrl`
- `extractTunnelUrl` / `LineBuffer`
- `publishUrlFile` / `publishOnce` / `createGitRunner`
- `waitForPort` / `canConnect` / `delay` / `writeUrlFile`

类型定义见 [`index.d.ts`](index.d.ts)。

## 排查问题

- **cloudflared 报 `429` / `Tunnelstore request failed`**：Cloudflare 对匿名 quick tunnel 的创建有频率限制；
  短时间内反复重启申请可能触发约半小时的冷却。先停一会儿再启动，并调大 `restart.delayMs` / `restart.windowMs`
  避免短时间反复申请（否则重启次数会在窗口内耗尽而退出）。quick tunnel 本身不保证可用性，正式服务请改用命名隧道。
- **等待 server 端口超时**：检查 server 是否真的监听在 `tunnel.target` 的端口、是否读取了
  `server.env.PORT`；端口不同就改 `target`，或者写 `server: { command, readyPort: 3000 }`。
  服务不是 TCP 服务时用 `waitForReady: false` 跳过等待。
- **`等待 Redis 端口 ... 超时`**：确认已安装 redis-server、端口没被占用；不需要 Redis 就删掉 `redis` 段。
- **Git 推送失败**：运行 `npx tunnel-deploy doctor`；确认 `git remote -v`、`ssh -T git@github.com`、
  `git config user.name/user.email`、`url.txt` 没被 `.gitignore` 忽略。已用 HTTPS 的话确认凭据助手可用。
  只是不想因推送失败下线，可设 `git.required: false`。
- **启动后立刻退出并说 `TOO_MANY_RESTARTS`**：看 `logs/deploy.log` 里对应服务的输出；多半是启动命令
  在当前 cwd 下跑不起来、端口冲突或缺少依赖。
- **公网地址打不开**：`cloudflared` 输出地址后需要几秒才在全球生效；也可以手动
  `curl https://<地址>/<health.path>` 试试。健康检查连续失败会触发换隧道。
- **`url.txt` 被忽略**：从 `.gitignore` 移除它；`doctor` 会明确报出来。
- **Windows**：主要按 Linux/macOS 设计并测试（使用进程组做清理）。Windows 上能启动和推送，
  但子进程树清理是尽力而为；建议在 WSL 或 Linux 上跑长期服务。

## 安全提示

- **quick tunnel 地址是公开的、无鉴权的**：任何拿到 URL 的人都能访问你的服务。请在自己的应用层加认证、
  限流，不要把管理后台或未保护的内网接口直接暴露出去。
- Redis 默认只绑定 `127.0.0.1` 并开启 protected-mode；不要为了省事把它暴露到公网。
- `url.txt` 会被提交到 GitHub（这是机制本身的目的），确保指针仓库的可见性符合你的预期。
- 配置文件可能会被提交进仓库：不要把 token、私钥等密钥写进 `env`；改用环境变量或未跟踪的本地配置。
- quick tunnel 没有 SLA、地址每次重启都会变，而且受 Cloudflare 使用条款约束；关键业务请上命名隧道。

## 开发与测试

```bash
npm test
```

测试使用 Node 内置测试运行器，不需要安装依赖，也不需要真实的 cloudflared：完整链路测试用
一个假的 cloudflared 可执行文件验证参数、跨块 URL 解析、`url.txt` 写入、git 远端推送、重启策略、
健康检查触发换隧道以及退出清理。需要真实网络的只有 `examples/minimal` 的演示。

CI 配置在 [`.github/workflows/test.yml`](.github/workflows/test.yml)，在 Node 20 / 22 上运行测试。

## 许可证

[MIT](LICENSE)
