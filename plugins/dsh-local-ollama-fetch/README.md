# Local Ollama fetch timeout

DSH 使用 `local-ollama`（pi-ai 的 `openai-completions` 适配器）请求本机 Ollama。
Node.js 自带 fetch 的底层 undici 默认 `headersTimeout` 是 300000ms（5 分钟）：
一旦模型在 CPU 上预填充超时，Ollama 还没返回响应头，客户端就已经断开。

典型报错：

```text
Request timed out. Node.js fetch timed out waiting for response headers;
configure a matching undici fetch and fetchOptions.dispatcher with an Agent
whose headersTimeout is at least the SDK timeout.  (code: TIMEOUT)
```

本机 qwen3.5:4b 在精简到 19 个工具后，主请求仍有约 1.6 万 token，CPU 预填充
约 43–55 token/s，仅预填充就要 5 分钟以上，因此每次都会在生成前失败，
`inputTokens` / `outputTokens` 都是 0。profile 里的 `timeoutMs: 3600000` 只
控制 SDK 侧超时，不会改掉 undici 的 headersTimeout。

## 行为

- 插件激活时包装 `globalThis.fetch`：
  - 目标为 `http://127.0.0.1:11434/...` 或 `http://localhost:11434/...` 时，
    改用一个基于 Node 内置 `node:http` 的 fetch 实现。该实现等待响应头没有
    硬编码的 5 分钟上限，等待/取消由调用方控制：OpenAI SDK 的 `timeoutMs`
    （profile 中为 3600000）和 DSH 的 `streamIdleTimeoutMs`（1800000）；
  - 其他地址原样交给原来的 `fetch`。
- 清理/热重载时只在 `globalThis.fetch` 仍是本插件安装的函数时恢复原值。
- 不声明任何 npm 依赖，也不修改其他插件或 profile 配置。
- 之所以不用 `undici` 包的 `fetch` + 自定义 Agent：DSH 的插件模块解析表只
  暴露安装依赖图内的包，无法从插件裸导入 `undici`（实测
  `ERR_MODULE_NOT_FOUND`），因此改用零依赖的 `node:http` 实现。

## 文件

- `index.js` — Host 插件实现
- `cordis.patch.yml` — 插入 `local-ollama-fetch` 行
- `locale/` — 插件管理器显示信息
- `icon.svg` — 插件图标

## 安装 / 卸载

在 DSH Desktop 的 **插件管理** 里用本地目录 `plugins/dsh-local-ollama-fetch`
安装本 bundle；启用后对之后的本地模型请求生效。若安装结果显示需要重启，再重启
DSH Desktop。卸载或在插件管理中停用即可恢复原始 fetch 行为。

相关背景与测量见上级目录的 [docs/TROUBLESHOOTING.md](../../docs/TROUBLESHOOTING.md)。
