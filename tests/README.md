# 复现测试

## 直接 Ollama 测试

```bash
# Qwen
python3 scripts/test-models.py qwen
# DeepSeek
python3 scripts/test-models.py deepseek
# 两个
python3 scripts/test-models.py all
```

脚本会向 `/api/chat` 发送三个提示：简单中文问题、`get_weather` function call、
简单 Python 代码。每项输出耗时、token、tool_calls 和内容片段。

注意：

- 请先完成 `scripts/setup-ollama.sh` 创建两个 `*-local` 别名；
- 16GB 机器上建议一次只留一个模型在内存里，可用 `ollama stop <model>`；
- 测量时间受 CPU 占用影响，不是 benchmark。

## DSH headless 测试

正式使用请通过 DSH 的 Plugin Manager 安装插件。下面的流程只用于**隔离测试**，
不会改动正在使用的 desktop profile。

在已安装 DSH CLI 的终端（Desktop 环境需要把下面的 `dsh` 换成
`"$DSH_NODE_EXECUTABLE" "$DSH_INSTALL_DIR/lib/bin.js"`，并设置 `ELECTRON_RUN_AS_NODE=1`）：

```bash
export TEST_HOME=$(mktemp -d)
export TEST_CWD=$(mktemp -d)

# 1. 初始化一个临时 headless profile
DSH_HOME="$TEST_HOME" dsh headless --help >/dev/null

# 2. 把本仓库的 tools 插件安装进测试 profile
DSH_HOME="$TEST_HOME" dsh plugin --profile headless add "$PWD/plugins/dsh-local-model-tools"

# 3. 把插件加入测试 profile 的 bundles，并把 config/dsh-local-ollama.patch.yml
#    合并进 profile 的 cordis.patch.yml；同时设置 agent-default-model 为要测的模型。
#    这一步是临时测试 profile 的手工配置，正常安装请用 Plugin Manager + 桌面配置。

# 4. 运行（Qwen，替换模型名即可测 DeepSeek）
cd "$TEST_CWD"
DSH_HOME="$TEST_HOME" dsh headless --approval-policy never \
  "请使用 bash 工具执行命令 printf DSH_QWEN_OK，然后把命令输出原样告诉我。只做这一件事。"
```

测试完成后删除 `$TEST_HOME`、`$TEST_CWD` 和临时 worktree。不要把测试 profile
留在正式的 `$DSH_HOME/profiles/desktop` 里。

### 结果记录（2026-12-26）

- Qwen：请求 header 16 个工具；成功调用 `bash`，最终输出 `命令输出为：DSH_QWEN_OK`，
  退出码 0。
- DeepSeek：请求 header 16 个工具；能发出 `bash` 工具调用，但命令参数格式错误
  （`/bin/sh -c printf \"DSH_DEEPSEEK_OK\"` 触发 `printf: usage`）并重复重试。
  `read` 测试中把工具调用写在文本里，没有执行。详见
  [docs/TEST-RESULTS.md](../docs/TEST-RESULTS.md)。

## 桌面验证清单

重启 DSH Desktop 后：

1. 在模型选择器看到「本地模型（Ollama）」分组；
2. 看到 Qwen3.5-4B 与 DeepSeek-R1-8B 两项，图标前有「本地版小模型 qwen /
   deepseek」徽标；
3. 新会话选 Qwen，让它执行一个文件/命令任务，确认提示词不会再因工具数量超限；
4. 需要插件工具时，模型调用 `local_tools_search` / `local_tools_use`，下一轮请求
   能看见并调用启用的工具；
5. 切回云端模型，确认 REA/LibTV 等完整工具列表恢复。
