# 测试结果

测试日期：2026-12-26。机器：macOS 15.0.1 / Intel i9-9880H / 16GB / 无 GPU 推理，
Ollama 0.40.16。DSH 版本 0.2.2-rc.5。

测试分两类：

1. **直接 Ollama API 测试**：验证模型本身的中文问答、代码生成、function calling；
2. **DSH headless 测试**：在独立的临时 `DSH_HOME` 里使用与桌面相同的本地 provider
   和 `dsh-local-model-tools` 插件，验证 DSH 的工具调用链路。

> 不是基准测试。CPU 负载、模型冷/热、系统内存压力都会显著影响时间。

---

## 1. Qwen3.5-4B（`qwen3.5:4b-local`）

`qwen3.5:4b-local`：Q4_K_M，3.3GB，`num_ctx=131072`，thinking 通过
`reasoning_effort=none` 关闭。

### 直接 Ollama `/api/chat`

| 测试 | 结果 | 用时 | 细节 |
|---|---|---:|---|
| 中文简单问答：「用一句简体中文回答：1+1 等于几？」 | ✅ | 15.5 s | 含模型加载 14.9 s，回答 `2` |
| 工具调用：`get_weather(city)` 查北京天气 | ✅ | 7.7 s | `tool_calls[0].function.name=get_weather`，arguments `{"city":"北京"}` |
| 简单代码：Python `add(a, b)` | ✅ | 2.0 s | 返回 `def add(a, b): return a + b` |

### DSH headless

任务：

```text
请使用 bash 工具执行命令 printf DSH_QWEN_OK，然后把命令输出原样告诉我。只做这一件事。
```

结果：

- 请求 header 中工具数：**16**（核心内置工具 + 3 个 meta 工具），不是 473；
- 模型实际调用了 `bash`；
- 工具结果被读取后，最终回答：`命令输出为：DSH_QWEN_OK`；
- 退出码 0。

结论：**Qwen3.5-4B 已能正常调用 DSH 的本地工具，是本地应急的首选模型。**

---

## 2. DeepSeek-R1-0528-Qwen3-8B（`deepseek-r1:8b-local`）

`deepseek-r1:8b-local`：Q4_K_M，5.2GB，`num_ctx=32768`。测试分为“修复模板前”和
“修复模板后”。

### 2.1 修复工具模板前

使用 Ollama 官方 `deepseek-r1:8b` 模板。

| 测试 | 结果 | 用时 | 细节 |
|---|---|---:|---|
| 中文简单问答 | ✅ | 73.5 s | 含加载 19.6 s；255 输出 token；正文 `1+1等于2。` |
| 工具调用：`get_weather(city)` | ❌ | 81.5 s | **tool_calls 为空**；模型自己模拟并编造了一段天气（还带了一个旧日期） |
| 简单代码：Python `add(a, b)` | ✅ | 12.8 s | 输出正确的 `add` 函数 |

### 2.2 修复工具模板后

用 `ollama/Modelfile.deepseek` 重建别名（模板含 `.Tools`）。

| 测试 | 结果 | 用时 | 细节 |
|---|---|---:|---|
| 直接 `/api/chat` 工具调用 | ✅ | 86.5 s | `tool_calls` 给出 `get_weather(city="Beijing")` |
| 直接 `/v1/chat/completions` 工具调用 | ✅ | 38.6 s | OpenAI 兼容端点返回 `tool_calls[0].function.name=get_weather`，arguments `{"city":"北京"}` |
| 简单中文问答 | ⚠️ 可用但输出变“脏” | 78.7 s | 回答 `2` 正确，但思考内容混在正文里，并带 `</think>`；见已知限制 |
| `think: true` 对照 | ⚠️ | — | 同样没有把 thinking 分离回 `thinking` 字段 |

### 2.3 DSH headless

**bash 任务**（与 Qwen 相同）：

```text
请使用 bash 工具执行命令 printf DSH_DEEPSEEK_OK，然后把命令输出原样告诉我。只做这一件事。
```

- 请求 header 工具数：**16**；
- 模型确实发出了 `bash` 工具调用（能走到工具执行器）；
- 参数被写成 `/bin/sh -c printf \"DSH_DEEPSEEK_OK\"`，在 DSH bash 工具的 shell
  包装方式下等价于 `sh -c printf`，结果是 `printf: usage: ...`（exit code 2）；
- 模型随后反复生成类似的错误命令并重试，测试被人工终止。

**read 任务**：

```text
请使用 read 工具读取文件 hello.txt，然后只回复文件里的内容。只做这一件事。
```

- 工具 `read` 在请求 header 里；
- 模型没有发出可执行的 `tool_call` 事件，而是把工具调用格式当成普通文本输出，
  回答里出现类似 `</tool call>` 的片段和“result is pending”；
- DSH 把这个文本当作最终回复，本轮结束，文件没有被读取。

结论：**补模板后 DeepSeek 8B 具备生成工具调用的能力，但在 DSH 里的稳定性不足；
它更适合纯文本推理/代码问答，不适合做需要可靠工具执行的本地 agent。**

---

## 3. 性能记录（仅本机 CPU）

| 模型/场景 | 结果 |
|---|---|
| Qwen 冷启动后第一次简单回答 | 15.5 s（加载 14.9 s） |
| Qwen 热态工具调用（小提示词） | 7.7 s |
| DeepSeek DSH 请求（3,459 prompt tokens） | 预填充 188.6 s（18.3 token/s）+ 生成 388 token 用 159.8 s（2.4 token/s），约 5.8 分钟 |
| Qwen 模型加载内存（131K 上下文） | runner RSS 约 7.3GB；Ollama size 8.09GB |
| DeepSeek 模型加载内存（32K 上下文） | runner RSS 约 5.34GB；Ollama size 10.35GB |

注意：Qwen 在 DSH 的完整提示词（不是直接 API 的小提示词）上的首次预填充仍需
数分钟，这是后文“工具精简”重要的原因。

---

## 4. 验证边界

- 本次模型功能测试使用 DSH **headless** profile（通过命令行 `headless` 启动，独立
  临时 DSH_HOME）；不是桌面 GUI 的最终点击验证。
- 桌面 profile 里安装的插件版本、`cordis.patch.yml` 配置、Ollama 别名都已检查，
  但测试时 DSH 桌面进程尚未重启；`dsh-local-model-tools` v2.1.0、徽标插件的最终
  界面效果需要在重启 DSH 后确认。
- Qwen3.5-4B 的图片输入能力只在模型 metadata 中确认（`vision`），没有进行图片
  任务实测。
- 工具调用测试只覆盖一个简单工具/命令场景，不代表复杂多步任务的可靠性。
