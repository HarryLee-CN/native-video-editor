# Native Video Editor — 端云协同 AI 剪辑架构设计文档

> **核心约束**：原片不出端（Zero Raw Video Upload）。所有解码、时间线预览、转场渲染与最终 MP4 编码导出均在浏览器端侧完成；AI 理解与编排采用「端侧轻量预处理 + 云端大模型决策 + 端侧确定性执行」闭环。

---

## 一、端侧音视频底座选型与原理

### 1.1 浏览器纯端侧剪辑管线（实时预览态 vs 离线导出态）

核心架构原则：**「实时交互预览」与「离线成片导出」共享同一套 `TimelineDSL`、`resolveTimelineAt()` 纯函数和 WebGL2 合成器，仅驱动时钟不同**。

```text
本地磁盘 File 句柄 (0 内存拷贝，按需 File.slice 分片读取)
  │
  ▼ [1. 解封装层 Demuxing: MP4Box.js]
解析 moov Box (stss 关键帧表 / stts 时间戳 / avcC 描述符)
  ├── 视频压缩包 ──► EncodedVideoChunk (DTS/PTS 微秒时间戳)
  └── 音频压缩包 ──► EncodedAudioChunk
  │
  ▼ [2. 硬件解码层 WebCodecs: VideoDecoder / AudioDecoder]
调用系统底层 GPU 硬解 (macOS VideoToolbox / Win MediaFoundation)
  ├── VideoFrame (GPU 显存纹理句柄，严控生命周期 frame.close())
  └── AudioData / AudioBuffer (PCM Float32 采样帧)
  │
  ├──► [3A. 视频合成层: WebGL2 Shader (HTMLCanvasElement / OffscreenCanvas)]
  │      • 单片段区间：单纹理采样 + 缩放裁剪 (Contain / Cover)
  │      • 转场重叠区间：双解码器并发 ──► TEXTURE0(ClipA) + TEXTURE1(ClipB) + u_progress ──► GLSL 混合
  │
  └──► [3B. 音频混音层: Web Audio API]
         • 预览态：AudioContext (Master Clock 主时钟) + GainNode 等功率交叉淡化
         • 导出态：OfflineAudioContext 超倍速离线混音渲染出完整双声道 PCM
  │
  ▼ [4. 硬件编码与重封装导出: VideoEncoder / AudioEncoder + mp4-muxer]
new VideoFrame(offscreenCanvas, { timestamp }) ──► H.264 硬编 + AAC 音频编码
  ──► 流式交织写入 OPFS (FileSystemWritableFileStreamTarget / 内存回退 ArrayBufferTarget)
  ──► 触发浏览器下载 .mp4
```

#### 关键底层原理与坑点

1. **`MP4Box.js` 解封装**
   - **`moov` 后置问题**：手机拍摄 MP4 常将 `moov` 放在文件末尾。通过读取 `mp4boxfile.appendBuffer(ab)` 的返回值 `nextSeekPosition`，直接 `file.slice(nextSeekPosition, nextSeekPosition + CHUNK_SIZE)` 跳到尾部先读索引头，避免整片加载进内存。
   - **AVCC vs Annex-B 描述符**：MP4 内 H.264 NALU 为长度前缀格式（AVCC）。初始化 `VideoDecoder.configure(config)` 时必须从 `avcC` / `hvcC` / `vpcC` / `av1C` 提取序列化字节数组写入 `config.description`。
   - **元数据与载荷解耦**：只保留每个 sample 的 `offset / size / dtsUs / ptsUs / durationUs / isSync` 索引记录，不在 JS 堆中保留原始视频压缩字节。

2. **`WebCodecs` GOP 随机 Seek 与背压控制**
   - **IDR 关键帧回溯解码**：拖动或转场切入到 `t` 时，先二分查找 `syncSampleIndices` 定位 `<= t` 的最近 IDR 关键帧，按 DTS 顺序送入 `VideoDecoder`，对前置帧立即 `frame.close()` 丢弃，直到命中目标帧（原生时间单位为微秒 `µs`）。
   - **背压阀门（Backpressure）**：离线导出循环中监控 `encoder.encodeQueueSize > 6`，超过阈值时 `await` `ondequeue` 事件后再喂帧，防止显存溢出。

3. **WebGL2 双纹理 GLSL 转场**
   - 转场重叠区 $[t_{\text{start}}, t_{\text{start}} + d_{\text{trans}}]$ 内计算归一化进度 $p = \text{clamp}((t - t_{\text{start}}) / d_{\text{trans}}, 0, 1)$，并支持缓动（`linear` / `easeInOutCubic`）。
   - `frameA` 与 `frameB` 直接通过 `gl.texImage2D(..., videoFrame)` 上传至 `TEXTURE0` / `TEXTURE1`（GPU 显存内零 CPU 回读）。
   - Phase 1 内置 6 种 Shader 转场：`crossfade`（叠化）、`wipe_left`（向左羽化擦除）、`wipe_right`（向右羽化擦除）、`zoom_in`（推进放大）、`slide_left`（向左推拉）、`dip_to_black`（闪黑）。

4. **音画同步时钟与等功率交叉淡化**
   - 预览态以 `AudioContext.currentTime` 为主时钟（无音轨时自动回退至 `performance.now()`）。
   - 转场音频采用正余弦等功率曲线，避免线性淡化在 $p=0.5$ 处出现 $-3\text{dB}$ 音量塌陷：
     $$g_A(p) = \cos\left(\frac{\pi}{2} p\right), \quad g_B(p) = \sin\left(\frac{\pi}{2} p\right), \quad g_A^2 + g_B^2 \equiv 1$$

### 1.2 技术选型对比

| 维度 | `ffmpeg.wasm` | `WebAV` (`@webav/av-cliper`) | **本方案：MP4Box + 自研 WebCodecs/WebGL2 + `mp4-muxer`** |
| :--- | :--- | :--- | :--- |
| **硬件加速** | 无（纯 WASM CPU 软编解码，1080p 极慢） | 有（封装 WebCodecs） | **有（原生直调 WebCodecs GPU 硬编解）** |
| **大文件内存** | 差（`MEMFS` 整片读入线性内存，易 OOM） | 优（流式读取） | **优（`File.slice` 分片 + OPFS 流式写盘）** |
| **交互式预览** | 不支持（CLI 批处理语义） | 一般（偏向单 Sprite 位移缩放） | **原生支持（帧级 Scrubbing + 实时 Shader）** |
| **双纹理转场** | 仅支持离线 `xfade` 滤镜 | 跨 Clip 自定义 GLSL 扩展较重 | **核心优势（双解码器并发 + 自定义 GLSL 库）** |
| **部署侵入性** | 多线程依赖 `COOP/COEP` 头 | 无强制 `SharedArrayBuffer` | **零侵入（包体轻量，无跨域隔离要求）** |
| **可控性与深度** | 黑盒命令行 | 中度封装 | **极高（GOP 调度、显存池与 Shader 全自主可控）** |

### 1.3 大文件内存与 GPU 句柄管理策略

1. **`File Reference` 零拷贝分片读取**：严禁 `file.arrayBuffer()`；按索引偏移通过 `file.slice(start, end)` 读取小窗口，用完即丢。
2. **OPFS 分级落盘**：只读原片不复制到 OPFS（避免双倍磁盘占用）；OPFS 用于**导出成片流式写盘**（完成后清理临时文件）以及 Phase 3 的缩略图/波形/抽帧缓存。不支持 OPFS 写入流时自动优雅降级为 `ArrayBufferTarget`。
3. **`VideoFrame.close()` 与解码器池化**：
   - 浏览器 GPU 硬件解码 Surface 池上限通常仅 16~32 帧，JS GC 无法及时回收；
   - 所有解码与克隆出来的 `VideoFrame` 均经 `telemetryTracker`（基于 `WeakSet<VideoFrame>`）记账，确保 `try { render } finally { safeCloseFrame(frame) }` 防泄漏、防重复关闭；
   - `ClipDecoder` 内置容量上限 `<= 6` 帧的 Ring Buffer，Seek 重置时全量关闭；
   - **`DecoderPool` 采用 LRU 池化，全局同时存活 `VideoDecoder` 实例严格 `<= 2`**（单画面 1 个，转场重叠区并发 2 个）。
4. **响应式隔离**：`File`、`VideoFrame`、`VideoDecoder`、`AudioBuffer`、`WebGL2RenderingContext`、`MP4Box` 对象绝不进入 Vue `ref/reactive` 代理，统一放在纯 TS 模块级 `Map` 中管理。

---

## 二、“端抽特征 + 云出方案 + 端执行”协议设计

### 2.1 Timeline DSL / EDL JSON Schema

核心规范：
- 所有时间字段**强制携带单位后缀 `Ms`**（禁止裸 `timestamp` / `duration`），仅在调用 WebCodecs 底层时乘以 `1000` 转为 `µs`；
- 协议数据与本地二进制句柄彻底分离，天然支持云端传输、校验与快照 Undo/Redo；
- **磁吸轨道与转场重叠不变量**：LLM 禁止手算绝对坐标 `timelineStartMs`，只输出有序片段 `[sourceInMs, sourceOutMs]` 与相邻转场参数；由端侧 `compileMagneticTrack()` 确定性计算：
  - `timelineDurationMs = max(200, round((sourceOutMs - sourceInMs) / playbackRate))`
  - `transition.durationMs <= floor(min(fromClip.timelineDurationMs, toClip.timelineDurationMs) * 0.45)`（防止片段前后两个转场相互重叠）
  - `clip[i].timelineStartMs = clip[i-1].timelineStartMs + clip[i-1].timelineDurationMs - overlapMs`

```typescript
export type TransitionType =
  | 'crossfade'
  | 'wipe_left'
  | 'wipe_right'
  | 'zoom_in'
  | 'slide_left'
  | 'dip_to_black'

export type EasingType = 'linear' | 'easeInOutCubic'

export interface MediaAssetMeta {
  assetId: string
  fileName: string
  durationMs: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
  fileSizeBytes: number
  codec: string
}

export interface ClipNode {
  clipId: string
  assetId: string
  sourceInMs: number
  sourceOutMs: number
  /** 由端侧磁吸布局编译器确定性计算，禁止 LLM 手算 */
  timelineStartMs: number
  timelineDurationMs: number
  playbackRate: number // [0.5, 2.0]
  volume: number       // [0.0, 1.0]
  transform: {
    fit: 'contain' | 'cover'
    scale: number
    offsetX: number
    offsetY: number
  }
}

export interface TransitionNode {
  transitionId: string
  fromClipId: string
  toClipId: string
  type: TransitionType
  durationMs: number
  easing: EasingType
  params?: {
    feather?: number // wipe 羽化边缘宽度，默认 0.08
  }
}

export interface TrackNode {
  trackId: string
  type: 'video' | 'audio'
  muted: boolean
  clips: ClipNode[]
  transitions: TransitionNode[]
}

export interface TimelineDSL {
  schemaVersion: '1.0'
  revision: number
  project: {
    width: number
    height: number
    fps: 25 | 30 | 60
    totalDurationMs: number
  }
  assets: Record<string, MediaAssetMeta>
  tracks: TrackNode[]
}
```

### 2.2 云端 Agent Tool Primitives、沙盒校验与事务级 Undo/Redo（Phase 2）

通过 Structured Outputs / Pydantic v2 Strict Schema（`extra="forbid"`）收敛为 5 个原子工具：

| Tool 名称 | 适用场景 | 核心参数 |
| :--- | :--- | :--- |
| `merge_assets_with_transition` | 场景 1 多段合并 + 转场 | `items: [{ assetId, sourceInMs?, sourceOutMs? }]`, `transition?: { type, durationMs }` |
| `trim_clip` | 微调单段入出点 | `clipId`, `sourceInMs`, `sourceOutMs` |
| `split_or_delete_clip` | 切片或剔除片段 | `action: 'split' \| 'delete'`, `clipId`, `splitAtSourceMs?` |
| `set_transition` | 新增/修改/移除转场 | `fromClipId`, `toClipId`, `type \| null`, `durationMs` |
| `apply_template_edit_plan` | 场景 2 模版对齐成片 | `slots: [{ slotIndex, assetId, sourceInMs, sourceOutMs, playbackRate?, transitionOut? }]`, `rationale` |

- **端侧 Dry-Run 两级校验沙盒**：先在 `structuredClone(present)` 草稿上执行：
  1. 硬错误（不存在的 `assetId`/`clipId`、`sourceInMs >= sourceOutMs`、非法转场类型）阻断并回传 Agent Loop 自愈重试；
  2. 软越界（转场时长超过相邻片段短边的 45%、单段时长小于 200ms）端侧确定性自动钳制并输出 warning。
- **事务级快照 Undo/Redo**：剥离二进制句柄后的 `TimelineDSL` 仅数 KB，维护 `{ past, present, future }`（上限 50 步）；一轮 Agent 对话包含的多个 Tool Call 合并为 1 次快照提交，支持 `Cmd/Ctrl+Z` 一键回滚整轮 AI 操作。

### 2.3 场景 2（参考模版剪辑）数据流与 Token 成本优化（Phase 3）

```text
[端侧 Worker 预处理: 原片 0 上传]
 ├── 1. 模版视频 T：
 │     • 64×36 极小画布 HSV/RGB 直方图差分检测硬切点 (Shot Cuts)
 │     • 音频 20ms 窗口 RMS 能量包络一阶差分提取重拍点 (Onset Beats)
 │     • 产出 TemplateSlots[]，每槽位抽中间稳定帧拼成带 [T-Slot1 2.4s] 水印网格图
 │
 └── 2. 用户素材 S1..Sn：
       • 每 1.5s 抽帧 + 拉普拉斯方差过滤糊片/黑场
       • 拼成带精确时间码水印 [S1 @ 04.5s] 的 3×3 故事板 Contact Sheet (960×540 WebP q=0.6)
             │
             ▼ (总 Payload < 250KB，Vision Token 压降 85%+)
[云端多模态 Agent (FastAPI + VLM)]
 ├── 理解模版景别、主体与节奏角色
 ├── 在故事板中选择不重叠的最佳区间对齐 slot.durationMs + transitionOverlapMs
 └── SSE 流式返回思考链 + apply_template_edit_plan Tool Call
             │
             ▼
[端侧沙盒校验 -> 编译磁吸轨道 -> 挂载模版 BGM -> WebGL 实时预览与导出]
```

### 2.4 双 LLM 适配器与离线 Mock 配置预留（Phase 2/3）

后续 `backend/.env.example` 将预留双适配器配置，并默认提供零依赖「离线确定性 Mock 演示模式」：

```env
# 适配器模式：mock | openai_compatible | gemini
LLM_PROVIDER=mock

# OpenAI 兼容接口（支持 OpenAI / DeepSeek / Qwen / 智谱 / 自定义网关）
OPENAI_API_KEY=
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini

# Gemini 原生 SDK
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
```

---

## 三、MVP 分阶段交付路线图与目录结构

### 3.1 目标仓库目录结构（含 Phase 1~3 全貌）

```text
native-video-editor/
├── ARCHITECTURE.md               # 本架构文档
├── src/
│   ├── types/
│   │   └── timeline.ts           # [P1] TimelineDSL / Track / Clip / Transition / Telemetry
│   ├── domain/
│   │   ├── compiler.ts           # [P1] 磁吸轨道布局编译器 + resolveTimelineAt 纯函数
│   │   ├── validator.ts          # [P1] Dry-Run 沙盒校验与越界钳制
│   │   └── __tests__/
│   │       └── compiler.spec.ts  # [P1] 编译器与校验器单元测试
│   ├── engine/
│   │   ├── telemetry.ts          # [P1] WeakSet 保护的 VideoFrame 计数与解码器遥测
│   │   ├── demux/Mp4Demuxer.ts   # [P1] mp4box 分片随机读取与关键帧索引
│   │   ├── codecs/ClipDecoder.ts # [P1] WebCodecs GOP 回溯 Seek 与 6 帧 Ring Buffer
│   │   ├── codecs/DecoderPool.ts # [P1] LRU 解码器池（maxSize = 2）
│   │   ├── webgl/TransitionCompositor.ts # [P1] WebGL2 双纹理 6 种 GLSL 转场合成器
│   │   ├── audio/AudioMixer.ts   # [P1] AudioContext 主时钟与等功率交叉淡化混音
│   │   ├── export/Mp4Exporter.ts # [P1] VideoEncoder/AudioEncoder + mp4-muxer + OPFS 导出
│   │   ├── generator/SyntheticClipGenerator.ts # [P1] 一键生成两段真实 H.264 测试 MP4
│   │   └── vision/Analyzer.ts    # [P3] 64×36 硬切点检测 / 节拍 / 3×3 故事板拼图
│   ├── stores/
│   │   ├── assetStore.ts         # [P1] 非响应式原生句柄 Map + 响应式元数据与缩略图
│   │   ├── timelineStore.ts      # [P1] TimelineDSL + 快照 Undo/Redo + 播放与导出状态
│   │   └── agentStore.ts         # [P2] POST SSE 流式对话与 Tool Call 事务提交
│   └── components/
│       ├── MediaBin.vue          # [P1] 本地素材库 + 一键生成测试素材
│       ├── PlayerViewport.vue    # [P1] WebGL2 实时预览画布与帧步进播控
│       ├── TimelinePanel.vue     # [P1] 磁吸多轨时间轴、转场胶囊、属性编辑条
│       ├── ProtocolInspector.vue # [P1] 可折叠端云协议 Inspector 抽屉
│       └── AgentCopilot.vue      # [P2] AI 剪辑助手（双模切换 + 思维链流式输出）
└── backend/                      # [P2/P3] Python FastAPI + Pydantic v2 多模态调度服务
```

### 3.2 三阶段里程碑

| 阶段 | 交付范围 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1（当前）** | 纯端侧底座：本地 MP4 导入 / 一键生成测试 MP4 → 磁吸 TimelineDSL + 快照 Undo/Redo → WebCodecs + WebGL2（6 种转场）+ Web Audio 实时预览 → mp4-muxer + OPFS 导出 → 可折叠 Protocol Inspector 抽屉 | 两段 MP4 含转场丝滑预览、帧级 Seek、可导出真实 `.mp4`、显存监控 `Live GPU Frames` 归零无泄漏 |
| **Phase 2** | `backend/` FastAPI POST SSE（OpenAI 兼容 + Gemini SDK + Offline Mock）+ `AgentCopilot.vue` + 5 个 Tool Primitives + 场景 1 指令剪辑 | 自然语言指令“合并两段视频，第一段留前 4 秒，加 0.8s 擦除转场”流式执行并支持 `Cmd+Z` 整轮撤销 |
| **Phase 3** | Web Worker `Analyzer.ts`（硬切点、节拍、带水印 `3×3` Contact Sheet）+ 协议抽屉可视化分镜拼图与 Token 对比 + 场景 2 模版对齐剪辑 | 导入模版 + 素材一键输出卡点对齐成片，清晰展示端侧特征与 Token 压降数据 |
