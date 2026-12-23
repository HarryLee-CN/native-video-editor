/**
 * 核心 Timeline DSL 契约（端侧渲染引擎与未来云端 Agent 共用）
 *
 * 设计红线：
 * 1. 所有时间字段强制携带单位后缀 Ms（禁止裸 timestamp / duration）；
 * 2. 本文件只描述纯 JSON 可序列化结构，严禁混入 File / VideoFrame / VideoDecoder 等运行态句柄。
 */

export type TransitionType =
  | 'crossfade'
  | 'wipe_left'
  | 'wipe_right'
  | 'zoom_in'
  | 'slide_left'
  | 'dip_to_black'

export type EasingType = 'linear' | 'easeInOutCubic'

export interface TransitionOption {
  type: TransitionType
  label: string
  shortLabel: string
  description: string
}

export const TRANSITION_OPTIONS: TransitionOption[] = [
  { type: 'crossfade', label: '叠化', shortLabel: 'Fade', description: '双纹理等权平滑混合' },
  { type: 'wipe_left', label: '向左擦除', shortLabel: 'WipeL', description: '带羽化边缘向左线性擦除' },
  { type: 'wipe_right', label: '向右擦除', shortLabel: 'WipeR', description: '带羽化边缘向右线性擦除' },
  { type: 'zoom_in', label: '推进放大', shortLabel: 'Zoom', description: '前镜放大渐隐，后镜浮现' },
  { type: 'slide_left', label: '向左推拉', shortLabel: 'Slide', description: '双画面同速横向推移' },
  { type: 'dip_to_black', label: '闪黑', shortLabel: 'Dip', description: '经由纯黑场平滑衔接' }
]

export const VALID_TRANSITION_TYPES: readonly TransitionType[] = TRANSITION_OPTIONS.map((t) => t.type)

export const MIN_CLIP_DURATION_MS = 200
export const MIN_TRANSITION_DURATION_MS = 100
export const MAX_TRANSITION_RATIO = 0.45
export const MIN_PLAYBACK_RATE = 0.5
export const MAX_PLAYBACK_RATE = 2.0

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
  isSynthetic?: boolean
}

export interface ClipTransform {
  fit: 'contain' | 'cover'
  scale: number
  offsetX: number
  offsetY: number
}

export interface ClipNode {
  clipId: string
  assetId: string
  /** 源素材裁剪入点与出点：0 <= sourceInMs < sourceOutMs <= asset.durationMs */
  sourceInMs: number
  sourceOutMs: number
  /** 由端侧磁吸布局编译器确定性计算，禁止 LLM 手算 */
  timelineStartMs: number
  timelineDurationMs: number
  playbackRate: number
  volume: number
  transform: ClipTransform
}

export interface TransitionNode {
  transitionId: string
  fromClipId: string
  toClipId: string
  type: TransitionType
  durationMs: number
  easing: EasingType
  params?: {
    feather?: number
  }
}

export interface TrackNode {
  trackId: string
  type: 'video' | 'audio'
  muted: boolean
  clips: ClipNode[]
  transitions: TransitionNode[]
}

export interface TimelineProjectConfig {
  width: number
  height: number
  fps: 25 | 30 | 60
  totalDurationMs: number
}

export interface TimelineDSL {
  schemaVersion: '1.0'
  revision: number
  project: TimelineProjectConfig
  assets: Record<string, MediaAssetMeta>
  tracks: TrackNode[]
}

/**
 * 实时预览与离线导出共用的同一时刻渲染状态（由 resolveTimelineAt 纯函数产出）
 */
export type ActiveRenderState =
  | {
      mode: 'single'
      clip: ClipNode
      sourceTimeMs: number
    }
  | {
      mode: 'transition'
      fromClip: ClipNode
      fromSourceTimeMs: number
      toClip: ClipNode
      toSourceTimeMs: number
      transition: TransitionNode
      rawProgress: number
      easedProgress: number
    }

export type ExportStorageMode = 'idle' | 'opfs-stream' | 'memory-fallback'

export interface EngineTelemetry {
  activeDecoders: number
  maxDecoders: number
  framesDecoded: number
  framesClosed: number
  liveFramesInMemory: number
  lastSeekMs: number
  lastDecoderError: string | null
  webCodecsSupported: boolean
  webglBackend: string
  exportStorageMode: ExportStorageMode
}

export interface ExportState {
  status: 'idle' | 'exporting' | 'done' | 'error' | 'cancelled'
  progress: number
  currentFrame: number
  totalFrames: number
  stageLabel: string
  errorMessage: string | null
  outputSizeBytes: number
  storageMode: ExportStorageMode
}
