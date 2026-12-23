import { createFile, DataStream, Endianness, MP4BoxBuffer, type Box, type ISOFile, type Movie, type Track } from 'mp4box'
import type { MediaAssetMeta } from '@/types/timeline'

/** 每次分片读取 2MB，避免整片加载大文件进内存 */
const DEMUX_CHUNK_BYTES = 2 * 1024 * 1024
const MAX_SEEK_ITERATIONS = 128

export interface SampleRecord {
  index: number
  offset: number
  size: number
  dtsUs: number
  ptsUs: number
  durationUs: number
  isSync: boolean
}

export interface DemuxedAsset {
  assetId: string
  meta: MediaAssetMeta
  videoConfig: VideoDecoderConfig
  videoSamples: SampleRecord[]
  /** 仅保存 IDR 关键帧在 videoSamples 中的下标，供 GOP 二分回溯 Seek */
  syncSampleIndices: number[]
  audioConfig: AudioDecoderConfig | null
  audioSamples: SampleRecord[]
  /** 音频轨字节范围（方便 Web Audio decodeAudioData 或 AudioDecoder 使用） */
  audioTrackId: number | null
}

function serializeBoxPayload(box: Box | undefined, fourcc: string): Uint8Array | undefined {
  if (!box) return undefined
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN)
  box.write(stream)
  const full = new Uint8Array(stream.buffer)
  if (full.byteLength <= 8) return undefined
  // 剥离 8 字节 Box Header（4 字节 size + 4 字节 FourCC），仅保留 WebCodecs 所需的 raw descriptor
  const payload = full.slice(8)
  // 修复 mp4box@2.6.0 hvcCBox.write 将 reserved 写成 (15 << 24) 导致高 4 位丢失的问题
  if (fourcc === 'hvcC' && payload.byteLength >= 19) {
    payload[13] |= 0xf0
  }
  return payload
}

function extractVideoDescription(mp4: ISOFile, track: Track): Uint8Array | undefined {
  const trak = mp4.getTrackById(track.id)
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] as unknown as Record<string, Box | undefined> | undefined
  if (!entry) return undefined

  for (const key of ['avcC', 'hvcC', 'vpcC', 'av1C']) {
    const box = entry[key]
    if (box) {
      return serializeBoxPayload(box, key)
    }
  }
  return undefined
}

function extractAudioDescription(mp4: ISOFile, track: Track): Uint8Array | undefined {
  const trak = mp4.getTrackById(track.id)
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] as unknown as {
    esds?: { esd?: { descs?: Array<{ descs?: Array<{ data?: Uint8Array }> }> } }
  } | undefined
  const dsi = entry?.esds?.esd?.descs?.[0]?.descs?.[0]?.data
  if (dsi && dsi.byteLength > 0) {
    return new Uint8Array(dsi)
  }
  return undefined
}

function estimateFps(track: Track): number {
  if (track.nb_samples > 0 && track.duration > 0 && track.timescale > 0) {
    const durSec = track.duration / track.timescale
    const raw = track.nb_samples / durSec
    if (Number.isFinite(raw) && raw > 1 && raw < 240) {
      return Math.round(raw * 100) / 100
    }
  }
  return 30
}

/**
 * 使用 MP4Box.js 分片随机读取本地 File 句柄，支持手机拍摄的 moov 后置大文件：
 * 每次读取 appendBuffer 返回的 nextSeekPosition 跳转，不把原片整块载入内存。
 */
export async function demuxMp4File(file: File, assetId: string, isSynthetic = false): Promise<DemuxedAsset> {
  const mp4 = createFile()

  let readyMovie: Movie | null = null
  let parseError: Error | null = null

  mp4.onError = (_module: string, message: string) => {
    parseError = new Error(`MP4 解析失败：${message}`)
  }

  mp4.onReady = (info: Movie) => {
    readyMovie = info
  }

  let offset = 0
  let iterations = 0

  while (!readyMovie && !parseError && offset < file.size && iterations < MAX_SEEK_ITERATIONS) {
    iterations += 1
    const end = Math.min(file.size, offset + DEMUX_CHUNK_BYTES)
    const sliceBuffer = await file.slice(offset, end).arrayBuffer()
    const mp4Buf = MP4BoxBuffer.fromArrayBuffer(sliceBuffer, offset)
    const nextOffset = mp4.appendBuffer(mp4Buf, end >= file.size)

    if (nextOffset === undefined || !Number.isFinite(nextOffset)) {
      if (end >= file.size) break
      offset = end
    } else if (nextOffset === offset) {
      offset = end
    } else {
      offset = nextOffset
    }
  }

  mp4.flush()

  if (parseError) throw parseError
  if (!readyMovie) {
    throw new Error(`无法解析 "${file.name}" 的 moov 元数据，请确认是有效的 MP4/MOV 文件`)
  }

  const movie: Movie = readyMovie
  const videoTrack = movie.videoTracks?.[0]
  if (!videoTrack) {
    throw new Error(`"${file.name}" 中未找到视频轨`)
  }

  const videoWidth = videoTrack.video?.width || videoTrack.track_width || 1280
  const videoHeight = videoTrack.video?.height || videoTrack.track_height || 720
  const description = extractVideoDescription(mp4, videoTrack)

  const videoConfig: VideoDecoderConfig = {
    codec: videoTrack.codec,
    codedWidth: videoWidth,
    codedHeight: videoHeight,
    ...(description ? { description } : {})
  }

  // 校验浏览器硬件解码支持情况
  if (typeof VideoDecoder !== 'undefined') {
    const support = await VideoDecoder.isConfigSupported(videoConfig)
    if (!support.supported) {
      throw new Error(`当前浏览器不支持硬件解码该视频编码：${videoTrack.codec}`)
    }
  }

  const rawVideoSamples = mp4.getTrackSamplesInfo(videoTrack.id) ?? []
  const videoSamples: SampleRecord[] = []
  const syncSampleIndices: number[] = []
  let minPtsUs = Infinity
  let maxPtsEndUs = 0

  for (let i = 0; i < rawVideoSamples.length; i++) {
    const s = rawVideoSamples[i]
    const scale = s.timescale || videoTrack.timescale || 1
    const dtsUs = Math.round((s.dts / scale) * 1_000_000)
    const ptsUs = Math.round((s.cts / scale) * 1_000_000)
    const durationUs = Math.max(1, Math.round((s.duration / scale) * 1_000_000))
    const isSync = Boolean(s.is_sync)

    if (ptsUs < minPtsUs) minPtsUs = ptsUs

    videoSamples.push({
      index: i,
      offset: s.offset,
      size: s.size,
      dtsUs,
      ptsUs,
      durationUs,
      isSync
    })
    if (isSync) {
      syncSampleIndices.push(i)
    }
  }

  // 归一化 PTS 起点至 0，兼容含 ctts B 帧偏移或 QuickTime edit list 的真实 MP4
  const ptsOffsetUs = Number.isFinite(minPtsUs) ? minPtsUs : 0
  for (let i = 0; i < videoSamples.length; i++) {
    const rec = videoSamples[i]
    rec.ptsUs = Math.max(0, rec.ptsUs - ptsOffsetUs)
    maxPtsEndUs = Math.max(maxPtsEndUs, rec.ptsUs + rec.durationUs)
  }

  if (videoSamples.length === 0) {
    throw new Error(`"${file.name}" 视频轨样本表为空`)
  }

  // 确保至少把首帧标记为关键帧，防止极少数异常容器二分查找越界
  if (syncSampleIndices.length === 0) {
    syncSampleIndices.push(0)
  }

  const trackDurationMs =
    videoTrack.duration > 0 && videoTrack.timescale > 0
      ? Math.round((videoTrack.duration / videoTrack.timescale) * 1000)
      : Math.round(maxPtsEndUs / 1000)

  const durationMs = Math.max(200, trackDurationMs > 0 ? trackDurationMs : Math.round(maxPtsEndUs / 1000))

  // 提取音频轨索引（容错：音频不支持不阻塞视频导入）
  const audioTrack = movie.audioTracks?.[0] ?? null
  let audioConfig: AudioDecoderConfig | null = null
  const audioSamples: SampleRecord[] = []
  let audioTrackId: number | null = null

  if (audioTrack && audioTrack.audio) {
    const audioDesc = extractAudioDescription(mp4, audioTrack)
    audioConfig = {
      codec: audioTrack.codec.startsWith('mp4a') ? 'mp4a.40.2' : audioTrack.codec,
      numberOfChannels: audioTrack.audio.channel_count,
      sampleRate: audioTrack.audio.sample_rate,
      ...(audioDesc ? { description: audioDesc } : {})
    }
    audioTrackId = audioTrack.id
    const rawAudioSamples = mp4.getTrackSamplesInfo(audioTrack.id) ?? []
    for (let i = 0; i < rawAudioSamples.length; i++) {
      const s = rawAudioSamples[i]
      const scale = s.timescale || audioTrack.timescale || 1
      audioSamples.push({
        index: i,
        offset: s.offset,
        size: s.size,
        dtsUs: Math.round((s.dts / scale) * 1_000_000),
        ptsUs: Math.round((s.cts / scale) * 1_000_000),
        durationUs: Math.max(1, Math.round((s.duration / scale) * 1_000_000)),
        isSync: true
      })
    }
  }

  const meta: MediaAssetMeta = {
    assetId,
    fileName: file.name,
    durationMs,
    width: videoWidth,
    height: videoHeight,
    fps: estimateFps(videoTrack),
    hasAudio: Boolean(audioTrack && audioSamples.length > 0),
    fileSizeBytes: file.size,
    codec: videoTrack.codec,
    isSynthetic
  }

  return {
    assetId,
    meta,
    videoConfig,
    videoSamples,
    syncSampleIndices,
    audioConfig,
    audioSamples,
    audioTrackId
  }
}

/**
 * 按字节范围批量读取 sample，减少频繁 File.slice 系统调用开销
 */
export async function readSampleRange(
  file: File,
  samples: SampleRecord[],
  startIndex: number,
  endIndexInclusive: number
): Promise<Uint8Array[]> {
  if (samples.length === 0 || endIndexInclusive < startIndex) return []

  const first = samples[startIndex]

  // 判断样本在文件内是否连续且窗口合理（<= 16MB），若满足则一次 slice 读完
  let minOffset = first.offset
  let maxEnd = first.offset + first.size
  for (let i = startIndex + 1; i <= endIndexInclusive; i++) {
    const s = samples[i]
    minOffset = Math.min(minOffset, s.offset)
    maxEnd = Math.max(maxEnd, s.offset + s.size)
  }

  const span = maxEnd - minOffset
  if (span > 0 && span <= 16 * 1024 * 1024) {
    const blob = await file.slice(minOffset, maxEnd).arrayBuffer()
    const bytes = new Uint8Array(blob)
    const results: Uint8Array[] = []
    for (let i = startIndex; i <= endIndexInclusive; i++) {
      const s = samples[i]
      const rel = s.offset - minOffset
      results.push(bytes.subarray(rel, rel + s.size))
    }
    return results
  }

  // 非连续样本（如交错严重的 MP4）回退为逐包读取
  const results: Uint8Array[] = []
  for (let i = startIndex; i <= endIndexInclusive; i++) {
    const s = samples[i]
    const ab = await file.slice(s.offset, s.offset + s.size).arrayBuffer()
    results.push(new Uint8Array(ab))
  }
  return results
}
