"""Estimate visible input tokens for the local, synthetic benchmark only.

Optional tool: python -m pip install tiktoken==0.12.0
Usage: python scripts/measure-input.py [artifacts/bench-...]
Only the public tokenizer vocabulary is downloaded on first use. The request
bodies remain on this computer. No framing, hidden service tokens or pricing.
"""
import json
import sys
from pathlib import Path

import tiktoken


def estimate(packet, encoding):
    def count(text):
        return len(encoding.encode_ordinary(text))

    tokens = count(json.dumps(packet["tools"], ensure_ascii=False, separators=(",", ":")))
    for item in packet["input"]:
        for key in ("name", "arguments", "output", "content"):
            field = item.get(key)
            if isinstance(field, str):
                tokens += count(field)
            elif isinstance(field, list):
                for part in field:
                    if part.get("type") == "input_image":
                        raise ValueError("This benchmark supports text-only inputs")
                    tokens += count(part.get("text", ""))
    return tokens


def main():
    root = Path(__file__).resolve().parents[1] / "artifacts"
    if len(sys.argv) > 1:
        directory = Path(sys.argv[1])
    else:
        latest = max(root.glob("bench-*/summary.json"), key=lambda p: p.stat().st_mtime, default=None)
        if not latest:
            sys.exit("Run npm run benchmark first.")
        directory = latest.parent
    encoding = tiktoken.get_encoding("o200k_base")
    print(directory)
    base = {}
    for row in json.loads((directory / "summary.json").read_text(encoding="utf-8")):
        version, size = row["version"], row["size"]
        file = directory / f"{version}-{size}.json"
        packets = json.loads(file.read_text(encoding="utf-8"))
        tokens = sum(estimate(packet, encoding) for packet in packets)
        if version == "0.6.1":
            base[size] = tokens
        savings = 1 - tokens / base[size]
        print(f"{version:>7}  size={size:3}  requests={len(packets):2}  tokens≈{tokens:6}  saved={savings:6.2%}")


if __name__ == "__main__":
    main()
