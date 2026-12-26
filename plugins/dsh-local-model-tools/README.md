# Local model tool trimming

DSH 的桌面配置挂载了 REA、LibTV 等全局 MCP/插件服务，每个会话都会收到约 470
个工具定义。仅这些工具 schema 就约 15 万 token，本机 Qwen3.5-4B 的 131K 上下文
直接超限，Ollama 返回 HTTP 400（`the prompt is longer than the context length...`）；
DeepSeek-R1-8B 的 32K 上下文更不够。

本插件按**会话当前选择的模型**处理：

- 使用 `local-ollama` 时，只对当前 Agent 保留一组核心内置工具（bash、文件读写、
  glob/grep、Web、skill、todo、后台 job、ask_user_question、present），其余
  preset 工具（subagent、workflow、schedule、office、goal 等）和全局 MCP/插件工具
  一起隐藏，给本地模型省出更多上下文。
- 同时注册三个仅对本地模型可见的元工具，让模型按需加载插件工具：
  - `local_tools_search`：搜索被隐藏的全局工具；空查询列出工具分组。
  - `local_tools_use`：按精确名称启用工具，最多 4 个、schema 合计约 16000 字符，
    下一轮助手步骤生效；可以增量添加或用 `replace` 替换。
  - `local_tools_clear`：停用所有已加载的插件工具。
- 切回 DeepSeek 云端模型时立即解除限制，并移除本地专用提示段。
- 模型在会话中途切换（`model/selection` 事件）时也即时生效，不依赖下一步。

## 注意

- 本地模型会话默认不会看到 REA、LibTV、cheapag、英语语音等插件工具；需要哪个
  就搜索并加载哪个，最多 4 个。模型用完应调用 `local_tools_clear` 释放上下文。
- 插件只改变当前 Agent 的工具可见性和系统提示，不修改全局配置、不修改模型请求
  参数，也不影响云端会话。
- 安装新版本后需要重启 DSH，让 Host 侧插件加载新的 JavaScript 模块。
