# Grace 对外 API

[返回插件说明](../../README.md) · [插件设置](../../README.md#插件设置)

对外 API 供服务端程序调用，默认关闭。它与插件页面共用本机服务端口。「插件设置」中显示的 API 基础地址默认为 `http://127.0.0.1:3487/v1`。例如，在基础地址后添加 `/agy/accounts` 即可查询账号。

| 模块 | 路径前缀 | 功能 |
| --- | --- | --- |
| [agy-cli 账号](agy/accounts.md) | `/v1/agy` | 查询账号和命名代理、通过 Google OAuth 或文件录入账号、为录入成功的账号指定代理 |

## 启用与密钥管理

1. 在 Linux Magpie Web 中打开 **agy grace plugin**。首次使用先完成初始化。使用账号接口前，请确认同一实例已安装并启用 agy-cli。
2. 打开右上角「插件设置 → 对外 API」。填写**同一实例**的 Magpie Web 本机地址，默认 `http://127.0.0.1:3430`。仅接受带端口的 HTTP 或 HTTPS 回环地址（`127.0.0.1` 或 `localhost`），可带挂载路径。将 Web 登录链接中 `?k=` 后的密钥单独填入 Web Key。地址栏勿填公网域名、查询参数或整个登录链接。
3. 生成独立的 Grace API Key，或填写 32 到 128 位随机字符串，仅限英文字母、数字、短横线和下划线。保存前将新密钥复制到调用方的密钥存储中，点击「验证并启用对外 API」。保存后页面不再显示密钥。

插件通过 Web 登录表单建立服务端会话，依赖 Magpie Web 内部接口。Web Key 能管理整个 Magpie，仅供可信服务器使用。对外调用只需要 Grace API Key，该密钥不能修改插件设置。无需提供 Admin 密钥。

在同一设置页可轮换密钥，留空保留原值。更改 Web 地址时需重新填写 Web Key。若 Magpie 未设置固定 Web Key，重启后可能需要重新配置。选择「停用并删除配置」可撤销访问。保存或删除对外 API 配置会结束 Grace 中待处理的授权。

配置保存在服务用户的 `~/.config/agy-grace-plugin/onboarding.json`，权限为 `0600`。Grace API Key 仅保存 SHA-256 摘要，Web Key 需要以可读取形式保存。Docker 部署时请持久化并保护该目录。不要记录请求体、认证头、登录链接、回调或凭证文件，也不要将这些内容发到聊天中。

## 请求与响应

- 按「插件设置 → 服务端口」中的实际端口访问服务。对外 API 的路径前缀见上表。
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
| 409 | 检查是否存在正在进行的操作或配置冲突。 |
| 5xx | 服务异常或超时。连接中断时也应先核对操作结果，避免重复写入。 |

## 跨服务器访问

插件仅监听本机回环地址。跨主机时，在同一网络命名空间内的可信 HTTPS 反向代理上仅转发需要的 API 路径。Docker 的 `127.0.0.1` 在容器内，单独映射宿主机端口无法访问只监听容器回环地址的服务。可让反向代理与 Magpie 共享网络命名空间。不要直接暴露整个插件服务或页面接口。

以下 Nginx 示例适用于已有的受控 HTTPS 站点，仅转发 `/v1/agy/`。按实际服务端口同时调整 `proxy_pass` 和 `Host`，限制可信调用方来源，保留认证头，不要记录敏感请求。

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
