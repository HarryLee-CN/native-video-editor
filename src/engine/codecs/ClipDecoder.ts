import type { DemuxedAsset } from '@/engine/demux/Mp4Demuxer'
import { readSampleRange } from '@/engine/demux/Mp4Demuxer'
import { telemetryTracker } from '@/engine/telemetry'

const MAX_RING_FRAMES = 10
const FORWARD_STREAM_WINDOW = 90
const REORDER_LOOKAHEAD = 6
const BACKPRESSURE_LIMIT = 16
const FEED_BATCH_SIZE = 24

/**
 * 单个素材的 WebCodecs VideoDecoder 连续流式解码封装：
 * - MAX_RING_FRAMES (10) > REORDER_LOOKAHEAD (6)，杜绝前瞻帧把刚解码的目标帧挤出缓存；
 * - 顺序播放路径绝不调用 flush() / reset()，彻底消除每帧重解整段 GOP 的严重卡顿；
 * - 仅在首帧、回跳、大跨度 Seek 时执行 GOP IDR 关键帧二分回溯；
 * - 所有异步 getFrameAt 通过 Promise 链串行化，且解码回调即时唤醒等待器。
 */
export class ClipDecoder {
  readonly assetId: string
  private readonly file: File
  private readonly demuxed: DemuxedAsset
  private decoder: VideoDecoder | null = null
  private disposed = false

  /** 已解码的小容量帧缓存（按 timestamp 升序），内部持有，返回值始终是 .clone() */
  private ringBuffer: VideoFrame[] = []
  /** 下一包待喂给 VideoDecoder 的 sample 下标 */
  private nextFeedIndex = 0
  /** 解码器在 configure / reset / flush 后必须先吃一包 keyframe */
  private needsKeyFrame = true
  /** 解码队列串行锁 */
  private queue: Promise<void> = Promise.resolve()
  /** 本次解码收集窗口的最小保留 PTS（低于该值的预热帧直接 close 丢弃） */
  private discardBeforePtsUs = -1
  /** 解码 output/error 即时唤醒器 */
  private readonly waiters = new Set<() => void>()

  constructor(file: File, demuxed: DemuxedAsset) {
    this.assetId = demuxed.assetId
    this.file = file
    this.demuxed = demuxed
    this.initDecoder()
  }

  private notifyWaiters(): void {
    for (const wake of this.waiters) {
      wake()
    }
    this.waiters.clear()
  }

  private initDecoder(): void {
    if (this.disposed) return
    this.decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        telemetryTracker.trackFrame(frame)
        telemetryTracker.setLastDecoderError(null)
        if (this.disposed) {
          telemetryTracker.safeCloseFrame(frame)
          this.notifyWaiters()
          return
        }
        // 丢弃回溯预热期间远早于目标时间的帧，立刻归还 GPU 显存
        if (this.discardBeforePtsUs > 0 && frame.timestamp < this.discardBeforePtsUs) {
          telemetryTracker.safeCloseFrame(frame)
          this.notifyWaiters()
          return
        }
        this.insertIntoRing(frame)
        this.notifyWaiters()
      },
      error: (err: DOMException) => {
        const msg = `[${this.assetId}] VideoDecoder 错误: ${err.message || err.name}`
        console.warn(`[ClipDecoder:${this.assetId}] VideoDecoder error:`, err)
        telemetryTracker.setLastDecoderError(msg)
        this.notifyWaiters()
      }
    })
    this.decoder.configure(this.demuxed.videoConfig)
    this.needsKeyFrame = true
    this.nextFeedIndex = 0
    telemetryTracker.incrementDecoders()
  }

  private insertIntoRing(frame: VideoFrame): void {
    this.ringBuffer.push(frame)
    this.ringBuffer.sort((a, b) => a.timestamp - b.timestamp)
    while (this.ringBuffer.length > MAX_RING_FRAMES) {
      const oldest = this.ringBuffer.shift()
      telemetryTracker.safeCloseFrame(oldest)
    }
  }

  private clearRing(): void {
    while (this.ringBuffer.length > 0) {
      telemetryTracker.safeCloseFrame(this.ringBuffer.pop())
    }
  }

  private findTargetSampleIndex(targetPtsUs: number): number {
    const samples = this.demuxed.videoSamples
    let lo = 0
    let hi = samples.length - 1
    let bestIdx = 0
    let bestDiff = Infinity
    // samples 可能因 B 帧不严格按 pts 升序，做全扫描确保精确
    for (let i = lo; i <= hi; i++) {
      const s = samples[i]
      if (s.ptsUs <= targetPtsUs) {
        const diff = targetPtsUs - s.ptsUs
        if (diff < bestDiff) {
          bestDiff = diff
          bestIdx = i
        }
      }
    }
    return bestIdx
  }

  private findNearestSyncIndex(sampleIndex: number): number {
    const syncs = this.demuxed.syncSampleIndices
    let lo = 0
    let hi = syncs.length - 1
    let result = syncs[0] ?? 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (syncs[mid] <= sampleIndex) {
        result = syncs[mid]
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return result
  }

  private pickBestFrameFromRing(targetPtsUs: number): VideoFrame | null {
    if (this.ringBuffer.length === 0) return null
    let best: VideoFrame | null = null
    let bestScore = Infinity
    for (const f of this.ringBuffer) {
      // 优先选 <= targetPtsUs 中最接近的一帧，若无则选最近的一帧
      const delta = targetPtsUs - f.timestamp
      const score = delta >= 0 ? delta : Math.abs(delta) + 1_000_000
      if (score < bestScore) {
        bestScore = score
        best = f
      }
    }
    return best
  }

  private hasFrameNear(targetPtsUs: number, frameDurationUs: number): boolean {
    const tol = Math.max(frameDurationUs * 0.75, 18_000)
    return this.ringBuffer.some((f) => Math.abs(f.timestamp - targetPtsUs) <= tol)
  }

  private cloneTracked(frame: VideoFrame): VideoFrame {
    return telemetryTracker.trackFrame(frame.clone())
  }

  private waitNextOutput(timeoutMs = 80): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      this.waiters.add(done)
    })
  }

  private waitDequeue(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.decoder || this.decoder.state === 'closed') {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 60)
      this.decoder.addEventListener(
        'dequeue',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true }
      )
    })
  }

  private async feedRange(startIdx: number, endIdx: number): Promise<void> {
    if (!this.decoder || this.disposed || this.decoder.state !== 'configured' || endIdx < startIdx) return
    const clampedEnd = Math.min(endIdx, this.demuxed.videoSamples.length - 1)

    for (let batchStart = startIdx; batchStart <= clampedEnd; batchStart += FEED_BATCH_SIZE) {
      if (this.disposed || !this.decoder || this.decoder.state !== 'configured') return
      const batchEnd = Math.min(clampedEnd, batchStart + FEED_BATCH_SIZE - 1)
      const payloads = await readSampleRange(this.file, this.demuxed.videoSamples, batchStart, batchEnd)

      for (let i = 0; i < payloads.length; i++) {
        if (this.disposed || !this.decoder || this.decoder.state !== 'configured') return
        const s = this.demuxed.videoSamples[batchStart + i]
        // configure / reset / flush 后第一包强制标为 key，兼容异常 stss 标记
        const isKey = s.isSync || this.needsKeyFrame
        const chunk = new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: s.ptsUs,
          duration: s.durationUs,
          data: payloads[i]
        })
        try {
          this.decoder.decode(chunk)
          if (isKey) this.needsKeyFrame = false
        } catch (err) {
          const msg = `[${this.assetId}] decode() 异常: ${err instanceof Error ? err.message : String(err)}`
          telemetryTracker.setLastDecoderError(msg)
          console.warn(`[ClipDecoder:${this.assetId}] decode error:`, err)
          return
        }

        if (this.decoder.decodeQueueSize > BACKPRESSURE_LIMIT) {
          await this.waitDequeue()
        }
      }
      this.nextFeedIndex = batchEnd + 1
    }
  }

  private async waitForFrameOrIdle(targetPtsUs: number, frameDurationUs: number, maxWaitMs = 220): Promise<void> {
    const deadline = performance.now() + maxWaitMs
    while (!this.disposed && this.decoder && this.decoder.state === 'configured') {
      if (this.hasFrameNear(targetPtsUs, frameDurationUs)) return
      if (this.ringBuffer.some((f) => f.timestamp >= targetPtsUs)) return
      if (this.decoder.decodeQueueSize === 0) {
        // 队列空了再多等一个微任务周期让最后的 output 回调落入 ring
        await this.waitNextOutput(16)
        return
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) return
      await this.waitNextOutput(Math.min(40, remaining))
    }
  }

  private async flushAtEofIfNeeded(): Promise<void> {
    if (!this.decoder || this.disposed || this.decoder.state !== 'configured') return
    await this.decoder.flush()
    this.needsKeyFrame = true
  }

  private async resolveFrameInternal(targetPtsUs: number): Promise<VideoFrame | null> {
    if (this.disposed || !this.decoder) return null
    const samples = this.demuxed.videoSamples
    if (samples.length === 0) return null

    const startTime = performance.now()
    const targetSampleIdx = this.findTargetSampleIndex(targetPtsUs)
    const targetSample = samples[targetSampleIdx]
    const frameDurationUs = targetSample.durationUs || 33_333
    const tol = Math.max(frameDurationUs * 0.75, 18_000)

    // 1. Ring Buffer 快速命中（零重置、零 flush）
    const cached = this.pickBestFrameFromRing(targetPtsUs)
    if (cached && Math.abs(cached.timestamp - targetSample.ptsUs) <= tol) {
      // 顺手预喂 4 包保持流水线饱满（不 flush、不阻塞当前帧返回）
      if (
        !this.needsKeyFrame &&
        this.decoder.state === 'configured' &&
        this.nextFeedIndex <= targetSampleIdx + 4 &&
        this.nextFeedIndex < samples.length &&
        this.decoder.decodeQueueSize < 8
      ) {
        const prefetchEnd = Math.min(samples.length - 1, this.nextFeedIndex + 3)
        void this.feedRange(this.nextFeedIndex, prefetchEnd)
      }
      return this.cloneTracked(cached)
    }

    // 2. 连续流式前推（绝不 flush、绝不 reset）
    const canStreamForward =
      this.decoder.state === 'configured' &&
      !this.needsKeyFrame &&
      this.nextFeedIndex > 0 &&
      targetSampleIdx >= this.nextFeedIndex - 10 &&
      targetSampleIdx - this.nextFeedIndex <= FORWARD_STREAM_WINDOW

    if (canStreamForward) {
      this.discardBeforePtsUs = Math.max(0, targetSample.ptsUs - frameDurationUs * 2)
      const feedEnd = Math.min(samples.length - 1, targetSampleIdx + REORDER_LOOKAHEAD)
      if (feedEnd >= this.nextFeedIndex) {
        await this.feedRange(this.nextFeedIndex, feedEnd)
      }
      await this.waitForFrameOrIdle(targetSample.ptsUs, frameDurationUs)

      // 深层 B 帧重排兜底：若目标仍未吐出且未到文件尾，再前喂最多 8 包
      if (!this.hasFrameNear(targetSample.ptsUs, frameDurationUs) && this.nextFeedIndex < samples.length) {
        await this.feedRange(this.nextFeedIndex, Math.min(samples.length - 1, this.nextFeedIndex + 7))
        await this.waitForFrameOrIdle(targetSample.ptsUs, frameDurationUs)
      }

      // 仅在真正到达 EOF 时才 flush
      if (!this.hasFrameNear(targetSample.ptsUs, frameDurationUs) && this.nextFeedIndex >= samples.length) {
        await this.flushAtEofIfNeeded()
      }

      const hit = this.pickBestFrameFromRing(targetPtsUs)
      if (hit && Math.abs(hit.timestamp - targetSample.ptsUs) <= frameDurationUs * 2.5) {
        telemetryTracker.recordSeekMs(performance.now() - startTime)
        return this.cloneTracked(hit)
      }
    }

    // 3. GOP IDR 关键帧回溯解码（首帧 / 回跳 / 大跨度拖动 / EOF flush 后）
    this.clearRing()
    if (this.decoder.state === 'closed') {
      this.initDecoder()
    } else {
      this.decoder.reset()
      this.decoder.configure(this.demuxed.videoConfig)
      this.needsKeyFrame = true
    }

    const syncIdx = this.findNearestSyncIndex(targetSampleIdx)
    const feedEnd = Math.min(samples.length - 1, targetSampleIdx + REORDER_LOOKAHEAD)
    this.discardBeforePtsUs = Math.max(0, targetSample.ptsUs - frameDurationUs * 2)

    await this.feedRange(syncIdx, feedEnd)
    await this.waitForFrameOrIdle(targetSample.ptsUs, frameDurationUs, 320)

    if (!this.hasFrameNear(targetSample.ptsUs, frameDurationUs) && this.nextFeedIndex < samples.length) {
      await this.feedRange(this.nextFeedIndex, Math.min(samples.length - 1, this.nextFeedIndex + 5))
      await this.waitForFrameOrIdle(targetSample.ptsUs, frameDurationUs, 220)
    }

    // 仅在 EOF 或解码器已彻底排空仍无目标帧（如单帧/极短视频）时才 flush
    if (
      !this.hasFrameNear(targetSample.ptsUs, frameDurationUs) &&
      (this.nextFeedIndex >= samples.length || this.decoder?.decodeQueueSize === 0)
    ) {
      await this.flushAtEofIfNeeded()
    }

    const best = this.pickBestFrameFromRing(targetPtsUs)
    telemetryTracker.recordSeekMs(performance.now() - startTime)
    return best ? this.cloneTracked(best) : null
  }

  getFrameAt(targetPtsUs: number): Promise<VideoFrame | null> {
    return new Promise((resolve) => {
      this.queue = this.queue
        .then(async () => {
          try {
            const frame = await this.resolveFrameInternal(targetPtsUs)
            resolve(frame)
          } catch (err) {
            console.warn(`[ClipDecoder:${this.assetId}] getFrameAt failed:`, err)
            resolve(null)
          }
        })
        .catch(() => resolve(null))
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.notifyWaiters()
    this.clearRing()
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close()
        }
      } catch {
        // ignore
      }
      this.decoder = null
      telemetryTracker.decrementDecoders()
    }
  }
}
