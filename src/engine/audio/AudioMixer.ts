import type { ClipNode, TimelineDSL, TransitionNode } from '@/types/timeline'

/**
 * 安全解码素材音轨为 AudioBuffer（供 Web Audio 主时钟预览与 OfflineAudioContext 导出混音）
 * 若素材无音轨或浏览器不支持解码该音频格式，返回 null 而不阻塞视频导入。
 */
export async function decodeAssetAudio(file: File, hasAudio: boolean): Promise<AudioBuffer | null> {
  if (!hasAudio) return null
  if (typeof AudioContext === 'undefined') return null
  try {
    // 为控制内存，只对 <= 150MB 的素材执行整轨 AudioBuffer 预解码
    if (file.size > 150 * 1024 * 1024) return null
    const buf = await file.arrayBuffer()
    const ctx = new AudioContext()
    try {
      const decoded = await ctx.decodeAudioData(buf)
      return decoded
    } finally {
      await ctx.close()
    }
  } catch {
    return null
  }
}

/**
 * 生成等功率交叉淡化曲线（避免线性淡化在 p=0.5 处总功率塌陷 -3dB）
 * gOut(p) = cos(p * π/2), gIn(p) = sin(p * π/2) => gOut² + gIn² === 1
 */
function applyEqualPowerEnvelope(
  gainParam: GainNode['gain'],
  startSec: number,
  clipDurSec: number,
  baseVolume: number,
  fadeInSec: number,
  fadeOutSec: number
): void {
  const steps = 16
  gainParam.setValueAtTime(fadeInSec > 0 ? 0 : baseVolume, startSec)

  if (fadeInSec > 0) {
    const dur = Math.min(fadeInSec, clipDurSec)
    const curve = new Float32Array(steps)
    for (let i = 0; i < steps; i++) {
      const p = i / (steps - 1)
      curve[i] = Math.sin(p * Math.PI * 0.5) * baseVolume
    }
    gainParam.setValueCurveAtTime(curve, startSec, dur)
  }

  if (fadeOutSec > 0) {
    const dur = Math.min(fadeOutSec, clipDurSec)
    const outStart = Math.max(startSec, startSec + clipDurSec - dur)
    const curve = new Float32Array(steps)
    for (let i = 0; i < steps; i++) {
      const p = i / (steps - 1)
      curve[i] = Math.cos(p * Math.PI * 0.5) * baseVolume
    }
    gainParam.setValueCurveAtTime(curve, outStart, dur)
  }
}

function getTransitionDurationsForClip(
  clip: ClipNode,
  transitions: TransitionNode[]
): { fadeInSec: number; fadeOutSec: number } {
  let fadeInMs = 0
  let fadeOutMs = 0
  for (const tr of transitions) {
    if (tr.toClipId === clip.clipId) fadeInMs = tr.durationMs
    if (tr.fromClipId === clip.clipId) fadeOutMs = tr.durationMs
  }
  return { fadeInSec: fadeInMs / 1000, fadeOutSec: fadeOutMs / 1000 }
}

/**
 * 实时预览音频主时钟调度器（AudioContext Master Clock + Equal-Power Crossfade）
 */
export class AudioPreviewController {
  private ctx: AudioContext | null = null
  private activeNodes: AudioBufferSourceNode[] = []
  private playOriginCtxSec = 0
  private playOriginTimelineMs = 0
  private running = false

  start(dsl: TimelineDSL, startTimelineMs: number, audioBuffers: Map<string, AudioBuffer>): void {
    this.stop()
    const videoTrack = dsl.tracks.find((t) => t.type === 'video')
    if (!videoTrack || videoTrack.muted || videoTrack.clips.length === 0) return

    const hasAnyBuffer = videoTrack.clips.some((c) => audioBuffers.has(c.assetId))
    if (!hasAnyBuffer) return

    if (!this.ctx) {
      this.ctx = new AudioContext()
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume()
    }

    const baseTime = this.ctx.currentTime + 0.02
    this.playOriginCtxSec = baseTime
    this.playOriginTimelineMs = startTimelineMs
    this.running = true

    for (const clip of videoTrack.clips) {
      const buffer = audioBuffers.get(clip.assetId)
      if (!buffer) continue

      const clipEndMs = clip.timelineStartMs + clip.timelineDurationMs
      if (clipEndMs <= startTimelineMs) continue

      const { fadeInSec, fadeOutSec } = getTransitionDurationsForClip(clip, videoTrack.transitions)
      const relStartMs = Math.max(0, startTimelineMs - clip.timelineStartMs)
      const whenCtxSec = baseTime + Math.max(0, clip.timelineStartMs - startTimelineMs) / 1000
      const offsetSourceSec = Math.max(0, (clip.sourceInMs + relStartMs * clip.playbackRate) / 1000)
      const remainingTimelineSec = (clipEndMs - Math.max(startTimelineMs, clip.timelineStartMs)) / 1000
      const remainingSourceSec = Math.min(
        remainingTimelineSec * clip.playbackRate,
        Math.max(0, buffer.duration - offsetSourceSec)
      )

      if (remainingSourceSec <= 0.01) continue

      const source = this.ctx.createBufferSource()
      source.buffer = buffer
      source.playbackRate.value = clip.playbackRate

      const gain = this.ctx.createGain()
      const effFadeIn = relStartMs === 0 ? fadeInSec : 0
      applyEqualPowerEnvelope(gain.gain, whenCtxSec, remainingTimelineSec, clip.volume, effFadeIn, fadeOutSec)

      source.connect(gain)
      gain.connect(this.ctx.destination)
      source.start(whenCtxSec, offsetSourceSec, remainingSourceSec)
      this.activeNodes.push(source)
    }
  }

  getCurrentTimelineMs(): number | null {
    if (!this.running || !this.ctx || this.ctx.state !== 'running') return null
    const elapsedSec = Math.max(0, this.ctx.currentTime - this.playOriginCtxSec)
    return this.playOriginTimelineMs + elapsedSec * 1000
  }

  stop(): void {
    this.running = false
    for (const node of this.activeNodes) {
      try {
        node.stop()
        node.disconnect()
      } catch {
        // ignore
      }
    }
    this.activeNodes = []
  }

  dispose(): void {
    this.stop()
    if (this.ctx) {
      void this.ctx.close()
      this.ctx = null
    }
  }
}

/**
 * 离线超倍速混音渲染（导出 MP4 时由 OfflineAudioContext 一次性产出双声道 PCM）
 */
export async function renderOfflineAudio(
  dsl: TimelineDSL,
  audioBuffers: Map<string, AudioBuffer>,
  sampleRate = 48000
): Promise<AudioBuffer | null> {
  const videoTrack = dsl.tracks.find((t) => t.type === 'video')
  if (!videoTrack || videoTrack.muted || dsl.project.totalDurationMs <= 0) return null

  const hasAnyBuffer = videoTrack.clips.some((c) => audioBuffers.has(c.assetId))
  if (!hasAnyBuffer) return null

  const totalFrames = Math.ceil((dsl.project.totalDurationMs / 1000) * sampleRate)
  const offline = new OfflineAudioContext(2, totalFrames, sampleRate)

  for (const clip of videoTrack.clips) {
    const buffer = audioBuffers.get(clip.assetId)
    if (!buffer) continue

    const { fadeInSec, fadeOutSec } = getTransitionDurationsForClip(clip, videoTrack.transitions)
    const startSec = clip.timelineStartMs / 1000
    const durSec = clip.timelineDurationMs / 1000
    const offsetSec = Math.max(0, clip.sourceInMs / 1000)
    const playSourceSec = Math.min(durSec * clip.playbackRate, Math.max(0, buffer.duration - offsetSec))
    if (playSourceSec <= 0.01) continue

    const source = offline.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = clip.playbackRate

    const gain = offline.createGain()
    applyEqualPowerEnvelope(gain.gain, startSec, durSec, clip.volume, fadeInSec, fadeOutSec)

    source.connect(gain)
    gain.connect(offline.destination)
    source.start(startSec, offsetSec, playSourceSec)
  }

  return await offline.startRendering()
}
