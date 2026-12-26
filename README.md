# Native Video Editor — 端云协同 Web Native AI 视频剪辑 Agent 平台

面向「**原片不出端（Zero Raw Video Upload）**」场景设计的浏览器原生多模态视频剪辑与 AI Agent 平台：所有解封装、硬件解码、时间线预览、转场渲染与 MP4 导出均在浏览器端侧完成；AI 理解与编排采用「**端侧轻量预处理 + 云端大模型决策 + 端侧确定性执行**」闭环。

> 完整架构设计与协议说明请见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 核心场景

1. **自然语言指令剪辑**：导入多段本地视频后，对 Agent 说「请将两段素材合并并加转场特效」，端侧校验并执行结构化 Tool Call 实时更新轨道与预览。
2. **参考模版对齐成片**：导入若干拍摄素材 + 一个模版视频，端侧检测模版切点与音频重拍点并抽取 3×3 故事板拼图，云端 VLM 输出槽位匹配方案后由端侧编译成片。

## 核心工程亮点

- **浏览器原生音视频底座**：`MP4Box.js` 分片随机读取与关键帧索引 + `WebCodecs`（`VideoDecoder` / `VideoEncoder`）GOP 回溯 Seek 与 LRU 双解码器池 + `WebGL2` 双纹理 GLSL 转场合成器（6 种内置转场）+ `Web Audio API` 等功率交叉淡化混音 + `mp4-muxer` 零上传 MP4 导出（支持 OPFS 流式写盘与回退）。
- **显存与句柄安全管理**：基于 `WeakSet<VideoFrame>` 的遥测追踪与 `finally` 释放守卫、解码背压控制（`encodeQueueSize`），以及二进制句柄与 Vue 响应式代理的彻底隔离。
- **端抽特征与 Vision Token 压缩**：端侧通过 `64×36` 直方图差分检测镜头硬切点、音频 RMS 包络提取节拍点，并将素材抽帧拼成带时间码水印的 3×3 故事板 WebP（`< 250KB`），大幅降低云端视觉 Token 消耗。
- **Tool Calling 护栏与端侧沙盒**：收敛为 5 个严格 Schema 约束的原子工具（Pydantic v2 `extra="forbid"`）；端侧执行前经过 **Dry-Run 两级沙盒校验**（硬错误阻断回传、软越界自动钳制），并通过磁吸轨道确定性编译器消除 LLM 时间坐标幻觉；单轮多 Tool Call 合并为事务级快照支持一键 Undo/Redo。
- **FastAPI 双模型调度与 POST SSE**：后端统一封装 `Gemini` 原生 REST 与 `OpenAI` 兼容双适配器（无 Key 或上游异常时自动降级为离线确定性 Mock，并打印结构化全链路方向日志）；前端使用 `fetch(POST)` + `ReadableStream` + `TextDecoder({ stream: true })` 按 `\n\n` 帧边界防半包解析多事件流。

## 快速启动

### 1. 前端（默认离线 Mock 模式，开箱即用）

```bash
npm install
npm run dev
```

启动后访问 `http://localhost:5179`。无需 API Key 或后端即可使用内置合成素材与离线 Mock Agent 完整体验导入、预览、时间线编辑、AI 指令剪辑、模版分析与 MP4 导出。

### 2. 可选：启动 Python FastAPI Agent 后端

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
cp backend/.env.example backend/.env  # 按需填入 GEMINI_API_KEY 或 OPENAI_API_KEY，留空则自动使用 Mock
uvicorn backend.main:app --reload --port 8000
```

在页面顶部切换到「FastAPI SSE」模式即可联调真实 POST SSE 流式调度与双模型适配。

### 3. 测试与构建

```bash
# 前端单元测试与类型检查构建
npm test
npm run build

# 后端单元测试
python3 -m unittest discover -s backend/tests -v
```

## 目录结构

```text
├── ARCHITECTURE.md          # 架构设计与协议文档
├── backend/                 # Python FastAPI 调度服务、Pydantic Schema、双模型适配器与日志
├── src/
│   ├── agent/               # POST SSE 客户端、离线 Mock Agent、输入框历史交互
│   ├── components/          # 素材库、播放器视口、时间线、Agent 助手、协议 Inspector
│   ├── domain/              # TimelineDSL 磁吸编译器、Dry-Run 沙盒校验、Tool 执行器
│   ├── engine/              # MP4Box 解封装、WebCodecs 解码池、WebGL2 转场、混音、Vision 分析、导出
│   ├── stores/              # Pinia 状态管理（assets / timeline / agent）
│   └── types/               # 时间轴与 Agent 协议类型定义
└── .github/workflows/       # GitHub Pages 自动构建部署
```

## License

MIT
