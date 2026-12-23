# Grace 对外 API

[返回插件说明](../../README.md) · [插件设置](../../README.md#插件设置)

对外 API 供服务端程序调用，默认关闭。启用后，默认只提供本机入口 `http://127.0.0.1:3487/v1`。在基础地址后添加 `/agy/accounts` 即可查询账号。也可单独开启[远程访问](#跨服务器访问)。

| 模块 | 路径前缀 | 功能 |
| --- | --- | --- |
| [agy-cli 账号](agy/accounts.md) | `/v1/agy` | 查询账号、额度窗口、冷却和命名代理，通过 Google OAuth 或文件录入账号并指定代理 |

**兼容性变更** [代理列表](agy/accounts.md#代理筛选与分页)和[账号列表](agy/accounts.md#账号筛选与分页)均默认返回第 1 页，每页 100 条。以前通过一次 `GET /v1/agy/proxies` 读取全部代理的程序也需要改为逐页请求，直到响应中的 `page × pageSize >= total`。

每条账号记录包含[官方额度与网关冷却](agy/accounts.md#官方额度与网关冷却)。查询不会主动刷新官方额度。调用 [`POST /v1/agy/accounts/refresh`](agy/accounts.md#刷新单个账号的官方额度) 可按 `account_id` 刷新单个账号，直接取得与账号列表格式一致的额度更新时间和窗口。请检查 `outcome` 是否为 `updated`。

文件导入的 `results[]` 和 OAuth 的 `status=done` 响应直接返回[套餐、网关标识和实际代理](agy/accounts.md#录入返回的账号信息)。需要[指定网关请求使用的账号](agy/accounts.md#指定网关请求使用的账号)时，可使用录入结果中的 `pin` 或账号列表的 `data[].pin`。若为 `null`，请稍后重新查询账号列表，无需重新导入或授权。

接入文件导入前，请先看[请求字段与示例](agy/accounts.md#文件导入)、[重复导入规则](agy/accounts.md#去重与重复导入)和[结果判断](agy/accounts.md#判断导入结果)。**只将 Grace API Key 交给有权修改已有账号代理的可信程序。** 匹配本机登录邮箱后，插件可直接修改该账号的代理，无需验证所提交的令牌。

## 启用与密钥管理

1. 在 Linux Magpie Web 中打开 **agy grace plugin**。首次使用先完成初始化。发起 OAuth 或将文件交给宿主验证，需要同一实例运行 Magpie 0.1.7015 及以上，并启用 agy-cli 0.1.275 及以上。
2. 打开右上角「插件设置 → 对外 API」。填写**同一实例**的 Magpie Web 本机地址，默认 `http://127.0.0.1:3430`。仅接受带端口的 HTTP 或 HTTPS 回环地址（`127.0.0.1` 或 `localhost`），可带挂载路径。将 Web 登录链接中 `?k=` 后的密钥单独填入 Web Key。地址栏勿填公网域名、查询参数或整个登录链接。
3. 生成独立的 Grace API Key，或填写 32 到 128 位随机字符串，仅限英文字母、数字、短横线和下划线。保存前将新密钥复制到调用方的密钥存储中，点击「验证并启用对外 API」。保存后页面不再显示密钥。

首次向宿主提交录入请求前，Grace 检查宿主版本和当前启用的 agy-cli 安装版本。版本过低或响应中缺少可识别的版本号时返回 HTTP 409。账号和代理查询、全部在本机匹配的文件导入无需此检查。

插件通过 Web 登录表单建立服务端会话，依赖 Magpie Web 内部接口。Web Key 能管理整个 Magpie，仅供可信服务器使用。对外调用只需要 Grace API Key，该密钥不能修改插件设置。无需提供 Admin 密钥。

在同一设置页可轮换密钥，留空保留原值。更改 Web 地址时需重新填写 Web Key。若 Magpie 未设置固定 Web Key，重启后可能需要重新配置。选择「停用并删除配置」可撤销访问。Grace 正在向宿主提交文件、处理 OAuth 请求或通过对外接口刷新额度时，保存或删除对外 API 配置会返回 HTTP 409，请稍后重试。配置保存或删除成功后，Grace 会取消所有等待中的授权并清除会话。

配置保存在服务用户的 `~/.config/agy-grace-plugin/onboarding.json`，权限为 `0600`。Grace API Key 仅保存 SHA-256 摘要，Web Key 需要以可读取形式保存。Docker 部署时请持久化并保护该目录。不要记录请求体、认证头、登录链接、回调或凭证文件，也不要将这些内容发到聊天中。

## 请求与响应

- 本机入口使用「插件设置 → 服务端口」，远程入口使用「插件设置 → 对外 API」中的独立端口。两者的路径和认证方式相同。
- 每次请求都要携带 `Authorization`。有请求体时，使用 `Content-Type: application/json` 并发送 JSON 对象。单次请求体上限为 8 MiB。
- 接口拒绝带有 `Origin`、`Sec-Fetch-Site` 或 `Sec-Fetch-Dest` 的浏览器请求。页面配对凭证、Web Cookie 和 Admin 密钥均不能代替 Grace API Key。

```http
Authorization: Bearer <GRACE_API_KEY>
Content-Type: application/json
```

正常响应为 JSON。HTTP 200 仍可能表示操作尚未完成、失败或部分成功，请按模块文档检查业务结果。错误响应通常包含 `error` 字段。

| HTTP 状态码 | 处理方式 |
| --- | --- |
| 400、413、415 | 检查参数、请求大小或内容格式。 |
| 401 | 确认对外 API 已启用且 Grace API Key 正确。 |
| 403 | 检查调用来源、服务地址和 Magpie Web 授权。 |
| 404 | 检查接口路径或会话是否仍有效。 |
| 409 | 若 `code` 为 `import_queue_full`，本次导入未执行，可稍后重试。其他冲突请先核对操作状态和配置。 |
| 504 | 仅 `code` 为 `import_queue_timeout` 时可确认请求排队超时、未执行。其他 504 请先核对结果。 |
| 其他 5xx | 服务异常。连接中断时也应先核对操作结果，避免重复写入。 |

## 录入并发

Grace 和 agy-cli 读取同一组环境变量。在启动 Magpie 的服务或容器中设置，修改后重启 Magpie。取值为正整数，未设置或无效时使用默认值。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `AGY_CLI_IMPORT_CONCURRENCY` | 4 | Grace 同时向宿主提交的文件导入请求数上限。agy-cli 用同一个值限制所有请求合计同时验证的账号数。 |
| `AGY_CLI_OAUTH_CONCURRENCY` | 8 | 「添加另一个 Google 账号」可同时进行的独立 OAuth 会话数上限，与文件导入分开计算。 |

例如，默认设置下可同时提交 4 个请求，每个请求各带一个账号和一个代理。即使每个请求都包含多个账号，agy-cli 合计也最多同时验证 4 个账号。Grace 默认另有 [40 个等待位置](agy/accounts.md#排队与重试)，可在插件设置中独立调整。

## 导入超时

`POST /v1/agy/accounts/import` 在原连接上返回结果。全部账号在本机匹配时跳过队列。只要有一条需要交给 Magpie Web，整批就按一个请求处理。指定代理时，Grace 在进入本机和远程共用的[文件导入队列](agy/accounts.md#排队与重试)前先[检查代理可用性](agy/accounts.md#文件导入)。请为客户端和反向代理预留约 30 秒的代理检查时间、最长排队时间、约 190 秒的宿主导入时间及额外余量。默认最多排队 300 秒，下面的 Nginx 示例预留 600 秒。调高最长等待时间时，请同步调整超时。

## 跨服务器访问

**远程端口使用明文 HTTP，可能传输密钥、登录凭证和代理密码。** 请通过防火墙限制可信来源，使用 VPN 或 HTTPS 反向代理。不要直接向公网开放远程端口或插件页面端口。

### 单独开启远程端口

1. 打开「插件设置 → 对外 API」。将「API 监听地址」从默认的 `127.0.0.1` 改为服务器网卡的 IPv4 地址，例如 `192.168.1.20`。填 `0.0.0.0` 会监听所有 IPv4 网卡。这里填数字地址，Magpie Web 地址仍填本机回环地址。
2. 在「远程 API 端口」填写 1024 到 65535 之间的空闲端口，须与插件服务端口不同。默认值为 `3488`，插件服务已使用 `3488` 时默认值为 `3489`。
3. 验证并保存后，远程调用方使用服务器可达地址，例如 `http://192.168.1.20:3488/v1/agy/accounts`。即使监听所有网卡，调用方也应使用实际地址。远程端口仅提供 `/v1/agy/` 下的接口，不提供插件页面或设置。原本机入口继续可用。

将「API 监听地址」改回 `127.0.0.1` 并保存，即可关闭远程端口。同一端口从所有网卡切换到单一网卡时，若提示端口占用，请先关闭远程监听再设置新地址。选择「停用并删除配置」会同时撤销本机和远程 API 访问。

### 通过 HTTPS 转发本机入口

反向代理与 Magpie 在同一网络命名空间时，可保留默认的仅本机配置。Docker 的 `127.0.0.1` 在容器内，单独映射宿主机端口无法访问只监听容器回环地址的服务。可让反向代理与 Magpie 共享网络命名空间。

以下 Nginx 示例适用于已有的受控 HTTPS 站点，仅转发 `/v1/agy/`。按实际服务端口同时调整 `proxy_pass` 和 `Host`，并按最长等待时间调整 `proxy_read_timeout`。限制可信调用方来源，保留认证头，不要记录敏感请求。

```nginx
location ^~ /v1/agy/ {
    proxy_pass http://127.0.0.1:3487/v1/agy/;
    proxy_set_header Host 127.0.0.1:3487;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header Cookie "";
    proxy_set_header X-Grace-Session "";
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
    client_max_body_size 8m;
}
```
