# DoushaMediaBackend

DoushaMedia 的播放服务。它只读 MediaCenter 发布的 `catalog.db`，提供 Jellyfin 兼容 API（只做到播放这一步，没有管理端），官方 Jellyfin 客户端（Android、iOS、Swiftfin、Android TV、Web）可以直接登录、浏览和播放。媒体是存放在 S3 里、已经转码好的 HLS，服务端不刮削、不实时转码。

总体设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 运行

```sh
DOUSHA_ADMIN_PASSWORD=... DOUSHA_S3_ENDPOINT=https://s3.example.com DOUSHA_S3_BUCKET=media \
DOUSHA_S3_ACCESS_KEY_ID=... DOUSHA_S3_SECRET_ACCESS_KEY=... docker compose up -d
```

- 端口 8096，数据目录 `/data`（`catalog.db`、`state.db`）。
- 只需配置 S3 和管理员密码，其余都有默认值。不设管理员密码时，首次打开 Web 会进入 `/Startup` 向导来创建管理员。
- 设置了 `Dousha__MediaBaseUrl`（公开地址或 CDN）后，直接使用该地址，不再生成预签名 URL。
- 用 `Dousha__Users__0__Name` / `__Password` 可以预先创建其他用户。

## 发布 catalog

MediaCenter 调用 `POST /dousha/v1/catalog`，请求体是 catalog.db 的原始字节（也支持 multipart）。鉴权可以用管理员令牌（`X-Emby-Token`），也可以用 `Dousha__ApiKey`。服务端校验通过后原子替换，无需重启。

## 开发

```sh
dotnet test
dotnet run --project src/DoushaMediaBackend
```
