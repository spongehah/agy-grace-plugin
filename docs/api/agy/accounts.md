# agy-cli 账号接口

[对外 API 目录](../README.md) · [认证与请求格式](../README.md#请求与响应) · [返回插件说明](../../../README.md)

默认基础地址为 `http://127.0.0.1:3487/v1/agy`。以下路径均相对此地址。使用前请在「插件设置 → 对外 API」中启用服务，所有请求都要携带 Grace API Key。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /proxies` | 查询可用的命名代理 |
| `GET /accounts` | 查询本机 agy-cli 登录账号 |
| `POST /oauth/start` | 发起 Google 登录 |
| `GET /oauth/{session_id}` | 查询授权链接及登录结果 |
| `POST /oauth/{session_id}/callback` | 提交授权码或完整回调地址 |
| `POST /oauth/{session_id}/cancel` | 取消尚未完成的授权 |
| `POST /accounts/import` | 导入登录文件并绑定账号代理 |

**如果首次验证必须经过指定代理，请使用 OAuth。** 文件导入时，agy-cli 先按供应商已有的代理设置校验登录记录。Grace 在成功导入后绑定所选账号代理。

## 查询代理和账号

调用 `GET /proxies` 获取命名代理。响应只包含代理 ID 和名称。

```json
{"data":[{"id":"px123","name":"东京"}]}
```

发起登录和导入文件时都必须指定 `proxy_id`。填入返回的 ID（不带 `@`），或填 `direct` 表示直连。接口不接受任意代理 URL。

调用 `GET /accounts` 查询账号。示例中的 `user` 是原登录名，`name` 是显示名称，`on` 表示账号开关。

```json
{
  "data": [
    {"id":"abc123","user":"user@example.com","name":"工作账号","plan":"Google AI Pro","on":true,"proxy_id":"px123"}
  ]
}
```

账号的 `proxy_id` 为 `null` 时，可能使用环境、系统代理或未命名的地址。接口不会返回代理凭据。模型级代理仍可覆盖账号默认选择。

## OAuth 新增账号

### 1. 发起登录

调用 `POST /oauth/start` 会发起真实登录。请确认调用方有权添加该账号。请勿同时在 Magpie 原生页面发起 agy-cli 登录，宿主的新登录可能取消前一个。

```json
{"proxy_id":"px123"}
```

正常响应如下。

```json
{
  "session_id": "d608d77b-60c5-4b97-804b-43e31ed5c204",
  "status": "waiting",
  "proxy_id": "px123",
  "auth_url": "https://accounts.google.com/..."
}
```

### 2. 获取授权链接

保存 Grace 返回的 `session_id`。如果状态为 `installing`，或尚无 `auth_url`，轮询 `GET /oauth/{session_id}`。用户在自己的浏览器打开 `auth_url`，按 Google 提示完成授权。服务器端登录流程会将所选代理传给 agy-cli，用户浏览器使用自身的网络设置。

### 3. 提交回调

调用 `POST /oauth/{session_id}/callback`，提交单行授权码或完整回调地址，任选一种。转交给 Magpie Web 的 `{"url":"…"}` 请求体最多 16 KiB。

```json
{"code":"<授权码>"}
```

```json
{"url":"<浏览器完成授权后显示的地址>"}
```

### 4. 确认结果或取消

检查回调响应，或调用 `GET /oauth/{session_id}`。只有 `status=done` 且 `proxy_bound=true` 时，才能确认登录和代理绑定均已完成。

```json
{"session_id":"d608d77b-60c5-4b97-804b-43e31ed5c204","status":"done","user":"user@example.com","account_id":"abc123","proxy_id":"px123","proxy_bound":true}
```

| `status` | 含义 |
| --- | --- |
| `installing` | 宿主正在准备 agy CLI，请等待。 |
| `waiting` | 等待用户授权。取得 `auth_url` 后再提交回调。 |
| `done` | 登录成功，检查 `proxy_bound`。 |
| `failed` | 登录失败，检查 `error` 和 agy-cli 状态。 |
| `canceled` | 授权已取消。 |

调用 `POST /oauth/{session_id}/cancel` 可取消等待中的授权，无需请求体。单个实例只保留最近一次 Grace 授权会话，等待期为 10 分钟，终态最多保留 10 分钟。开始新登录会替换上一条终态。重启会使会话失效。授权期间不能同时发起另一次登录或导入文件。

首次登录时，Magpie 可能将所选代理设为供应商默认值，Grace 也会写入账号级绑定。

## 文件导入

调用 `POST /accounts/import`。每个 `files` 元素可以是 JSON 文件文本、解析后的 JSON 对象或数组。兼容 agy 的令牌文件、已退役 Antigravity 插件的 OAuth 记录及其 `go-keyring-base64:` 包装。仅接受 agy-cli 支持的登录记录，不能用此接口回填 OAuth 地址。

一次最多导入 100 份文件、100 条账号记录。整个 JSON 请求和转交给宿主的请求各不超过 8 MiB。

```json
{
  "proxy_id": "px123",
  "files": [
    {"token":{"refresh_token":"<示例占位符>"},"id_token_email":"user@example.com"}
  ]
}
```

响应中的 `verification_proxy: "provider_default"` 表示文件校验使用 agy-cli 供应商已有的代理设置，未配置时沿用全局设置。宿主的插件文件导入接口不支持单次代理覆盖。Grace 不会临时切换供应商代理。已存在的账号可能被原插件复用，成功的重复导入也会应用本次选择的代理。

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

按 `results` 逐项处理，宿主可能合并重复记录。成功状态有 `added`、`updated` 和 `exists`。状态为 `failed` 时检查该项的 `error`。

## 异常处理

- 录入和保存代理分两步执行。若登录或导入成功但 `proxy_bound=false`，请在 Grace 账号管理中核对或重新设置代理。已有登录不会因绑定失败被删除，无需重放凭据。
- HTTP 409 可能表示登录冲突、操作正在进行或代理配置已改变。先查询会话状态，再决定是否继续。
- 网关超时、连接中断或 HTTP 5xx 时，先查询会话和账号列表。宿主可能已经写入登录信息，请勿自动重试导入或重复提交回调。其他错误见[通用 HTTP 约定](../README.md#请求与响应)。
