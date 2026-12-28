# 2026-12-28 工作日志：本地 Qwen 5 分钟响应头超时故障复盘与修复

> 本日志根据 DSH 会话日志（`session.v4.jsonl.zstd`）与 Ollama `server.log` 整理。
> 已脱敏：不包含邮箱、账号凭据、API Key 或其它用户的个人数据；原始会话全文不随仓库发布。

## 一、任务

用户在 DSH Desktop 中选择了本地模型 `local-ollama/qwen3.5:4b-local`，先后有两个会话
在发送第一句话后失败：

1. 注册 Google 账号的会话（`session-c17b8b8c…`）；
2. 下载 GitHub 插件 `purge` 的会话（`session-41fc090c…`）。

用户的诉求：读取记录，复盘为什么用本地 qwen 小模型运行失败；随后要求修复本地 qwen。

## 二、现象与证据

### 2.1 DSH 会话记录

| 会话 | 模型 | 轮次 | 本地时间 | 结果 |
|---|---|---|---|---|
| 注册 Google 账号 `session-c17b8b8c…` | local-ollama/qwen3.5:4b-local | 1 | 19:12:21 → 19:17:32 | `TIMEOUT`，约 5 分 11 秒 |
| 同上 | 同上 | 2（为什么本轮运行失败） | 19:23:58 → 19:29:17 | `TIMEOUT`，约 5 分 19 秒 |
| 下载 purge `session-41fc090c…` | 同上 | 1 | 19:13:46 → 19:19:00 | `TIMEOUT`，约 5 分 14 秒 |
| 同上 | 同上 | 2（为什么本轮运行失败） | 19:21:45 → 19:26:49 | 约 5 分 03 秒时由用户切换模型中止（`aborted by user`） |
| 同上 | deepseek-official/deepseek-flash | 3 | 19:27:06 切换模型后 | 正常完成推理与工具调用 |

所有 qwen 轮次的 `assistant/attempt` 均只有 `usage` 与 `finish`：

```json
{"inputTokens":0,"outputTokens":0,"totalTokens":0}
```

失败信息完全一致：

```text
Request timed out. Node.js fetch timed out waiting for response headers;
configure a matching undici fetch and fetchOptions.dispatcher with an Agent
whose headersTimeout is at least the SDK timeout.  (code: TIMEOUT)
```

### 2.2 请求头与工具数量

会话日志的 `request/header` 显示两个会话都用的是：

- provider：`local-ollama`
- model：`qwen3.5:4b-local`
- tools：**19 个**（工具 schema 共 13,540 字符）

说明 `dsh-local-model-tools` 工具精简插件已经生效（不再是桌面默认的 473 个工具），
问题不是“工具太多导致 400 上下文溢出”。整段请求约 1.6 万 token，仍小于 qwen 的
131,072 上下文窗口。

### 2.3 Ollama 服务器日志

- 19:12:39 加载 `qwen3.5:4b-local`，日志记录 `llama-server started in 17.46 seconds`。
- 主请求 prompt token 数：
  - 注册 Google 账号第 1 轮：`15,964`
  - 下载 purge 第 1 轮：`15,945`
  - 下载 purge 第 2 轮：`15,954`
  - 注册 Google 账号第 2 轮：`16,062`
- 以 15,964 token 的那次为例，CPU 预填充（`prompt processing`）进度：

| 已处理 token | 累计耗时 | 速度 |
|---:|---:|---:|
| 2,048 | 36.84 s | 55.59 tok/s |
| 4,096 | 80.12 s | 51.12 tok/s |
| 6,144 | 120.68 s | 50.91 tok/s |
| 8,192 | 162.08 s | 50.54 tok/s |
| 10,240 | 208.09 s | 49.21 tok/s |
| 12,288 | 285.33 s | 43.07 tok/s |

- 约 5 分 10 秒时客户端断开，Ollama 返回 HTTP 500，并出现：
  `srv stop: cancel task`，`slot release: ... stop processing`；
  同时日志中可见 `forcing full prompt re-processing due to lack of cache data
  (likely due to SWA or hybrid/recurrent memory ...)`，也就是说失败后的重试几乎都要
  从头预填充。
- 第 2 轮请求（purge 会话在 19:21–19:26）同样在 5 分 00 秒时因客户端断开返回 500。

按日志中的速度（43–55 token/s）估算，15,964 token 的预填充需要约 290–371 秒，
还没算生成时间，必然超过 300 秒。

### 2.4 根因

1. DSH 通过 pi-ai 的 `openai-completions` 适配器把请求交给 OpenAI SDK；pi-ai 创建
   OpenAI 客户端时**没有传入自定义 `fetch`**，所以使用 Node.js 内置 `fetch`（底层
   undici）。
2. Node.js 内置 fetch 的 undici 默认 `headersTimeout = 300000 ms`（5 分钟）。
   OpenAI SDK 在报错文本中明确提示：需要配置匹配的 undici `Agent`，让
   `headersTimeout` 不小于 SDK 超时；这条错误来自 `openai/client.js` 对
   `UND_ERR_HEADERS_TIMEOUT` 的识别。
3. 本机 profile 中 `local-ollama` 已经配置：
   `timeoutMs: 3600000`、`streamIdleTimeoutMs: 1800000`，但这两个值只作用于 SDK
   超时与流空闲 watchdog，**不会改变 undici 的 headersTimeout**。
4. Ollama 在 CPU 预填充完成、开始生成之后才返回响应头。1.6 万 token 的预填充超过
   5 分钟，所以请求在模型吐出第一个 token 之前就被客户端掐断，`inputTokens` 与
   `outputTokens` 都是 0。

结论：不是小模型“不会做”，也不是上下文溢出；是 **5 分钟响应头超时 + CPU 预填充
过慢** 共同导致的 100% 失败。

## 三、修复

### 3.1 新插件 `dsh-local-ollama-fetch`

新增 Host-only bundle：`plugins/dsh-local-ollama-fetch/`。

实现方式：

- 在 `apply(ctx)` 中包装 `globalThis.fetch`；
- 仅当 URL 为 `http://127.0.0.1:11434/...` 或 `http://localhost:11434/...`
  （本机 Ollama 的 OpenAI 兼容端点）时，改用基于 Node 内置 `node:http` 的
  fetch 实现；
- 该实现等待响应头没有 5 分钟硬上限，等待与取消由调用方控制：
  OpenAI SDK 的 `timeoutMs`（1 小时）和 DSH 的 `streamIdleTimeoutMs`（30 分钟）；
- 其它 URL 原样交给原来的 `globalThis.fetch`；
- 用 `Readable.toWeb()` 把 Node 响应转换为 WHATWG `Response`，过滤逐跳响应头，
  支持 `Headers`、字符串/字节 body 与 `AbortSignal`；
- 清理时只在 `globalThis.fetch` 仍是本插件安装的函数时恢复原值，支持热重载不误伤；
- 不声明任何 npm 依赖，不修改其它插件或 profile 配置。

### 3.2 为什么不用 undici 的 `fetch` + 自定义 `Agent`

第一版实现直接 `import { Agent, fetch } from 'undici'`，安装到隔离 headless
profile 测试时启动失败：

```text
Cannot find package 'undici' imported from .../plugins/dsh-local-ollama-fetch/index.js
ERR_MODULE_NOT_FOUND
```

原因：DSH 的插件模块解析表只暴露安装依赖图内声明的包，虽然
`app.asar/node_modules/undici` 实际存在，但插件不能裸导入它；`import.meta.resolve`
与 `createRequire(...).resolve('@deepseek-ai/dsh-tools')` 同样拿不到可用于定位的
路径。因此改为零依赖的 `node:http` 实现。

### 3.3 安装

通过 DSH Plugin Manager 的 `install_bundle` 安装到 Desktop profile：

- `enabled: true`
- `application: applied`（无需重启，热加载生效）
- 版本：`1.0.0`

## 四、验证

### 4.1 单元测试（mock HTTP 服务器，`node:http`）

- POST echo：返回 `200`，方法、请求体、响应头正常；
- 慢响应头：服务器延迟 **1,206 ms** 后再写响应头，客户端在 1,206 ms 后拿到响应并读到
  SSE 首块 `data: a`，确认不存在默认 5 分钟上限；
- 中止：`AbortSignal.timeout(300)` 在响应头返回前触发，Promise 以
  `AbortError` 拒绝；
- URL 过滤：`127.0.0.1:11434`、`localhost:11434` 命中；
  `api.openai.com`、`127.0.0.1:11435` 不命中。

### 4.2 隔离 headless DSH profile 端到端测试

环境：DSH 0.2.2-rc.5（Electron Node）+ `qwen3.5:4b-local`，临时 `DSH_HOME`，
插件目录以本地 link 安装，profile 配置与桌面相同的 `local-ollama` 参数和
`dsh-local-model-tools`。

| 测试 | prompt token | 结果 |
|---|---:|---|
| 短提示词「只回答两个字：你好」 | 4,025（大部分命中上轮缓存） | 返回 `你好`，退出码 0 |
| 长提示词（67,593 字符，重复文本 + 末尾指令） | **19,038** | 请求耗时 **7 分 20 秒**（旧实现 5 分钟必断），HTTP 200，返回 `测试成功。`，退出码 0 |

长提示词请求的 `turn/start` 为 19:55:19，`turn/end` 为 20:02:39，`reason` 为
`completed`；Ollama 日志中该请求为 `200 | 7m20s`。这证明超过旧 5 分钟阈值后请求仍能完成。

## 五、本次改动文件

- 新增 `plugins/dsh-local-ollama-fetch/`：
  - `index.js` — 插件实现（包装 `globalThis.fetch` + `node:http` fetch）
  - `cordis.patch.yml` — 插入 `local-ollama-fetch` 插件行
  - `package.json`、`README.md`、`icon.svg`、`locale/en.json`、`locale/zh.json`
- 修改 `README.md`：
  - 增加新插件说明、安装步骤与“三个插件”描述；
  - 补充 5 分钟 headersTimeout 问题说明。
- 修改 `docs/TROUBLESHOOTING.md`：
  - 新增 §4.1“2026-12-28 复现：5 分钟 headersTimeout 仍在杀请求”，记录了现象、
    根因、方案、不能裸导入 undici 的原因与验证结果；
  - 本工作日志（`docs/WORKLOG-2026-12-28-qwen-fetch-timeout.md`）为完整复盘记录。

## 六、剩余限制与后续

- 这台 2019 款 8 核 Intel / 16GB / 无 GPU 的机器上，CPU 预填充仍然慢：桌面会话完整
  提示词约 1.6 万 token，首轮可能仍需 5–10 分钟。修复后不再被 5 分钟中断，但速度
  不会变快；需要更快可换更小模型、降低提示词或使用云端模型。
- 本次只解决响应头超时；`deepseek-r1:8b-local` 的工具调用稳定性问题不在本次修改范围。
- 本地模型工具精简插件（`dsh-local-model-tools`）保持不变：仍是 19 个工具 + 按需
  加载元工具。
- 插件面板中的 locale 文案已按最终实现更新；本日志与源码以仓库文件为准。
