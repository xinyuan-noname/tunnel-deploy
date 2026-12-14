# 最小示例

一个零 npm 依赖的小项目：

- `server.js`：HTTP 服务，`/health` 返回 200，首页展示当前公网地址与 Redis 计数
- `worker.js`：每 5 秒向 Redis 的 `demo:ticks` 计数加一
- `redis`：由 tunnel-deploy 启动在 `127.0.0.1:6392`（数据目录 `.tunnel-deploy/redis`）
- `cloudflared`：quick tunnel 把 `http://localhost:3100` 暴露到公网

## 运行

在仓库根目录执行（没有安装依赖也可以直接跑）：

```bash
node bin/tunnel-deploy.js doctor --config examples/minimal/tunnel-deploy.config.js
node bin/tunnel-deploy.js start  --config examples/minimal/tunnel-deploy.config.js
```

或者：

```bash
cd examples/minimal
node ../../bin/tunnel-deploy.js start
```

启动后留意：

- `examples/minimal/url.txt`：cloudflared 生成的公网地址（`https://xxxx.trycloudflare.com`）
- `examples/minimal/logs/deploy.log`：完整日志
- 浏览器打开公网地址；`/health` 应返回 `{"ok":true,...}`，首页的 ticks 会持续增长

按 `Ctrl+C` 会同时停止 server、worker、Redis 和 cloudflared。

## 启用 GitHub 推送

示例默认 `git.enabled: false`。在**你自己的项目**里：

```bash
git init
git remote add origin git@github.com:<你的用户名>/<存 url.txt 的仓库>.git
```

把配置里的 `git.enabled` 改成 `true` 后执行 `start`。每次 cloudflared 生成新地址，都会把 `url.txt` 提交并推送到 `git.branch` 指定的分支。

> 注意：示例的 `url.txt`、`logs/`、`.tunnel-deploy/` 是运行产物；建议在自己的 `.gitignore` 里忽略日志和 Redis 数据目录，但**不要忽略 `url.txt`**。
