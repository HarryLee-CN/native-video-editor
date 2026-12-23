import { ClipDecoder } from '@/engine/codecs/ClipDecoder'
import type { DemuxedAsset } from '@/engine/demux/Mp4Demuxer'
import { telemetryTracker } from '@/engine/telemetry'
import type {
  CandidateAssetFeature,
  CandidateFrameSample,
  TemplateAnalysisResult,
  TemplateEditContext,
  TemplateSlotFeature,
  TokenSavingsStats
} from '@/types/agent'
import type { MediaAssetMeta } from '@/types/timeline'

const ANALYSIS_W = 64
const ANALYSIS_H = 36
const SHEET_W = 960
const SHEET_H = 540
const TEMPLATE_SCAN_STEP_MS = 250

/** 计算归一化 48-bin RGB 颜色直方图（R16 + G16 + B16） */
export function computeColorHistogram(rgba: Uint8ClampedArray, binsPerChannel = 16): Float32Array {
  const hist = new Float32Array(binsPerChannel * 3)
  const pixelCount = Math.max(1, rgba.length / 4)
  const binScale = binsPerChannel / 256

  for (let i = 0; i < rgba.length; i += 4) {
    const rBin = Math.min(binsPerChannel - 1, Math.floor(rgba[i] * binScale))
    const gBin = Math.min(binsPerChannel - 1, Math.floor(rgba[i + 1] * binScale))
    const bBin = Math.min(binsPerChannel - 1, Math.floor(rgba[i + 2] * binScale))
    hist[rBin] += 1
    hist[binsPerChannel + gBin] += 1
    hist[binsPerChannel * 2 + bBin] += 1
  }

  const norm = pixelCount * 3
  for (let i = 0; i < hist.length; i++) {
    hist[i] /= norm
  }
  return hist
}

/** 计算两份直方图的 L1 距离（范围 0..1） */
export function histogramL1Distance(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i] - b[i])
  }
  // 三通道归一化总和最大为 2
  return Math.min(1, sum / 2)
}

/** 基于 4 邻域拉普拉斯算子方差估算画面清晰度（0..100） */
export function computeLaplacianSharpness(rgba: Uint8ClampedArray, width: number, height: number): number {
  if (width < 3 || height < 3) return 0
  const gray = new Float32Array(width * height)
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    gray[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]
  }

  let sum = 0
  let sumSq = 0
  let count = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x
      const lap = -4 * gray[idx] + gray[idx - 1] + gray[idx + 1] + gray[idx - width] + gray[idx + width]
      sum += lap
      sumSq += lap * lap
      count += 1
    }
  }
  const mean = sum / Math.max(1, count)
  const variance = Math.max(0, sumSq / Math.max(1, count) - mean * mean)
  return Number(Math.min(100, Math.sqrt(variance) * 1.4).toFixed(1))
}

export function computeAverageBrightness(rgba: Uint8ClampedArray): number {
  let lum = 0
  const count = Math.max(1, rgba.length / 4)
  for (let i = 0; i < rgba.length; i += 4) {
    lum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]
  }
  return Number((lum / count / 255).toFixed(3))
}

export function computeDominantHex(rgba: Uint8ClampedArray): string {
  let r = 0
  let g = 0
  let b = 0
  const count = Math.max(1, rgba.length / 4)
  for (let i = 0; i < rgba.length; i += 4) {
    r += rgba[i]
    g += rgba[i + 1]
    b += rgba[i + 2]
  }
  const toHex = (v: number) => Math.max(0, Math.min(255, Math.round(v / count))).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/** 基于 64×36 直方图差分检测硬切点（带最小镜头时长防抖） */
export function detectHardCuts(
  samples: Array<{ timeMs: number; hist: Float32Array }>,
  threshold = 0.26,
  minShotMs = 600
): number[] {
  const cuts: number[] = []
  let lastCutMs = 0

  for (let i = 1; i < samples.length; i++) {
    const dist = histogramL1Distance(samples[i - 1].hist, samples[i].hist)
    const t = samples[i].timeMs
    if (dist >= threshold && t - lastCutMs >= minShotMs) {
      cuts.push(Math.round(t))
      lastCutMs = t
    }
  }
  return cuts
}

/** 20ms 窗口 RMS 能量包络一阶差分（Onset Flux）检测音频重拍点 */
export function detectAudioBeats(audioBuffer: AudioBuffer | null, minGapMs = 350): number[] {
  if (!audioBuffer || audioBuffer.length === 0) return []
  const sampleRate = audioBuffer.sampleRate
  const ch0 = audioBuffer.getChannelData(0)
  const winSize = Math.max(128, Math.floor(sampleRate * 0.02))
  const windowCount = Math.floor(ch0.length / winSize)
  if (windowCount < 4) return []

  const rms = new Float32Array(windowCount)
  for (let w = 0; w < windowCount; w++) {
    const start = w * winSize
    let sumSq = 0
    for (let i = 0; i < winSize; i++) {
      const v = ch0[start + i]
      sumSq += v * v
    }
    rms[w] = Math.sqrt(sumSq / winSize)
  }

  const flux = new Float32Array(windowCount)
  let mean = 0
  for (let w = 1; w < windowCount; w++) {
    const d = Math.max(0, rms[w] - rms[w - 1])
    flux[w] = d
    mean += d
  }
  mean /= Math.max(1, windowCount - 1)

  let variance = 0
  for (let w = 1; w < windowCount; w++) {
    const diff = flux[w] - mean
    variance += diff * diff
  }
  const std = Math.sqrt(variance / Math.max(1, windowCount - 1))
  const threshold = mean + std * 1.45

  const beats: number[] = []
  let lastBeatMs = -minGapMs
  for (let w = 1; w < windowCount - 1; w++) {
    if (flux[w] > threshold && flux[w] >= flux[w - 1] && flux[w] >= flux[w + 1]) {
      const timeMs = Math.round(((w * winSize) / sampleRate) * 1000)
      if (timeMs - lastBeatMs >= minGapMs) {
        beats.push(timeMs)
        lastBeatMs = timeMs
      }
    }
  }
  return beats
}

/**
 * 量化 Vision Token 节省效果：
 * - 常规外行方案：按 2fps 逐帧上传 720p 单图（约 255 Tokens/图）
 * - 本方案：端侧 SBD 预切分 + 3×3 时间码水印 Contact Sheet 拼图（每张约 340 Tokens，低分辨率低成本）
 */
export function computeTokenSavingsStats(
  templateDurationMs: number,
  candidateDurationsMs: number[],
  contactSheetImages: number,
  totalGridBytes: number,
  rawMediaBytes: number
): TokenSavingsStats {
  const totalSec = (templateDurationMs + candidateDurationsMs.reduce((a, b) => a + b, 0)) / 1000
  const naiveFrames = Math.max(4, Math.round(totalSec * 2))
  const naiveTokens = naiveFrames * 255
  const optimizedTokens = Math.max(1, contactSheetImages) * 340 + 180 // +180 紧凑 JSON 元数据
  const savedPercent = Number(Math.max(0, Math.min(99, ((naiveTokens - optimizedTokens) / naiveTokens) * 100)).toFixed(1))

  return {
    naiveFrames,
    naiveTokens,
    contactSheetImages,
    optimizedTokens,
    savedPercent,
    totalPayloadKb: Number((totalGridBytes / 1024).toFixed(1)),
    rawMediaBytes
  }
}

function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',')
  if (commaIdx === -1) return dataUrl.length
  const b64Len = dataUrl.length - commaIdx - 1
  return Math.round((b64Len * 3) / 4)
}

function encodeSheetDataUrl(canvas: HTMLCanvasElement): { dataUrl: string; bytes: number } {
  let dataUrl = canvas.toDataURL('image/webp', 0.65)
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/jpeg', 0.65)
  }
  return { dataUrl, bytes: estimateDataUrlBytes(dataUrl) }
}

function drawCoverCell(
  ctx: CanvasRenderingContext2D,
  frame: VideoFrame,
  x: number,
  y: number,
  w: number,
  h: number,
  watermark: string
): void {
  const fw = frame.displayWidth || frame.codedWidth
  const fh = frame.displayHeight || frame.codedHeight
  const scale = Math.max(w / fw, h / fh)
  const sw = w / scale
  const sh = h / scale
  const sx = (fw - sw) / 2
  const sy = (fh - sh) / 2

  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  ctx.drawImage(frame, sx, sy, sw, sh, x, y, w, h)

  // 单元格边框
  ctx.strokeStyle = 'rgba(255,255,255,0.22)'
  ctx.lineWidth = 2
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)

  // 左上角高对比度时间码水印（Visual Grounding，消除大模型时间猜测幻觉）
  ctx.font = '700 17px ui-monospace, SFMono-Regular, Menlo, monospace'
  const textW = ctx.measureText(watermark).width
  ctx.fillStyle = 'rgba(8, 11, 16, 0.84)'
  ctx.fillRect(x + 8, y + 8, textW + 16, 26)
  ctx.fillStyle = '#38bdf8'
  ctx.fillRect(x + 8, y + 8, 4, 26)
  ctx.fillStyle = '#f8fafc'
  ctx.fillText(watermark, x + 18, y + 26)
  ctx.restore()
}

function createAnalysisCanvas(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = ANALYSIS_W
  canvas.height = ANALYSIS_H
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('无法创建 64×36 特征分析画布')
  return { canvas, ctx }
}

function createSheetCanvas(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = SHEET_W
  canvas.height = SHEET_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建故事板拼图画布')
  ctx.fillStyle = '#090d14'
  ctx.fillRect(0, 0, SHEET_W, SHEET_H)
  return { canvas, ctx }
}

/**
 * 端侧逆向拆解模版视频：
 * 64×36 RGB 直方图硬切检测 + 20ms RMS 节拍检测 + 分镜中点拼图（带 [T-Slot1 · 2.2s ♪] 水印）
 */
export async function analyzeTemplateAsset(
  file: File,
  demuxed: DemuxedAsset,
  audioBuffer: AudioBuffer | null
): Promise<TemplateAnalysisResult> {
  const startedAt = performance.now()
  const durationMs = demuxed.meta.durationMs
  const { ctx: smallCtx } = createAnalysisCanvas()
  const decoder = new ClipDecoder(file, demuxed)

  const histSamples: Array<{ timeMs: number; hist: Float32Array; sharpness: number; hex: string }> = []

  try {
    for (let t = 0; t < durationMs; t += TEMPLATE_SCAN_STEP_MS) {
      const frame = await decoder.getFrameAt(Math.round(t * 1000))
      if (!frame) continue
      try {
        smallCtx.drawImage(frame, 0, 0, ANALYSIS_W, ANALYSIS_H)
        const rgba = smallCtx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H).data
        histSamples.push({
          timeMs: t,
          hist: computeColorHistogram(rgba),
          sharpness: computeLaplacianSharpness(rgba, ANALYSIS_W, ANALYSIS_H),
          hex: computeDominantHex(rgba)
        })
      } finally {
        telemetryTracker.safeCloseFrame(frame)
      }
    }

    const beatsMs = detectAudioBeats(audioBuffer)
    let cutPoints = detectHardCuts(histSamples, 0.26, 600)

    // 若模版为单镜无硬切视频，按三分或节拍兜底拆分节奏槽位
    if (cutPoints.length === 0 && durationMs >= 3000) {
      cutPoints = [Math.round(durationMs / 3), Math.round((durationMs * 2) / 3)]
    }

    const boundaries = [0, ...cutPoints.filter((c) => c > 300 && c < durationMs - 300), durationMs]
    const slots: TemplateSlotFeature[] = []

    for (let i = 0; i < boundaries.length - 1; i++) {
      const startMs = boundaries[i]
      const endMs = boundaries[i + 1]
      const midTimeMs = Math.round((startMs + endMs) / 2)
      const nearestSample = histSamples.reduce((best, cur) =>
        Math.abs(cur.timeMs - midTimeMs) < Math.abs(best.timeMs - midTimeMs) ? cur : best
      , histSamples[0])
      const isBeatAligned = beatsMs.some((b) => Math.abs(b - startMs) <= 260) || i === 0
      const role = i === 0 ? '开场建立' : i === boundaries.length - 2 ? '收尾定格' : '节奏推进'

      slots.push({
        slotIndex: i,
        startMs,
        endMs,
        durationMs: Math.max(400, endMs - startMs),
        midTimeMs,
        isBeatAligned,
        dominantColorHex: nearestSample?.hex ?? '#38bdf8',
        sharpnessScore: nearestSample?.sharpness ?? 0,
        label: `Slot ${i + 1} · ${role}`
      })
    }

    // 渲染模版分镜 Contact Sheet（每槽位取正中稳定帧）
    const { canvas: sheetCanvas, ctx: sheetCtx } = createSheetCanvas()
    const visibleSlots = slots.slice(0, 9)
    const cols = visibleSlots.length <= 2 ? 2 : visibleSlots.length <= 4 ? 2 : 3
    const rows = Math.ceil(visibleSlots.length / cols)
    const cellW = SHEET_W / cols
    const cellH = SHEET_H / rows

    for (let i = 0; i < visibleSlots.length; i++) {
      const slot = visibleSlots[i]
      const col = i % cols
      const row = Math.floor(i / cols)
      const frame = await decoder.getFrameAt(Math.round(slot.midTimeMs * 1000))
      if (!frame) continue
      try {
        const beatMark = slot.isBeatAligned ? ' ♪' : ''
        const wm = `[T-Slot${i + 1} · ${(slot.durationMs / 1000).toFixed(1)}s${beatMark}]`
        drawCoverCell(sheetCtx, frame, col * cellW, row * cellH, cellW, cellH, wm)
      } finally {
        telemetryTracker.safeCloseFrame(frame)
      }
    }

    const { dataUrl, bytes } = encodeSheetDataUrl(sheetCanvas)

    return {
      templateAssetId: demuxed.assetId,
      fileName: demuxed.meta.fileName,
      durationMs,
      analyzeMs: Math.round(performance.now() - startedAt),
      slots,
      beatsMs,
      contactSheetDataUrl: dataUrl,
      contactSheetBytes: bytes
    }
  } finally {
    decoder.dispose()
  }
}

/**
 * 端侧生成候选素材的 3×3 时间码水印 Contact Sheet 故事板
 */
export async function analyzeCandidateAsset(
  file: File,
  demuxed: DemuxedAsset,
  shortTag: string
): Promise<CandidateAssetFeature> {
  const durationMs = demuxed.meta.durationMs
  const frameCount = Math.min(9, Math.max(3, Math.round(durationMs / 500)))
  const cols = 3
  const rows = Math.ceil(frameCount / cols)
  const cellW = SHEET_W / cols
  const cellH = SHEET_H / rows

  const { ctx: smallCtx } = createAnalysisCanvas()
  const { canvas: sheetCanvas, ctx: sheetCtx } = createSheetCanvas()
  const decoder = new ClipDecoder(file, demuxed)
  const frames: CandidateFrameSample[] = []

  try {
    for (let i = 0; i < frameCount; i++) {
      const ratio = frameCount === 1 ? 0.5 : 0.05 + (i / (frameCount - 1)) * 0.9
      const timeMs = Math.round(durationMs * ratio)
      const frame = await decoder.getFrameAt(Math.round(timeMs * 1000))
      if (!frame) continue
      try {
        smallCtx.drawImage(frame, 0, 0, ANALYSIS_W, ANALYSIS_H)
        const rgba = smallCtx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H).data
        frames.push({
          timeMs,
          sharpnessScore: computeLaplacianSharpness(rgba, ANALYSIS_W, ANALYSIS_H),
          brightness: computeAverageBrightness(rgba),
          dominantColorHex: computeDominantHex(rgba)
        })

        const col = i % cols
        const row = Math.floor(i / cols)
        const wm = `[${shortTag} @ ${(timeMs / 1000).toFixed(1)}s]`
        drawCoverCell(sheetCtx, frame, col * cellW, row * cellH, cellW, cellH, wm)
      } finally {
        telemetryTracker.safeCloseFrame(frame)
      }
    }

    const { dataUrl, bytes } = encodeSheetDataUrl(sheetCanvas)
    return {
      assetId: demuxed.assetId,
      fileName: demuxed.meta.fileName,
      durationMs,
      contactSheetDataUrl: dataUrl,
      contactSheetBytes: bytes,
      frames
    }
  } finally {
    decoder.dispose()
  }
}

/**
 * 构建场景 2 完整的端侧特征上下文（原片 0 上传）
 */
export async function buildTemplateEditContext(
  templateAssetId: string,
  files: Map<string, File>,
  demuxedMap: Map<string, DemuxedAsset>,
  audioMap: Map<string, AudioBuffer>,
  metaMap: Record<string, MediaAssetMeta>
): Promise<TemplateEditContext> {
  const tplFile = files.get(templateAssetId)
  const tplDemuxed = demuxedMap.get(templateAssetId)
  if (!tplFile || !tplDemuxed) {
    throw new Error('模版视频句柄缺失，请重新导入或生成模版视频')
  }

  const template = await analyzeTemplateAsset(tplFile, tplDemuxed, audioMap.get(templateAssetId) ?? null)

  const candidates: CandidateAssetFeature[] = []
  let idx = 1
  let rawMediaBytes = tplFile.size

  for (const [assetId, meta] of Object.entries(metaMap)) {
    if (assetId === templateAssetId) continue
    const file = files.get(assetId)
    const demuxed = demuxedMap.get(assetId)
    if (!file || !demuxed) continue
    rawMediaBytes += meta.fileSizeBytes
    const cand = await analyzeCandidateAsset(file, demuxed, `S${idx++}`)
    candidates.push(cand)
  }

  const totalGridBytes =
    template.contactSheetBytes + candidates.reduce((sum, c) => sum + c.contactSheetBytes, 0)
  const tokenStats = computeTokenSavingsStats(
    template.durationMs,
    candidates.map((c) => c.durationMs),
    1 + candidates.length,
    totalGridBytes,
    rawMediaBytes
  )

  return { template, candidates, tokenStats }
}
