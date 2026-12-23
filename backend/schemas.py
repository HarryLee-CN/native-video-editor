"""
端云协同剪辑协议 Pydantic v2 强校验 Schema（与前端 src/types/agent.ts 严格对齐）

所有 Tool Call 参数模型启用 extra="forbid"，阻断大模型输出未定义字段。
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

TransitionType = Literal[
    "crossfade",
    "wipe_left",
    "wipe_right",
    "zoom_in",
    "slide_left",
    "dip_to_black",
]
EasingType = Literal["linear", "easeInOutCubic"]
ToolName = Literal[
    "merge_assets_with_transition",
    "trim_clip",
    "split_or_delete_clip",
    "set_transition",
    "apply_template_edit_plan",
]


class TransitionSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: TransitionType
    durationMs: int = Field(ge=100, le=5000)
    easing: EasingType = "easeInOutCubic"


class MergeAssetItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    assetId: str
    sourceInMs: int | None = Field(default=None, ge=0)
    sourceOutMs: int | None = Field(default=None, gt=0)
    playbackRate: float | None = Field(default=None, ge=0.5, le=2.0)


class MergeAssetsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[MergeAssetItem] = Field(min_length=1)
    transition: TransitionSpec | None = None
    replaceTrack: bool = True


class TrimClipArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    clipId: str
    sourceInMs: int = Field(ge=0)
    sourceOutMs: int = Field(gt=0)


class SplitOrDeleteArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["split", "delete"]
    clipId: str
    splitAtSourceMs: int | None = Field(default=None, ge=0)


class SetTransitionArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    fromClipId: str
    toClipId: str
    type: TransitionType | None = None
    durationMs: int | None = Field(default=800, ge=100, le=5000)
    easing: EasingType | None = "easeInOutCubic"


class TemplateSlotSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slotIndex: int = Field(ge=0)
    assetId: str
    sourceInMs: int = Field(ge=0)
    sourceOutMs: int = Field(gt=0)
    playbackRate: float | None = Field(default=1.0, ge=0.5, le=2.0)
    transitionOut: TransitionSpec | None = None


class ApplyTemplatePlanArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slots: list[TemplateSlotSpec] = Field(min_length=1)
    rationale: str | None = None


TOOL_ARG_MODELS: dict[str, type[BaseModel]] = {
    "merge_assets_with_transition": MergeAssetsArgs,
    "trim_clip": TrimClipArgs,
    "split_or_delete_clip": SplitOrDeleteArgs,
    "set_transition": SetTransitionArgs,
    "apply_template_edit_plan": ApplyTemplatePlanArgs,
}


def validate_tool_call(name: str, raw_args: dict[str, Any]) -> tuple[bool, dict[str, Any], str | None]:
    """校验并规范化单条 Tool Call 参数。返回 (is_valid, normalized_args, error_message)。"""
    model_cls = TOOL_ARG_MODELS.get(name)
    if not model_cls:
        return False, {}, f"未注册的工具原语: {name}"
    try:
        parsed = model_cls.model_validate(raw_args)
        return True, parsed.model_dump(exclude_none=False), None
    except ValidationError as exc:
        return False, {}, str(exc)


class ChatHistoryItem(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class AgentChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    timeline: dict[str, Any]
    history: list[ChatHistoryItem] = Field(default_factory=list)
    templateContext: dict[str, Any] | None = None


class ToolCallPayload(BaseModel):
    id: str
    name: ToolName
    args: dict[str, Any]
