import type { EngineTelemetry, ExportStorageMode } from '@/types/timeline'

/**
 * 基于 WeakSet 防重复关闭的 VideoFrame 显存记账器 & 管线遥测单例
 * 所有非响应式运行态数据都在这里汇总，UI 通过快照订阅刷新，避免 Vue Proxy 包裹原生句柄。
 */
class TelemetryTracker {
  private readonly liveFrames = new WeakSet<VideoFrame>()
  private readonly listeners = new Set<(snapshot: EngineTelemetry) => void>()

  private state: EngineTelemetry = {
    activeDecoders: 0,
    maxDecoders: 2,
    framesDecoded: 0,
    framesClosed: 0,
    liveFramesInMemory: 0,
    lastSeekMs: 0,
    lastDecoderError: null,
    webCodecsSupported: typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined',
    webglBackend: '未初始化',
    exportStorageMode: 'idle'
  }

  private emit() {
    const snap = this.getSnapshot()
    for (const fn of this.listeners) {
      fn(snap)
    }
  }

  subscribe(listener: (snapshot: EngineTelemetry) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot(): EngineTelemetry {
    return { ...this.state }
  }

  trackFrame(frame: VideoFrame): VideoFrame {
    if (!this.liveFrames.has(frame)) {
      this.liveFrames.add(frame)
      this.state.framesDecoded += 1
      this.state.liveFramesInMemory += 1
      this.emit()
    }
    return frame
  }

  safeCloseFrame(frame: VideoFrame | null | undefined): void {
    if (!frame) return
    if (this.liveFrames.has(frame)) {
      this.liveFrames.delete(frame)
      this.state.framesClosed += 1
      this.state.liveFramesInMemory = Math.max(0, this.state.liveFramesInMemory - 1)
      this.emit()
    }
    try {
      frame.close()
    } catch {
      // 忽略已关闭帧的重复 close 异常
    }
  }

  incrementDecoders(): void {
    this.state.activeDecoders += 1
    this.emit()
  }

  decrementDecoders(): void {
    this.state.activeDecoders = Math.max(0, this.state.activeDecoders - 1)
    this.emit()
  }

  recordSeekMs(ms: number): void {
    this.state.lastSeekMs = Number(ms.toFixed(1))
    this.emit()
  }

  setLastDecoderError(message: string | null): void {
    if (this.state.lastDecoderError === message) return
    this.state.lastDecoderError = message
    this.emit()
  }

  setWebGLBackend(backend: string): void {
    this.state.webglBackend = backend
    this.emit()
  }

  setExportStorageMode(mode: ExportStorageMode): void {
    this.state.exportStorageMode = mode
    this.emit()
  }

  resetFrameCounters(): void {
    this.state.framesDecoded = 0
    this.state.framesClosed = 0
    this.state.liveFramesInMemory = 0
    this.emit()
  }
}

export const telemetryTracker = new TelemetryTracker()
