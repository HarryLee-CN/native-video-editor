<script setup lang="ts">
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  SkipBack,
  Volume2,
  VolumeX
} from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatTimecodeMs, resolveTimelineAt } from '@/domain/compiler'
import { AudioPreviewController } from '@/engine/audio/AudioMixer'
import { DecoderPool } from '@/engine/codecs/DecoderPool'
import { telemetryTracker } from '@/engine/telemetry'
import { TransitionCompositor } from '@/engine/webgl/TransitionCompositor'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'
import { TRANSITION_OPTIONS } from '@/types/timeline'

const assetStore = useAssetStore()
const timelineStore = useTimelineStore()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const renderError = ref<string | null>(null)

let compositor: TransitionCompositor | null = null
let decoderPool: DecoderPool | null = null
let audioController: AudioPreviewController | null = null
let rafId: number | null = null
let playFallbackOriginPerf = 0
let playFallbackOriginMs = 0
let isRenderingFrame = false
let pendingTimeMs: number | null = null

const activeState = computed(() =>
  resolveTimelineAt(timelineStore.present, timelineStore.playheadMs)
)

const activeTransitionLabel = computed(() => {
  if (activeState.value?.mode !== 'transition') return null
  const tr = activeState.value.transition
  const opt = TRANSITION_OPTIONS.find((o) => o.type === tr.type)
  return `${opt?.label ?? tr.type} · ${Math.round(activeState.value.rawProgress * 100)}%`
})

const isMuted = computed(() => Boolean(timelineStore.videoTrack?.muted))
const fps = computed(() => timelineStore.present.project.fps || 30)

async function renderAtTime(timeMs: number): Promise<void> {
  if (!compositor || !decoderPool) return
  if (isRenderingFrame) {
    pendingTimeMs = timeMs
    return
  }
  isRenderingFrame = true
  try {
    const state = resolveTimelineAt(timelineStore.present, timeMs)
    if (!state) {
      compositor.renderBlank()
      return
    }

    if (state.mode === 'single') {
      const file = assetStore.getFile(state.clip.assetId)
      const demuxed = assetStore.getDemuxed(state.clip.assetId)
      if (!file || !demuxed) {
        compositor.renderBlank()
        return
      }
      const decoder = decoderPool.acquire(state.clip.assetId, file, demuxed)
      const frame = await decoder.getFrameAt(Math.round(state.sourceTimeMs * 1000))
      try {
        if (frame) {
          compositor.renderSingle(frame, state.clip.transform.fit)
        }
      } finally {
        telemetryTracker.safeCloseFrame(frame)
      }
      return
    }

    // 转场重叠区间：并发双解码器 + 双纹理 WebGL2 Shader 合成
    const fileA = assetStore.getFile(state.fromClip.assetId)
    const demuxedA = assetStore.getDemuxed(state.fromClip.assetId)
    const fileB = assetStore.getFile(state.toClip.assetId)
    const demuxedB = assetStore.getDemuxed(state.toClip.assetId)

    let frameA: VideoFrame | null = null
    let frameB: VideoFrame | null = null
    try {
      const [resA, resB] = await Promise.all([
        fileA && demuxedA
          ? decoderPool
              .acquire(state.fromClip.assetId, fileA, demuxedA)
              .getFrameAt(Math.round(state.fromSourceTimeMs * 1000))
          : Promise.resolve(null),
        fileB && demuxedB
          ? decoderPool
              .acquire(state.toClip.assetId, fileB, demuxedB)
              .getFrameAt(Math.round(state.toSourceTimeMs * 1000))
          : Promise.resolve(null)
      ])
      frameA = resA
      frameB = resB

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
      }
    } finally {
      telemetryTracker.safeCloseFrame(frameA)
      telemetryTracker.safeCloseFrame(frameB)
    }
  } catch (err) {
    console.warn('[PlayerViewport] render error:', err)
  } finally {
    isRenderingFrame = false
    if (pendingTimeMs !== null) {
      const next = pendingTimeMs
      pendingTimeMs = null
      void renderAtTime(next)
    }
  }
}

function stopLoop(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  audioController?.stop()
}

function startLoop(): void {
  stopLoop()
  if (timelineStore.totalDurationMs <= 0) {
    timelineStore.isPlaying = false
    return
  }
  if (timelineStore.playheadMs >= timelineStore.totalDurationMs - 10) {
    timelineStore.playheadMs = 0
  }

  playFallbackOriginPerf = performance.now()
  playFallbackOriginMs = timelineStore.playheadMs
  audioController?.start(timelineStore.present, timelineStore.playheadMs, assetStore.getAllAudioBuffers())

  const tick = () => {
    if (!timelineStore.isPlaying) return
    const audioClock = audioController?.getCurrentTimelineMs() ?? null
    const nextMs =
      audioClock !== null
        ? audioClock
        : playFallbackOriginMs + (performance.now() - playFallbackOriginPerf)

    if (nextMs >= timelineStore.totalDurationMs) {
      timelineStore.playheadMs = timelineStore.totalDurationMs
      timelineStore.isPlaying = false
      stopLoop()
      void renderAtTime(timelineStore.totalDurationMs)
      return
    }

    timelineStore.playheadMs = nextMs
    void renderAtTime(nextMs)
    rafId = requestAnimationFrame(tick)
  }

  rafId = requestAnimationFrame(tick)
}

function togglePlay(): void {
  if (timelineStore.totalDurationMs <= 0) return
  timelineStore.isPlaying = !timelineStore.isPlaying
}

function jumpStart(): void {
  timelineStore.isPlaying = false
  timelineStore.playheadMs = 0
}

function stepFrame(delta: -1 | 1): void {
  timelineStore.isPlaying = false
  const stepMs = 1000 / fps.value
  const next = Math.max(0, Math.min(timelineStore.totalDurationMs, timelineStore.playheadMs + delta * stepMs))
  timelineStore.playheadMs = next
}

watch(
  () => timelineStore.isPlaying,
  (playing) => {
    if (playing) startLoop()
    else stopLoop()
  }
)

watch(
  () => [timelineStore.playheadMs, timelineStore.present.revision],
  () => {
    if (!timelineStore.isPlaying) {
      void renderAtTime(timelineStore.playheadMs)
    }
  }
)

watch(
  () => timelineStore.videoTrack?.muted,
  () => {
    if (timelineStore.isPlaying) {
      audioController?.start(timelineStore.present, timelineStore.playheadMs, assetStore.getAllAudioBuffers())
    }
  }
)

function onKeyDown(e: KeyboardEvent): void {
  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if (e.code === 'Space') {
    e.preventDefault()
    togglePlay()
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault()
    stepFrame(-1)
  } else if (e.code === 'ArrowRight') {
    e.preventDefault()
    stepFrame(1)
  }
}

onMounted(() => {
  if (canvasRef.value) {
    try {
      compositor = new TransitionCompositor(canvasRef.value, true)
      decoderPool = new DecoderPool(2)
      audioController = new AudioPreviewController()
      compositor.renderBlank()
      void renderAtTime(timelineStore.playheadMs)
    } catch (err) {
      renderError.value = err instanceof Error ? err.message : String(err)
    }
  }
  window.addEventListener('keydown', onKeyDown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown)
  stopLoop()
  decoderPool?.disposeAll()
  compositor?.dispose()
  audioController?.dispose()
})
</script>

<template>
  <section class="player-pane">
    <div class="panel-header">
      <span>WebGL2 实时合成预览</span>
      <span class="badge badge-accent mono">{{ timelineStore.present.project.width }}×{{ timelineStore.present.project.height }} @ {{ fps }}fps</span>
    </div>

    <div class="canvas-stage">
      <div class="canvas-frame">
        <canvas ref="canvasRef" width="1280" height="720" />

        <div v-if="activeTransitionLabel" class="transition-hud mono">
          <span>✦ 转场渲染中</span>
          <span>{{ activeTransitionLabel }}</span>
        </div>

        <div v-if="renderError" class="canvas-empty-overlay">
          <span style="color: var(--red)">{{ renderError }}</span>
        </div>
        <div
          v-else-if="timelineStore.telemetry.lastDecoderError"
          class="transition-hud"
          style="top: auto; bottom: 10px; border-color: rgba(248, 113, 113, 0.5); color: #fecaca"
        >
          <span>{{ timelineStore.telemetry.lastDecoderError }}</span>
        </div>
        <div v-else-if="timelineStore.clips.length === 0" class="canvas-empty-overlay">
          <div style="font-size: 14px; font-weight: 600; color: var(--text-secondary)">
            时间轴暂无画面
          </div>
          <div style="font-size: 12px">导入本地 MP4 或点击左侧「一键生成两段测试素材」</div>
        </div>
      </div>
    </div>

    <div class="transport-bar">
      <div class="transport-controls">
        <button class="btn btn-icon" title="回到开头" :disabled="timelineStore.totalDurationMs === 0" @click="jumpStart">
          <SkipBack :size="14" />
        </button>
        <button class="btn btn-icon" title="上一帧 (←)" :disabled="timelineStore.totalDurationMs === 0" @click="stepFrame(-1)">
          <ChevronLeft :size="15" />
        </button>
        <button
          class="btn btn-primary"
          style="min-width: 84px"
          :disabled="timelineStore.totalDurationMs === 0"
          @click="togglePlay"
        >
          <Pause v-if="timelineStore.isPlaying" :size="14" />
          <Play v-else :size="14" />
          <span>{{ timelineStore.isPlaying ? '暂停' : '播放' }}</span>
        </button>
        <button class="btn btn-icon" title="下一帧 (→)" :disabled="timelineStore.totalDurationMs === 0" @click="stepFrame(1)">
          <ChevronRight :size="15" />
        </button>
        <button class="btn btn-icon" :title="isMuted ? '取消静音' : '静音'" @click="timelineStore.toggleMuteTrack()">
          <VolumeX v-if="isMuted" :size="14" style="color: var(--red)" />
          <Volume2 v-else :size="14" />
        </button>
      </div>

      <div class="timecode-readout mono">
        {{ formatTimecodeMs(timelineStore.playheadMs) }}
        <span> / {{ formatTimecodeMs(timelineStore.totalDurationMs) }}</span>
      </div>

      <div class="transport-hint mono">
        Space 播停 · ←/→ 逐帧
      </div>
    </div>
  </section>
</template>
