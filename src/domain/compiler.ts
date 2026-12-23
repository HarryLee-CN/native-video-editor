import {
  MAX_PLAYBACK_RATE,
  MAX_TRANSITION_RATIO,
  MIN_CLIP_DURATION_MS,
  MIN_PLAYBACK_RATE,
  MIN_TRANSITION_DURATION_MS,
  type ActiveRenderState,
  type ClipNode,
  type EasingType,
  type TimelineDSL,
  type TrackNode,
  type TransitionNode
} from '@/types/timeline'

export function createEmptyTimeline(): TimelineDSL {
  return {
    schemaVersion: '1.0',
    revision: 1,
    project: {
      width: 1280,
      height: 720,
      fps: 30,
      totalDurationMs: 0
    },
    assets: {},
    tracks: [
      {
        trackId: 'track-v1',
        type: 'video',
        muted: false,
        clips: [],
        transitions: []
      }
    ]
  }
}

export function getPrimaryVideoTrack(dsl: TimelineDSL): TrackNode {
  const existing = dsl.tracks.find((t) => t.type === 'video')
  if (existing) return existing
  const track: TrackNode = {
    trackId: 'track-v1',
    type: 'video',
    muted: false,
    clips: [],
    transitions: []
  }
  dsl.tracks.push(track)
  return track
}

export function applyEasing(progress: number, easing: EasingType): number {
  const t = Math.max(0, Math.min(1, progress))
  if (easing === 'easeInOutCubic') {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
  }
  return t
}

export interface CompiledTrackResult {
  clips: ClipNode[]
  transitions: TransitionNode[]
  totalDurationMs: number
  warnings: string[]
}

/**
 * 磁吸轨道布局编译器（确定性重算 timelineDurationMs、timelineStartMs 与转场重叠）
 * 保证：
 * 1. 只保留紧邻片段 clips[i] -> clips[i+1] 的合法转场；
 * 2. 转场时长强制 <= floor(min(from.dur, to.dur) * 0.45)，防止同一片段前后转场互相重叠；
 * 3. clip[i].timelineStartMs = clip[i-1].timelineStartMs + clip[i-1].timelineDurationMs - overlapMs。
 */
export function compileMagneticTrack(
  rawClips: ClipNode[],
  rawTransitions: TransitionNode[]
): CompiledTrackResult {
  const warnings: string[] = []
  const clips: ClipNode[] = rawClips.map((c) => {
    const rate = Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, c.playbackRate || 1))
    const rawSourceSpan = Math.max(0, Math.round(c.sourceOutMs - c.sourceInMs))
    const durationMs = Math.max(MIN_CLIP_DURATION_MS, Math.round(rawSourceSpan / rate))
    if (Math.round(rawSourceSpan / rate) < MIN_CLIP_DURATION_MS) {
      warnings.push(`片段 ${c.clipId} 时长不足 ${MIN_CLIP_DURATION_MS}ms，已钳制为下限`)
    }
    return {
      ...c,
      sourceInMs: Math.round(c.sourceInMs),
      sourceOutMs: Math.round(c.sourceOutMs),
      playbackRate: Number(rate.toFixed(2)),
      volume: Math.max(0, Math.min(1, c.volume ?? 1)),
      timelineStartMs: 0,
      timelineDurationMs: durationMs,
      transform: { ...c.transform }
    }
  })

  if (clips.length === 0) {
    return { clips: [], transitions: [], totalDurationMs: 0, warnings }
  }

  // 构建相邻片段转场映射
  const transitionMap = new Map<string, TransitionNode>()
  for (const tr of rawTransitions) {
    transitionMap.set(`${tr.fromClipId}::${tr.toClipId}`, tr)
  }

  const transitions: TransitionNode[] = []
  clips[0].timelineStartMs = 0

  for (let i = 1; i < clips.length; i++) {
    const prev = clips[i - 1]
    const curr = clips[i]
    const rawTr = transitionMap.get(`${prev.clipId}::${curr.clipId}`)
    let overlapMs = 0

    if (rawTr) {
      const maxAllowed = Math.floor(Math.min(prev.timelineDurationMs, curr.timelineDurationMs) * MAX_TRANSITION_RATIO)
      const clamped = Math.min(Math.round(rawTr.durationMs), maxAllowed)
      if (clamped < MIN_TRANSITION_DURATION_MS) {
        warnings.push(
          `转场 ${rawTr.transitionId} 可用余量仅 ${maxAllowed}ms（< ${MIN_TRANSITION_DURATION_MS}ms），已自动移除`
        )
      } else {
        if (clamped < Math.round(rawTr.durationMs)) {
          warnings.push(
            `转场 ${rawTr.transitionId} 时长由 ${Math.round(rawTr.durationMs)}ms 自动钳制至 ${clamped}ms`
          )
        }
        overlapMs = clamped
        transitions.push({
          ...rawTr,
          durationMs: clamped,
          params: rawTr.params ? { ...rawTr.params } : { feather: 0.08 }
        })
      }
    }

    curr.timelineStartMs = prev.timelineStartMs + prev.timelineDurationMs - overlapMs
  }

  // 检查被丢弃的非相邻孤儿转场
  const keptIds = new Set(transitions.map((t) => t.transitionId))
  for (const tr of rawTransitions) {
    if (!keptIds.has(tr.transitionId)) {
      const alreadyWarned = warnings.some((w) => w.includes(tr.transitionId))
      if (!alreadyWarned) {
        warnings.push(`转场 ${tr.transitionId} 未指向紧邻片段，已自动清理`)
      }
    }
  }

  const last = clips[clips.length - 1]
  const totalDurationMs = last.timelineStartMs + last.timelineDurationMs

  return { clips, transitions, totalDurationMs, warnings }
}

export function cloneTimelineDSL(dsl: TimelineDSL): TimelineDSL {
  return JSON.parse(JSON.stringify(dsl)) as TimelineDSL
}

export function compileTimelineDSL(dsl: TimelineDSL): { dsl: TimelineDSL; warnings: string[] } {
  const cloned: TimelineDSL = cloneTimelineDSL(dsl)
  const videoTrack = getPrimaryVideoTrack(cloned)
  const compiled = compileMagneticTrack(videoTrack.clips, videoTrack.transitions)
  videoTrack.clips = compiled.clips
  videoTrack.transitions = compiled.transitions
  cloned.project.totalDurationMs = compiled.totalDurationMs
  return { dsl: cloned, warnings: compiled.warnings }
}

/**
 * 纯函数：解析任意全局时间点 timeMs 对应的活跃画面与转场进度
 * 实时预览（PlayerViewport）与离线导出（Mp4Exporter）共用同一套真值来源
 */
export function resolveTimelineAt(dsl: TimelineDSL, timeMs: number): ActiveRenderState | null {
  const videoTrack = dsl.tracks.find((t) => t.type === 'video')
  if (!videoTrack || videoTrack.clips.length === 0) return null

  const total = dsl.project.totalDurationMs
  if (total <= 0) return null

  const t = Math.max(0, Math.min(timeMs, total))
  const { clips, transitions } = videoTrack

  // 1. 优先判定是否落在转场重叠区间 [toClip.timelineStartMs, fromClipEndMs)
  for (const tr of transitions) {
    const fromClip = clips.find((c) => c.clipId === tr.fromClipId)
    const toClip = clips.find((c) => c.clipId === tr.toClipId)
    if (!fromClip || !toClip) continue

    const trStart = toClip.timelineStartMs
    const trEnd = fromClip.timelineStartMs + fromClip.timelineDurationMs
    if (trEnd > trStart && t >= trStart && t < trEnd) {
      const rawProgress = Math.max(0, Math.min(1, (t - trStart) / (trEnd - trStart)))
      const fromSourceTimeMs = Math.min(
        fromClip.sourceOutMs,
        fromClip.sourceInMs + (t - fromClip.timelineStartMs) * fromClip.playbackRate
      )
      const toSourceTimeMs = Math.min(
        toClip.sourceOutMs,
        toClip.sourceInMs + (t - toClip.timelineStartMs) * toClip.playbackRate
      )
      return {
        mode: 'transition',
        fromClip,
        fromSourceTimeMs,
        toClip,
        toSourceTimeMs,
        transition: tr,
        rawProgress,
        easedProgress: applyEasing(rawProgress, tr.easing)
      }
    }
  }

  // 2. 非转场区间：命中对应单片段（精确到达总终点时落回最后一片段尾帧）
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]
    const clipEnd = clip.timelineStartMs + clip.timelineDurationMs
    const isLast = i === clips.length - 1
    if (t >= clip.timelineStartMs && (t < clipEnd || (isLast && t <= clipEnd))) {
      const localMs = Math.max(0, Math.min(clip.timelineDurationMs, t - clip.timelineStartMs))
      const sourceTimeMs = Math.min(clip.sourceOutMs, clip.sourceInMs + localMs * clip.playbackRate)
      return {
        mode: 'single',
        clip,
        sourceTimeMs
      }
    }
  }

  const last = clips[clips.length - 1]
  return {
    mode: 'single',
    clip: last,
    sourceTimeMs: last.sourceOutMs
  }
}

export function formatTimecodeMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  const minutes = Math.floor(safe / 60000)
  const seconds = Math.floor((safe % 60000) / 1000)
  const millis = safe % 1000
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}
