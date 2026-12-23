"""
POST SSE 流式 Agent 调度循环
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections.abc import AsyncGenerator
from typing import Any

from .adapters import MockPlannerAdapter, resolve_adapter
from .logger import log_hop
from .schemas import AgentChatRequest, validate_tool_call


def format_sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


async def stream_agent_turn(req: AgentChatRequest) -> AsyncGenerator[str, None]:
    started_at = time.perf_counter()
    trace_id = f"srv-{uuid.uuid4().hex[:8]}"
    adapter, info = resolve_adapter()

    assets_count = len((req.timeline or {}).get("assets") or {})
    tracks = (req.timeline or {}).get("tracks") or []
    clips_count = len(tracks[0].get("clips") or []) if tracks else 0
    tpl_summary = "无"
    if req.templateContext:
        tpl = req.templateContext.get("template") or {}
        cands = req.templateContext.get("candidates") or []
        stats = req.templateContext.get("tokenStats") or {}
        tpl_summary = (
            f"{len(tpl.get('slots') or [])} 个槽位 / {len(cands)} 段候选素材 / "
            f"拼图 {stats.get('totalPayloadKb', '?')}KB (省 {stats.get('savedPercent', '?')}% Token)"
        )
    log_hop(
        "① 前端 → Python",
        "收到浏览器请求",
        [
            ("通信方向", "浏览器前端 ---> FastAPI POST /api/agent/chat-stream"),
            ("配置模型", f"{info['activeProvider']} / {info['model']}"),
            ("用户指令", req.message),
            ("时间轴规模", f"{assets_count} 个素材 / {clips_count} 个片段 / {len(req.history)} 条历史"),
            ("模版上下文", tpl_summary),
        ],
        color="34",
        trace_id=trace_id,
        payload_label="前端发给 Python 的完整入参 JSON",
        payload=req.model_dump(),
    )

    yield format_sse(
        "turn_start",
        {
            "traceId": trace_id,
            "provider": info["activeProvider"],
            "model": info["model"],
        },
    )

    try:
        history = [{"role": h.role, "content": h.content} for h in req.history]
        result = await adapter.plan(
            req.message, req.timeline, history, req.templateContext, trace_id=trace_id
        )
    except Exception as exc:  # noqa: BLE001
        # 若真实 LLM 网络或鉴权异常，降级回 Mock 并向前端透明说明
        fallback_note = f"真实模型调用失败 ({exc})，已自动降级至 Mock 规划器"
        log_hop(
            "⚠ 异常降级",
            "上游模型调用失败，已切至 Mock",
            [
                ("降级原因", fallback_note),
            ],
            color="31",
            trace_id=trace_id,
            level=logging.WARNING,
        )
        result = await MockPlannerAdapter(fallback_note=fallback_note).plan(
            req.message, req.timeline, [], req.templateContext, trace_id=trace_id
        )

    # 流式推送思考过程
    thinking = result.thinking or ""
    for i in range(0, len(thinking), 12):
        yield format_sse("thinking_delta", {"traceId": trace_id, "delta": thinking[i : i + 12]})
        await asyncio.sleep(0.015)

    # 逐条二次校验并推送 Tool Call
    accepted_calls: list[dict[str, Any]] = []
    for call in result.tool_calls:
        ok, normalized, err = validate_tool_call(call["name"], call.get("args", {}))
        if not ok:
            log_hop(
                "⚠ 参数拦截",
                "Tool Call 未通过 Pydantic v2 校验",
                [
                    ("工具名称", call["name"]),
                    ("错误详情", err),
                ],
                color="31",
                trace_id=trace_id,
                level=logging.WARNING,
            )
            yield format_sse("error", {"traceId": trace_id, "message": f"Tool 参数校验失败: {err}"})
            continue
        call_payload = {
            "id": call.get("id") or f"tc-{uuid.uuid4().hex[:6]}",
            "name": call["name"],
            "args": normalized,
        }
        accepted_calls.append(call_payload)
        yield format_sse("tool_call", {"traceId": trace_id, "call": call_payload})
        await asyncio.sleep(0.05)

    # 流式推送最终自然语言回复
    reply = result.reply or ""
    for i in range(0, len(reply), 8):
        yield format_sse("assistant_delta", {"traceId": trace_id, "delta": reply[i : i + 8]})
        await asyncio.sleep(0.012)

    latency_ms = int(round((time.perf_counter() - started_at) * 1000))
    tool_names = ", ".join(c["name"] for c in accepted_calls) if accepted_calls else "无（纯对话回复）"
    log_hop(
        "④ Python → 前端",
        "SSE 回传浏览器完成",
        [
            ("通信方向", "FastAPI ---> 浏览器前端 (POST SSE)"),
            ("实际执行", f"{result.provider} / {result.model}"),
            ("总耗时", f"{latency_ms} ms"),
            ("下发 Tool", f"{len(accepted_calls)} 条 ({tool_names})"),
            ("是否降级", bool(result.fallback_note)),
            ("最终回复", reply),
        ],
        color="32",
        trace_id=trace_id,
        payload_label="Python 回传给前端的完整结果 JSON",
        payload={
            "provider": result.provider,
            "model": result.model,
            "latencyMs": latency_ms,
            "fallbackNote": result.fallback_note,
            "thinking": result.thinking,
            "toolCalls": accepted_calls,
            "reply": reply,
        },
    )
    yield format_sse(
        "turn_done",
        {
            "traceId": trace_id,
            "provider": result.provider,
            "model": result.model,
            "latencyMs": latency_ms,
            "fallbackNote": result.fallback_note,
        },
    )
