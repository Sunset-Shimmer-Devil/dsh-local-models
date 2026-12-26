#!/usr/bin/env python3
"""Direct Ollama smoke tests for the two local models.

Usage:
    OLLAMA_HOST=http://127.0.0.1:11434 python3 scripts/test-models.py [qwen|deepseek|all]

The script uses the /api/chat endpoint with `tools`; it prints tokens/second,
finish reason, a text snippet and any generated tool calls. It does not test
DSH itself or measure the desktop profile's full prompt.
"""
import json
import os
import sys
import time
import urllib.request

BASE = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
MODELS = {
    "qwen": {"model": "qwen3.5:4b-local", "think": False, "max_predict": 512},
    "deepseek": {"model": "deepseek-r1:8b-local", "think": None, "max_predict": 512},
}

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Get current weather for a city",
            "parameters": {
                "type": "object",
                "properties": {"city": {"type": "string", "description": "City name"}},
                "required": ["city"],
            },
        },
    }
]


def chat(payload, timeout=900):
    request = urllib.request.Request(
        BASE + "/api/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    started = time.time()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8")), time.time() - started
    except Exception as error:  # network/HTTP errors are test results too
        return {"error": str(error)}, time.time() - started


def summarize(data, wall):
    if "error" in data:
        return {"wall_s": round(wall, 1), "error": data["error"]}
    message = data.get("message", {})
    result = {
        "wall_s": round(wall, 1),
        "done_reason": data.get("done_reason"),
        "prompt_tokens": data.get("prompt_eval_count"),
        "output_tokens": data.get("eval_count"),
        "load_s": round((data.get("load_duration") or 0) / 1e9, 2),
        "prompt_eval_s": round((data.get("prompt_eval_duration") or 0) / 1e9, 2),
        "eval_s": round((data.get("eval_duration") or 0) / 1e9, 2),
        "content": (message.get("content") or "")[:400],
        "thinking_chars": len(message.get("thinking") or ""),
        "tool_calls": message.get("tool_calls"),
    }
    if data.get("eval_count") and data.get("eval_duration"):
        result["decode_tokens_per_s"] = round(
            data["eval_count"] / (data["eval_duration"] / 1e9), 2
        )
    return result


def run(label, spec):
    print("=" * 20, label, "=" * 20, flush=True)
    base = {
        "model": spec["model"],
        "stream": False,
        "options": {"num_predict": spec["max_predict"], "temperature": 0},
    }
    if spec["think"] is not None:
        base["think"] = spec["think"]

    for name, prompt, tools in (
        ("BASIC", "用一句简体中文回答：1+1 等于几？", None),
        ("TOOL", "请调用 get_weather 查询北京今天的天气，不要自己编造天气。", TOOLS),
        ("CODE", "写一个 Python 函数 add(a, b) 返回两数之和，只输出代码。", None),
    ):
        payload = {**base, "messages": [{"role": "user", "content": prompt}]}
        if tools is not None:
            payload["tools"] = tools
        data, wall = chat(payload)
        print(name, json.dumps(summarize(data, wall), ensure_ascii=False), flush=True)


def main():
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    if which not in ("all", "qwen", "deepseek"):
        raise SystemExit("usage: test-models.py [qwen|deepseek|all]")
    for key in ("qwen", "deepseek"):
        if which in ("all", key):
            run(key.upper(), MODELS[key])
            print(
                "Tip: run `ollama stop %s` before testing the other model if memory is tight."
                % MODELS[key]["model"],
                flush=True,
            )


if __name__ == "__main__":
    main()
