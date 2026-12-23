import type { DemuxedAsset } from '@/engine/demux/Mp4Demuxer'
import { ClipDecoder } from './ClipDecoder'

/**
 * LRU 解码器池：无论时间轴上有多少片段，全局同时存活的 VideoDecoder 实例严格 <= maxSize (2)
 * 单画面播放活跃 1 个；转场重叠区并发活跃 2 个；滑出窗口自动 dispose 释放硬件 Surface。
 */
export class DecoderPool {
  private readonly maxSize: number
  private readonly pool = new Map<string, ClipDecoder>()

  constructor(maxSize = 2) {
    this.maxSize = maxSize
  }

  acquire(assetId: string, file: File, demuxed: DemuxedAsset): ClipDecoder {
    const existing = this.pool.get(assetId)
    if (existing) {
      // 刷新 LRU 顺序
      this.pool.delete(assetId)
      this.pool.set(assetId, existing)
      return existing
    }

    while (this.pool.size >= this.maxSize) {
      const oldestKey = this.pool.keys().next().value
      if (!oldestKey) break
      const oldest = this.pool.get(oldestKey)
      this.pool.delete(oldestKey)
      oldest?.dispose()
    }

    const decoder = new ClipDecoder(file, demuxed)
    this.pool.set(assetId, decoder)
    return decoder
  }

  disposeAll(): void {
    for (const decoder of this.pool.values()) {
      decoder.dispose()
    }
    this.pool.clear()
  }
}
