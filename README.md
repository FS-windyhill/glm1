# Render 多模型私人中转

这是一个带鉴权的多平台 API 反向代理：接收 OpenAI 风格的聊天请求，按模型名称分流到固定的 Z.AI / Moonshot 上游。真实厂商 Key 仅保存在服务端，客户端使用独立的 RELAY_TOKEN。

## 1.2.0 的模型支持

不再把聊天请求限制在写死的几个模型里：

- `glm-` 开头的模型发到 Z.AI，包括 `glm-5.3`、`glm-5.4`。
- `kimi-`、`moonshot-v1` 开头的模型发到 Moonshot。
- 其他名称在成功拉取上游列表后，也能按列表所属平台转发。
- 模型 ID 原样发送，不替换、不降级；型号是否存在、账户权限和余额由上游校验。

聊天地址保持不变：

- Z.AI：`https://api.z.ai/api/paas/v4/chat/completions`
- Moonshot：`https://api.moonshot.ai/v1/chat/completions`

这里只转发 Chat Completions；模型列表可能包含其他用途的型号，出现在列表中不代表能用于聊天。

## 自动拉取模型列表

客户端请求 `GET /v1/models`，兼容别名 `GET /models` 和 `GET /model`，均需携带 `Authorization: Bearer <RELAY_TOKEN>`。响应保留 OpenAI 风格的 `object`、`data`，额外返回各平台的 `sources`：

```json
{
  "object": "list",
  "data": [{"id": "glm-5.4", "object": "model", "owned_by": "zai"}],
  "sources": {"zai": "fallback"}
}
```

只查询配置了 Key 的平台，固定尝试以下地址，不接受客户端提供上游 URL：

- Z.AI：`https://api.z.ai/api/paas/v4/models`
- Moonshot：`https://api.moonshot.ai/v1/models`

Moonshot 提供模型列表 API。Z.AI 公开文档未明确保证上述列表接口，本服务作兼容性尝试；如果返回 404、无权限、重定向、超时或无效内容，就回退。不能保证自动发现 Z.AI 的所有模型，但不影响手动提交新的 `glm-` 型号。

每个平台成功结果缓存五分钟，下一次查询时刷新；并发查询共用一次拉取，每次拉取最多十秒。失败后冷却一分钟再重试，一个平台失败不覆盖另一个平台的结果。

- `upstream`：最近一次拉取成功，当前使用其结果（可能命中五分钟缓存）。
- `cached`：刷新失败，保留上次成功的列表。
- `fallback`：尚未拉取成功，使用本地备用名单。

成功返回空列表会保留空列表，不擅自补回旧模型。缓存仅在内存中，重启后重新拉取。聊天不依赖列表查询，可直接使用完整模型 ID。

初始备用名单：`glm-5`、`glm-5.1`、`glm-5.2`、`glm-5.3-flash`、`glm-5.3`、`glm-5.4`、`kimi-k3`、`kimi-k2.7-code`、`kimi-k2.6`。备用名单不表示厂商已验证可用。

注意：HTTP 地址 `/model` 与 Telegram 等机器人的 `/model` 命令不是同一层功能。机器人需要主动调用列表接口并更新选择菜单；本目录不包含机器人或 Worker 代码，无法在这里修改它的命令逻辑。

## 更新已有 Render 服务

1. 将本目录的 server.mjs、server.test.mjs、package.json、README.md 和 .gitignore 更新到原仓库中转目录。
2. Render → 现有服务 → Environment，沿用以下变量：

| 变量 | 值 |
| --- | --- |
| ZAI_API_KEY | 与 api.z.ai 匹配的真实 Z.AI Key |
| MOONSHOT_API_KEY | 与 api.moonshot.ai 匹配的真实 Kimi Key |
| RELAY_TOKEN | 至少 32 字符的随机中转密码 |
| ALLOWED_ORIGINS | https://795799.xyz,https://www.795799.xyz，或实际前端 Origin，逗号分隔 |

至少配置一个平台 Key。不要把真实 Key 放到前端、仓库或聊天里。

3. 推送代码并部署最新提交；修改变量后保存并部署。
4. 沿用原 Root Directory（须与仓库实际目录一致）、Build Command `npm install --omit=dev`、Start Command `npm start`、Health Check Path `/healthz`。
5. 部署后访问 `GET https://你的服务名.onrender.com/healthz`，确认返回 `{"ok":true,"version":"1.2.0"}`。还是旧号就检查部署记录；Restart 不会拉取新代码。

启动日志 `multi_model_relay_ready` 包含版本与 `fallbackModels`，仅代表本地备用名单；实际列表及来源以鉴权后的 `/v1/models` 为准。健康检查不调用厂商、不校验 Origin，也不需要 Bearer。

## 前端与聊天参数

- API URL：`https://你的服务名.onrender.com/v1/chat/completions`
- API Key：RELAY_TOKEN 的值。
- 模型：使用完整 ID，例如 `glm-5.3` 或 `glm-5.4`。
- 模型列表：`https://你的服务名.onrender.com/v1/models`，携带同一个中转密码。

各模型共用同一个聊天 URL 和中转密码。已有 Worker 若支持传递 URL、Key、model，可以继续沿用；其下拉菜单若写死了型号，还需要修改 Worker / 前端。

GLM 5.3 / 5.4 的 `thinking.type` 只支持 `enabled`，旧客户端如果固定发送 `disabled`，应调整客户端参数。中转不会偷偷修改这些参数。

参考：[GLM 5.3](https://docs.z.ai/guides/llm/glm-5.3.md)、[GLM 5.4](https://docs.z.ai/guides/llm/glm-5.4.md)、[Kimi 模型列表](https://platform.kimi.com/docs/api/list-models)。Z.AI 文档还区分 Coding Plan 与普通 API 的接入路径，Kimi 文档示例使用国内站；本服务沿用原有国际站地址。若 Key 所属平台、套餐或模型要求其他接入路径，单纯添加型号不能解决，需按该账户文档核对，不能直接混用 Key。

## 后续维护与排错

同平台的新 GLM / Kimi 型号通常直接传入完整 ID 即可，不必为了聊天改代码。上游列表成功更新后，客户端重新读取列表即可发现型号。列表接口不支持时，仍可手动输入；若希望它出现在备用菜单中，更新 server.mjs 的 `PROVIDERS.models`。

新增厂商时，须显式添加固定聊天地址、列表地址、前缀和服务端 Key 映射，并补充分流与鉴权测试。调整逻辑或备用名单时，同步修改 `RELAY_VERSION`、package.json 版本和本文档，运行 `npm test` 后再部署。

保留 CORS、独立鉴权、20 MiB 聊天请求上限、最多四个并发聊天、180 秒聊天超时、流式转发与重定向拦截。不接受任意上游地址；日志不记录正文或 Key。

| 错误 / 日志 | 含义 |
| --- | --- |
| unsupported_model | 模型名称无效，或无法确定所属平台 |
| provider_not_configured | 对应平台没有配置 Key |
| relay_unauthorized | 中转密码不一致 |
| origin_not_allowed | 网页 Origin 未列入 ALLOWED_ORIGINS |
| model_list_unavailable | 列表拉取失败，查看 sources 判断是否回退 |
| upstream_response | 聊天上游平台、型号、状态码与请求编号 |

厂商的模型不存在、余额不足、权限和参数错误原样转发。`/healthz` 仅说明进程在线；部署后仍需逐个模型发简单消息验证账户连通性。

本地验证：Node 22，在本目录执行 `npm test`。测试使用假上游，不调用真实模型、不消耗额度，也不能证明真实账户具备权限。
