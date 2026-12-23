# agy-cli 账号接口

[对外 API 目录](../README.md) · [认证与请求格式](../README.md#请求与响应) · [返回插件说明](../../../README.md)

本机默认基础地址为 `http://127.0.0.1:3487/v1/agy`。以下路径均相对此地址。[远程调用](../README.md#跨服务器访问)时使用独立的远程端口或 HTTPS 反向代理地址。使用前请在「插件设置 → 对外 API」中启用服务，所有请求都要携带 Grace API Key。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /proxies` | [筛选和分页查询命名代理](#代理筛选与分页) |
| `GET /accounts` | [筛选和分页查询账号](#账号筛选与分页)，查看[官方额度与网关冷却](#官方额度与网关冷却) |
| `POST /accounts/refresh` | [刷新单个账号的官方额度](#刷新单个账号的官方额度)，直接取得最新窗口 |
| `POST /oauth/start` | 发起 Google 登录 |
| `GET /oauth/{session_id}` | 查询授权链接及登录结果 |
| `POST /oauth/{session_id}/callback` | 提交授权码或完整回调地址 |
| `POST /oauth/{session_id}/cancel` | 取消尚未完成的授权 |
| `POST /accounts/import` | 导入登录文件并绑定账号代理 |

## 选择录入方式

发起 OAuth 或将文件交给宿主验证，需要 Magpie 0.1.7015 及以上，并启用 agy-cli 0.1.275 及以上。详见[版本检查与配置](../README.md#启用与密钥管理)。

| 你的需求 | 调用方式 |
| --- | --- |
| 有 agy 登录文件或兼容的刷新令牌 | [文件导入](#文件导入)。一次请求共用一个代理，按账号检查结果。 |
| 需要在浏览器中交互授权 | [OAuth 新增账号](#oauth-新增账号)。先取得授权链接，再提交授权码或回调地址。 |
| 上次提交断线，想确认账号和代理 | 先[查询账号](#查询代理和账号)，再按[排队与重试](#排队与重试)判断是否需要重试。 |

**文件导入不能保证替换已有凭据。** Grace 在本机匹配到已有账号时返回 `exists`，跳过新令牌的验证和替换。即使宿主返回 `updated`，也可能复用了旧登录。请先了解[去重与重复导入](#去重与重复导入)。

## 查询代理和账号

### 代理筛选与分页

**兼容性变更** `GET /proxies` 现在默认只返回前 100 条。需要全部代理的调用方请从 `page=1` 开始逐页请求，直到响应中的 `page × pageSize >= total`。每条记录仍只包含代理 ID 和名称。

| 查询参数 | 规则 |
| --- | --- |
| `page` | 正整数，默认 `1`。 |
| `pageSize` | 正整数，默认 `100`，超过 `1000` 时按 `1000` 返回。 |
| `q` | 按名称包含的文字筛选，去除查询词首尾空白并忽略大小写。只搜索代理名称。 |
| `proxy_id` | 精确匹配代理 ID，区分大小写，不带 `@`。 |

`q` 和 `proxy_id` 可省略或只传一个，均可搭配分页参数。未知参数、重复参数、空值、同时指定两个筛选条件或无效分页值会返回 HTTP 400。

```http
GET /v1/agy/proxies?page=2&pageSize=50
GET /v1/agy/proxies?q=tokyo&page=1&pageSize=10
GET /v1/agy/proxies?proxy_id=px123
```

结果按代理保存顺序排列，先筛选再分页。`total` 是匹配总数，`data` 是当前页。无匹配或超出末页时返回 HTTP 200 和空数组 `data`。以下是按 ID 查询的响应示例。

```json
{"data":[{"id":"px123","name":"东京"}],"total":1,"page":1,"pageSize":100}
```

### 账号筛选与分页

**兼容性变更** `GET /accounts` 现在默认只返回前 100 条。以前一次读取全部账号的调用方需要逐页请求。所有成功响应都包含 `data`、`total`、`page` 和 `pageSize`。

| 查询参数 | 规则 |
| --- | --- |
| `page` | 正整数，默认 `1`。 |
| `pageSize` | 正整数，默认 `100`。超过 `1000` 时按 `1000` 返回。 |
| `user` | 精确匹配原登录名，去除首尾空白并忽略大小写。显示名称和别名不参与匹配。 |
| `account_id` | 精确匹配 Grace 账号 ID，即账号列表的 `id` 或文件导入结果的 `account_id`。 |
| `pin` | 精确匹配包含供应商前缀的[网关标识](#指定网关请求使用的账号)，区分大小写。 |

三个筛选参数可省略或只传一个，均可搭配分页参数。未知参数、重复参数、空值、同时指定多个筛选条件或无效分页值会返回 HTTP 400。请对参数值进行 URL 编码，邮箱中的 `+` 应写成 `%2B`。

```http
GET /v1/agy/accounts?page=2&pageSize=50
GET /v1/agy/accounts?user=team%2Bdev%40example.com
GET /v1/agy/accounts?account_id=abc123
GET /v1/agy/accounts?pin=agy-cli%2F0123456789abcdef
```

结果按本机账号快照的原有顺序排列，先筛选再分页。`total` 是筛选后的总条数，`data` 只包含当前页。从 `page=1` 开始，保持筛选条件和每页条数不变，逐次将页码加一，直到响应中的 `page × pageSize >= total`。请使用响应中的实际 `pageSize` 计算。

无匹配时返回 HTTP 200 和空列表。请求超出末页时 `data` 同样为空，但 `total` 仍是筛选后的总数。按 `pin` 查询时，网关不可用、标识不匹配或无法唯一匹配都会返回空列表。请改用 `user` 或 `account_id` 核对账号。

```json
{"data":[],"total":0,"page":1,"pageSize":100}
```

以下是 `GET /accounts?account_id=abc123` 的响应示例。假设查询时间为 `2026-12-18T10:00:00Z`。

```json
{
  "data": [
    {
      "id": "abc123",
      "user": "user@example.com",
      "name": "工作账号",
      "plan": "Google AI Pro",
      "on": true,
      "proxy_id": "px123",
      "proxy_name": "东京",
      "pin": "agy-cli/0123456789abcdef",
      "quota_updated_at": "2026-12-18T09:55:00.000Z",
      "quota_windows": [
        {
          "pool": "Gemini",
          "name": "5 hours",
          "span_seconds": 18000,
          "models": ["gemini-3.8-flash", "gemini-4-argon"],
          "used": 62.5,
          "remaining": 37.5,
          "exhausted": false,
          "resets_at": "2026-12-18T12:00:00.000Z",
          "stale": false
        },
        {
          "pool": "Claude & GPT",
          "name": "7 days",
          "span_seconds": 604800,
          "models": ["claude-opus-5-5", "gpt-oss-120b"],
          "used": 100,
          "remaining": 0,
          "exhausted": true,
          "resets_at": "2026-12-21T09:00:00.000Z",
          "stale": false
        }
      ],
      "cooldown_source": "live",
      "cooldowns": [
        {
          "reason": "rate",
          "by": "retry-after",
          "model": "gemini-3.8-flash",
          "until": "2026-12-18T10:02:00.000Z",
          "status": 429
        }
      ]
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 100
}
```

`user` 是原登录名，`name` 是可修改的显示名称，`on` 表示账号开关。查询结果来自当前实例的本地记录，不验证令牌是否有效。

账号查询、文件导入结果和 OAuth 完成响应中的 `plan` 依次取自该账号的登录记录、对应登录槽的 `metadata.plan`、同一供应商和原登录名下的额度快照 `quota.plan`。只采用非空字符串，均未知时返回 `""`。读取这些字段不会触发额外的额度刷新。空值不能用来判断账号是否为免费套餐。

`proxy_id` 按账号、供应商、全局的优先级取值。命名代理返回 ID，显式直连返回 `direct`，环境代理、系统默认或未命名的地址可能返回 `null`。查询结果无法区分同一代理是账号单独绑定还是继承而来。模型级代理仍可覆盖账号默认选择。

`proxy_name` 是上述 ID 对应的已保存代理名称，与 `GET /proxies` 的 `name` 一致。直连、未命名或对应代理已删除时为 `null`。账号自身的显示名称仍在 `name` 中。

### 官方额度与网关冷却

账号列表和[单账号刷新](#刷新单个账号的官方额度)返回相同格式的 `quota_updated_at` 和 `quota_windows`。网关冷却信息仅在账号列表返回。时间均为 ISO 8601 格式的 UTC 时间。**查询不会主动刷新官方额度。** 即使对话成功且网关已记录 Token 用量，官方额度仍可能停留在上次读数。

`quota_updated_at` 是本机最近一次成功读取该账号官方额度的时间，未知时为 `null`。额度快照缺失或不可读时，`quota_windows` 为 `[]`。每个窗口的字段如下。

| 字段 | 含义 |
| --- | --- |
| `pool`、`name`、`span_seconds` | 额度池、窗口名称和时长（秒）。时长未知时为 `null`。 |
| `models` | 宿主列出的适用模型 ID。空数组表示没有可用的模型清单，不能据此判断覆盖范围。 |
| `used`、`remaining`、`exhausted` | 已用和剩余均为 0 到 100 的百分数。已用达到 100 时 `exhausted` 为 `true`。读数未知或已过期时，三个字段均为 `null`。 |
| `resets_at`、`stale` | 重置时间和读数是否过期。只要重置时间有效，即使额度尚未耗尽或时间已过也会返回，未知时为 `null`。过期窗口需等待读取，不能按满额处理。 |

`cooldowns` 只含仍有效的网关冷却，不含历史通知。`model` 为 `null` 表示整个账号受限，否则只影响指定模型。`reason` 表示原因，`by` 表示网关确定冷却时长的依据，`until` 是冷却结束时间，`status` 是上游 HTTP 状态码（整数），未知时为 `null`。

**请分开判断 `resets_at` 和 `until`。** 前者是官方窗口的重置时间，后者是网关的冷却截止时间。常见的 `reason` 有 `quota`（额度耗尽）、`rate`（限流）、`verify`（待验证）和 `restricted`（受限）。单独一个 HTTP 429 不能说明整个账号额度耗尽。

对额度耗尽，`by=resets` 表示网关识别到了上游的重置时间，`window` 表示参考了适用窗口，`retry-after` 表示参考了重试提示，`quota` 表示采用供应商配置或默认冷却（默认 15 分钟）。本机冷却上限也可能缩短实际等待时间。正常推理的 Token 统计不包含官方窗口的用量百分比。

| `cooldown_source` | 冷却数据来源 |
| --- | --- |
| `live` | 实时读取。优先使用已配置的本机网关管理接口，也可通过配置的 Magpie Web 查询供应商状态。 |
| `file` | 回退到本机冷却快照。宿主只保存部分冷却，空列表不能排除其他限制。 |
| `unavailable` | 无法获取实时状态，且快照缺失或不可读。此时 `cooldowns` 为空，实际冷却状态未知。 |

按模型筛选时，先检查 `on`，再排除账号级冷却和目标模型的冷却，最后检查目标模型适用的各个额度窗口。任一适用窗口耗尽都可能限制请求，多个窗口的百分比不能相加。上例中 Gemini 池仍有 37.5% 额度，但 `gemini-3.8-flash` 暂时被限流。另一个池的周额度耗尽不影响 Gemini。

### 刷新单个账号的官方额度

`POST /v1/agy/accounts/refresh` 在当前请求内等待刷新结果。响应直接包含该账号的额度窗口，无需再调用 `GET /accounts`。此操作与插件账号列表的「刷新」共用同一流程，读取官方额度，不重新计算网关 Token 用量。

请求体只接受一个字段 `account_id`，值为非空字符串。使用账号列表的 `data[].id`、文件导入的 `results[].account_id` 或 OAuth 完成时的 `account_id`。请勿传入邮箱、网关 `pin` 或账号数组。

```bash
curl -sS 'http://127.0.0.1:3487/v1/agy/accounts/refresh' \
  -H "Authorization: Bearer $GRACE_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"account_id":"abc123"}'
```

刷新成功时，`quota_updated_at` 和 `quota_windows` 来自同一次刷新后的快照，字段、单位和空值规则与[账号列表的官方额度](#官方额度与网关冷却)一致。以下示例假定刷新时间为 `2026-12-22T03:00:00Z`。

```json
{
  "account_id": "abc123",
  "outcome": "updated",
  "quota_updated_at": "2026-12-22T03:00:00.000Z",
  "quota_windows": [
    {
      "pool": "Gemini",
      "name": "5 hours",
      "span_seconds": 18000,
      "models": ["gemini-3.8-flash", "gemini-4-argon"],
      "used": 62.5,
      "remaining": 37.5,
      "exhausted": false,
      "resets_at": "2026-12-22T05:00:00.000Z",
      "stale": false
    }
  ]
}
```

**HTTP 200 时先检查 `outcome`。** 只有 `updated` 表示取得了新读数。即使刷新成功，也应逐个检查窗口的 `stale` 和 `remaining`。

| `outcome` | 含义 |
| --- | --- |
| `updated` | 该账号的额度读取时间已推进，返回最新窗口。 |
| `unchanged` | 未取得更新的读数，例如短时间内重复刷新。额度百分比相同也可能是新读数，应以读取时间为准。 |
| `failed` | 网关报告该账号读取失败，或本机记录了新的失败。 |

后两种结果仍返回最近保存的额度快照。没有快照时，`quota_updated_at` 为 `null`，`quota_windows` 为 `[]`。请勿将空窗口当作满额。当前宿主对同一账号的刷新有 30 秒间隔，建议至少间隔 30 秒再试。网关请求超时为 40 秒，请为客户端和反向代理留出额外时间。

| HTTP 状态码 | 处理方式 |
| --- | --- |
| 400、415 | 检查 `account_id` 和 JSON 请求格式。 |
| 409 | 账号不存在、已变更或正在单独或批量刷新。核对账号 ID 或等待当前刷新结束。 |
| 502、503 | 网关拒绝请求、响应异常或未能及时响应。先检查网关及账号状态。 |

认证和其他错误见[请求与响应](../README.md#请求与响应)。

### 指定网关请求使用的账号

账号查询的 `data[].pin`、文件导入的 `results[].pin` 和 OAuth 完成时的 `pin` 都来自 Magpie 网关账号列表。Grace 按实际供应商和原登录名唯一匹配账号，原样返回网关提供的字符串。**不要用 Grace 的 `id` 或 `account_id` 拼接 `pin`**，它们可能与网关的账号 ID 不同。

向 Magpie 网关发送模型请求时，用有相应权限的网关密钥认证，并将返回的 `pin` 作为 `X-Magpie-Account` 请求头的值。下面使用上方查询结果指定账号。

```http
Authorization: Bearer <MAGPIE_GATEWAY_KEY>
X-Magpie-Account: agy-cli/0123456789abcdef
```

Grace API Key 仅供调用 Grace 接口。若登录名在候选账号中唯一，网关也接受原登录名 `user`。指定账号无法服务时，网关不会自动改用其他账号。

调用方可按实例和账号 ID 保存 `pin`，无需每次推理前查询。网关暂不可用、查询超过 3 秒、无法唯一匹配或无法确认账号身份时，`pin` 为 `null`。可稍后查询 `GET /accounts`，无需重新导入或授权。取得 `pin` 不代表登录凭据已通过验证。

### 录入返回的账号信息

OAuth 的 `status=done` 响应和文件导入的每条 `results[]` 使用相同的账号字段。录入时即可读取套餐和代理，无需再请求账号列表。

| 字段 | 含义 |
| --- | --- |
| `account_id`、`user` | 对应 `GET /accounts` 的 `id` 和原登录名。无法确认身份时省略这两个字段。 |
| `plan` | 与[账号查询](#账号筛选与分页)采用相同的套餐来源和优先级。未知时为 `""`。 |
| [`pin`](#指定网关请求使用的账号) | 网关账号标识，无法获取时为 `null`。 |
| `proxy_id` | 核对账号时实际生效的默认代理，按账号、供应商、全局顺序读取。返回命名代理 ID、`direct` 或 `null`，不返回代理地址。 |
| `proxy_name` | 与该账号的 `proxy_id` 对应的已保存名称。直连或无法匹配命名代理时为 `null`。 |
| `proxy_bound` | 是否已确认本次指定的账号级绑定。为 `false` 时仍可能返回原有或继承的代理，即使 ID 与请求相同，也不能据此判定绑定成功。 |

无法确认身份或导入失败时，`plan` 为 `""`，`pin`、`proxy_id` 和 `proxy_name` 为 `null`，`proxy_bound` 为 `false`。

如需对照原始数据，可用有权查询账号的网关密钥访问 Magpie 网关的 `GET /v1/magpie/accounts?provider=agy-cli`。若实际供应商 ID 为 `agy-cli-plugin`，请相应替换查询参数。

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

传入 `proxy` 对象时，Grace 会在文件导入入队前或发起 OAuth 前，同时检查已保存和已预留的代理名，并立即在内存中预留选定的名称。仅提交刷新令牌、未提供邮箱时也会检查。名称比较忽略首尾空白和大小写。

**名称已被其他连接占用时，Grace 自动追加数字编号并继续录入。** 例如，已有 `东京`，请求 A 预留了 `东京 (1)`，另一个连接的请求 B 就会使用 `东京 (2)`，即使 B 先完成也一样。若提交的名称本身带有编号且已被占用，则从下一个编号开始查找。执行和写入时会再次核对磁盘上的配置和内存预留，避免覆盖其他操作的修改。请以录入结果的 `proxy_name` 为准。

同一插件进程的本机和远程入口、文件导入及 OAuth 共用预留记录。请求完成、失败、被拒绝、排队取消或超时，以及 OAuth 会话结束或过期时，Grace 释放对应预留。已提交给宿主的导入即使断开连接，也会在处理完绑定后释放。预留记录不写入磁盘，重启后清空。若名称尚未保存且没有其他请求占用，后续请求可以再次使用它。

协议、主机、端口和凭据均相同的连接复用原 ID。该连接自己的名称不算冲突。若最终名称改变，所有引用该 ID 的配置都会看到新名称。如果本机已有多个完全相同的连接，Grace 无法确定要复用的 ID，仍会返回 HTTP 400。此时请在「代理管理」中核对，或直接指定 `proxy_id`。

**确认有账号录入成功且能匹配到该账号后，才会新增或更名代理。** 文件全部导入失败、OAuth 失败或取消时不会改动代理列表。部分文件成功时，仅为成功的账号绑定同一个代理。已有账号再次导入成功，也会应用本次代理选择，包括显式直连。

传入全新代理时，OAuth 等待授权期间和全部导入失败时的 `proxy_id`、`proxy_name` 均为 `null`。已有代理在更名提交前返回原 ID 和原名称。直连返回 `"proxy_id": "direct"` 和 `"proxy_name": null`。判断绑定是否成功请检查 `proxy_bound`。

## OAuth 新增账号

### 1. 发起登录

调用 `POST /oauth/start` 会发起真实登录。请确认调用方有权添加该账号。Grace 使用「添加另一个 Google 账号」方式，每个会话使用各自的代理和授权链接。请将授权码或回调地址提交给对应的 `session_id`，各会话可按任意顺序完成。若在 Magpie 原生页面发起使用共享钥匙串的登录，宿主仍可能取消已有授权。

```json
{"proxy_id":"px123"}
```

正常响应如下。

```json
{
  "session_id": "d608d77b-60c5-4b97-804b-43e31ed5c204",
  "status": "waiting",
  "proxy_id": "px123",
  "proxy_name": "东京",
  "auth_url": "https://accounts.google.com/..."
}
```

### 2. 获取授权链接

保存 Grace 返回的 `session_id`。若处于 `installing` 或 `waiting` 但尚无 `auth_url`，轮询 `GET /oauth/{session_id}`。拿到链接后，用户在自己的浏览器打开 `auth_url`，按 Google 提示完成授权。服务器端登录流程会将所选代理传给 agy-cli，用户浏览器使用自身的网络设置。收到 `done`、`failed` 或 `canceled` 后停止轮询。

### 3. 提交回调

调用 `POST /oauth/{session_id}/callback`，提交单行授权码或完整回调地址，任选一种。转交给 Magpie Web 的 `{"url":"…"}` 请求体最多 16 KiB。

```json
{"code":"<授权码>"}
```

```json
{"url":"<浏览器完成授权后显示的地址>"}
```

### 4. 确认结果或取消

检查回调响应，或调用 `GET /oauth/{session_id}`。只有 `status=done` 且 `proxy_bound=true` 时，才能确认登录和代理绑定均已完成。回调超时或仍返回 `waiting` 时，先查询该会话，不要反复提交授权码。若会话已失效，先核对账号列表。

```json
{"session_id":"d608d77b-60c5-4b97-804b-43e31ed5c204","status":"done","user":"user@example.com","account_id":"abc123","plan":"Google AI Pro","pin":"agy-cli/0123456789abcdef","proxy_id":"px123","proxy_name":"东京","proxy_bound":true}
```

会话完成后，回调和轮询都返回完成时保存的[账号信息](#录入返回的账号信息)。若套餐或网关标识稍后才可用，请用 `GET /accounts?account_id=...` 查询最新值。

| `status` | 含义 |
| --- | --- |
| `installing` | 宿主正在准备 agy CLI，请等待。 |
| `waiting` | 等待用户授权。取得 `auth_url` 后再提交回调。 |
| `done` | 登录成功，检查 `proxy_bound`。 |
| `failed` | 登录失败，检查 `error` 和 agy-cli 状态。 |
| `canceled` | 授权已取消。 |

调用 `POST /oauth/{session_id}/cancel` 可取消等待中的授权，无需请求体。会话已结束时，重复回调或取消会返回已保存的最终结果，不会撤销已完成的登录。每个会话独立等待 10 分钟，结束后最终结果最多保留 10 分钟。新登录不会替换已完成的结果。重启会使会话失效。

单个 Grace 实例默认最多同时处理 **8 个授权会话**，含正在发起的登录。可用 [`AGY_CLI_OAUTH_CONCURRENCY`](../README.md#录入并发) 调整。名额已满或已有会话处于 `installing` 时，`POST /oauth/start` 返回 HTTP 409，不进入队列。同一会话正在处理请求时，重复操作也会返回 HTTP 409，请稍后查询该会话。其他会话和文件导入可同时进行。

新代理在 OAuth 期间以连接地址传给本机 Magpie。授权成功后，宿主可能先将地址保存到账号或首次登录的供应商默认配置中，Grace 随后会将本次登录保存的地址替换为命名代理引用。若此时宿主重启或写入冲突，需核对账号绑定。私有配置和备份可能包含代理凭据，请限制文件访问权限。

## 文件导入

完整路径为 `POST /v1/agy/accounts/import`。发送 JSON 对象，包含 `files` 数组和[一种代理选择](#指定代理)。**一个请求只能指定一个代理。** Grace 会把代理或直连选择随文件传给宿主用于首次校验。若宿主拒绝请求，Grace 不会改用默认代理重试。

**入队前检查代理。** 只要有一条记录需要交给宿主，Grace 就会用本批的 `proxy` 或 `proxy_id` 通过服务器上的 `curl` 访问 `https://api64.ipify.org`。收到 HTTP 200 和有效的 IPv4 或 IPv6 地址才算成功。每轮超时 10 秒，失败后最多重试两次，不会改用直连。直连、全部在本机匹配的导入和 OAuth 跳过此检查。

三次检查都失败时，整批返回 HTTP 400，不入队、不提交账号文件，也不写入代理或绑定。例如，代理名为 `东京` 时返回 `{"error":"代理东京不可用"}`。传入代理对象时，错误中使用[预留后的名称](#指定代理)。排队期间若指定的 `proxy_id` 对应的配置发生变化，接口返回 HTTP 409，请核对后重新提交。

支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H。代理组按[代理管理的测试规则](../../../README.md#测试已保存的代理)检查成员，任一成员可用即通过。插件无法直接检查宿主管理的 SSH 隧道，单独指定 SSH 代理会返回代理不可用。

需要不同代理时，可按代理分组并发提交。例如，账号 A 指定 `proxy_id: "px123"`，账号 B 指定 `proxy_id: "direct"`，分别发起两个请求即可，无需等 A 返回再提交 B。需要将每条失败结果准确关联到输入账号时，建议每次请求只提交一条账号记录。

[请求示例](#请求示例) · [登录文件字段](#登录文件字段) · [文件格式与限制](#文件格式与限制) · [去重与重复导入](#去重与重复导入) · [判断导入结果](#判断导入结果) · [排队与重试](#排队与重试)

### 请求示例

以下示例假定已将 Grace API Key 放入环境变量 `GRACE_API_KEY`。替换代理 ID、邮箱和令牌后，将完整请求体保存为仅调用方可读的 `request.json`。用完请删除临时文件，不要将它提交到代码仓库。

```json
{
  "proxy_id": "px123",
  "files": [
    {"token":{"refresh_token":"<示例占位符>"},"id_token_email":"user@example.com"}
  ]
}
```

```bash
curl -sS 'http://127.0.0.1:3487/v1/agy/accounts/import' \
  -H "Authorization: Bearer $GRACE_API_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @request.json
```

也可以直接提交代理对象。下面这批账号共用同一个代理，第二条只提供刷新令牌。

```json
{
  "proxy": {
    "name": "东京",
    "protocol": "socks5",
    "host": "proxy.example.com",
    "port": 1080,
    "username": "<代理用户名>",
    "password": "<代理密码>"
  },
  "files": [
    {"token":{"refresh_token":"<令牌 A>"},"id_token_email":"user@example.com"},
    {"token":{"refresh_token":"<令牌 B>"}}
  ]
}
```

### 登录文件字段

下表中的路径相对于一条 agy 登录记录，例如 `files[0]`。

| 字段 | 类型与要求 | 用途 |
| --- | --- | --- |
| `token.refresh_token` | 必填，非空字符串 | 与 agy 兼容的 Google 刷新令牌。不能把 `refresh_token` 直接放在记录顶层。其他 OAuth 客户端签发的令牌可能无法使用。 |
| `id_token_email` | 可选，字符串，已知时建议填写 | 该令牌所属 Google 账号的真实邮箱，与 `token` 同级。不要填账号别名、ID Token 或猜测的邮箱。 |
| `token.access_token` | 可选，字符串 | 原文件中的访问令牌，不能单独用于导入。 |
| `token.expiry` | 可选，时间字符串，如 `2026-12-18T10:00:00Z` | 访问令牌的过期时间。未提供有效时间时，agy 会按已过期处理并尝试续期。 |

只知道刷新令牌时，可以像示例中的第二条那样省略邮箱。顶层填 `email` 或在 `token` 内填 `id_token_email` 都不能代替记录顶层的 `id_token_email`。

**调用方必须先核对邮箱和令牌的归属。** 插件信任已通过 Grace API Key 认证的调用方。邮箱填错或映射过期，可能导致另一个已有账号被改绑代理。请先用 `GET /accounts` 核对当前的 `id` 和 `user`。本机匹配只检查刷新令牌是否为非空字符串，不验证令牌持有人或登录是否仍然有效。

### 文件格式与限制

- `files` 必须是含 1–100 个元素的数组。每个元素可以是解析后的对象、数组、JSON 文件文本，或以 `go-keyring-base64:` 开头的 Base64 编码 JSON 文本。不要传服务器文件路径、裸令牌字符串或 OAuth 回调地址。
- 兼容已退役 Antigravity 插件的登录记录。该格式要求 `type` 为 `oauth`，`refresh` 为字符串，取第一个 `|` 前的非空部分作为刷新令牌。邮箱优先取 `accountId`，其次取 `metadata.email`，可选字段 `access` 和 `expires` 分别为访问令牌和过期时间戳（毫秒）。
- 每个元素从自身开始，最多向下查找两层对象或数组。任一元素无法解析或找不到支持的登录记录时，整次请求在转交宿主前失败。一个元素内若混有无法识别的子项，这些子项可能被忽略。
- 一次最多 100 条可识别的账号记录，**去重前计数**。整个 JSON 请求和转交宿主的请求各不超过 8 MiB。转交时文件会序列化为字符串，转义后仍可能超限，请分批提交。

### 去重与重复导入

同一请求内，刷新令牌去除首尾空白后去重，仅保留首次出现的记录。后一条补充的邮箱不会合并，请将信息最完整的记录放在前面。同时符合旧版和原生格式的记录按旧版处理。

Grace 只用 agy 原生记录顶层的 `id_token_email` 匹配本机可见的 agy-cli 登录名 `user`，去除首尾空白并忽略大小写。该登录必须有对应的插件认证记录。账号别名不参与匹配。匹配成功时返回本机保存的登录名，保留原有凭据。

| 去重后的记录 | 处理方式 |
| --- | --- |
| 全部在本机匹配 | 跳过导入队列和 Magpie Web 导入，直接核对账号代理，仅向本机网关查询 `pin`。即使队列已满也可处理。 |
| 邮箱未匹配、遗漏邮箱或使用旧版 Antigravity 格式 | 进入导入队列，轮到执行时重新匹配。仍需宿主处理的记录交给 Magpie Web。 |
| 同一批既有匹配项也有未匹配项 | 整批按一个请求排队。执行时只向 Magpie Web 发送未匹配项，随后合并本机匹配项和上游成功项，统一绑定一次代理。队列已满或排队超时时，整批都不会写入账号或代理。 |

若排队期间其他请求已录入相同邮箱，执行时会复用该登录。若原先匹配的账号消失或 ID 改变，整批返回 HTTP 409，不会将该项凭据转交宿主或改绑到替代账号。请重新查询账号列表并核对身份。

宿主可能复用已有登录，也可能在独立目录中校验凭据。缺少邮箱时，agy-cli 会尝试识别账号。无法识别时可能重复添加或无法确认代理绑定。

若账号已经显式绑定同一代理，无需重写账号配置。仅从供应商或全局继承同一代理时，Grace 会写入账号级绑定。更换代理或提交新名称时，仍遵循[代理检查与更名规则](#指定代理)。绑定前会核对账号和代理，遇到身份变化或写入冲突时请检查 `proxy_bound`。

**跨请求没有按刷新令牌去重的保证，也不支持 `Idempotency-Key`。** 相同请求发送两次会分别处理。只想检查上次是否成功时，先查询账号列表。只想更换已有账号的代理时，可在 Grace 账号管理中操作，无需再次提交凭据。

### 判断导入结果

HTTP 200 可能表示全部成功、部分成功或全部失败。本机匹配与排队导入使用相同的结果格式。请逐项读取 `results[]` 中的[账号信息](#录入返回的账号信息)。

若全部在本机匹配，响应中的 `verification_proxy` 为 `skipped`。

```json
{
  "proxy_id": "px123",
  "proxy_name": "东京",
  "verification_proxy": "skipped",
  "results": [
    {"status":"exists","user":"user@example.com","account_id":"abc123","plan":"Google AI Pro","pin":"agy-cli/0123456789abcdef","proxy_id":"px123","proxy_name":"东京","proxy_bound":true}
  ]
}
```

以下混合批次请求绑定 `px123`。第一个账号已存在且身份已确认，但未能确认代理绑定。第二个账号新增并绑定成功，第三条导入失败。

```json
{
  "proxy_id": "px123",
  "proxy_name": "东京",
  "verification_proxy": "requested",
  "results": [
    {
      "status": "exists",
      "account_id": "abc123",
      "user": "user@example.com",
      "plan": "Google AI Pro",
      "pin": "agy-cli/0123456789abcdef",
      "proxy_id": "direct",
      "proxy_name": null,
      "proxy_bound": false,
      "error": "账号已存在，未能确认代理绑定，请核对"
    },
    {"status":"added","user":"new@example.com","account_id":"abc789","plan":"","pin":null,"proxy_id":"px123","proxy_name":"东京","proxy_bound":true},
    {"status":"failed","plan":"","pin":null,"proxy_id":null,"proxy_name":null,"proxy_bound":false,"error":"invalid_grant: Token has been expired or revoked."}
  ]
}
```

顶层 `proxy_id` 和 `proxy_name` 表示整批选择或保存的代理。请用 `results[].proxy_id` 和 `results[].proxy_name` 读取每个账号的实际代理，用 `results[].proxy_bound` 判断绑定是否成功。上例中第一项仍为直连，第二项已绑定 `px123`，即使暂时没有 `pin`。

**兼容性变更** `verification_proxy` 的 `requested` 取代了 `provider_default`，表示 Grace 已将指定代理或直连选择随本批文件传给宿主。宿主可能复用已有登录，该字段不保证每条记录都发起了网络请求。全部在本机匹配时仍返回 `skipped`。

| `results[].status` | 含义 | 调用方处理 |
| --- | --- | --- |
| `added` | 宿主新增了登录记录 | 检查 `proxy_bound`。 |
| `updated` | 宿主将本次登录保存到已有账号 | 检查 `proxy_bound`。不能据此认定令牌已更换。 |
| `exists` | Grace 在本机匹配到已有账号，或宿主报告账号已存在 | 检查 `proxy_bound`。该状态不证明新令牌有效。 |
| `failed` | 该项导入失败 | 查看 `error`，核对凭据和校验时使用的网络。修复后只重提已确认失败的记录。 |

**只有单项状态属于 `added`、`updated`、`exists` 之一且 `proxy_bound=true`，才能确认录入与绑定均已完成。** 此时可保存 `account_id` 和 `user` 供后续查询。入队前的检查只确认当时能通过代理访问 ipify，绑定成功不保证代理持续可用。

导入成功但 `proxy_bound=false` 表示已有登录或已完成录入，绑定未确认。该项带有 `error`。如果仍能确认账号身份，即使绑定失败也会返回 `user` 和 `account_id`。若其他登录使文件版本变化，且能确认本地写入尚未发生，Grace 会重新核对账号 ID、登录位置、代理和账号绑定，再尝试该次本地写入，最多重试 3 次。Grace 不会重放登录或导入请求，也不会将本机匹配项交给宿主重新导入。先在 `GET /accounts` 或插件页面核对，再决定是否手动修复绑定。

`results` 按处理后的账号返回，一个文件可能含多条记录，重复令牌也可能被合并。**不要用数组下标把结果与文件一一对应。** 失败项没有原始文件下标，也可能没有邮箱。需要明确追踪每个账号时，请在调用方保存请求与业务记录的对应关系，并分账号提交。

### 排队与重试

只有 `POST /accounts/import` 会排队。只要有一条未匹配记录，[整批按一个请求处理](#去重与重复导入)。本机和远程入口默认合计最多同时提交 4 个请求，agy-cli 在所有请求间共享 4 个账号验证名额。可用 [`AGY_CLI_IMPORT_CONCURRENCY`](../README.md#录入并发) 调整。OAuth 授权和文件导入互不占用对方的名额，`GET /accounts` 和 `GET /proxies` 无需排队。

如果两批需要校验的记录有相同邮箱或刷新令牌，后一批会等待前一批处理完。仍有空闲名额时，其他独立请求可以先执行。并发请求的完成顺序可能与提交顺序不同。同一批中同一邮箱的多条记录按顺序处理，首次成功后复用该登录。

在「插件设置 → 文件导入等待队列」点击「保存队列设置」后，以下两项立即生效。

| 设置 | 默认值 | 对请求的影响 |
| --- | --- | --- |
| `queue_limit` | 40 个 | 只计算等待中的请求，不含正在执行的请求。升级时保留已保存的上限。调低后保留已排队的请求，设为 `0` 不再接受新的等待请求。 |
| `queue_timeout_seconds` | 300 秒 | 最长等待时间，取 1 到 86400 的整数。已排队的请求从原入队时刻按新值计算，调低后可能立即超时。执行中的导入不受影响。 |

请求会保持原连接，轮到后执行并返回导入结果。接口不返回排队任务 ID，队列仅保存在内存中，重启后不恢复。客户端和反向代理的[超时设置](../README.md#导入超时)应覆盖等待与执行时间。

**客户端超时不代表导入已取消。** 排队时检测到连接断开，插件会移除该请求。若反向代理未传递断开信号，或本机绑定、宿主导入已经开始，操作仍可能完成。请按以下顺序处理结果不明的请求。

1. 用 `GET /accounts` 按已知的账号 ID 或邮箱查找记录，并核对 `proxy_id`。请求可能仍在执行，首次查询没有记录时不要立即重提。
2. 若账号原本就存在，列表只能确认当前状态，无法证明本次导入是否执行或令牌是否更新。若只需修复代理绑定，请在插件中处理。
3. 若无法确定哪些账号已成功，请先人工核对。不要让 HTTP 客户端在断线或任意 5xx 后自动重放整批请求。

队列已满时返回 HTTP 409。上限设为 `0` 时，需要等待的请求也会收到同一错误码。下例中已有 40 个请求等待。

```json
{
  "error": "文件导入等待队列已满（当前等待 40 个，上限 40 个）。本次请求未入队，也未执行导入，请稍后重试。",
  "code": "import_queue_full",
  "queue_limit": 40,
  "queue_waiting": 40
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
