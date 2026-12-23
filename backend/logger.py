"""
结构化方向日志工具（供 uvicorn 终端清晰区分：
① 前端 → Python  ② Python → 第三方模型  ③ 第三方模型 → Python  ④ Python → 前端）

支持 CJK 宽字符对齐表格 + 完整缩进 JSON（自动脱敏超长 Base64 图片串）。
"""
from __future__ import annotations

import json
import logging
import sys
import unicodedata
from datetime import datetime
from typing import Any


def _configure_logger() -> logging.Logger:
    logger = logging.getLogger("nve.agent")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    if not logger.handlers:
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(logging.Formatter("%(message)s"))
        logger.addHandler(handler)
    return logger


_logger = _configure_logger()


def _sanitize_for_log(value: Any, key: str | None = None, parent_key: str | None = None) -> Any:
    if isinstance(value, dict):
        return {
            k: _sanitize_for_log(v, key=k, parent_key=key)
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_sanitize_for_log(item, key=None, parent_key=key) for item in value]
    if isinstance(value, str):
        if parent_key == "inline_data" and key == "data" and len(value) > 120:
            return f"<base64 omitted, {len(value)} chars>"
        if value.startswith("data:image/") and ";base64," in value and len(value) > 120:
            prefix = value.split(";base64,", 1)[0]
            return f"<{prefix};base64 omitted, {len(value)} chars>"
    return value


def _display_width(text: str) -> int:
    width = 0
    for ch in text:
        width += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return width


def _pad_right(text: str, target_width: int) -> str:
    return text + " " * max(0, target_width - _display_width(text))


def _wrap_cell(text: str, max_width: int) -> list[str]:
    compact = " ".join((text or "").splitlines()).strip()
    if not compact:
        return ["-"]
    lines: list[str] = []
    cur = ""
    cur_w = 0
    for ch in compact:
        ch_w = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if cur and cur_w + ch_w > max_width:
            lines.append(cur)
            cur = ch
            cur_w = ch_w
        else:
            cur += ch
            cur_w += ch_w
    if cur:
        lines.append(cur)
    return lines


def _format_cell_value(val: Any) -> str:
    if val is None:
        return "-"
    if isinstance(val, bool):
        return "是" if val else "否"
    if isinstance(val, (list, dict)):
        return json.dumps(val, ensure_ascii=False)
    return str(val)


def _render_table(rows: list[tuple[str, Any]], max_val_width: int = 72) -> str:
    if not rows:
        return ""
    norm_rows: list[tuple[str, list[str]]] = []
    key_w = _display_width("字段")
    val_w = _display_width("内容")
    for k, v in rows:
        k_str = str(k)
        wrapped = _wrap_cell(_format_cell_value(v), max_val_width)
        key_w = max(key_w, _display_width(k_str))
        for line in wrapped:
            val_w = max(val_w, _display_width(line))
        norm_rows.append((k_str, wrapped))

    top = f"┌─{'─' * key_w}─┬─{'─' * val_w}─┐"
    header = f"│ {_pad_right('字段', key_w)} │ {_pad_right('内容', val_w)} │"
    mid = f"├─{'─' * key_w}─┼─{'─' * val_w}─┤"
    bot = f"└─{'─' * key_w}─┴─{'─' * val_w}─┘"

    out = [top, header, mid]
    for k_str, wrapped in norm_rows:
        for idx, line in enumerate(wrapped):
            left = _pad_right(k_str if idx == 0 else "", key_w)
            right = _pad_right(line, val_w)
            out.append(f"│ {left} │ {right} │")
    out.append(bot)
    return "\n".join(out)


def _ansi(text: str, color: str) -> str:
    if not color:
        return text
    return f"\033[1;{color}m{text}\033[0m"


def log_hop(
    step: str,
    title: str,
    summary_rows: list[tuple[str, Any]],
    *,
    color: str = "36",
    trace_id: str | None = None,
    payload_label: str | None = None,
    payload: Any = None,
    level: int = logging.INFO,
) -> None:
    ts = datetime.now().strftime("%H:%M:%S")
    trace_part = f" | trace={trace_id}" if trace_id else ""
    rule = "═" * 78
    banner = _ansi(f"{ts}  {step}  {title}{trace_part}", color)
    parts = ["", rule, banner, _render_table(summary_rows)]
    if payload is not None:
        label = payload_label or "完整 JSON"
        parts.append(_ansi(f"▼ {label}", color))
        parts.append(json.dumps(_sanitize_for_log(payload), ensure_ascii=False, indent=2))
    parts.append(rule)
    _logger.log(level, "\n".join(parts))


def log_event(event: str, *, level: int = logging.INFO, **fields: Any) -> None:
    payload: dict[str, Any] = {
        "time": datetime.now().strftime("%H:%M:%S"),
        "level": logging.getLevelName(level),
        "event": event,
        **fields,
    }
    sanitized = _sanitize_for_log(payload)
    _logger.log(level, json.dumps(sanitized, ensure_ascii=False, indent=2))
