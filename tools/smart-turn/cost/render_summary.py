#!/usr/bin/env python3
"""Renders the cost benches' JSON results as a markdown table for the workflow step summary.

Usage: python render_summary.py RESULT.json [RESULT.json ...]
"""

from __future__ import annotations

import json
import sys

COLUMNS = (
    ("placement", "placement"),
    ("startup_ms", "startup (ms)"),
    ("per_call_p50_ms", "per-call p50 (ms)"),
    ("per_call_p95_ms", "per-call p95 (ms)"),
    ("cpu_ms_per_call", "CPU ms/call"),
    ("peak_rss_mb", "peak RSS (MB)"),
)


def cell(value: object) -> str:
    if value is None:
        return "-"
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    results = []
    for path in sys.argv[1:]:
        with open(path, encoding="utf-8") as handle:
            results.append(json.load(handle))

    print("| " + " | ".join(header for _, header in COLUMNS) + " |")
    print("| " + " | ".join("---" for _ in COLUMNS) + " |")
    for result in results:
        print("| " + " | ".join(cell(result.get(key)) for key, _ in COLUMNS) + " |")

    print()
    for result in results:
        extras = {
            key: value
            for key, value in result.items()
            if key not in {key for key, _ in COLUMNS}
        }
        print(f"- **{result['placement']}**: `{json.dumps(extras, sort_keys=True)}`")


if __name__ == "__main__":
    main()
