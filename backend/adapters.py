"""
双 LLM 适配器 + 离线确定性 Mock 适配器：
- LLM_PROVIDER=mock              : 零外部依赖离线演示模式
- LLM_PROVIDER=openai_compatible : 支持 OpenAI / DeepSeek / Qwen / 智谱 / 自定义网关
- LLM_PROVIDER=gemini            : 优先走 google-genai SDK，未安装 SDK 时回退原生 REST API

若选中真实模型但未配置 API Key，自动优雅降级至 MockPlannerAdapter，并在健康检查和响应头中标明原因。
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

import httpx

from .logger import log_hop
from .schemas import validate_tool_call

LLM_PROVIDER_ENV = "LLM_PROVIDER"

SYSTEM_PROMPT = """你是一位专业 Web Native 视频剪辑 AI Agent。
原始视频从未上传云端，你只能基于用户提供的 TimelineDSL 元数据（assets 与 tracks）输出结构化的剪辑 Tool Calls。

硬性规则：
1. 绝不手算 timelineStartMs，端侧磁吸编译器会确定性重算所有绝对时间坐标。
2. 所有时间字段单位均为毫秒（ms），如 0.8 秒 = 800，3 秒 = 3000。
3. 只能调用已注册的 5 个剪辑原语：merge_assets_with_transition、trim_clip、split_or_delete_clip、set_transition、apply_template_edit_plan。
4. 转场 type 仅允许：crossfade | wipe_left | wipe_right | zoom_in | slide_left | dip_to_black（移除传 null）。
5. 当合并素材时优先使用 merge_assets_with_transition 传入素材 assetId；当提供模版槽位特征与候选素材时，调用 apply_template_edit_plan 为每个槽位分配候选 assetId 并确保 sourceOutMs - sourceInMs 贴合槽位 durationMs 且不超过对应素材时长。
6. 使用简洁中文回复用户。"""

OPENAI_TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "merge_assets_with_transition",
            "description": "将多段本地素材合并到主视频轨，并可选添加统一转场特效",
            "parameters": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "assetId": {"type": "string"},
                                "sourceInMs": {"type": "integer"},
                                "sourceOutMs": {"type": "integer"},
                                "playbackRate": {"type": "number"},
                            },
                            "required": ["assetId"],
                            "additionalProperties": False,
                        },
                    },
                    "transition": {
                        "type": ["object", "null"],
                        "properties": {
                            "type": {
                                "type": "string",
                                "enum": ["crossfade", "wipe_left", "wipe_right", "zoom_in", "slide_left", "dip_to_black"],
                            },
                            "durationMs": {"type": "integer"},
                            "easing": {"type": "string", "enum": ["linear", "easeInOutCubic"]},
                        },
                        "required": ["type", "durationMs"],
                        "additionalProperties": False,
                    },
                    "replaceTrack": {"type": "boolean"},
                },
                "required": ["items"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "trim_clip",
            "description": "裁剪指定片段的源素材入出点区间",
            "parameters": {
                "type": "object",
                "properties": {
                    "clipId": {"type": "string"},
                    "sourceInMs": {"type": "integer"},
                    "sourceOutMs": {"type": "integer"},
                },
                "required": ["clipId", "sourceInMs", "sourceOutMs"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "split_or_delete_clip",
            "description": "在指定源时间码切分片段，或删除片段",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["split", "delete"]},
                    "clipId": {"type": "string"},
                    "splitAtSourceMs": {"type": "integer"},
                },
                "required": ["action", "clipId"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "set_transition",
            "description": "新增、修改或移除相邻两个片段之间的 WebGL2 转场特效",
            "parameters": {
                "type": "object",
                "properties": {
                    "fromClipId": {"type": "string"},
                    "toClipId": {"type": "string"},
                    "type": {
                        "type": ["string", "null"],
                        "enum": ["crossfade", "wipe_left", "wipe_right", "zoom_in", "slide_left", "dip_to_black", None],
                    },
                    "durationMs": {"type": "integer"},
                    "easing": {"type": "string", "enum": ["linear", "easeInOutCubic"]},
                },
                "required": ["fromClipId", "toClipId", "type"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "apply_template_edit_plan",
            "description": "根据模版分镜槽位与候选素材故事板，整轨原子应用卡点对齐剪辑方案",
            "parameters": {
                "type": "object",
                "properties": {
                    "slots": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "slotIndex": {"type": "integer"},
                                "assetId": {"type": "string"},
                                "sourceInMs": {"type": "integer"},
                                "sourceOutMs": {"type": "integer"},
                                "playbackRate": {"type": "number"},
                                "transitionOut": {
                                    "type": ["object", "null"],
                                    "properties": {
                                        "type": {
                                            "type": "string",
                                            "enum": ["crossfade", "wipe_left", "wipe_right", "zoom_in", "slide_left", "dip_to_black"],
                                        },
                                        "durationMs": {"type": "integer"},
                                        "easing": {"type": "string", "enum": ["linear", "easeInOutCubic"]},
                                    },
                                    "required": ["type", "durationMs"],
                                    "additionalProperties": False,
                                },
                            },
                            "required": ["slotIndex", "assetId", "sourceInMs", "sourceOutMs"],
                            "additionalProperties": False,
                        },
                    },
                    "rationale": {"type": "string"},
                },
                "required": ["slots"],
                "additionalProperties": False,
            },
        },
    },
]

TRANSITION_LABELS = {
    "crossfade": "叠化",
    "wipe_left": "向左擦除",
    "wipe_right": "向右擦除",
    "zoom_in": "推进放大",
    "slide_left": "向左推拉",
    "dip_to_black": "闪黑",
}


@dataclass
class PlannerOutput:
    thinking: str
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    reply: str = ""
    provider: str = "mock"
    model: str = "fastapi-mock-v1"
    fallback_note: str | None = None


def _detect_transition(text: str) -> str | None:
    if re.search(r"向左擦除|左擦|擦除转场", text):
        return "wipe_left"
    if re.search(r"向右擦除|右擦", text):
        return "wipe_right"
    if re.search(r"推进|放大|缩放|zoom", text, re.I):
        return "zoom_in"
    if re.search(r"向左推拉|推拉|滑动|slide", text, re.I):
        return "slide_left"
    if re.search(r"闪黑|黑场|dip", text, re.I):
        return "dip_to_black"
    if re.search(r"叠化|淡入淡出|交叉|渐变|crossfade|fade", text, re.I):
        return "crossfade"
    if re.search(r"擦除|wipe", text, re.I):
        return "wipe_left"
    return None


def _parse_duration_ms(segment: str, fallback: int = 800) -> int:
    ms_match = re.search(r"(\d+(?:\.\d+)?)\s*(?:ms|毫秒)", segment, re.I)
    if ms_match:
        return int(round(float(ms_match.group(1))))
    sec_match = re.search(r"(\d+(?:\.\d+)?)\s*(?:s|秒)", segment, re.I)
    if sec_match:
        return int(round(float(sec_match.group(1)) * 1000))
    return fallback


def _parse_clip_index(text: str) -> int:
    if re.search(r"第三段|第3段|clip\s*3", text, re.I):
        return 2
    if re.search(r"第二段|第2段|后一段|clip\s*2", text, re.I):
        return 1
    return 0


def _get_video_track(timeline: dict[str, Any]) -> dict[str, Any]:
    for track in timeline.get("tracks", []):
        if track.get("type") == "video":
            return track
    return {"clips": [], "transitions": []}


class MockPlannerAdapter:
    provider = "mock"
    model = "fastapi-mock-v1"

    def __init__(self, fallback_note: str | None = None) -> None:
        self.fallback_note = fallback_note

    async def plan(
        self,
        message: str,
        timeline: dict[str, Any],
        history: list[dict[str, str]],
        template_context: dict[str, Any] | None = None,
        trace_id: str | None = None,
    ) -> PlannerOutput:
        _ = (history, trace_id)
        text = message.strip()
        assets: dict[str, Any] = timeline.get("assets", {}) or {}
        asset_ids = list(assets.keys())
        clips = _get_video_track(timeline).get("clips", []) or []

        # 场景 2：参考模版视频对齐剪辑
        if re.search(r"(模版|模板|参考|仿剪|同款|卡点|照着)", text):
            if not template_context:
                return PlannerOutput(
                    thinking="FastAPI 规划器检测到场景 2 意图，但请求缺少 templateContext。",
                    tool_calls=[],
                    reply="[FastAPI] 请先标记模版视频并完成端侧分镜拆解（或点击左侧「一键加载场景 2」）。",
                    provider=self.provider,
                    model=self.model,
                    fallback_note=self.fallback_note,
                )
            tpl = template_context.get("template") or {}
            cands = template_context.get("candidates") or []
            token_stats = template_context.get("tokenStats") or {}
            raw_slots = tpl.get("slots") or []
            if not cands or not raw_slots:
                return PlannerOutput(
                    thinking="templateContext 缺少候选素材或模版槽位。",
                    tool_calls=[],
                    reply="[FastAPI] 请确保已导入至少 1 段拍摄素材（非模版视频）。",
                    provider=self.provider,
                    model=self.model,
                    fallback_note=self.fallback_note,
                )

            tr_types = ["wipe_left", "zoom_in", "crossfade"]
            used_ranges: dict[str, list[tuple[int, int]]] = {}
            plan_slots: list[dict[str, Any]] = []
            for idx, slot in enumerate(raw_slots):
                cand = cands[idx % len(cands)]
                cand_dur = int(cand.get("durationMs", 4000))
                slot_dur = int(slot.get("durationMs", 2000))
                has_next = idx < len(raw_slots) - 1
                tr_overlap = min(400, int(slot_dur * 0.25)) if has_next else 0
                needed = min(cand_dur, slot_dur + tr_overlap)
                frames = sorted(cand.get("frames") or [], key=lambda f: f.get("sharpnessScore", 0), reverse=True)
                taken = used_ranges.get(cand["assetId"], [])
                chosen_in, chosen_out = 0, needed
                for f in frames:
                    st = max(0, min(cand_dur - needed, int(f.get("timeMs", 0)) - needed // 2))
                    ed = st + needed
                    if not any(max(a, st) < min(b, ed) - 200 for a, b in taken):
                        chosen_in, chosen_out = st, ed
                        break
                taken.append((chosen_in, chosen_out))
                used_ranges[cand["assetId"]] = taken
                span = max(200, chosen_out - chosen_in)
                target_dur = slot_dur + tr_overlap
                rate = round(max(0.8, span / target_dur), 2) if span < target_dur else 1.0
                plan_slots.append(
                    {
                        "slotIndex": int(slot.get("slotIndex", idx)),
                        "assetId": cand["assetId"],
                        "sourceInMs": chosen_in,
                        "sourceOutMs": chosen_out,
                        "playbackRate": rate,
                        "transitionOut": (
                            {"type": tr_types[idx % len(tr_types)], "durationMs": tr_overlap, "easing": "easeInOutCubic"}
                            if has_next
                            else None
                        ),
                    }
                )
            saved_pct = token_stats.get("savedPercent", 0)
            payload_kb = token_stats.get("totalPayloadKb", 0)
            rationale = f"FastAPI 对齐模版 {len(plan_slots)} 镜（仅传输 {payload_kb}KB 拼图，节省 {saved_pct}% Token）"
            return PlannerOutput(
                thinking=(
                    f"FastAPI 收到模版特征：{len(raw_slots)} 个槽位 / {len(tpl.get('beatsMs') or [])} 个节拍点。\n"
                    f"仅接收 Contact Sheet 拼图 {payload_kb}KB（节省 {saved_pct}% Vision Token），执行 apply_template_edit_plan。"
                ),
                tool_calls=[
                    {
                        "id": f"py-tpl-{uuid.uuid4().hex[:6]}",
                        "name": "apply_template_edit_plan",
                        "args": {"slots": plan_slots, "rationale": rationale},
                    }
                ],
                reply=(
                    f"[FastAPI] 已参考模版「{tpl.get('fileName', 'template')}」完成 {len(plan_slots)} 个分镜的选片与卡点对齐"
                    f"（端云仅传输 {payload_kb}KB 故事板拼图，节省 {saved_pct}% Token，已通过 Pydantic v2 校验）。"
                ),
                provider=self.provider,
                model=self.model,
                fallback_note=self.fallback_note,
            )

        if not asset_ids:
            return PlannerOutput(
                thinking="FastAPI 规划器检查到 assets 为空，暂不下发剪辑原语。",
                tool_calls=[],
                reply="当前素材库为空，请先导入本地 MP4 或点击「一键生成两段测试素材」。",
                provider=self.provider,
                model=self.model,
                fallback_note=self.fallback_note,
            )

        tool_calls: list[dict[str, Any]] = []
        thinking_lines: list[str] = []
        reply_parts: list[str] = []

        # 删除片段
        if re.search(r"(删除|删掉|移除)", text) and re.search(r"(片段|段|素材)", text) and "转场" not in text:
            idx = min(_parse_clip_index(text), max(0, len(clips) - 1))
            if clips:
                target = clips[idx]
                thinking_lines.append(f"定位目标片段第 {idx + 1} 段 ({target['clipId']})，执行删除。")
                tool_calls.append(
                    {
                        "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                        "name": "split_or_delete_clip",
                        "args": {"action": "delete", "clipId": target["clipId"]},
                    }
                )
                return PlannerOutput(
                    thinking="\n".join(thinking_lines),
                    tool_calls=tool_calls,
                    reply=f"[FastAPI] 已删除第 {idx + 1} 段素材（{target['clipId']}），端侧自动重排时间轴。",
                    provider=self.provider,
                    model=self.model,
                    fallback_note=self.fallback_note,
                )

        # 切分片段
        if re.search(r"(切开|分割|拆成两段|一分为二)", text) and clips:
            idx = min(_parse_clip_index(text), max(0, len(clips) - 1))
            target = clips[idx]
            sec_match = re.search(r"(\d+(?:\.\d+)?)\s*(?:s|秒)", text, re.I)
            split_ms = (
                int(target.get("sourceInMs", 0)) + int(round(float(sec_match.group(1)) * 1000))
                if sec_match
                else (int(target.get("sourceInMs", 0)) + int(target.get("sourceOutMs", 0))) // 2
            )
            thinking_lines.append(f"在源时间码 {split_ms}ms 处切分片段 {target['clipId']}。")
            tool_calls.append(
                {
                    "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                    "name": "split_or_delete_clip",
                    "args": {"action": "split", "clipId": target["clipId"], "splitAtSourceMs": split_ms},
                }
            )
            return PlannerOutput(
                thinking="\n".join(thinking_lines),
                tool_calls=tool_calls,
                reply=f"[FastAPI] 已在第 {idx + 1} 段 {split_ms / 1000:.2f}s 处切分。",
                provider=self.provider,
                model=self.model,
                fallback_note=self.fallback_note,
            )

        wants_merge = bool(re.search(r"(合并|拼接|拼一起|串起来)", text))
        detected_type = _detect_transition(text)
        wants_remove_tr = bool(re.search(r"(去掉转场|移除转场|取消转场|不要转场|删除转场)", text))

        if wants_merge:
            items = [{"assetId": aid} for aid in asset_ids[: max(2, len(asset_ids))]]
            tr_type = detected_type or "crossfade"
            dur_match = re.search(r"转场[^，,。]{0,14}", text)
            dur_ms = _parse_duration_ms(dur_match.group(0) if dur_match else text, 800)
            transition = None if wants_remove_tr else {"type": tr_type, "durationMs": dur_ms, "easing": "easeInOutCubic"}
            thinking_lines.append(
                f"FastAPI 规划器识别合并意图：{len(items)} 段素材 -> merge_assets_with_transition，不手算绝对坐标。"
            )
            tool_calls.append(
                {
                    "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                    "name": "merge_assets_with_transition",
                    "args": {"items": items, "transition": transition, "replaceTrack": True},
                }
            )
            reply = (
                f"[FastAPI] 已将 {len(items)} 段素材合并（无转场）。"
                if wants_remove_tr
                else f"[FastAPI] 已将 {len(items)} 段素材合并并挂载 {dur_ms / 1000:.1f}s「{TRANSITION_LABELS.get(tr_type, tr_type)}」转场。"
            )
            return PlannerOutput(
                thinking="\n".join(thinking_lines),
                tool_calls=tool_calls,
                reply=reply,
                provider=self.provider,
                model=self.model,
                fallback_note=self.fallback_note,
            )

        # 裁剪
        if re.search(r"(只留|保留|截取|裁剪|剪掉)", text) and clips:
            idx = min(_parse_clip_index(text), max(0, len(clips) - 1))
            target = clips[idx]
            asset = assets.get(target["assetId"], {})
            max_ms = int(asset.get("durationMs", target.get("sourceOutMs", 4000)))
            next_in = int(target.get("sourceInMs", 0))
            next_out = int(target.get("sourceOutMs", max_ms))

            range_m = re.search(r"(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*(?:到|至|-|~)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)", text, re.I)
            keep_m = re.search(r"(?:只留|保留|留)\s*前\s*(\d+(?:\.\d+)?)\s*(?:s|秒)", text, re.I)
            cut_head_m = re.search(r"(?:剪掉|去掉|裁掉)\s*前\s*(\d+(?:\.\d+)?)\s*(?:s|秒)", text, re.I)
            cut_tail_m = re.search(
                r"(?:结尾|末尾|最后)\s*(?:剪掉|去掉|裁掉)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)|(?:剪掉|去掉)\s*(?:结尾|末尾|最后)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)",
                text,
                re.I,
            )
            if range_m:
                next_in = int(round(float(range_m.group(1)) * 1000))
                next_out = int(round(float(range_m.group(2)) * 1000))
            elif keep_m:
                next_in = 0
                next_out = int(round(float(keep_m.group(1)) * 1000))
            elif cut_head_m:
                next_in = min(max_ms - 200, next_in + int(round(float(cut_head_m.group(1)) * 1000)))
            elif cut_tail_m:
                val = float(cut_tail_m.group(1) or cut_tail_m.group(2))
                next_out = max(next_in + 200, next_out - int(round(val * 1000)))
            else:
                gen = re.search(r"(\d+(?:\.\d+)?)\s*(?:s|秒)", text, re.I)
                if gen:
                    next_in = 0
                    next_out = int(round(float(gen.group(1)) * 1000))

            thinking_lines.append(f"裁剪第 {idx + 1} 段 ({target['clipId']}) -> [{next_in}ms, {next_out}ms]。")
            tool_calls.append(
                {
                    "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                    "name": "trim_clip",
                    "args": {"clipId": target["clipId"], "sourceInMs": next_in, "sourceOutMs": next_out},
                }
            )
            reply_parts.append(f"已将第 {idx + 1} 段裁剪为 {next_in / 1000:.1f}s–{next_out / 1000:.1f}s")

        # 设置 / 修改 / 移除转场
        if wants_remove_tr and len(clips) >= 2:
            thinking_lines.append(f"移除 {clips[0]['clipId']} -> {clips[1]['clipId']} 转场。")
            tool_calls.append(
                {
                    "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                    "name": "set_transition",
                    "args": {"fromClipId": clips[0]["clipId"], "toClipId": clips[1]["clipId"], "type": None},
                }
            )
            reply_parts.append("已移除相邻转场")
        elif (detected_type or re.search(r"转场|特效", text)) and len(clips) >= 2:
            tr_type = detected_type or "crossfade"
            idx_kw = re.search(r"叠化|淡入|擦除|推进|放大|缩放|推拉|滑动|闪黑|黑场|crossfade|wipe|zoom|slide|dip", text, re.I)
            dur_ms = _parse_duration_ms(text[idx_kw.start() :] if idx_kw else text, 800)
            thinking_lines.append(f"更新转场 {clips[0]['clipId']} -> {clips[1]['clipId']} = {tr_type} ({dur_ms}ms)。")
            tool_calls.append(
                {
                    "id": f"py-tc-{uuid.uuid4().hex[:6]}",
                    "name": "set_transition",
                    "args": {
                        "fromClipId": clips[0]["clipId"],
                        "toClipId": clips[1]["clipId"],
                        "type": tr_type,
                        "durationMs": dur_ms,
                        "easing": "easeInOutCubic",
                    },
                }
            )
            reply_parts.append(f"已将转场设为 {dur_ms / 1000:.1f}s「{TRANSITION_LABELS.get(tr_type, tr_type)}」")

        if tool_calls:
            return PlannerOutput(
                thinking="\n".join(thinking_lines),
                tool_calls=tool_calls,
                reply=f"[FastAPI] {'，'.join(reply_parts)}（已通过 Pydantic v2 强校验，按 Cmd/Ctrl+Z 可整轮撤销）。",
                provider=self.provider,
                model=self.model,
                fallback_note=self.fallback_note,
            )

        return PlannerOutput(
            thinking="未匹配到具体剪辑指令，返回提示。",
            tool_calls=[],
            reply="[FastAPI] 你可以试试：「请将两段素材合并并加转场特效」、「第一段只留前 3 秒，中间换成向左擦除 0.8 秒」或「把转场换成推进放大 1 秒」。",
            provider=self.provider,
            model=self.model,
            fallback_note=self.fallback_note,
        )


def _compact_timeline_context(timeline: dict[str, Any]) -> str:
    assets = timeline.get("assets", {})
    track = _get_video_track(timeline)
    summary = {
        "assets": [
            {"assetId": a.get("assetId"), "fileName": a.get("fileName"), "durationMs": a.get("durationMs")}
            for a in assets.values()
        ],
        "clips": [
            {
                "clipId": c.get("clipId"),
                "assetId": c.get("assetId"),
                "sourceInMs": c.get("sourceInMs"),
                "sourceOutMs": c.get("sourceOutMs"),
                "playbackRate": c.get("playbackRate"),
            }
            for c in track.get("clips", [])
        ],
        "transitions": track.get("transitions", []),
    }
    return json.dumps(summary, ensure_ascii=False)


class OpenAICompatibleAdapter:
    provider = "openai_compatible"

    def __init__(self, api_key: str, base_url: str, model: str) -> None:
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model

    async def plan(
        self,
        message: str,
        timeline: dict[str, Any],
        history: list[dict[str, str]],
        template_context: dict[str, Any] | None = None,
        trace_id: str | None = None,
    ) -> PlannerOutput:
        messages: list[dict[str, Any]] = [{"role": "system", "content": SYSTEM_PROMPT}]
        for item in history[-6:]:
            messages.append({"role": item["role"], "content": item["content"]})
        user_text = f"当前 TimelineDSL 摘要：{_compact_timeline_context(timeline)}\n\n用户指令：{message}"
        if template_context:
            tpl = template_context.get("template") or {}
            cands = template_context.get("candidates") or []
            meta_text = (
                f"{user_text}\n\n模版槽位特征：{json.dumps(tpl.get('slots', []), ensure_ascii=False)}"
                f"\n候选素材：{json.dumps([{'assetId': c.get('assetId'), 'durationMs': c.get('durationMs')} for c in cands], ensure_ascii=False)}"
            )
            content_parts: list[dict[str, Any]] = [{"type": "text", "text": meta_text}]
            if tpl.get("contactSheetDataUrl"):
                content_parts.append({"type": "image_url", "image_url": {"url": tpl["contactSheetDataUrl"], "detail": "low"}})
            for cand in cands[:4]:
                if cand.get("contactSheetDataUrl"):
                    content_parts.append({"type": "image_url", "image_url": {"url": cand["contactSheetDataUrl"], "detail": "low"}})
            messages.append({"role": "user", "content": content_parts})
        else:
            messages.append({"role": "user", "content": user_text})

        payload = {
            "model": self.model,
            "messages": messages,
            "tools": OPENAI_TOOLS_SCHEMA,
            "tool_choice": "auto",
            "temperature": 0.1,
        }
        endpoint = f"{self.base_url}/chat/completions"
        headers = {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}
        inline_images = 0
        user_content = messages[-1].get("content") if messages else None
        if isinstance(user_content, list):
            inline_images = sum(1 for p in user_content if isinstance(p, dict) and p.get("type") == "image_url")
        log_hop(
            "② Python → 第三方模型",
            "发出 OpenAI 兼容接口请求",
            [
                ("通信方向", "FastAPI ---> OpenAI Compatible API"),
                ("模型", self.model),
                ("Endpoint", endpoint),
                ("脱敏 Headers", {"Authorization": "Bearer ***", "Content-Type": "application/json"}),
                ("工具声明数", len(OPENAI_TOOLS_SCHEMA)),
                ("多模态图片数", inline_images),
            ],
            color="35",
            trace_id=trace_id,
            payload_label="Python 调第三方接口的完整入参 JSON (requestBody)",
            payload=payload,
        )
        t0 = time.perf_counter()

        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(endpoint, headers=headers, json=payload)
            elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
            if resp.is_error:
                detail = resp.text[:300]
                if self.api_key:
                    detail = detail.replace(self.api_key, "***")
                log_hop(
                    "③ 第三方模型 → Python",
                    "上游接口返回错误",
                    [
                        ("通信方向", "OpenAI Compatible API ---> FastAPI"),
                        ("HTTP 状态", resp.status_code),
                        ("上游耗时", f"{elapsed_ms} ms"),
                        ("错误详情", detail),
                    ],
                    color="31",
                    trace_id=trace_id,
                    level=logging.WARNING,
                )
            resp.raise_for_status()
            data = resp.json()

        choice = (data.get("choices") or [{}])[0].get("message", {})
        raw_calls = choice.get("tool_calls") or []
        valid_calls: list[dict[str, Any]] = []
        errors: list[str] = []

        for tc in raw_calls:
            fn = tc.get("function") or {}
            name = fn.get("name", "")
            raw_arg_str = fn.get("arguments") or "{}"
            try:
                raw_args = json.loads(raw_arg_str)
            except json.JSONDecodeError as exc:
                errors.append(f"{name}: JSON 解析失败 ({exc})")
                continue
            ok, normalized, err = validate_tool_call(name, raw_args)
            if ok:
                valid_calls.append({"id": tc.get("id") or f"oai-{uuid.uuid4().hex[:6]}", "name": name, "args": normalized})
            else:
                errors.append(f"{name}: {err}")

        usage = data.get("usage") or {}
        usage_str = (
            f"prompt={usage.get('prompt_tokens', '?')} / completion={usage.get('completion_tokens', '?')} / total={usage.get('total_tokens', '?')}"
            if usage
            else "-"
        )
        log_hop(
            "③ 第三方模型 → Python",
            "收到 OpenAI 兼容接口返回",
            [
                ("通信方向", "OpenAI Compatible API ---> FastAPI"),
                ("HTTP 状态", resp.status_code),
                ("上游耗时", f"{elapsed_ms} ms"),
                ("Token 用量", usage_str),
                ("合法 Tool 数", len(valid_calls)),
                ("校验拦截数", len(errors)),
            ],
            color="36",
            trace_id=trace_id,
            payload_label="第三方接口返回给 Python 的完整结果 JSON (responseBody + parsed)",
            payload={
                "responseBody": data,
                "parsedToolCalls": valid_calls,
                "validationErrors": errors,
            },
        )

        thinking = f"已调用 OpenAI 兼容模型 ({self.model})，产出 {len(valid_calls)} 条通过 Pydantic 校验的 Tool Call。"
        if errors:
            thinking += f"\n拦截非法参数: {'; '.join(errors)}"

        return PlannerOutput(
            thinking=thinking,
            tool_calls=valid_calls,
            reply=choice.get("content") or f"已生成 {len(valid_calls)} 条剪辑指令并下发端侧沙盒执行。",
            provider=self.provider,
            model=self.model,
        )


_GEMINI_TYPE_MAP = {
    "object": "OBJECT",
    "array": "ARRAY",
    "string": "STRING",
    "integer": "INTEGER",
    "number": "NUMBER",
    "boolean": "BOOLEAN",
}
_GEMINI_INT_FIELDS = frozenset({"sourceInMs", "sourceOutMs", "durationMs", "splitAtSourceMs", "slotIndex"})


def _openai_schema_to_gemini(schema: dict[str, Any]) -> dict[str, Any]:
    """将 OpenAI JSON Schema 递归转换为 Gemini REST v1beta OpenAPI Schema 格式。"""
    out: dict[str, Any] = {}
    nullable = False

    raw_type = schema.get("type")
    if isinstance(raw_type, list):
        non_null = [t for t in raw_type if t != "null"]
        if "null" in raw_type:
            nullable = True
        if non_null:
            mapped = _GEMINI_TYPE_MAP.get(str(non_null[0]).lower())
            if mapped:
                out["type"] = mapped
    elif isinstance(raw_type, str):
        mapped = _GEMINI_TYPE_MAP.get(raw_type.lower())
        if mapped:
            out["type"] = mapped

    if "description" in schema:
        out["description"] = schema["description"]

    if "enum" in schema and isinstance(schema["enum"], list):
        enum_vals = [v for v in schema["enum"] if v is not None]
        if len(enum_vals) != len(schema["enum"]):
            nullable = True
        if enum_vals:
            out["enum"] = enum_vals

    if nullable:
        out["nullable"] = True

    if "properties" in schema and isinstance(schema["properties"], dict):
        out["properties"] = {
            k: _openai_schema_to_gemini(v) for k, v in schema["properties"].items()
        }

    if "required" in schema and isinstance(schema["required"], list):
        out["required"] = list(schema["required"])

    if "items" in schema and isinstance(schema["items"], dict):
        out["items"] = _openai_schema_to_gemini(schema["items"])

    return out


def _to_gemini_declarations() -> list[dict[str, Any]]:
    decls: list[dict[str, Any]] = []
    for tool in OPENAI_TOOLS_SCHEMA:
        fn = tool["function"]
        decls.append(
            {
                "name": fn["name"],
                "description": fn["description"],
                "parameters": _openai_schema_to_gemini(fn["parameters"]),
            }
        )
    return decls


def _normalize_gemini_value(value: Any, key: str | None = None) -> Any:
    if isinstance(value, dict):
        return {k: _normalize_gemini_value(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [_normalize_gemini_value(item) for item in value]
    if key in _GEMINI_INT_FIELDS and isinstance(value, float) and not isinstance(value, bool):
        return int(round(value))
    return value


def _normalize_gemini_args(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
    normalized = _normalize_gemini_value(args)
    if not isinstance(normalized, dict):
        return {}
    if tool_name == "set_transition":
        tr_type = normalized.get("type")
        if isinstance(tr_type, str) and tr_type.strip().lower() in ("", "none"):
            normalized["type"] = None
    return normalized


class GeminiNativeAdapter:
    provider = "gemini"

    def __init__(
        self,
        api_key: str,
        model: str,
        base_url: str = "https://generativelanguage.googleapis.com",
    ) -> None:
        self.api_key = api_key
        self.model = model
        self.base_url = base_url.rstrip("/")

    async def plan(
        self,
        message: str,
        timeline: dict[str, Any],
        history: list[dict[str, str]],
        template_context: dict[str, Any] | None = None,
        trace_id: str | None = None,
    ) -> PlannerOutput:
        contents: list[dict[str, Any]] = []
        for item in history[-6:]:
            role = "model" if item["role"] == "assistant" else "user"
            contents.append({"role": role, "parts": [{"text": item["content"]}]})
        user_text = f"当前 TimelineDSL 摘要：{_compact_timeline_context(timeline)}\n\n用户指令：{message}"
        parts_payload: list[dict[str, Any]] = [{"text": user_text}]
        if template_context:
            tpl = template_context.get("template") or {}
            cands = template_context.get("candidates") or []
            cand_meta = [
                {
                    "assetId": c.get("assetId"),
                    "fileName": c.get("fileName"),
                    "durationMs": c.get("durationMs"),
                    "frames": c.get("frames", []),
                }
                for c in cands
            ]
            parts_payload[0]["text"] = (
                f"{user_text}\n\n"
                f"模版节奏特征：beatsMs={json.dumps(tpl.get('beatsMs', []), ensure_ascii=False)}，"
                f"slots={json.dumps(tpl.get('slots', []), ensure_ascii=False)}\n"
                f"候选素材元数据：{json.dumps(cand_meta, ensure_ascii=False)}"
            )
            tpl_sheet = tpl.get("contactSheetDataUrl")
            if isinstance(tpl_sheet, str) and "," in tpl_sheet:
                header, b64_data = tpl_sheet.split(",", 1)
                mime = header.split(";")[0].replace("data:", "") or "image/webp"
                parts_payload.append({"text": "[模版参考视频 3×3 故事板拼图]"})
                parts_payload.append({"inline_data": {"mime_type": mime, "data": b64_data}})
            for cand in cands[:4]:
                cand_sheet = cand.get("contactSheetDataUrl")
                if isinstance(cand_sheet, str) and "," in cand_sheet:
                    header, b64_data = cand_sheet.split(",", 1)
                    mime = header.split(";")[0].replace("data:", "") or "image/webp"
                    label = f"[候选素材 assetId={cand.get('assetId')} ({cand.get('fileName', '')}) 3×3 故事板拼图]"
                    parts_payload.append({"text": label})
                    parts_payload.append({"inline_data": {"mime_type": mime, "data": b64_data}})
        contents.append({"role": "user", "parts": parts_payload})

        body = {
            "system_instruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": contents,
            "tools": [{"functionDeclarations": _to_gemini_declarations()}],
            "generationConfig": {"temperature": 0.1},
        }
        url = f"{self.base_url}/v1beta/models/{self.model}:generateContent"
        headers = {
            "x-goog-api-key": self.api_key,
            "Content-Type": "application/json",
        }
        inline_images = sum(1 for p in parts_payload if "inline_data" in p)
        log_hop(
            "② Python → 第三方模型",
            "发出 Google Gemini 接口请求",
            [
                ("通信方向", "FastAPI ---> Google Gemini API"),
                ("模型", self.model),
                ("Endpoint", url),
                ("脱敏 Headers", {"x-goog-api-key": "***", "Content-Type": "application/json"}),
                ("工具声明数", len(OPENAI_TOOLS_SCHEMA)),
                ("多模态图片数", inline_images),
            ],
            color="35",
            trace_id=trace_id,
            payload_label="Python 调第三方接口的完整入参 JSON (requestBody)",
            payload=body,
        )
        t0 = time.perf_counter()

        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(url, headers=headers, json=body)
            elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
            if resp.is_error:
                detail = ""
                try:
                    err_json = resp.json()
                    if isinstance(err_json, dict):
                        detail = str((err_json.get("error") or {}).get("message") or "")
                except Exception:  # noqa: BLE001
                    detail = ""
                if not detail:
                    detail = resp.text[:300]
                if self.api_key:
                    detail = detail.replace(self.api_key, "***")
                log_hop(
                    "③ 第三方模型 → Python",
                    "Google Gemini 接口返回错误",
                    [
                        ("通信方向", "Google Gemini API ---> FastAPI"),
                        ("HTTP 状态", resp.status_code),
                        ("上游耗时", f"{elapsed_ms} ms"),
                        ("错误详情", detail),
                    ],
                    color="31",
                    trace_id=trace_id,
                    level=logging.WARNING,
                )
                raise RuntimeError(f"Gemini API HTTP {resp.status_code}: {detail}")
            data = resp.json()

        parts = (((data.get("candidates") or [{}])[0]).get("content") or {}).get("parts") or []
        valid_calls: list[dict[str, Any]] = []
        thought_parts: list[str] = []
        text_parts: list[str] = []
        errors: list[str] = []

        for part in parts:
            if part.get("thought") and "text" in part:
                thought_parts.append(part["text"])
            elif "text" in part:
                text_parts.append(part["text"])
            elif "functionCall" in part:
                fc = part["functionCall"]
                name = fc.get("name", "")
                raw_args = _normalize_gemini_args(name, fc.get("args") or {})
                ok, normalized, err = validate_tool_call(name, raw_args)
                if ok:
                    valid_calls.append({"id": f"gem-{uuid.uuid4().hex[:6]}", "name": name, "args": normalized})
                else:
                    errors.append(f"{name}: {err}")

        usage = data.get("usageMetadata") or {}
        usage_str = (
            f"prompt={usage.get('promptTokenCount', '?')} / candidates={usage.get('candidatesTokenCount', '?')} / total={usage.get('totalTokenCount', '?')}"
            if usage
            else "-"
        )
        log_hop(
            "③ 第三方模型 → Python",
            "收到 Google Gemini 接口返回",
            [
                ("通信方向", "Google Gemini API ---> FastAPI"),
                ("HTTP 状态", resp.status_code),
                ("上游耗时", f"{elapsed_ms} ms"),
                ("Token 用量", usage_str),
                ("思考分片数", len(thought_parts)),
                ("合法 Tool 数", len(valid_calls)),
                ("校验拦截数", len(errors)),
            ],
            color="36",
            trace_id=trace_id,
            payload_label="第三方接口返回给 Python 的完整结果 JSON (responseBody + parsed)",
            payload={
                "responseBody": data,
                "parsedToolCalls": valid_calls,
                "validationErrors": errors,
            },
        )

        thinking_lines = [
            f"已调用 Gemini 原生接口 ({self.model})，产出 {len(valid_calls)} 条通过 Pydantic 校验的 Tool Call。"
        ]
        if thought_parts:
            thinking_lines.append("\n".join(thought_parts).strip())
        if errors:
            thinking_lines.append(f"拦截非法参数: {'; '.join(errors)}")

        return PlannerOutput(
            thinking="\n".join(thinking_lines),
            tool_calls=valid_calls,
            reply="\n".join(text_parts).strip() or f"已生成 {len(valid_calls)} 条剪辑指令并下发端侧沙盒执行。",
            provider=self.provider,
            model=self.model,
        )


def resolve_adapter() -> tuple[MockPlannerAdapter | OpenAICompatibleAdapter | GeminiNativeAdapter, dict[str, Any]]:
    configured = (os.getenv(LLM_PROVIDER_ENV, "mock") or "mock").strip().lower()
    available = ["mock"]

    openai_key = os.getenv("OPENAI_API_KEY", "").strip()
    openai_base = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").strip()
    openai_model = os.getenv("OPENAI_MODEL", "gpt-4o-mini").strip()
    if openai_key:
        available.append("openai_compatible")

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    gemini_model = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
    gemini_base = os.getenv("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com").strip()
    if gemini_key:
        available.append("gemini")

    if configured == "openai_compatible":
        if openai_key:
            adapter: MockPlannerAdapter | OpenAICompatibleAdapter | GeminiNativeAdapter = OpenAICompatibleAdapter(
                api_key=openai_key, base_url=openai_base, model=openai_model
            )
            return adapter, {
                "configuredProvider": configured,
                "activeProvider": "openai_compatible",
                "model": openai_model,
                "fallbackReason": None,
                "availableProviders": available,
            }
        reason = "未配置 OPENAI_API_KEY，已自动降级为离线确定性 mock 模式"
        return MockPlannerAdapter(fallback_note=reason), {
            "configuredProvider": configured,
            "activeProvider": "mock",
            "model": MockPlannerAdapter.model,
            "fallbackReason": reason,
            "availableProviders": available,
        }

    if configured == "gemini":
        if gemini_key:
            adapter = GeminiNativeAdapter(api_key=gemini_key, model=gemini_model, base_url=gemini_base)
            return adapter, {
                "configuredProvider": configured,
                "activeProvider": "gemini",
                "model": gemini_model,
                "fallbackReason": None,
                "availableProviders": available,
            }
        reason = "未配置 GEMINI_API_KEY，已自动降级为离线确定性 mock 模式"
        return MockPlannerAdapter(fallback_note=reason), {
            "configuredProvider": configured,
            "activeProvider": "mock",
            "model": MockPlannerAdapter.model,
            "fallbackReason": reason,
            "availableProviders": available,
        }

    return MockPlannerAdapter(), {
        "configuredProvider": "mock",
        "activeProvider": "mock",
        "model": MockPlannerAdapter.model,
        "fallbackReason": None,
        "availableProviders": available,
    }
