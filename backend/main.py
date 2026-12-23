"""
Native Video Editor — Phase 2 FastAPI Agent SSE 后端入口
启动方式：uvicorn backend.main:app --reload --port 8000
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from .adapters import resolve_adapter
from .agent_loop import stream_agent_turn
from .logger import log_hop
from .schemas import AgentChatRequest

# 自动加载 backend/.env（若存在）
load_dotenv(Path(__file__).resolve().parent / ".env")


@asynccontextmanager
async def _lifespan(_: FastAPI):
    _, info = resolve_adapter()
    log_hop(
        "★ 服务启动",
        "FastAPI Agent 后端就绪",
        [
            ("当前 Provider", info["activeProvider"]),
            ("当前模型", info["model"]),
            ("可用适配器", ", ".join(info["availableProviders"])),
            ("降级原因", info["fallbackReason"] or "无"),
        ],
        color="32",
    )
    yield


app = FastAPI(title="Native Video Editor Agent API", version="0.2.0", lifespan=_lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5179",
        "http://127.0.0.1:5179",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
async def health() -> dict:
    _, info = resolve_adapter()
    return {"status": "ok", **info}


@app.post("/api/agent/chat-stream")
async def chat_stream(req: AgentChatRequest) -> StreamingResponse:
    return StreamingResponse(
        stream_agent_turn(req),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
