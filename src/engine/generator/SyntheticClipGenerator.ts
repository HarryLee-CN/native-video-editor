import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import { telemetryTracker } from '@/engine/telemetry'

interface SyntheticTheme {
  fileName: string
  label: string
  subLabel: string
  bgStart: string
  bgEnd: string
  accent: string
  accentAlt: string
  chordHz: number[]
}

const THEMES: [SyntheticTheme, SyntheticTheme] = [
  {
    fileName: 'demo-cyber-ocean.mp4',
    label: 'CLIP A · CYBER OCEAN',
    subLabel: 'WebCodecs H.264 Synthetic Source',
    bgStart: '#0b1930',
    bgEnd: '#104e68',
    accent: '#22d3ee',
    accentAlt: '#818cf8',
    chordHz: [261.63, 329.63, 392.0] // C major
  },
  {
    fileName: 'demo-amber-pulse.mp4',
    label: 'CLIP B · AMBER PULSE',
    subLabel: 'GPU Dual-Texture Transition Test',
    bgStart: '#2d1115',
    bgEnd: '#7c2d12',
    accent: '#fb923c',
    accentAlt: '#facc15',
    chordHz: [293.66, 369.99, 440.0] // D major
  }
]

async function pickH264Config(width: number, height: number, fps: number): Promise<VideoEncoderConfig> {
  const candidates = ['avc1.640028', 'avc1.42001f']
  for (const codec of candidates) {
    const cfg: VideoEncoderConfig = { codec, width, height, bitrate: 3_500_000, framerate: fps }
    const res = await VideoEncoder.isConfigSupported(cfg)
    if (res.supported) return cfg
  }
  throw new Error('当前浏览器不支持 H.264 VideoEncoder，无法生成测试 MP4')
}

async function pickAacConfig(): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null
  try {
    const cfg: AudioEncoderConfig = {
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      numberOfChannels: 2,
      bitrate: 128_000
    }
    const res = await AudioEncoder.isConfigSupported(cfg)
    return res.supported ? cfg : null
  } catch {
    return null
  }
}

function drawSyntheticFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: SyntheticTheme,
  frameIdx: number,
  totalFrames: number,
  fps: number
): void {
  const progress = frameIdx / Math.max(1, totalFrames - 1)
  const timeSec = frameIdx / fps

  // 背景渐变
  const grad = ctx.createLinearGradient(0, 0, width, height)
  grad.addColorStop(0, theme.bgStart)
  grad.addColorStop(1, theme.bgEnd)
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)

  // 动态透视网格
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.08)'
  ctx.lineWidth = 1.5
  const gridStep = 80
  const shift = (timeSec * 45) % gridStep
  for (let x = -gridStep + shift; x < width + gridStep; x += gridStep) {
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, height)
    ctx.stroke()
  }
  for (let y = 0; y < height; y += gridStep) {
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(width, y)
    ctx.stroke()
  }
  ctx.restore()

  // 动态几何光环
  const cx = width * (0.28 + progress * 0.44)
  const cy = height * (0.5 + Math.sin(timeSec * 2.2) * 0.14)
  const radius = 120 + Math.sin(timeSec * 3.5) * 18

  ctx.save()
  const glow = ctx.createRadialGradient(cx, cy, 10, cx, cy, radius * 1.9)
  glow.addColorStop(0, theme.accent + '88')
  glow.addColorStop(1, theme.accent + '00')
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(cx, cy, radius * 1.9, 0, Math.PI * 2)
  ctx.fill()

  ctx.strokeStyle = theme.accent
  ctx.lineWidth = 5
  ctx.beginPath()
  ctx.arc(cx, cy, radius, timeSec * 1.5, timeSec * 1.5 + Math.PI * 1.45)
  ctx.stroke()

  ctx.strokeStyle = theme.accentAlt
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.arc(cx, cy, radius * 0.72, -timeSec * 2, -timeSec * 2 + Math.PI * 1.2)
  ctx.stroke()
  ctx.restore()

  // 居中标题与帧精确时间码
  ctx.save()
  ctx.fillStyle = 'rgba(0,0,0,0.34)'
  ctx.fillRect(64, 56, 460, 72)
  ctx.fillStyle = theme.accent
  ctx.fillRect(64, 56, 6, 72)

  ctx.fillStyle = '#ffffff'
  ctx.font = '700 32px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.fillText(theme.label, 88, 92)
  ctx.fillStyle = 'rgba(255,255,255,0.75)'
  ctx.font = '500 16px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.fillText(theme.subLabel, 88, 116)

  // 清晰大字时间码，方便肉眼验证转场重叠与帧级精度
  const whole = Math.floor(timeSec)
  const ms = Math.round((timeSec - whole) * 1000)
  const tc = `00:0${whole}.${String(ms).padStart(3, '0')}  |  F${String(frameIdx).padStart(3, '0')}`
  ctx.font = '700 58px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.fillStyle = '#ffffff'
  ctx.shadowColor = 'rgba(0,0,0,0.45)'
  ctx.shadowBlur = 16
  ctx.fillText(tc, 68, height - 110)
  ctx.restore()

  // 底部进度条
  ctx.fillStyle = 'rgba(255,255,255,0.18)'
  ctx.fillRect(64, height - 64, width - 128, 10)
  ctx.fillStyle = theme.accent
  ctx.fillRect(64, height - 64, (width - 128) * progress, 10)
}

async function encodeSyntheticChordAudio(
  audioEncoder: AudioEncoder,
  chordHz: number[],
  durationSec: number,
  sampleRate = 48000
): Promise<void> {
  const totalSamples = Math.round(durationSec * sampleRate)
  const chunkFrames = 1024

  for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
    const count = Math.min(chunkFrames, totalSamples - offset)
    const planar = new Float32Array(count * 2)
    for (let i = 0; i < count; i++) {
      const idx = offset + i
      const t = idx / sampleRate
      const env = Math.min(1, t / 0.15) * Math.min(1, (durationSec - t) / 0.25)
      let sample = 0
      for (const hz of chordHz) {
        sample += Math.sin(2 * Math.PI * hz * t)
      }
      const val = (sample / chordHz.length) * 0.18 * env
      planar[i] = val
      planar[count + i] = val
    }

    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: count,
      numberOfChannels: 2,
      timestamp: Math.round((offset / sampleRate) * 1_000_000),
      data: planar
    })
    try {
      audioEncoder.encode(data)
    } finally {
      data.close()
    }
  }
}

async function generateOneSyntheticMp4(theme: SyntheticTheme): Promise<File> {
  const width = 1280
  const height = 720
  const fps = 30
  const durationSec = 4
  const totalFrames = fps * durationSec
  const frameDurationUs = Math.round(1_000_000 / fps)

  const videoConfig = await pickH264Config(width, height, fps)
  const audioConfig = await pickAacConfig()

  const target = new ArrayBufferTarget()
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width, height, frameRate: fps },
    ...(audioConfig
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: audioConfig.numberOfChannels,
            sampleRate: audioConfig.sampleRate
          }
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  })

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => console.error('[SyntheticClipGenerator] VideoEncoder error:', err)
  })
  videoEncoder.configure(videoConfig)

  const audioEncoder = audioConfig
    ? new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => console.error('[SyntheticClipGenerator] AudioEncoder error:', err)
      })
    : null
  if (audioEncoder && audioConfig) {
    audioEncoder.configure(audioConfig)
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 2D Canvas 上下文')

  for (let i = 0; i < totalFrames; i++) {
    drawSyntheticFrame(ctx, width, height, theme, i, totalFrames, fps)
    const frame = new VideoFrame(canvas, {
      timestamp: i * frameDurationUs,
      duration: frameDurationUs
    })
    telemetryTracker.trackFrame(frame)
    try {
      videoEncoder.encode(frame, { keyFrame: i % 30 === 0 })
    } finally {
      telemetryTracker.safeCloseFrame(frame)
    }
    if (videoEncoder.encodeQueueSize > 8) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  if (audioEncoder) {
    await encodeSyntheticChordAudio(audioEncoder, theme.chordHz, durationSec)
    await audioEncoder.flush()
    audioEncoder.close()
  }

  await videoEncoder.flush()
  videoEncoder.close()
  muxer.finalize()

  const blob = new Blob([target.buffer], { type: 'video/mp4' })
  return new File([blob], theme.fileName, { type: 'video/mp4' })
}

/**
 * 一键生成两段真实的 1280×720@30fps H.264 (+AAC 和弦音) 测试 MP4 素材
 * 完全复用 WebCodecs 编码管线与 mp4-muxer，便于无本地素材时秒测解封装、转场预览与导出。
 */
export async function generateSyntheticDemoPair(): Promise<[File, File]> {
  const fileA = await generateOneSyntheticMp4(THEMES[0])
  const fileB = await generateOneSyntheticMp4(THEMES[1])
  return [fileA, fileB]
}

interface TemplateShotDef {
  label: string
  subLabel: string
  startSec: number
  endSec: number
  bgStart: string
  bgEnd: string
  accent: string
}

const TEMPLATE_SHOTS: TemplateShotDef[] = [
  {
    label: 'SHOT 1 · INTRO',
    subLabel: 'Emerald Opening Beat',
    startSec: 0,
    endSec: 2.2,
    bgStart: '#064e3b',
    bgEnd: '#0f766e',
    accent: '#34d399'
  },
  {
    label: 'SHOT 2 · PULSE',
    subLabel: 'Violet Rhythm Cut',
    startSec: 2.2,
    endSec: 3.8,
    bgStart: '#4c1d95',
    bgEnd: '#be185d',
    accent: '#f472b6'
  },
  {
    label: 'SHOT 3 · FINALE',
    subLabel: 'Golden Climax Burst',
    startSec: 3.8,
    endSec: 6.0,
    bgStart: '#7f1d1d',
    bgEnd: '#d97706',
    accent: '#fde047'
  }
]

function drawTemplateFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  shot: TemplateShotDef,
  shotIdx: number,
  timeSec: number,
  totalSec: number
): void {
  const localProgress = Math.max(0, Math.min(1, (timeSec - shot.startSec) / (shot.endSec - shot.startSec)))

  // 强烈对比度纯色渐变背景，确保 64×36 RGB 直方图差分真实检出 3 镜硬切点
  const grad = ctx.createLinearGradient(0, 0, width, height)
  grad.addColorStop(0, shot.bgStart)
  grad.addColorStop(1, shot.bgEnd)
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)

  // 不同镜头不同几何构图，提升清晰度与视觉辨识度
  ctx.save()
  ctx.strokeStyle = shot.accent
  ctx.lineWidth = 8
  if (shotIdx === 0) {
    for (let i = 0; i < 6; i++) {
      const x = 140 + i * 200 + localProgress * 80
      ctx.globalAlpha = 0.25 + (i % 2) * 0.2
      ctx.strokeRect(x, 120 + Math.sin(timeSec * 2 + i) * 40, 120, 460)
    }
  } else if (shotIdx === 1) {
    ctx.globalAlpha = 0.45
    const r = 100 + localProgress * 220
    ctx.beginPath()
    ctx.arc(width / 2, height / 2, r, 0, Math.PI * 2)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(width / 2, height / 2, r * 0.6, 0, Math.PI * 2)
    ctx.stroke()
  } else {
    ctx.globalAlpha = 0.45
    for (let i = 0; i < 12; i++) {
      const angle = (i / 12) * Math.PI * 2 + localProgress * 0.8
      ctx.beginPath()
      ctx.moveTo(width / 2, height / 2)
      ctx.lineTo(width / 2 + Math.cos(angle) * 620, height / 2 + Math.sin(angle) * 420)
      ctx.stroke()
    }
  }
  ctx.restore()

  ctx.save()
  ctx.fillStyle = 'rgba(0,0,0,0.42)'
  ctx.fillRect(64, 56, 480, 86)
  ctx.fillStyle = shot.accent
  ctx.fillRect(64, 56, 8, 86)
  ctx.fillStyle = '#ffffff'
  ctx.font = '700 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.fillText(shot.label, 90, 98)
  ctx.fillStyle = 'rgba(255,255,255,0.8)'
  ctx.font = '500 17px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.fillText(shot.subLabel, 90, 126)

  ctx.font = '700 52px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.fillStyle = '#ffffff'
  ctx.fillText(`TPL ${timeSec.toFixed(2)}s / ${totalSec.toFixed(1)}s`, 68, height - 92)
  ctx.fillStyle = 'rgba(255,255,255,0.2)'
  ctx.fillRect(64, height - 56, width - 128, 10)
  ctx.fillStyle = shot.accent
  ctx.fillRect(64, height - 56, (width - 128) * (timeSec / totalSec), 10)
  ctx.restore()
}

async function encodeTemplateBeatAudio(
  audioEncoder: AudioEncoder,
  beatTimesSec: number[],
  durationSec: number,
  sampleRate = 48000
): Promise<void> {
  const totalSamples = Math.round(durationSec * sampleRate)
  const chunkFrames = 1024

  for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
    const count = Math.min(chunkFrames, totalSamples - offset)
    const planar = new Float32Array(count * 2)
    for (let i = 0; i < count; i++) {
      const t = (offset + i) / sampleRate
      // 柔和底噪 + 在切点处叠加清晰鼓点瞬态，供 20ms RMS Onset 检出真实节拍
      let val = Math.sin(2 * Math.PI * 110 * t) * 0.03
      for (const beat of beatTimesSec) {
        const dt = t - beat
        if (dt >= 0 && dt < 0.18) {
          const hitEnv = Math.exp(-dt * 24)
          val += Math.sin(2 * Math.PI * (160 * Math.exp(-dt * 8)) * dt) * 0.55 * hitEnv
        }
      }
      val = Math.max(-0.95, Math.min(0.95, val))
      planar[i] = val
      planar[count + i] = val
    }

    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: count,
      numberOfChannels: 2,
      timestamp: Math.round((offset / sampleRate) * 1_000_000),
      data: planar
    })
    try {
      audioEncoder.encode(data)
    } finally {
      data.close()
    }
  }
}

/**
 * 生成 6.0s 三镜头强对比硬切模版 MP4（含卡点鼓点音频），
 * 专供场景 2 端侧直方图硬切检测（SBD）与节拍对齐真实演示。
 */
export async function generateSyntheticTemplateMp4(): Promise<File> {
  const width = 1280
  const height = 720
  const fps = 30
  const durationSec = 6
  const totalFrames = fps * durationSec
  const frameDurationUs = Math.round(1_000_000 / fps)

  const videoConfig = await pickH264Config(width, height, fps)
  const audioConfig = await pickAacConfig()

  const target = new ArrayBufferTarget()
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width, height, frameRate: fps },
    ...(audioConfig
      ? {
          audio: {
            codec: 'aac',
            numberOfChannels: audioConfig.numberOfChannels,
            sampleRate: audioConfig.sampleRate
          }
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  })

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => console.error('[SyntheticTemplate] VideoEncoder error:', err)
  })
  videoEncoder.configure(videoConfig)

  const audioEncoder = audioConfig
    ? new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (err) => console.error('[SyntheticTemplate] AudioEncoder error:', err)
      })
    : null
  if (audioEncoder && audioConfig) audioEncoder.configure(audioConfig)

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 2D Canvas 上下文')

  for (let i = 0; i < totalFrames; i++) {
    const timeSec = i / fps
    let shotIdx = TEMPLATE_SHOTS.findIndex((s) => timeSec >= s.startSec && timeSec < s.endSec)
    if (shotIdx === -1) shotIdx = TEMPLATE_SHOTS.length - 1
    drawTemplateFrame(ctx, width, height, TEMPLATE_SHOTS[shotIdx], shotIdx, timeSec, durationSec)

    const frame = new VideoFrame(canvas, {
      timestamp: i * frameDurationUs,
      duration: frameDurationUs
    })
    telemetryTracker.trackFrame(frame)
    try {
      videoEncoder.encode(frame, { keyFrame: i % 30 === 0 })
    } finally {
      telemetryTracker.safeCloseFrame(frame)
    }
    if (videoEncoder.encodeQueueSize > 8) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  if (audioEncoder) {
    await encodeTemplateBeatAudio(audioEncoder, [0.05, 1.1, 2.2, 3.0, 3.8, 4.9], durationSec)
    await audioEncoder.flush()
    audioEncoder.close()
  }

  await videoEncoder.flush()
  videoEncoder.close()
  muxer.finalize()

  const blob = new Blob([target.buffer], { type: 'video/mp4' })
  return new File([blob], 'demo-template-3shots.mp4', { type: 'video/mp4' })
}
