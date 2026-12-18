# agy-cli 账号接口

[对外 API 目录](../README.md) · [认证与请求格式](../README.md#请求与响应) · [返回插件说明](../../../README.md)

本机默认基础地址为 `http://127.0.0.1:3487/v1/agy`。以下路径均相对此地址。[远程调用](../README.md#跨服务器访问)时使用独立的远程端口或 HTTPS 反向代理地址。使用前请在「插件设置 → 对外 API」中启用服务，所有请求都要携带 Grace API Key。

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

调用 `GET /accounts` 查询账号。示例中的 `user` 是原登录名，`name` 是显示名称，`on` 表示账号开关。

```json
{
  "data": [
    {"id":"abc123","user":"user@example.com","name":"工作账号","plan":"Google AI Pro","on":true,"proxy_id":"px123"}
  ]
}
```

账号的 `proxy_id` 为 `null` 时，可能使用环境、系统代理或未命名的地址。接口不会返回代理凭据。模型级代理仍可覆盖账号默认选择。

## 指定代理

`POST /oauth/start` 和 `POST /accounts/import` 均须在请求体中二选一。

- `proxy_id` 填 `GET /proxies` 返回的 ID（不带 `@`），或填 `direct` 表示直连。
- `proxy` 传入一个代理对象。以下是直接发起 OAuth 的示例。导入文件时，在同一级添加 `files` 数组即可。

```json
{
  "proxy": {
    "name": "东京",
    "protocol": "socks5",
    "host": "proxy.example.com",
    "port": 1080,
    "username": "<用户名>",
    "password": "<密码>"
  }
}
```

必填项为名称、协议、主机和端口。协议支持 `http`、`https`、`socks5` 和 `socks5h`。`protocol` 兼容别名 `protocal`，两者同时传入时值必须一致。主机填域名或 IP，端口填 1 到 65535 之间的整数。无需认证时可省略用户名和密码。

插件先按 sub2api 导入规则检查代理。协议、主机、端口和凭据均相同则复用原 ID，名称不同会更名，所有引用该 ID 的配置都会看到新名称。协议或凭据不同会另建代理。名称已被其他连接占用或存在多个相同连接时，请先在「代理管理」中处理冲突。

**确认有账号录入成功且能匹配到该账号后，才会新增或更名代理。** 文件全部导入失败、OAuth 失败或取消时不会改动代理列表。部分文件成功时，仅为成功的账号绑定同一个代理。成功的重复导入（`exists`）也会应用本次代理选择。

传入全新代理时，OAuth 等待授权期间和全部导入失败时的 `proxy_id` 为 `null`。请从成功绑定的响应获取新 ID。已有代理仍返回原 ID，直连返回 `direct`。判断绑定是否成功请检查 `proxy_bound`。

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

调用 `POST /oauth/{session_id}/cancel` 可取消等待中的授权，无需请求体。单个实例只保留最近一次 Grace 授权会话，等待期为 10 分钟，终态最多保留 10 分钟。开始新登录会替换上一条终态。重启会使会话失效。

`POST /oauth/start` 遇忙返回 HTTP 409，不进入队列。授权期间文件导入可以排队，当前会话仍可查询状态、提交回调或取消。

新代理在 OAuth 期间以连接地址传给本机 Magpie。授权成功后，宿主可能先将地址保存到账号或首次登录的供应商默认配置中，Grace 随后会将本次登录保存的地址替换为命名代理引用。若此时宿主重启或写入冲突，需核对账号绑定。私有配置和备份可能包含代理凭据，请限制文件访问权限。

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
    {"status":"failed","proxy_bound":false,"error":"invalid_grant: Token has been expired or revoked."}
  ]
}
```

按 `results` 逐项处理，宿主可能合并重复记录。成功状态有 `added`、`updated` 和 `exists`。状态为 `failed` 时检查该项的 `error`。

### 排队与重试

仅 `POST /accounts/import` 排队。通过认证后，同一插件实例的本机和远程请求按入队顺序逐个执行。若已有 OAuth 授权，导入需等到授权结束、取消或过期。等待授权也计入排队时间，因此导入请求可能先于授权会话超时。`GET /accounts` 和 `GET /proxies` 无需排队。

在「插件设置 → 文件导入等待队列」点击「保存队列设置」后，以下两项立即生效。

| 设置 | 默认值 | 对请求的影响 |
| --- | --- | --- |
| `queue_limit` | 10 个 | 只计算等待中的请求，不含正在执行的 1 个请求。调低后保留已排队的请求，设为 `0` 不再接受新的等待请求。 |
| `queue_timeout_seconds` | 300 秒 | 最长等待时间，取 1 到 86400 的整数。已排队的请求从原入队时刻按新值计算，调低后可能立即超时。执行中的导入不受影响。 |

请求会保持原连接，轮到后执行并返回上面的导入结果。队列仅保存在内存中，重启后不恢复。若服务在执行前收到取消信号，将移除该等待请求。执行开始后断线，宿主仍可能完成写入，请先核对结果。客户端和反向代理的[超时设置](../README.md#导入超时)应覆盖等待与执行时间。

队列已满时返回 HTTP 409。上限设为 `0` 时，需要等待的请求也会收到同一错误码。下例中已有 10 个请求等待。

```json
{
  "error": "文件导入等待队列已满（当前等待 10 个，上限 10 个）。本次请求未入队，也未执行导入，请稍后重试。",
  "code": "import_queue_full",
  "queue_limit": 10,
  "queue_waiting": 10
}
```

排队时间达到上限仍未开始执行时，请求出队并返回 HTTP 504。

```json
{
  "error": "文件导入排队已超时（等待上限 300 秒）。本次请求已出队，未执行导入，请稍后重试。",
  "code": "import_queue_timeout",
  "queue_timeout_seconds": 300
}
```

**只有 HTTP 409 的 `import_queue_full` 和 HTTP 504 的 `import_queue_timeout` 明确表示本次导入未执行，可稍后安全重试。** 请同时检查状态码和 `code`，避免重放结果不明的请求。

## 异常处理

文件导入的单项失败、OAuth 登录失败和整次请求失败都使用 `error` 字符串。上游提供明确原因时，接口保留可安全展示的文字，移除宿主名称，并用 `[redacted]` 遮盖识别到的账号、代理凭据、令牌和内部地址。例如，`magpie error：xxxx` 返回 `error：xxxx`。未取得可用原因时返回通用提示。请按 HTTP 状态码、`status` 和 `proxy_bound` 判断结果，错误文案可能随上游版本改变。

- 录入和保存代理分两步执行。若写入绑定失败，插件会尝试撤销本次代理变更。已被其他操作修改的代理或已被引用的新代理会保留。登录或导入成功但 `proxy_bound=false` 时，请在 Grace 账号管理中核对或重新设置代理。已有登录不会因绑定失败被删除，无需重放凭据。
- 其他 HTTP 409 可能表示登录冲突、操作正在进行或代理配置已改变。先核对会话和配置，再决定是否继续。
- 遇到其他 504、连接中断或服务异常时，先查询会话和账号列表。宿主可能已经写入登录信息，请勿自动重试导入或重复提交回调。其他错误见[通用 HTTP 约定](../README.md#请求与响应)。
