# 故障排查记录

本文记录把 Qwen3.5-4B / DeepSeek-R1-8B 接入 DSH 过程中实际遇到的问题、根因和最终
处理方式。测试环境见 README。所有结论均来自本机会话日志、Ollama 日志和实际请求。

---

## 1. 本地 Qwen 会话第一句话就失败：上下文被工具定义撑爆

### 现象

在 DSH 中选 `qwen3.5:4b-local` 新建会话并发送第一句话，界面显示本轮运行失败。
会话日志里的最终错误是：

```text
400: {"message":"the prompt is longer than the context length currently available
to the model; shorten the prompt, adjust the context length in settings, or use a
model with a longer context length","type":"invalid_request_error",...}
```

Ollama 日志同时出现两次 `/v1/chat/completions`：一次 200（生成会话标题的小请求），
紧接着一次 400（真正的主对话）。

### 根因

该 DSH profile 里挂载的插件/MCP 服务器给每个会话注入了 **473 个工具**。
会话日志里的 `request/header` 和本地 tokenizer 统计：

| 项 | 数量 |
|---|---:|
| 全局 + preset 工具定义数 | 473 |
| 仅工具 schema（`JSON.stringify(tools)`） | 约 152,385 token |
| 系统提示 | 约 8,370 token |
| 用户消息（含工作区与技能说明） | 约 3,840 token |
| 合计 | 约 164,500 token |

而 `qwen3.5:4b-local` 当时配置的 Ollama 上下文是 131,072。仅工具定义就已超过
上限，所以 Ollama 在真正生成前就拒绝了请求。DeepSeek 本地模型（32K）更不可能
接受这个提示词。

### 解决

新增 Host 插件 `dsh-local-model-tools`，对使用 `local-ollama` 的 Agent 做两层
上下文控制：

1. 只保留 **16 个核心内置工具**（bash、文件工具、glob/grep、Web、skill、todo、
   后台 job、ask_user_question、present），隐藏重型 preset 工具和所有全局
   MCP/插件工具；
2. 暴露三个按需加载元工具，只对本地模型可见：
   - `local_tools_search`：搜索被隐藏的插件工具，空查询列出工具分组；
   - `local_tools_use`：启用最多 4 个工具（schema 合计约 16000 字符），下一轮生效；
   - `local_tools_clear`：清空已加载工具。

最终在 DSH headless 测试中，请求只携带 16 个工具（含三个元工具和当前 profile
能提供的核心内置工具），不再是一次 473 个。按同一份桌面系统提示/用户消息估算，
本地请求从约 16.4 万 token 降到约 1.5 万 token 量级。

### 过程中踩到的坑

#### 1.1 `allow: []` 把内置工具也隐藏了

第一版插件用 `agent.ctx.tools.restrict({ allow: [] })` 想隐藏“所有全局工具”，
结果本地会话变成了 **0 个工具**。原因是 DSH 的 `agent` 作用域继承了 preset
祖先作用域里的工具，`restrict` 的 allow/deny 按工具名过滤继承来的所有工具；
只有该 agent 自己作用域里注册的工具才不受限制。preset 提供的 bash/read/edit
等位于祖先作用域，因此也被隐藏了。

最终实现改为：

- 在第一次应用限制之前，从 `agent.ctx.tools.definitions(agent)` 快照该 agent
  实际可用的核心内置工具名；
- 使用 `allow: [...核心内置工具, ...三个元工具, ...已按需启用的插件工具]`；
- 这样不同 preset（standard / headless 等）提供的工具不同也不会引用不存在的名字。

#### 1.2 在 `agent/pre-step` 里限制工具太晚

第二版曾在 `agent/pre-step` 里调用 `restrict`。但 DSH agent loop 的顺序是：

```text
tools.resolve()  ->  systemPrompt.assemble()  ->  agent/pre-step
```

也就是说工具 schema 在 pre-step 之前已经组装完成。模型从云端切换到本地时，第一个
请求仍会带全量工具并再次 400。

最终实现改为：

- `agent/created`：为该 agent 建状态并应用当前模型对应的限制；
- 监听 `session/event`，遇到 `model/selection` 立即应用/解除限制；
- 监听 `tools/change`：MCP 服务器重连或插件启停导致全局工具变化时刷新限制。

#### 1.3 限制变更触发 `tools/change` 的递归

`restrict()` 和解除限制的 disposer 都会触发 `tools/change`。最初的处理会在监听器
里再次调用 `restrict`。现在用 `mutating`/`refreshing` 标志隔离自己引起的变更，
并先写入新 key 再调用 `restrict`。

---

## 2. 切换到 DeepSeek 本地模型时 compaction 失败

### 现象

在已经使用 Qwen 的会话里切换到 `deepseek-r1:8b-local`，出现：

```text
Cannot switch to local-ollama/deepseek-r1:8b-local: context compaction failed:
compaction-basic: local-ollama/deepseek-r1:8b-local reserves 8192 completion
tokens and 65536 headroom tokens of its 32768-token context window, leaving no
pressure budget; reduce the effective request maxTokens or compaction
headroomTokens, or configure a larger adapter model contextWindow.
```

### 根因

DSH 的 `compaction-basic` 默认策略要求：

```text
W - O - B > 0
```

其中 W 是 adapter 声明的 contextWindow，O 是生效的输出上限，B 是默认
`headroomTokens = 65536`。当时 W=32768、O=8192，所以 32768 - 8192 - 65536 < 0，
模型切换直接失败。DeepSeek 8B 的 KV cache 很大，在 16GB 机器上把真实上下文
提高到 131K 不现实（实测 131K 时 Ollama 估算内存约 25.5GB，并严重拖慢）。

### 解决

在 DSH profile 中调整本地 provider 的 DeepSeek 模型声明：

```yaml
contextWindow: 98304
maxTokens: 4096
```

此时压缩阈值为：

```text
min(98304 * 0.8, 98304 - 4096 - 65536) = 28672
```

28672 输入 + 4096 输出 = 32768，正好落在 Ollama 的实际 32K 窗口内。这样 DSH
认为有正的压力预算并能在真实上限前触发压缩。这是一个**针对 DSH 默认
headroomTokens=65536 的兼容安排**；如果 DSH 版本改变压缩默认值，需要重新计算。

更好的长期方案是通过 DSH 的 `compaction-basic.modelPolicies` 给该 provider/model
单独降低 `headroomTokens`。本仓库没有改 agent preset 的完整配置，因为那会冻结
DSH 自带的 preset 插件列表；当前采用调整声明窗口的兼容方式。

---

## 3. DeepSeek-R1-8B 根本不发工具调用

### 现象

修复上下文后，DeepSeek 能在 DSH 里对话，但让它调用某个工具时，模型会直接写一段
“我来调用工具/天气是……”的文字，`tool_calls` 为空；在 DSH 里甚至会把工具调用
格式写成普通文本，或者重复尝试错误命令。

### 根因

Ollama registry 的 `deepseek-r1:8b` 虽然 `/api/show` 的 capabilities 包含
`tools`，但它自带的对话模板没有 `.Tools` 段，也不会把工具定义渲染给模型。
DeepSeek-R1-0528 本身（尤其是 671B）在官方发布时支持 function calling，8B 蒸馏
模型可借助工具模板使用该能力，但 Ollama 的 8B 模板没有补上这一块。

参考：

- <https://github.com/ollama/ollama/issues/12115>
- <https://github.com/ollama/ollama/issues/10935>
- <https://huggingface.co/unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF/discussions/7>

### 解决

用带工具定义段（`.Tools`）的模板重建 `deepseek-r1:8b-local`：

```bash
ollama create deepseek-r1:8b-local -f ollama/Modelfile.deepseek
```

模板来自 Ollama registry 的 `deepseek-r1:671b-0528-q4_K_M` 模板（`7162a2550b7a`），
已保存在 `ollama/deepseek-r1-0528-tools.template`。修复后直接 API 工具调用测试可以
得到 `tool_calls`（见 TEST-RESULTS）。

### 代价与限制

- 使用自定义 Go 模板后，Ollama 不再把 DeepSeek 的思考内容单独解析到 `thinking`，
  模型会把思考文字直接写进 `content`，并可能留下 `</think>` 字样；
- 工具调用能力仍然不如 Qwen：直接 API 可以成功，DSH 里可能生成错误参数、把调用
  写成文本或陷入重复重试；
- 结论：DeepSeek 本地模型保留用于离线推理/代码问答，不推荐用它的工具功能做
  agent 工作流。

---

## 4. 本地运行太慢 / 被误判超时

### 现象与测量

- Qwen3.5-4B：小请求很快（第一次含加载 15.5 秒；工具调用 7.7 秒；简单代码 2 秒）；
  但 DSH 的完整系统提示 + 工具预填充在 CPU 上需数分钟。
- DeepSeek-R1-8B：一次 headless 请求 3,459 个提示 token 的预填充约 188.6 秒
  （18.3 token/s），随后生成 388 token 约 159.8 秒（2.4 token/s），总计约 5.8 分钟。
- 之前出现过 `pi-ai stream idle timeout after 300000ms`，因为 DSH 默认流空闲超时
  太短。

### 解决

本地 provider 配置：

```yaml
timeoutMs: 3600000
streamIdleTimeoutMs: 1800000
retryPolicy:
  mode: normal
  maxRetries: 0
maxTokens: 4096
```

- 增大超时，避免慢推理被误杀；
- 关闭自动重试，避免一个超时被放大成多次重复请求；
- 降低 `maxTokens`，限制最长生成时间；
- 工具精简插件把预填充 token 从约 16.4 万降到约 1.5 万量级。

仍无法改变的事实：这是 2019 款 8 核 Intel CPU、无 GPU 推理，本地模型只适合
轻量、可等待的任务。

### 4.1 2026-12-28 复现：5 分钟 headersTimeout 仍在杀请求

调大 `timeoutMs` 之后，桌面会话里仍然出现：

```text
Request timed out. Node.js fetch timed out waiting for response headers;
configure a matching undici fetch and fetchOptions.dispatcher with an Agent
whose headersTimeout is at least the SDK timeout.  (code: TIMEOUT)
```

对应会话日志里 `inputTokens` / `outputTokens` 都是 0；Ollama 日志显示主请求
`n_tokens` 约 15,945–16,062，CPU 预填充约 43–55 token/s，到达 12,288 token
时已用 285 秒，约 5 分 10 秒时客户端断开，Ollama 返回 500
（`aborting completion request due to client closing the connection`）。

根因是 pi-ai 的 `openai-completions` 适配器调用 OpenAI SDK 时没有传入自定义
`fetch`：Node.js 内置 fetch（undici）的默认 `headersTimeout` 仍是 300,000ms
（5 分钟），`timeoutMs: 3600000` 只作用于 SDK 侧超时。Ollama 在预填充完成、
开始生成后才发响应头，因此 1.6 万 token 的 CPU 预填充必然超过 5 分钟。

解决：新增 Host 插件 `plugins/dsh-local-ollama-fetch`。它包装
`globalThis.fetch`，对 `http://127.0.0.1:11434/` 与
`http://localhost:11434/` 改用基于 Node 内置 `node:http` 的 fetch 实现，
等待响应头不再有 5 分钟硬上限（由 SDK `timeoutMs` 与 DSH
`streamIdleTimeoutMs` 控制）；其它 URL 仍走原始 fetch。

注意：不能直接在插件里裸导入 `undici`：DSH 的插件模块解析表只覆盖安装依赖图
内的包，`import 'undici'` 会报 `ERR_MODULE_NOT_FOUND`（即使
`app.asar/node_modules/undici` 存在）。`node:http` 实现零依赖且已在 headless
隔离 profile 中验证：

- 短提示词（4,025 token）正常回答 `你好`；
- 长提示词（19,038 token）请求耗时 7 分 20 秒（超过旧的 5 分钟上限）后返回
  200，模型回答 `测试成功。`；
- mock 服务器单测验证慢响应头（1.2 秒延迟）可正常返回、AbortSignal 中止时报
  `AbortError`、URL 过滤只命中 11434 端口的 127.0.0.1/localhost。

完整复盘与证据见 [WORKLOG-2026-12-28-qwen-fetch-timeout.md](WORKLOG-2026-12-28-qwen-fetch-timeout.md)。

---

## 5. 其他说明

- 模型选择器会把所选模型保存为新会话的默认模型。如果只是把本地模型当应急选项，
  使用完记得切回云端模型；也可以在 profile 的 `agent-default-model` 行恢复默认。
- 本地模型会话默认看不到 REA、LibTV、cheapag、英语语音等工具。需要时让模型用
  `local_tools_search` / `local_tools_use` 按需加载，或者切回云端模型。
- 插件更新后要重启 DSH Desktop：Host 侧的 JavaScript 模块不会因刷新页面而加载
  新版本。
- 本仓库不含任何 API key、DSH 凭据或完整会话日志。排查证据只保留必要的错误文本
  和统计数字。
