import { ArrayBufferTarget, FileSystemWritableFileStreamTarget, Muxer } from 'mp4-muxer'
import { resolveTimelineAt } from '@/domain/compiler'
import { renderOfflineAudio } from '@/engine/audio/AudioMixer'
import { DecoderPool } from '@/engine/codecs/DecoderPool'
import type { DemuxedAsset } from '@/engine/demux/Mp4Demuxer'
import { telemetryTracker } from '@/engine/telemetry'
import { TransitionCompositor } from '@/engine/webgl/TransitionCompositor'
import type { ExportStorageMode, TimelineDSL } from '@/types/timeline'

export interface ExportOptions {
  dsl: TimelineDSL
  files: Map<string, File>
  demuxedAssets: Map<string, DemuxedAsset>
  audioBuffers: Map<string, AudioBuffer>
  signal?: AbortSignal
  onProgress?: (info: {
    progress: number
    currentFrame: number
    totalFrames: number
    stageLabel: string
    storageMode: ExportStorageMode
  }) => void
}

export interface ExportResult {
  fileName: string
  sizeBytes: number
  storageMode: ExportStorageMode
}

async function selectVideoEncoderConfig(width: number, height: number, fps: number): Promise<VideoEncoderConfig> {
  const bitrate = width >= 1920 ? 8_000_000 : 4_500_000
  const candidates = ['avc1.640028', 'avc1.4d002a', 'avc1.42001f']

  for (const codec of candidates) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps
    }
    const check = await VideoEncoder.isConfigSupported(config)
    if (check.supported) {
      return config
    }
  }
  throw new Error('当前浏览器不支持 H.264 WebCodecs 硬编码导出')
}

async function selectAudioEncoderConfig(sampleRate: number, numberOfChannels: number): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null
  try {
    const config: AudioEncoderConfig = {
      codec: 'mp4a.40.2',
      sampleRate,
      numberOfChannels,
      bitrate: 128_000
    }
    const check = await AudioEncoder.isConfigSupported(config)
    return check.supported ? config : null
  } catch {
    return null
  }
}

function createExportCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height)
  }
  const el = document.createElement('canvas')
  el.width = width
  el.height = height
  return el
}

function waitEncoderDequeue(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    encoder.addEventListener('dequeue', () => resolve(), { once: true })
    setTimeout(resolve, 60)
  })
}

async function encodeOfflineAudioBuffer(
  buffer: AudioBuffer,
  audioEncoder: AudioEncoder,
  signal?: AbortSignal
): Promise<void> {
  const channels = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const chunkFrames = 1024

  for (let offset = 0; offset < buffer.length; offset += chunkFrames) {
    if (signal?.aborted) throw new DOMException('Export aborted', 'AbortError')
    const count = Math.min(chunkFrames, buffer.length - offset)
    const planar = new Float32Array(count * channels)
    for (let ch = 0; ch < channels; ch++) {
      planar.set(buffer.getChannelData(ch).subarray(offset, offset + count), ch * count)
    }

    const data = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: count,
      numberOfChannels: channels,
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

const MAX_DETACHED_BLOB_BYTES = 256 * 1024 * 1024

async function cleanupStaleOpfsExports(root: FileSystemDirectoryHandle): Promise<void> {
  const iter = (root as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries
  if (typeof iter !== 'function') return
  try {
    for await (const [name] of iter.call(root)) {
      if (name.startsWith('nve-export-') && name.endsWith('.mp4')) {
        await root.removeEntry(name).catch(() => {})
      }
    }
  } catch {
    // 忽略旧临时文件清理失败
  }
}

function triggerDownload(blob: Blob, fileName: string, revokeDelayMs = 60_000): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), revokeDelayMs)
}

/**
 * 端侧离线 MP4 导出器（WebGL2 + WebCodecs VideoEncoder/AudioEncoder + mp4-muxer）
 * - 优先使用 OPFS FileSystemWritableFileStreamTarget 流式落盘，完成后自动删除临时文件；
 * - 浏览器不支持 OPFS 写入流时优雅回退至 ArrayBufferTarget。
 */
export async function exportTimelineToMp4(options: ExportOptions): Promise<ExportResult> {
  const { dsl, files, demuxedAssets, audioBuffers, signal, onProgress } = options
  const { width, height, fps, totalDurationMs } = dsl.project
  if (totalDurationMs <= 0) {
    throw new Error('时间轴为空，无法导出')
  }

  const totalFrames = Math.max(1, Math.ceil((totalDurationMs / 1000) * fps))
  const frameDurationUs = Math.round(1_000_000 / fps)

  const videoConfig = await selectVideoEncoderConfig(width, height, fps)

  // 1. 离线混音准备
  onProgress?.({
    progress: 0.02,
    currentFrame: 0,
    totalFrames,
    stageLabel: '正在离线混音 (OfflineAudioContext)...',
    storageMode: 'idle'
  })
  const mixedAudio = await renderOfflineAudio(dsl, audioBuffers, 48000)
  const audioConfig = mixedAudio ? await selectAudioEncoderConfig(mixedAudio.sampleRate, mixedAudio.numberOfChannels) : null

  // 2. 初始化 mp4-muxer 目标（OPFS 优先）
  let storageMode: ExportStorageMode = 'memory-fallback'
  let opfsRoot: FileSystemDirectoryHandle | null = null
  const tempOpfsName = `nve-export-${Date.now()}.mp4`
  let opfsWritable: FileSystemWritableFileStream | null = null
  let memoryTarget: ArrayBufferTarget | null = null
  let shouldKeepOpfsFileForDownload = false

  let muxer: Muxer<FileSystemWritableFileStreamTarget | ArrayBufferTarget>

  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      opfsRoot = await navigator.storage.getDirectory()
      await cleanupStaleOpfsExports(opfsRoot)
      const fileHandle = await opfsRoot.getFileHandle(tempOpfsName, { create: true })
      if (typeof fileHandle.createWritable === 'function') {
        opfsWritable = await fileHandle.createWritable()
        storageMode = 'opfs-stream'
        const target = new FileSystemWritableFileStreamTarget(opfsWritable, { chunkSize: 1024 * 1024 })
        muxer = new Muxer({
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
          fastStart: false,
          firstTimestampBehavior: 'offset'
        })
      } else {
        throw new Error('OPFS createWritable unavailable')
      }
    } else {
      throw new Error('OPFS unavailable')
    }
  } catch {
    opfsRoot = null
    opfsWritable = null
    storageMode = 'memory-fallback'
    memoryTarget = new ArrayBufferTarget()
    muxer = new Muxer({
      target: memoryTarget,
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
  }

  telemetryTracker.setExportStorageMode(storageMode)

  const exportCanvas = createExportCanvas(width, height)
  const compositor = new TransitionCompositor(exportCanvas, false)
  const decoderPool = new DecoderPool(2)

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => console.error('[Mp4Exporter] VideoEncoder error:', err)
  })
  videoEncoder.configure(videoConfig)

  const audioEncoder =
    audioConfig && mixedAudio
      ? new AudioEncoder({
          output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
          error: (err) => console.error('[Mp4Exporter] AudioEncoder error:', err)
        })
      : null
  if (audioEncoder && audioConfig) {
    audioEncoder.configure(audioConfig)
  }

  try {
    // 3. 逐帧合成并送入硬编码器（严控背压 & VideoFrame.close()）
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) {
        throw new DOMException('Export aborted', 'AbortError')
      }

      const timeMs = (i / fps) * 1000
      const state = resolveTimelineAt(dsl, timeMs)

      if (!state) {
        compositor.renderBlank()
      } else if (state.mode === 'single') {
        const file = files.get(state.clip.assetId)
        const demuxed = demuxedAssets.get(state.clip.assetId)
        if (file && demuxed) {
          const decoder = decoderPool.acquire(state.clip.assetId, file, demuxed)
          const frame = await decoder.getFrameAt(Math.round(state.sourceTimeMs * 1000))
          try {
            if (frame) {
              compositor.renderSingle(frame, state.clip.transform.fit)
            } else {
              compositor.renderBlank()
            }
          } finally {
            telemetryTracker.safeCloseFrame(frame)
          }
        }
      } else {
        const fileA = files.get(state.fromClip.assetId)
        const demuxedA = demuxedAssets.get(state.fromClip.assetId)
        const fileB = files.get(state.toClip.assetId)
        const demuxedB = demuxedAssets.get(state.toClip.assetId)

        let frameA: VideoFrame | null = null
        let frameB: VideoFrame | null = null
        try {
          if (fileA && demuxedA) {
            const decA = decoderPool.acquire(state.fromClip.assetId, fileA, demuxedA)
            frameA = await decA.getFrameAt(Math.round(state.fromSourceTimeMs * 1000))
          }
          if (fileB && demuxedB) {
            const decB = decoderPool.acquire(state.toClip.assetId, fileB, demuxedB)
            frameB = await decB.getFrameAt(Math.round(state.toSourceTimeMs * 1000))
          }
          if (frameA && frameB) {
            compositor.renderTransition(
              frameA,
              frameB,
              state.transition.type,
              state.easedProgress,
              state.fromClip.transform.fit,
              state.toClip.transform.fit,
              state.transition.params?.feather ?? 0.08
            )
          } else if (frameA) {
            compositor.renderSingle(frameA, state.fromClip.transform.fit)
          } else if (frameB) {
            compositor.renderSingle(frameB, state.toClip.transform.fit)
          } else {
            compositor.renderBlank()
          }
        } finally {
          telemetryTracker.safeCloseFrame(frameA)
          telemetryTracker.safeCloseFrame(frameB)
        }
      }

      const outFrame = new VideoFrame(exportCanvas, {
        timestamp: i * frameDurationUs,
        duration: frameDurationUs
      })
      telemetryTracker.trackFrame(outFrame)
      try {
        videoEncoder.encode(outFrame, { keyFrame: i % fps === 0 })
      } finally {
        telemetryTracker.safeCloseFrame(outFrame)
      }

      // 硬编码背压阀门
      while (videoEncoder.encodeQueueSize > 6) {
        if (signal?.aborted) throw new DOMException('Export aborted', 'AbortError')
        await waitEncoderDequeue(videoEncoder)
      }

      if (i % 2 === 0 || i === totalFrames - 1) {
        onProgress?.({
          progress: 0.05 + ((i + 1) / totalFrames) * 0.85,
          currentFrame: i + 1,
          totalFrames,
          stageLabel: `WebGL2 合成 & H.264 硬编码 (${i + 1}/${totalFrames})`,
          storageMode
        })
      }
    }

    // 4. 编码混音后的 AAC 音频轨
    if (audioEncoder && mixedAudio) {
      onProgress?.({
        progress: 0.92,
        currentFrame: totalFrames,
        totalFrames,
        stageLabel: '正在编码 AAC 音频轨...',
        storageMode
      })
      await encodeOfflineAudioBuffer(mixedAudio, audioEncoder, signal)
      await audioEncoder.flush()
    }

    onProgress?.({
      progress: 0.97,
      currentFrame: totalFrames,
      totalFrames,
      stageLabel: '正在封包 MP4 容器...',
      storageMode
    })

    await videoEncoder.flush()
    muxer.finalize()

    const fileName = `native-edit-${Date.now()}.mp4`
    let outputBlob: Blob

    if (storageMode === 'opfs-stream' && opfsRoot && opfsWritable) {
      await opfsWritable.close()
      opfsWritable = null
      const handle = await opfsRoot.getFileHandle(tempOpfsName)
      const exportedFile = await handle.getFile()
      if (exportedFile.size === 0) {
        throw new Error('导出文件为空 (0 bytes)')
      }
      if (exportedFile.size <= MAX_DETACHED_BLOB_BYTES) {
        // 脱钩 OPFS 文件句柄后再触发异步下载，防止清理临时文件导致 Chrome 下载 Interrupted
        const bytes = await exportedFile.arrayBuffer()
        outputBlob = new Blob([bytes], { type: 'video/mp4' })
        triggerDownload(outputBlob, fileName, 60_000)
        await opfsRoot.removeEntry(tempOpfsName).catch(() => {})
      } else {
        // 超大导出（>256MB）保留 OPFS 文件供浏览器流式拉取，延迟清理
        shouldKeepOpfsFileForDownload = true
        outputBlob = exportedFile.slice(0, exportedFile.size, 'video/mp4')
        triggerDownload(outputBlob, fileName, 120_000)
        const rootRef = opfsRoot
        setTimeout(() => {
          void rootRef.removeEntry(tempOpfsName).catch(() => {})
        }, 120_000)
      }
    } else {
      const buf = memoryTarget?.buffer
      if (!buf) throw new Error('导出缓冲区为空')
      outputBlob = new Blob([buf], { type: 'video/mp4' })
      triggerDownload(outputBlob, fileName, 60_000)
    }

    onProgress?.({
      progress: 1,
      currentFrame: totalFrames,
      totalFrames,
      stageLabel: '导出完成',
      storageMode
    })

    return {
      fileName,
      sizeBytes: outputBlob.size,
      storageMode
    }
  } finally {
    decoderPool.disposeAll()
    compositor.dispose()
    if (videoEncoder.state !== 'closed') videoEncoder.close()
    if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close()
    if (opfsWritable) {
      await opfsWritable.abort().catch(() => {})
    }
    if (opfsRoot && !shouldKeepOpfsFileForDownload) {
      await opfsRoot.removeEntry(tempOpfsName).catch(() => {})
    }
  }
}
