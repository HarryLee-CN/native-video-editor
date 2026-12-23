import asyncio
import json
import unittest
from unittest.mock import patch

from backend.adapters import GeminiNativeAdapter, _to_gemini_declarations
from backend.agent_loop import stream_agent_turn
from backend.logger import _display_width, _render_table
from backend.schemas import AgentChatRequest, validate_tool_call


def _parse_sse(raw_chunks: list[str]) -> list[tuple[str, dict]]:
    text = "".join(raw_chunks)
    events: list[tuple[str, dict]] = []
    for frame in text.split("\n\n"):
        if not frame.strip():
            continue
        event_name = ""
        data_str = ""
        for line in frame.split("\n"):
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_str += line[5:].strip()
        if event_name and data_str:
            events.append((event_name, json.loads(data_str)))
    return events


def _sample_timeline() -> dict:
    return {
        "schemaVersion": "1.0",
        "revision": 2,
        "project": {"width": 1280, "height": 720, "fps": 30, "totalDurationMs": 7200},
        "assets": {
            "asset-1": {"assetId": "asset-1", "fileName": "a.mp4", "durationMs": 4000},
            "asset-2": {"assetId": "asset-2", "fileName": "b.mp4", "durationMs": 4000},
        },
        "tracks": [
            {
                "trackId": "track-v1",
                "type": "video",
                "muted": False,
                "clips": [
                    {"clipId": "clip-1", "assetId": "asset-1", "sourceInMs": 0, "sourceOutMs": 4000},
                    {"clipId": "clip-2", "assetId": "asset-2", "sourceInMs": 0, "sourceOutMs": 4000},
                ],
                "transitions": [
                    {"transitionId": "tr-1", "fromClipId": "clip-1", "toClipId": "clip-2", "type": "crossfade", "durationMs": 800}
                ],
            }
        ],
    }


class TestAgentLoop(unittest.TestCase):
    def test_extra_forbid_rejects_unknown_field(self) -> None:
        ok, _, err = validate_tool_call(
            "trim_clip",
            {"clipId": "clip-1", "sourceInMs": 0, "sourceOutMs": 3000, "timelineStartMs": 999},
        )
        self.assertFalse(ok)
        self.assertIsNotNone(err)

    def test_rejects_unknown_transition_type(self) -> None:
        ok, _, err = validate_tool_call(
            "set_transition",
            {"fromClipId": "clip-1", "toClipId": "clip-2", "type": "laser_beam", "durationMs": 800},
        )
        self.assertFalse(ok)
        self.assertIsNotNone(err)

    def test_stream_merge_scenario_1(self) -> None:
        req = AgentChatRequest(message="请将两段素材合并并加转场特效", timeline=_sample_timeline())

        async def _collect() -> list[str]:
            return [chunk async for chunk in stream_agent_turn(req)]

        events = _parse_sse(asyncio.run(_collect()))
        names = [e[0] for e in events]
        self.assertEqual(names[0], "turn_start")
        self.assertIn("tool_call", names)
        self.assertEqual(names[-1], "turn_done")

        tool_events = [e[1] for e in events if e[0] == "tool_call"]
        self.assertEqual(len(tool_events), 1)
        self.assertEqual(tool_events[0]["call"]["name"], "merge_assets_with_transition")

    def test_stream_compound_trim_and_transition(self) -> None:
        req = AgentChatRequest(
            message="第一段只留前 3 秒，中间换成向左擦除 0.8 秒",
            timeline=_sample_timeline(),
        )

        async def _collect() -> list[str]:
            return [chunk async for chunk in stream_agent_turn(req)]

        events = _parse_sse(asyncio.run(_collect()))
        tool_events = [e[1]["call"] for e in events if e[0] == "tool_call"]
        self.assertEqual(len(tool_events), 2)
        self.assertEqual(tool_events[0]["name"], "trim_clip")
        self.assertEqual(tool_events[0]["args"]["sourceOutMs"], 3000)
        self.assertEqual(tool_events[1]["name"], "set_transition")
        self.assertEqual(tool_events[1]["args"]["type"], "wipe_left")
        self.assertEqual(tool_events[1]["args"]["durationMs"], 800)

    def test_stream_scenario_2_template_alignment(self) -> None:
        tpl_ctx = {
            "template": {
                "templateAssetId": "tpl-1",
                "fileName": "demo-template-3shots.mp4",
                "durationMs": 6000,
                "beatsMs": [50, 2200, 3800],
                "slots": [
                    {"slotIndex": 0, "startMs": 0, "endMs": 2200, "durationMs": 2200, "midTimeMs": 1100, "isBeatAligned": True},
                    {"slotIndex": 1, "startMs": 2200, "endMs": 3800, "durationMs": 1600, "midTimeMs": 3000, "isBeatAligned": True},
                    {"slotIndex": 2, "startMs": 3800, "endMs": 6000, "durationMs": 2200, "midTimeMs": 4900, "isBeatAligned": True},
                ],
            },
            "candidates": [
                {"assetId": "asset-1", "fileName": "a.mp4", "durationMs": 4000, "frames": [{"timeMs": 800, "sharpnessScore": 50}]},
                {"assetId": "asset-2", "fileName": "b.mp4", "durationMs": 4000, "frames": [{"timeMs": 1000, "sharpnessScore": 60}]},
            ],
            "tokenStats": {"savedPercent": 84.5, "totalPayloadKb": 92.3},
        }
        req = AgentChatRequest(
            message="请参考模版视频，将我的视频剪好",
            timeline=_sample_timeline(),
            templateContext=tpl_ctx,
        )

        async def _collect() -> list[str]:
            return [chunk async for chunk in stream_agent_turn(req)]

        events = _parse_sse(asyncio.run(_collect()))
        tool_events = [e[1]["call"] for e in events if e[0] == "tool_call"]
        self.assertEqual(len(tool_events), 1)
        self.assertEqual(tool_events[0]["name"], "apply_template_edit_plan")
        self.assertEqual(len(tool_events[0]["args"]["slots"]), 3)

    def test_gemini_declarations_are_openapi_compatible(self) -> None:
        allowed_types = {"OBJECT", "ARRAY", "STRING", "INTEGER", "NUMBER", "BOOLEAN"}

        def _walk(node: object) -> None:
            if not isinstance(node, dict):
                return
            self.assertNotIn("additionalProperties", node)
            if "type" in node:
                self.assertIsInstance(node["type"], str)
                self.assertIn(node["type"], allowed_types)
            if "enum" in node:
                self.assertIsInstance(node["enum"], list)
                self.assertNotIn(None, node["enum"])
            if "properties" in node:
                self.assertIsInstance(node["properties"], dict)
                for prop_schema in node["properties"].values():
                    _walk(prop_schema)
            if "items" in node:
                _walk(node["items"])

        decls = _to_gemini_declarations()
        self.assertEqual(len(decls), 5)
        for decl in decls:
            _walk(decl["parameters"])

    def test_gemini_adapter_header_auth_and_multimodal_normalization(self) -> None:
        secret_key = "test-secret-gemini-key"
        adapter = GeminiNativeAdapter(
            api_key=secret_key,
            model="gemini-2.5-flash",
            base_url="https://example.invalid/",
        )
        tpl_ctx = {
            "template": {
                "templateAssetId": "tpl-1",
                "fileName": "demo-template.mp4",
                "beatsMs": [0, 2200],
                "slots": [{"slotIndex": 0, "startMs": 0, "endMs": 2200, "durationMs": 2200}],
                "contactSheetDataUrl": "data:image/webp;base64,VEVTVF9UUEw=",
            },
            "candidates": [
                {
                    "assetId": "asset-1",
                    "fileName": "a.mp4",
                    "durationMs": 4000,
                    "frames": [{"timeMs": 800, "sharpnessScore": 50}],
                    "contactSheetDataUrl": "data:image/webp;base64,VEVTVF9B",
                }
            ],
        }

        captured: dict = {}

        class _FakeResp:
            def __init__(self, status_code: int, payload: dict) -> None:
                self.status_code = status_code
                self.is_error = status_code >= 400
                self._payload = payload
                self.text = json.dumps(payload)

            def json(self) -> dict:
                return self._payload

        async def _fake_post(self, url: str, headers: dict | None = None, json: dict | None = None):
            captured["url"] = url
            captured["headers"] = headers or {}
            captured["body"] = json or {}
            return _FakeResp(
                200,
                {
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {"thought": True, "text": "先看槽位时长再匹配素材"},
                                    {"text": "已按模版节奏完成对齐。"},
                                    {
                                        "functionCall": {
                                            "name": "apply_template_edit_plan",
                                            "args": {
                                                "slots": [
                                                    {
                                                        "slotIndex": 0.0,
                                                        "assetId": "asset-1",
                                                        "sourceInMs": 0.0,
                                                        "sourceOutMs": 2200.0,
                                                        "playbackRate": 1.0,
                                                    }
                                                ]
                                            },
                                        }
                                    },
                                    {
                                        "functionCall": {
                                            "name": "set_transition",
                                            "args": {
                                                "fromClipId": "clip-1",
                                                "toClipId": "clip-2",
                                                "type": "none",
                                            },
                                        }
                                    },
                                ]
                            }
                        }
                    ]
                },
            )

        with patch("httpx.AsyncClient.post", new=_fake_post):
            result = asyncio.run(
                adapter.plan("请参考模版视频，将我的视频剪好", _sample_timeline(), [], tpl_ctx)
            )

        self.assertNotIn("key=", captured["url"])
        self.assertEqual(captured["url"], "https://example.invalid/v1beta/models/gemini-2.5-flash:generateContent")
        self.assertEqual(captured["headers"].get("x-goog-api-key"), secret_key)

        user_parts = captured["body"]["contents"][-1]["parts"]
        texts = [p["text"] for p in user_parts if "text" in p]
        inline_parts = [p["inline_data"] for p in user_parts if "inline_data" in p]
        self.assertTrue(any("asset-1" in t and "a.mp4" in t for t in texts))
        self.assertTrue(any("模版参考视频" in t for t in texts))
        self.assertEqual(len(inline_parts), 2)

        self.assertIn("先看槽位时长再匹配素材", result.thinking)
        self.assertNotIn("先看槽位时长再匹配素材", result.reply)
        self.assertEqual(result.reply, "已按模版节奏完成对齐。")
        self.assertEqual(len(result.tool_calls), 2)
        slot0 = result.tool_calls[0]["args"]["slots"][0]
        self.assertIs(type(slot0["slotIndex"]), int)
        self.assertIs(type(slot0["sourceInMs"]), int)
        self.assertIs(type(slot0["sourceOutMs"]), int)
        self.assertEqual(slot0["sourceOutMs"], 2200)
        self.assertIsNone(result.tool_calls[1]["args"]["type"])

        async def _fake_error_post(self, url: str, headers: dict | None = None, json: dict | None = None):
            return _FakeResp(
                400,
                {"error": {"message": f"API key not valid: {secret_key}"}},
            )

        with patch("httpx.AsyncClient.post", new=_fake_error_post):
            with self.assertRaises(RuntimeError) as ctx:
                asyncio.run(adapter.plan("测试报错", _sample_timeline(), [], None))

        self.assertIn("Gemini API HTTP 400", str(ctx.exception))
        self.assertIn("API key not valid", str(ctx.exception))
        self.assertNotIn(secret_key, str(ctx.exception))

    def test_logger_table_and_directional_hops(self) -> None:
        table = _render_table(
            [
                ("通信方向", "浏览器前端 ---> FastAPI"),
                ("模型", "gemini-3.5-flash-lite"),
                ("用户指令", "请参考模版视频，将我的视频剪好"),
            ]
        )
        lines = table.splitlines()
        widths = {_display_width(line) for line in lines}
        self.assertEqual(len(widths), 1)
        self.assertIn("字段", table)
        self.assertIn("浏览器前端 ---> FastAPI", table)


if __name__ == "__main__":
    unittest.main()
