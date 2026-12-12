"""Local vision helper: send a screenshot to the Ollama vision model."""

import argparse
import base64
import json
import sys
import urllib.request


DEFAULT_MODEL = "qwen3-vl:4b"
DEFAULT_PROMPT = (
    "请用中文描述这张截图：先识别图中所有可见文字，再说明界面布局、"
    "配色和任何看起来不对劲的地方，比如文字重叠、间距过大、元素错位。"
)


def encode_image(path):
    with open(path, "rb") as f:
        return base64.b64encode(f.read()).decode("ascii")


def ask_vision(image_path, prompt, model, api_url):
    payload = {
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": prompt,
                "images": [encode_image(image_path)],
            }
        ],
        "stream": False,
    }
    req = urllib.request.Request(
        api_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data.get("message", {}).get("content", "")


def main():
    try:
        sys.stdout.reconfigure(encoding="gbk", errors="replace")
        sys.stderr.reconfigure(encoding="gbk", errors="replace")
    except Exception:
        pass

    parser = argparse.ArgumentParser(description="Ask the local vision model about an image.")
    parser.add_argument("image", help="path to the image file")
    parser.add_argument("prompt", nargs="?", default=DEFAULT_PROMPT,
                        help="optional question to ask about the image")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="Ollama model name")
    parser.add_argument("--api", default="http://127.0.0.1:11434/api/chat",
                        help="Ollama chat API URL")
    args = parser.parse_args()

    try:
        answer = ask_vision(args.image, args.prompt, args.model, args.api)
    except Exception as e:
        print(f"vision error: {e}", file=sys.stderr)
        sys.exit(1)

    print(answer)


if __name__ == "__main__":
    main()
