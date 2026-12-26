# Local model badges

为 DSH 模型选择器中的本机 Ollama 模型添加可识别的徽标：

- `local-ollama` / `qwen3.5:4b-local` → **本地版小模型 qwen**
- `local-ollama` / `deepseek-r1:8b-local` → **本地版小模型 deepseek**

徽标与 DeepSeek 官方模型（如带 `1214` 徽标的 DeepSeek-V4.1-Flash）使用同一个 `Tag`
组件样式。本地模型在触发按钮、菜单和选项行中都把徽标放在模型名之前；其他模型保持
DSH 原有行为（触发按钮徽标在前、菜单徽标在后）。

## 使用

安装并启用本插件后，刷新 DSH 页面或新开会话即可在模型选择器中看到徽标。插件本身
不安装模型、不连接 Ollama，也不修改模型请求；它只改变模型名称旁的显示。

模型需要在 DSH 的 `llm-pi-ai` 自定义提供商 `local-ollama` 下配置，模型 ID 要与
`client.js` 的 `LOCAL_BADGES` 保持一致。
