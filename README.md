# DSH Local Models Kit

把 **Qwen3.5-4B** 与 **DeepSeek-R1-0528-Qwen3-8B** 部署成本机 Ollama 模型，并接入
**DeepSeek Harness（DSH）** 的可复用方案。本仓库包含实际使用的两个 DSH 插件、
Ollama 模型定义、DSH 配置片段、故障排查记录和测试结果。

> 这不是一个推理框架，也不修改 DSH 官方安装包。所有改动都通过 DSH 的 profile
> 配置和本地插件完成，可卸载、可回退。

## 测试环境

- macOS 15.0.1，Intel Core i9-9880H，16GB 内存，无可用 GPU 推理
- Ollama 0.40.16
- DSH Desktop 0.2.2-rc.5（profile `desktop`）
- 测试日期：2026-12-26

本地模型全部走 CPU。性能数字只对上述机器有意义，16GB 内存是选择模型和上下文
上限的主要约束。

## 包含内容

```text
dsh-local-models/
├── README.md
├── LICENSE
├── config/
│   └── dsh-local-ollama.patch.yml     # DSH llm-pi-ai 本地提供商配置片段
├── ollama/
│   ├── Modelfile.qwen                 # qwen3.5:4b-local（131K 上下文）
│   ├── Modelfile.deepseek             # deepseek-r1:8b-local（32K + 工具模板）
│   └── deepseek-r1-0528-tools.template
├── plugins/
│   ├── dsh-local-model-tools/         # 工具精简 + 按需加载（Host 插件）
│   ├── dsh-local-model-badges/        # 模型选择器徽标（Web Client 插件）
│   └── dsh-local-ollama-fetch/        # 本地 Ollama 长请求响应头超时修复（Host 插件）
├── docs/
│   ├── TROUBLESHOOTING.md             # 问题、根因、解决过程
│   ├── TEST-RESULTS.md                # 两个模型的分别测试结果
│   └── WORKLOG-2026-12-28-qwen-fetch-timeout.md  # 5 分钟响应头超时故障完整工作日志
├── scripts/
│   ├── setup-ollama.sh                # pull + create 两个本地别名
│   └── test-models.py                 # 直接测试 Ollama 模型的小脚本
└── tests/
    └── README.md                      # 可复现的 DSH headless 测试方法
```

## 做了什么

### 1. 两个本地模型

| 模型 | Ollama 别名 | 实际上下文 | 磁盘 | 用途 |
|---|---|---|---|---|
| 阿里 Qwen3.5-4B | `qwen3.5:4b-local` | 131072 | 3.3GB | 中文、代码、工具调用；本地主力 |
| DeepSeek-R1-0528-Qwen3-8B | `deepseek-r1:8b-local` | 32768 | 5.2GB | 推理、数学、代码问答 |

Qwen3.5-4B 是 Qwen3.5 系列中适合 16GB CPU 机器的尺寸；DeepSeek-R1-0528-Qwen3-8B
是官方 DeepSeek 最新可用的小尺寸蒸馏版本（V4.1-Flash-1214 的 552B 开放权重即使
极低比特量化也远超 16GB）。两个模型都使用 Q4_K_M 量化。

### 2. 工具精简与按需加载（`dsh-local-model-tools`）

桌面 DSH profile 挂载的 REA、LibTV、各工作台插件会注入 **473 个工具定义**，仅
工具 schema 就约 15 万 token。本地模型的上下文（Qwen 131K / DeepSeek 32K）不足以
承受，直接使用会得到：

```text
400: the prompt is longer than the context length currently available to the model
```

本插件对使用 `local-ollama` 的会话：

- 只保留 16 个核心内置工具：bash、文件读写/编辑、glob/grep、Web、skill、todo、
  后台 job、ask_user_question、present。
- 隐藏其他 preset 重工具（subagent、workflow、schedule、office、goal 等）以及全部
  全局 MCP/插件工具。
- 提供三个按需加载元工具（仅对本地模型可见）：
  - `local_tools_search`：搜索被隐藏的插件工具；空查询列出工具分组；
  - `local_tools_use`：按精确名称启用，最多 **4 个工具**，schema 合计约
    **16000 字符**，从下一轮助手步骤生效；
  - `local_tools_clear`：清空已启用的插件工具。
- 切回云端模型时自动解除限制；云端会话继续拥有全部工具。
- 在系统提示里加入本地模式指引，并在 `model/selection` 事件发生时立即应用/解除
  限制（DSH 在 `agent/pre-step` 之前就完成了工具集解析，不能等 pre-step）。

### 3. 模型徽标（`dsh-local-model-badges`）

在 DSH 模型选择器中显示与 DeepSeek 官方模型 `1214` 徽标同样式的标签：

- `本地版小模型 qwen`
- `本地版小模型 deepseek`

徽标显示在模型名之前（触发按钮、菜单、选项行）。其他模型的徽标行为保持不变。

### 4. DeepSeek 工具调用修复

Ollama 的 `deepseek-r1:8b` 虽然 `/api/show` 报告 `tools` 能力，但原始对话模板
没有把工具定义（`.Tools`）渲染给模型，直接 API 测试时模型会编造工具结果而不会
发出工具调用。仓库中的 `Modelfile.deepseek` 使用含 `.Tools` 的模板重建别名，
修复后直接 API 可以生成 `tool_calls`。

注意：模型层面对工具调用的稳定性仍然有限，详见 [测试结果](docs/TEST-RESULTS.md)。

### 5. DSH 上下文与超时修正

- DeepSeek 实际窗口 32768。DSH 默认 compaction 预留 65536 headroom + 输出 token，
  直接声明 32768 会在切换模型时触发 `MODEL_SWITCH_COMPACTION_FAILED`。
  配置里把 DSH 侧声明为 98304、maxTokens 设为 4096，使压缩阈值落在
  `98304 - 4096 - 65536 = 28672`，仍在实际 32K 窗口内。
- 本机 CPU 预填充/生成较慢，请求超时上调到 3600000ms，流空闲超时 1800000ms，
  retryPolicy 设为不自动重试（避免慢请求被重复放大）。
- `timeoutMs` 不会改掉 Node.js 内置 fetch（undici）默认的 5 分钟
  `headersTimeout`。本地 Qwen 的 1.6 万 token 提示词预填充超过 5 分钟时仍会以
  `Request timed out ... waiting for response headers` 失败。Host 插件
  `dsh-local-ollama-fetch` 把发往 `127.0.0.1/localhost:11434` 的 fetch 换成
  无 5 分钟响应头上限的 `node:http` 实现，其它请求不变。
- Qwen 与 DeepSeek 的 `maxTokens` 均为 4096。

## 快速安装

### 1. 创建 Ollama 模型

```bash
chmod +x scripts/setup-ollama.sh
./scripts/setup-ollama.sh
```

脚本会 pull 两个基础模型（数 GB），然后创建 `qwen3.5:4b-local` 和
`deepseek-r1:8b-local`。也可以手动执行：

```bash
ollama pull qwen3.5:4b
ollama pull deepseek-r1:8b
ollama create qwen3.5:4b-local -f ollama/Modelfile.qwen
ollama create deepseek-r1:8b-local -f ollama/Modelfile.deepseek
```

### 2. 合并 DSH 配置

把 [config/dsh-local-ollama.patch.yml](config/dsh-local-ollama.patch.yml) 中的
`llm-pi-ai` 条目合并到：

```text
$DSH_HOME/profiles/desktop/cordis.patch.yml
```

这是顶层 YAML 数组，**不要覆盖整个文件**。如果已有 `llm-pi-ai` 行，则把
`providers.local-ollama` 合并进已有 config。`Authorization: Bearer ollama` 是
本地 Ollama 不需要鉴权时的占位值。

### 3. 安装三个 DSH 插件

通过 DSH 的 Plugin Manager：

- `Add plugin` 选择本地目录 `plugins/dsh-local-model-tools`
- `Add plugin` 选择本地目录 `plugins/dsh-local-model-badges`
- `Add plugin` 选择本地目录 `plugins/dsh-local-ollama-fetch`

或者使用带 `plugin_manager` 工具的会话执行：

```text
install_bundle target=<本仓库绝对路径>/plugins/dsh-local-model-tools
install_bundle target=<本仓库绝对路径>/plugins/dsh-local-model-badges
install_bundle target=<本仓库绝对路径>/plugins/dsh-local-ollama-fetch
```

`dsh-local-model-tools` 声明了对 DSH 安装内的 `@deepseek-ai/dsh-tools` 的
peerDependency；DSH 的插件运行时会把该依赖解析到安装目录。**安装/更新后必须重启
DSH Desktop**，Host 侧插件的新 JavaScript 模块才会生效。

### 4. 选择模型

重启 DSH Desktop，打开模型选择器，在 **本地模型（Ollama）** 分组中选择
**Qwen3.5-4B** 或 **DeepSeek-R1-8B**。

- 第一次本地请求需要加载模型并预填充系统提示词，CPU 上可能要几分钟；之后会快一些。
- 模型选择器会把所选模型保存为新会话的默认模型，如果只是应急，记得切回云端模型。
- 用完本地模型后可以用 `ollama stop <model>` 释放内存。

## 测试与能力结论（摘要）

详细数据见 [docs/TEST-RESULTS.md](docs/TEST-RESULTS.md)。结论：

- **Qwen3.5-4B**：中文问答、简单代码、直接工具调用均通过；在 DSH headless 中成功
  调用 `bash` 并返回预期输出。适合作为本地工具型备用模型。
- **DeepSeek-R1-8B**：中文问答和简单代码正确；补工具模板后直接 API 可生成
  `tool_calls`，但在 DSH 中不稳定：会出现命令参数格式错误、重复重试，或把工具调用
  写成普通文本。适合离线的推理/代码问答，不适合代理式工具流程。
- 本地模型都只适合轻量任务；重插件（REA/LibTV）、复杂多步任务仍建议使用云端模型。

## 已知问题与限制

- 自定义 DeepSeek 模板下，模型会在正文里混入思考内容并可能带出 `</think>` 字样；
  这是工具模板与思考解析的折中，最终答案仍可读取。
- DeepSeek-R1-8B 实际上下文只有 32K，DSH 约 28.7K 触发压缩；长对话会丢失旧历史。
- Qwen3.5-4B 声明了图片输入能力，但本次没有做视觉实测。
- 本仓库没有包含任何 API key、DSH 凭据或会话日志；不要把凭据提交到仓库。
- 不同 DSH 版本的内部 API（`agent/pre-step`、`tools.restrict`、`session/event` 等）
  可能变化；本仓库只验证了上述环境版本。

## 许可与致谢

仓库代码以 MIT 许可发布。Qwen3.5-4B 为 Apache-2.0；DeepSeek-R1 为 MIT。
DeepSeek 工具模板改写自 Ollama registry 中
`deepseek-r1:671b-0528-q4_K_M` 的模板（DeepSeek-R1-0528），用于补齐
`deepseek-r1:8b` 缺失的工具定义段。

参考：

- Ollama issue #12115：<https://github.com/ollama/ollama/issues/12115>
- Ollama issue #10935：<https://github.com/ollama/ollama/issues/10935>
- Unsloth DeepSeek-R1-0528 GGUF 的 tool-calling 更新：
  <https://huggingface.co/unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF/discussions/7>
