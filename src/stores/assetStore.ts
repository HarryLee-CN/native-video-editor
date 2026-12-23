import { defineStore } from 'pinia'
import { ref } from 'vue'
import { decodeAssetAudio } from '@/engine/audio/AudioMixer'
import { ClipDecoder } from '@/engine/codecs/ClipDecoder'
import { demuxMp4File, type DemuxedAsset } from '@/engine/demux/Mp4Demuxer'
import { generateSyntheticDemoPair, generateSyntheticTemplateMp4 } from '@/engine/generator/SyntheticClipGenerator'
import { telemetryTracker } from '@/engine/telemetry'
import { buildTemplateEditContext } from '@/engine/vision/Analyzer'
import type { TemplateEditContext } from '@/types/agent'
import type { MediaAssetMeta } from '@/types/timeline'

/**
 * 原生大对象句柄存储在 Vue 响应式系统之外（严禁 Proxy 包裹 File / AudioBuffer / DemuxedAsset）
 */
const rawFiles = new Map<string, File>()
const rawDemuxed = new Map<string, DemuxedAsset>()
const rawAudioBuffers = new Map<string, AudioBuffer>()

let assetSeq = 1

async function captureThumbnail(file: File, demuxed: DemuxedAsset): Promise<string | null> {
  if (typeof VideoDecoder === 'undefined') return null
  const decoder = new ClipDecoder(file, demuxed)
  let frame: VideoFrame | null = null
  try {
    const sampleTimeUs = Math.min(demuxed.meta.durationMs * 500, 600_000)
    frame = await decoder.getFrameAt(sampleTimeUs)
    if (!frame) return null

    const w = 160
    const h = 90
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return null

    const fw = frame.displayWidth || frame.codedWidth
    const fh = frame.displayHeight || frame.codedHeight
    const scale = Math.max(w / fw, h / fh)
    const dw = fw * scale
    const dh = fh * scale
    ctx.drawImage(frame, (w - dw) / 2, (h - dh) / 2, dw, dh)
    return canvas.toDataURL('image/jpeg', 0.72)
  } catch {
    return null
  } finally {
    telemetryTracker.safeCloseFrame(frame)
    decoder.dispose()
  }
}

export const useAssetStore = defineStore('asset', () => {
  const assets = ref<Record<string, MediaAssetMeta>>({})
  const thumbnails = ref<Record<string, string>>({})
  const isImporting = ref(false)
  const isGeneratingDemo = ref(false)
  const isGeneratingScenario2 = ref(false)
  const isAnalyzing = ref(false)
  const templateAssetId = ref<string | null>(null)
  const templateContext = ref<TemplateEditContext | null>(null)
  const lastError = ref<string | null>(null)

  async function ingestSingleFile(file: File, isSynthetic = false): Promise<MediaAssetMeta> {
    const assetId = `asset-${assetSeq++}`
    const demuxed = await demuxMp4File(file, assetId, isSynthetic)

    rawFiles.set(assetId, file)
    rawDemuxed.set(assetId, demuxed)

    // 并行解码缩略图与音轨（不阻塞主流程失败）
    const [thumb, audioBuf] = await Promise.all([
      captureThumbnail(file, demuxed),
      decodeAssetAudio(file, demuxed.meta.hasAudio)
    ])

    if (audioBuf) {
      rawAudioBuffers.set(assetId, audioBuf)
    }
    if (thumb) {
      thumbnails.value[assetId] = thumb
    }
    assets.value[assetId] = demuxed.meta
    return demuxed.meta
  }

  async function importFiles(fileList: File[] | FileList): Promise<MediaAssetMeta[]> {
    const arr = Array.from(fileList)
    if (arr.length === 0) return []
    isImporting.value = true
    lastError.value = null
    const imported: MediaAssetMeta[] = []
    try {
      for (const file of arr) {
        const meta = await ingestSingleFile(file, false)
        imported.push(meta)
      }
      return imported
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError.value = msg
      throw err
    } finally {
      isImporting.value = false
    }
  }

  async function generateDemoAssets(): Promise<[MediaAssetMeta, MediaAssetMeta]> {
    isGeneratingDemo.value = true
    lastError.value = null
    try {
      const [fileA, fileB] = await generateSyntheticDemoPair()
      const metaA = await ingestSingleFile(fileA, true)
      const metaB = await ingestSingleFile(fileB, true)
      return [metaA, metaB]
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError.value = msg
      throw err
    } finally {
      isGeneratingDemo.value = false
    }
  }

  function setTemplateAsset(assetId: string | null): void {
    templateAssetId.value = assetId
    templateContext.value = null
  }

  async function analyzeForTemplateEdit(): Promise<TemplateEditContext> {
    if (!templateAssetId.value) {
      throw new Error('请先在左侧素材库将一段视频设为「模版视频」')
    }
    isAnalyzing.value = true
    lastError.value = null
    try {
      const ctx = await buildTemplateEditContext(
        templateAssetId.value,
        rawFiles,
        rawDemuxed,
        rawAudioBuffers,
        assets.value
      )
      templateContext.value = ctx
      return ctx
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError.value = msg
      throw err
    } finally {
      isAnalyzing.value = false
    }
  }

  async function setupScenario2Demo(): Promise<TemplateEditContext> {
    isGeneratingScenario2.value = true
    lastError.value = null
    try {
      // 确保至少有 2 段候选拍摄素材
      const existingCandidates = Object.values(assets.value).filter((a) => a.assetId !== templateAssetId.value && !a.fileName.includes('template'))
      if (existingCandidates.length < 2) {
        const [fileA, fileB] = await generateSyntheticDemoPair()
        await ingestSingleFile(fileA, true)
        await ingestSingleFile(fileB, true)
      }

      // 确保有 1 段强对比 3 镜硬切模版视频
      let tplMeta = Object.values(assets.value).find((a) => a.fileName === 'demo-template-3shots.mp4')
      if (!tplMeta) {
        const tplFile = await generateSyntheticTemplateMp4()
        tplMeta = await ingestSingleFile(tplFile, true)
      }

      templateAssetId.value = tplMeta.assetId
      return await analyzeForTemplateEdit()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastError.value = msg
      throw err
    } finally {
      isGeneratingScenario2.value = false
    }
  }

  function getFile(assetId: string): File | undefined {
    return rawFiles.get(assetId)
  }

  function getDemuxed(assetId: string): DemuxedAsset | undefined {
    return rawDemuxed.get(assetId)
  }

  function getAllFiles(): Map<string, File> {
    return rawFiles
  }

  function getAllDemuxed(): Map<string, DemuxedAsset> {
    return rawDemuxed
  }

  function getAllAudioBuffers(): Map<string, AudioBuffer> {
    return rawAudioBuffers
  }

  return {
    assets,
    thumbnails,
    isImporting,
    isGeneratingDemo,
    isGeneratingScenario2,
    isAnalyzing,
    templateAssetId,
    templateContext,
    lastError,
    importFiles,
    generateDemoAssets,
    setTemplateAsset,
    analyzeForTemplateEdit,
    setupScenario2Demo,
    getFile,
    getDemuxed,
    getAllFiles,
    getAllDemuxed,
    getAllAudioBuffers
  }
})
