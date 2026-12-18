# agy grace plugin 账号录入 API

## 配置与访问

1. 在已安装并启用 agy-cli 的 Linux Magpie Web 中打开 Grace 插件。首次使用先完成插件初始化。
2. 点击「录入 API」，填写**同一实例**的本机 Web 地址（默认 `http://127.0.0.1:3430`，可带挂载路径），把 Web 登录链接中 `?k=` 后的密钥单独填入 Web Key。仅接受回环地址，不能填公网域名、查询参数或整个登录链接。
3. 生成 Grace API Key，复制到调用方的密钥存储中，再点「验证并启用」。也可自行提供 32 至 128 位随机字符串，限字母、数字、短横线和下划线。请勿复用其他密钥。
4. 外部系统只使用 Grace API Key。Web Key 能管理整个 Magpie，必须只留在可信服务器。插件使用 Web 登录表单建立服务端会话，依赖当前 Magpie Web 内部接口。录入不需要 Gateway Admin Key。
5. 可在原对话框轮换密钥，留空保留原值。地址改变时必须重新输入 Web Key。Magpie 未设置固定 Web Key 时，重启后可能需要重新配置。停用并删除配置可撤销访问。变更配置会结束本插件的待处理授权。

配置保存在服务用户的 `~/.config/agy-grace-plugin/onboarding.json`，权限为 `0600`。Grace API Key 只存 SHA-256 摘要，Web Key 必须以可读取形式保存。Docker 需要持久化此目录。不要记录请求体、认证头、登录链接、回调或凭证文件，也不要将这些内容发到聊天中。

默认服务端地址为 `http://127.0.0.1:3487/v1/agy`，以设置对话框显示的端口为准。服务随 Grace 插件宿主运行。以下路径均相对该地址，请求头如下。

```http
Authorization: Bearer <GRACE_API_KEY>
Content-Type: application/json
```

只支持服务端请求。API Key 允许读取账号与代理目录、录入账号并为录入成功的账号指定代理。它不能修改插件设置。接口不接受页面配对凭证、Web Cookie 或 Admin Key 代替 Grace API Key。

### 跨服务器访问

插件仅监听本机回环地址。跨主机时可在同一网络命名空间内的可信 HTTPS 反向代理上只转发 `/v1/agy/`。Docker 的 `127.0.0.1` 在容器内，单独映射宿主机端口不能访问仅绑定容器回环的服务。可让反向代理与 Magpie 共享网络命名空间。不要直接暴露整个插件服务、页面接口或 Magpie Web 密钥。

以下是放入已有受控 HTTPS 站点的 Nginx 示例。按实际端口调整，限制可信调用方来源，保留认证头，不要记录敏感请求。

```nginx
location ^~ /v1/agy/ {
    proxy_pass http://127.0.0.1:3487/v1/agy/;
    proxy_set_header Host 127.0.0.1:3487;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header Cookie "";
    proxy_set_header X-Grace-Session "";
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_read_timeout 210s;
    client_max_body_size 8m;
}
```

## 查询

| 方法和路径 | 用途 |
| --- | --- |
| `GET /proxies` | 获取可选命名代理，返回 `{"data":[{"id":"px123","name":"东京"}]}` |
| `GET /accounts` | 查询本机 agy-cli 登录列表，包含 `id`、`user`、`name`、`plan`、`on` 和 `proxy_id` |

`proxy_id` 传入上面返回的 ID（不带 `@`），或显式传 `direct` 表示直连。不能传任意代理 URL。账号列表中 `proxy_id` 为 `null` 表示该账号使用环境、系统代理或未命名的地址，接口不会返回代理凭据。模型级代理仍可覆盖账号默认选择。

## OAuth 新增账号

**1.** 调用 `POST /oauth/start`。此操作会发起真实登录，确认调用方有权添加该账号。请勿同时在原生页面发起 agy-cli 登录，宿主的新登录可能取消前一个。

```json
{"proxy_id":"px123"}
```

正常返回如下。若处于 `installing`，先轮询状态，取得授权链接后再交给用户。

```json
{
  "session_id": "d608d77b-60c5-4b97-804b-43e31ed5c204",
  "status": "waiting",
  "proxy_id": "px123",
  "auth_url": "https://accounts.google.com/..."
}
```

**2.** 用户在自己的浏览器打开 `auth_url`，按 Google 提示完成授权。服务器端登录流程将所选代理传给 agy-cli，用户浏览器使用自身的网络设置。

**3.** 调用 `POST /oauth/{session_id}/callback`，提交授权码或完整回调地址，两种格式任选一种。

```json
{"code":"<授权码>"}
```

```json
{"url":"<浏览器完成授权后显示的地址>"}
```

**4.** 检查回填响应，或调用 `GET /oauth/{session_id}`。只有 `status=done` 且 `proxy_bound=true` 时，才能确认登录和代理绑定均已完成。

```json
{"session_id":"d608d77b-60c5-4b97-804b-43e31ed5c204","status":"done","user":"user@example.com","account_id":"abc123","proxy_id":"px123","proxy_bound":true}
```

可用 `POST /oauth/{session_id}/cancel` 取消等待中的会话。状态还包括 `failed` 和 `canceled`。单个实例只保留最近一次 Grace 授权会话，等待期 10 分钟，终态最多保留 10 分钟，开始新登录会替换上一条终态。重启会使会话失效。首次登录时 Magpie 可能将该代理设为供应商默认值，Grace 也会写入账号级绑定。

## 文件导入

调用 `POST /accounts/import`。每个 `files` 元素可以是 JSON 文件文本、解析后的 JSON 对象或数组。兼容 agy 的令牌文件、已退役 Antigravity 插件的 OAuth 记录及其 `go-keyring-base64:` 包装。只接受 agy-cli 支持的登录记录，不能用此接口回填 OAuth 地址。一次最多 100 份文件、100 条账号记录，整个 JSON 请求以及转交给宿主的请求各不超过 8 MiB。

```json
{
  "proxy_id": "px123",
  "files": [
    {"token":{"refresh_token":"<示例占位符>"},"id_token_email":"user@example.com"}
  ]
}
```

**文件校验使用 agy-cli 供应商已有的代理设置，未配置时沿用全局设置。** 宿主的插件文件导入接口不支持单次代理覆盖。Grace 在导入完成后为能确认身份的成功账号绑定 `proxy_id`，不会临时切换供应商代理。已存在的账号可能被原插件复用，成功的重复导入也会应用本次选择的代理。若首次校验必须经过另一个代理，请使用 OAuth。

```json
{
  "proxy_id": "px123",
  "verification_proxy": "provider_default",
  "results": [
    {"status":"added","user":"user@example.com","account_id":"abc123","proxy_bound":true},
    {"status":"failed","proxy_bound":false,"error":"账号导入失败"}
  ]
}
```

按 `results` 逐项处理，宿主可能合并重复记录。成功状态有 `added`、`updated` 或 `exists`。若录入成功但 `proxy_bound=false`，请在 Grace 账号管理中核对或重新设置代理，不要重放凭据。账号录入和保存代理分属两次操作，已有登录不会因绑定失败被删除。

## 错误处理

- HTTP 200 可能包含未完成、失败或部分成功的业务结果。检查 `status`、`proxy_bound` 和各项 `error`。
- HTTP 400、413、415 表示参数、大小或内容格式错误。401 表示录入 API 未启用或 Grace API Key 不正确。403 表示浏览器请求或 Magpie Web 拒绝访问。
- HTTP 404 表示接口或会话不存在。409 表示登录冲突、操作正在进行或代理配置已改变。正在授权时不可同时导入文件。
- 网关超时、连接中断或 HTTP 5xx 时先查询会话和账号列表。宿主可能已经写入登录信息，不要自动重试导入或重复提交回调。
