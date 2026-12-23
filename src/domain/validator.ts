import {
  MAX_PLAYBACK_RATE,
  MIN_CLIP_DURATION_MS,
  MIN_PLAYBACK_RATE,
  VALID_TRANSITION_TYPES,
  type TimelineDSL
} from '@/types/timeline'
import { compileTimelineDSL } from './compiler'

export interface ValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  sanitizedDsl: TimelineDSL
}

/**
 * Dry-Run 两级校验沙盒：
 * 1. 硬错误（errors）：阻断提交（缺失资产、倒置裁剪区间、未注册转场类型、非法结构）；
 * 2. 软越界（warnings）：交由 compileTimelineDSL 自动钳制与清理。
 */
export function validateTimelineDSL(input: unknown): ValidationResult {
  const errors: string[] = []
  const emptyFallback: TimelineDSL = {
    schemaVersion: '1.0',
    revision: 0,
    project: { width: 1280, height: 720, fps: 30, totalDurationMs: 0 },
    assets: {},
    tracks: [{ trackId: 'track-v1', type: 'video', muted: false, clips: [], transitions: [] }]
  }

  if (!input || typeof input !== 'object') {
    return { valid: false, errors: ['TimelineDSL 必须是 JSON 对象'], warnings: [], sanitizedDsl: emptyFallback }
  }

  const dsl = input as TimelineDSL

  if (dsl.schemaVersion !== '1.0') {
    errors.push(`不支持的 schemaVersion: ${String(dsl.schemaVersion)}（期望 "1.0"）`)
  }
  if (!dsl.assets || typeof dsl.assets !== 'object') {
    errors.push('缺少 assets 元数据映射表')
  }
  if (!Array.isArray(dsl.tracks) || dsl.tracks.length === 0) {
    errors.push('tracks 必须为非空数组')
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings: [], sanitizedDsl: emptyFallback }
  }

  const videoTrack = dsl.tracks.find((t) => t.type === 'video')
  if (!videoTrack) {
    return {
      valid: false,
      errors: ['至少需要包含一条 type="video" 的主视频轨'],
      warnings: [],
      sanitizedDsl: emptyFallback
    }
  }

  const clipIds = new Set<string>()
  for (const clip of videoTrack.clips ?? []) {
    if (!clip.clipId) {
      errors.push('存在缺少 clipId 的片段')
      continue
    }
    if (clipIds.has(clip.clipId)) {
      errors.push(`重复的 clipId: ${clip.clipId}`)
    }
    clipIds.add(clip.clipId)

    const asset = dsl.assets[clip.assetId]
    if (!asset) {
      errors.push(`片段 ${clip.clipId} 引用了不存在的素材 assetId: ${clip.assetId}`)
      continue
    }

    if (typeof clip.sourceInMs !== 'number' || typeof clip.sourceOutMs !== 'number') {
      errors.push(`片段 ${clip.clipId} 的 sourceInMs / sourceOutMs 必须为数字`)
      continue
    }
    if (clip.sourceInMs < 0) {
      errors.push(`片段 ${clip.clipId} 的 sourceInMs (${clip.sourceInMs}ms) 不能小于 0`)
    }
    if (clip.sourceOutMs <= clip.sourceInMs) {
      errors.push(
        `片段 ${clip.clipId} 的裁剪区间非法：sourceOutMs (${clip.sourceOutMs}) <= sourceInMs (${clip.sourceInMs})`
      )
    }
    if (clip.sourceOutMs > asset.durationMs + 1) {
      errors.push(
        `片段 ${clip.clipId} 的 sourceOutMs (${clip.sourceOutMs}ms) 超出原片时长 (${asset.durationMs}ms)`
      )
    }
    const rate = clip.playbackRate ?? 1
    if (rate < MIN_PLAYBACK_RATE || rate > MAX_PLAYBACK_RATE) {
      errors.push(`片段 ${clip.clipId} 的 playbackRate (${rate}) 超出合法范围 [${MIN_PLAYBACK_RATE}, ${MAX_PLAYBACK_RATE}]`)
    } else if ((clip.sourceOutMs - clip.sourceInMs) / rate < MIN_CLIP_DURATION_MS) {
      errors.push(
        `片段 ${clip.clipId} 播放时长 (${Math.round((clip.sourceOutMs - clip.sourceInMs) / rate)}ms) 小于最小阈值 ${MIN_CLIP_DURATION_MS}ms`
      )
    }
  }

  for (const tr of videoTrack.transitions ?? []) {
    if (!VALID_TRANSITION_TYPES.includes(tr.type)) {
      errors.push(`转场 ${tr.transitionId} 使用了未注册的类型: ${String(tr.type)}`)
    }
    if (!clipIds.has(tr.fromClipId) || !clipIds.has(tr.toClipId)) {
      errors.push(`转场 ${tr.transitionId} 引用了不存在的片段 (${tr.fromClipId} -> ${tr.toClipId})`)
    }
    if (typeof tr.durationMs !== 'number' || tr.durationMs <= 0) {
      errors.push(`转场 ${tr.transitionId} 的 durationMs 必须为正数`)
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings: [], sanitizedDsl: dsl }
  }

  const { dsl: sanitizedDsl, warnings } = compileTimelineDSL(dsl)
  return { valid: true, errors: [], warnings, sanitizedDsl }
}
