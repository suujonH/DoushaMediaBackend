# DoushaMedia 零依赖 TS 后端（server）

Jellyfin 兼容的播放服务，用 TypeScript 编写，运行时没有任何 npm 依赖。同一份代码有两种运行方式：

- Cloudflare Worker（D1 + R2/S3），由 MediaCenter 一键部署；
- Node 进程（SQLite），入口 `src/node.ts`。

## 命令

需要 Node 26 以上。

```sh
node --run check   # 类型检查
node --run test    # 单元与集成测试
node --run build   # 生成 dist/dousha-backend-worker.zip 和 dist/node/server.mjs
node --run start   # 本地运行 Node 入口（自动读取 .dev.vars）
```

构建工具（esbuild、typescript、@types/node）不在本目录安装，`scripts/tools.mjs` 会从 `../../DoushaMediaWeb/node_modules` 借用；也可用 `DOUSHA_NODE_MODULES` 指向任意含这些包的 `node_modules`。`build --web <目录>` 会把网页构建产物复制到 `dist/web`。

## Node 入口环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_SECRET` | 无 | MediaCenter 同步数据用的管理密钥；不设则无法同步 |
| `DOUSHA_HOST` | `0.0.0.0` | 监听地址 |
| `DOUSHA_PORT` | `8096` | 监听端口 |
| `DOUSHA_DB` | `./data/dousha.db` | SQLite 文件路径 |
| `DOUSHA_WEB_DIR` | 无 | 网页静态文件目录；不设则不提供网页 |
| `DOUSHA_PUBLIC_URL` | 无 | 对外访问地址（反向代理之后使用） |
| `DOUSHA_SERVER_NAME` | `DoushaMedia` | 服务器显示名称 |
| `STORAGE_<存储 Id 去掉连字符并大写>` | 无 | 该存储的访问凭据 JSON，见 `.dev.vars.example` |

开发时把变量写进 `.dev.vars`（参考 `.dev.vars.example`）。

## 发布与部署

推送 `v*` 标签后，GitHub Actions（`.github/workflows/worker-release.yml`）会检查、测试、构建，并把 `dousha-backend-worker.zip`（根目录只有 `worker.js` 和 `manifest.json`）作为 Release 附件上传。

MediaCenter 部署到 Cloudflare 时，会读取本仓库（`suujonH/DoushaMediaBackend`）最新 Release 的 `dousha-backend-worker.zip`，连同网页包 `dousha-web.zip` 一起上传到 Worker，并检查 `manifest.json` 里的 `syncSchemaVersion` 与本机一致。也可以在 MediaCenter 设置里指定本地包目录（`worker/worker.js`、`worker/manifest.json`、`web/`）来代替下载。
