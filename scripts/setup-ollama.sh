#!/usr/bin/env bash
# Pull the two base models and create the DSH-compatible local aliases.
# Requires Ollama >= 0.30 (tested with 0.40.16). Downloads several GB.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v ollama >/dev/null 2>&1; then
  echo "ollama was not found on PATH. Install Ollama first." >&2
  exit 1
fi

echo "==> Pulling Qwen3.5-4B"
ollama pull qwen3.5:4b
echo "==> Pulling DeepSeek-R1-0528-Qwen3-8B"
ollama pull deepseek-r1:8b

echo "==> Creating qwen3.5:4b-local (num_ctx=131072)"
ollama create qwen3.5:4b-local -f ollama/Modelfile.qwen

echo "==> Creating deepseek-r1:8b-local (num_ctx=32768, tool-enabled template)"
ollama create deepseek-r1:8b-local -f ollama/Modelfile.deepseek

echo "==> Installed models"
ollama list | grep -E 'qwen3\.5:4b-local|deepseek-r1:8b-local'

cat <<'EOF'
Done.

Next steps:
  1. Merge config/dsh-local-ollama.patch.yml into your DSH profile's cordis.patch.yml.
  2. Install both plugins from plugins/ through DSH's Plugin Manager.
  3. Restart DSH Desktop.

See README.md and docs/TROUBLESHOOTING.md for details and known limitations.
EOF
