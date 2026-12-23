<script setup lang="ts">
import { ArrowLeft, ArrowRight, Scissors, Sparkles, Trash2 } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { cloneTimelineDSL, formatTimecodeMs } from '@/domain/compiler'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'
import {
  MAX_TRANSITION_RATIO,
  MIN_CLIP_DURATION_MS,
  TRANSITION_OPTIONS,
  type ClipNode,
  type EasingType,
  type TimelineDSL,
  type TransitionType
} from '@/types/timeline'

const assetStore = useAssetStore()
const timelineStore = useTimelineStore()

const PX_PER_SEC = 132
const timelineCanvasRef = ref<HTMLElement | null>(null)
const isScrubbing = ref(false)

interface TrimDragState {
  clipId: string
  edge: 'left' | 'right'
  startX: number
  initialInMs: number
  initialOutMs: number
  assetDurationMs: number
  playbackRate: number
  beforeSnapshot: TimelineDSL
  changed: boolean
}

const trimDrag = ref<TrimDragState | null>(null)

const clips = computed(() => timelineStore.clips)
const transitions = computed(() => timelineStore.transitions)
const totalDurationMs = computed(() => Math.max(timelineStore.totalDurationMs, 6000))
const trackWidthPx = computed(() => Math.ceil((totalDurationMs.value / 1000) * PX_PER_SEC) + 80)

const ticks = computed(() => {
  const maxSec = Math.ceil(totalDurationMs.value / 1000)
  const list: Array<{ sec: number; leftPx: number; major: boolean }> = []
  for (let s = 0; s <= maxSec; s += 1) {
    list.push({ sec: s, leftPx: s * PX_PER_SEC, major: true })
    if (s < maxSec) {
      list.push({ sec: s + 0.5, leftPx: (s + 0.5) * PX_PER_SEC, major: false })
    }
  }
  return list
})

const selectedClipAsset = computed(() => {
  const c = timelineStore.selectedClip
  return c ? assetStore.assets[c.assetId] ?? null : null
})

const canSplit = computed(() => {
  const t = timelineStore.playheadMs
  const hasUnderPlayhead = clips.value.some(
    (c) =>
      c.sourceOutMs - c.sourceInMs >= MIN_CLIP_DURATION_MS * 2 &&
      t > c.timelineStartMs + MIN_CLIP_DURATION_MS &&
      t < c.timelineStartMs + c.timelineDurationMs - MIN_CLIP_DURATION_MS
  )
  if (hasUnderPlayhead) return true
  const sel = timelineStore.selectedClip
  return Boolean(sel && sel.sourceOutMs - sel.sourceInMs >= MIN_CLIP_DURATION_MS * 2)
})

const selectedTransitionMaxMs = computed(() => {
  const tr = timelineStore.selectedTransition
  if (!tr) return 1500
  const from = clips.value.find((c) => c.clipId === tr.fromClipId)
  const to = clips.value.find((c) => c.clipId === tr.toClipId)
  if (!from || !to) return 1500
  return Math.max(200, Math.floor(Math.min(from.timelineDurationMs, to.timelineDurationMs) * MAX_TRANSITION_RATIO))
})

function msToPx(ms: number): number {
  return (ms / 1000) * PX_PER_SEC
}

function getTransitionBetween(fromClipId: string, toClipId: string) {
  return transitions.value.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId) ?? null
}

function getTransitionShortLabel(type: TransitionType): string {
  return TRANSITION_OPTIONS.find((o) => o.type === type)?.shortLabel ?? type
}

function getClipName(assetId: string): string {
  return assetStore.assets[assetId]?.fileName ?? assetId
}

function getRetentionStyle(clip: ClipNode): Record<string, string> {
  const total = assetStore.assets[clip.assetId]?.durationMs || Math.max(1, clip.sourceOutMs)
  const leftPct = Math.max(0, Math.min(100, (clip.sourceInMs / total) * 100))
  const widthPct = Math.max(2, Math.min(100 - leftPct, ((clip.sourceOutMs - clip.sourceInMs) / total) * 100))
  return {
    left: `${leftPct}%`,
    width: `${widthPct}%`
  }
}

function getTrimHudText(clip: ClipNode): string {
  const state = trimDrag.value
  if (!state || state.clipId !== clip.clipId) return ''
  const keepSec = ((clip.sourceOutMs - clip.sourceInMs) / 1000).toFixed(2)
  if (state.edge === 'left') {
    return `入点 ${(clip.sourceInMs / 1000).toFixed(2)}s · 保留 ${keepSec}s`
  }
  return `出点 ${(clip.sourceOutMs / 1000).toFixed(2)}s · 保留 ${keepSec}s`
}

function isAltClipColor(assetId: string): boolean {
  const num = Number(assetId.replace(/\D+/g, ''))
  return Number.isFinite(num) ? num % 2 === 0 : false
}

function scrubToClientX(clientX: number): void {
  const el = timelineCanvasRef.value
  if (!el || timelineStore.totalDurationMs <= 0) return
  const rect = el.getBoundingClientRect()
  const x = Math.max(0, clientX - rect.left)
  const ms = Math.max(0, Math.min(timelineStore.totalDurationMs, (x / PX_PER_SEC) * 1000))
  timelineStore.isPlaying = false
  timelineStore.playheadMs = ms
}

function onRulerPointerDown(e: PointerEvent): void {
  isScrubbing.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  scrubToClientX(e.clientX)
}

function onRulerPointerMove(e: PointerEvent): void {
  if (!isScrubbing.value) return
  scrubToClientX(e.clientX)
}

function onRulerPointerUp(): void {
  isScrubbing.value = false
}

function onTrimHandleDown(e: PointerEvent, clip: ClipNode, edge: 'left' | 'right'): void {
  timelineStore.isPlaying = false
  timelineStore.selectClip(clip.clipId)
  const assetDur = assetStore.assets[clip.assetId]?.durationMs ?? clip.sourceOutMs
  trimDrag.value = {
    clipId: clip.clipId,
    edge,
    startX: e.clientX,
    initialInMs: clip.sourceInMs,
    initialOutMs: clip.sourceOutMs,
    assetDurationMs: assetDur,
    playbackRate: clip.playbackRate || 1,
    beforeSnapshot: cloneTimelineDSL(timelineStore.present),
    changed: false
  }
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
}

function onTrimHandleMove(e: PointerEvent): void {
  const drag = trimDrag.value
  if (!drag) return
  const deltaPx = e.clientX - drag.startX
  const deltaSourceMs = Math.round((deltaPx / PX_PER_SEC) * 1000 * drag.playbackRate)

  let nextIn = drag.initialInMs
  let nextOut = drag.initialOutMs

  if (drag.edge === 'left') {
    nextIn = Math.max(0, Math.min(drag.initialOutMs - MIN_CLIP_DURATION_MS, drag.initialInMs + deltaSourceMs))
  } else {
    nextOut = Math.max(
      drag.initialInMs + MIN_CLIP_DURATION_MS,
      Math.min(drag.assetDurationMs, drag.initialOutMs + deltaSourceMs)
    )
  }

  if (nextIn !== drag.initialInMs || nextOut !== drag.initialOutMs) {
    drag.changed = true
  }

  const updated = timelineStore.trimClip(drag.clipId, nextIn, nextOut, { pushHistory: false })
  if (updated) {
    // 实时将播放头对齐到正在拖拽的入点/出点帧，让 WebGL2 画布同步预览裁剪边界
    timelineStore.playheadMs =
      drag.edge === 'left'
        ? updated.timelineStartMs
        : Math.max(updated.timelineStartMs, updated.timelineStartMs + updated.timelineDurationMs - 1)
  }
}

function onTrimHandleUp(): void {
  const drag = trimDrag.value
  if (!drag) return
  if (drag.changed) {
    timelineStore.pushHistorySnapshot(drag.beforeSnapshot)
  }
  trimDrag.value = null
}

function onClickBoundary(fromClipId: string, toClipId: string): void {
  const existing = getTransitionBetween(fromClipId, toClipId)
  if (existing) {
    timelineStore.selectTransition(existing.transitionId)
    const fromClip = clips.value.find((c) => c.clipId === fromClipId)
    const toClip = clips.value.find((c) => c.clipId === toClipId)
    if (fromClip && toClip) {
      timelineStore.isPlaying = false
      timelineStore.playheadMs = toClip.timelineStartMs + existing.durationMs / 2
    }
  } else {
    timelineStore.setTransition(fromClipId, toClipId, 'crossfade', 800)
    const toClip = clips.value.find((c) => c.clipId === toClipId)
    if (toClip) {
      timelineStore.isPlaying = false
      timelineStore.playheadMs = toClip.timelineStartMs + 400
    }
  }
}

function onClipInChange(e: Event): void {
  const clip = timelineStore.selectedClip
  if (!clip) return
  const val = Number((e.target as HTMLInputElement).value)
  timelineStore.trimClip(clip.clipId, val, clip.sourceOutMs)
}

function onClipOutChange(e: Event): void {
  const clip = timelineStore.selectedClip
  if (!clip) return
  const val = Number((e.target as HTMLInputElement).value)
  timelineStore.trimClip(clip.clipId, clip.sourceInMs, val)
}

function onRateChange(e: Event): void {
  const clip = timelineStore.selectedClip
  if (!clip) return
  timelineStore.updateClipProps(clip.clipId, { playbackRate: Number((e.target as HTMLSelectElement).value) })
}

function onFitChange(e: Event): void {
  const clip = timelineStore.selectedClip
  if (!clip) return
  timelineStore.updateClipProps(clip.clipId, { fit: (e.target as HTMLSelectElement).value as 'contain' | 'cover' })
}

function onTransitionTypeChange(e: Event): void {
  const tr = timelineStore.selectedTransition
  if (!tr) return
  timelineStore.updateTransitionById(tr.transitionId, {
    type: (e.target as HTMLSelectElement).value as TransitionType
  })
}

function onTransitionDurationChange(e: Event): void {
  const tr = timelineStore.selectedTransition
  if (!tr) return
  timelineStore.updateTransitionById(tr.transitionId, {
    durationMs: Number((e.target as HTMLInputElement).value)
  })
}

function onTransitionEasingChange(e: Event): void {
  const tr = timelineStore.selectedTransition
  if (!tr) return
  timelineStore.updateTransitionById(tr.transitionId, {
    easing: (e.target as HTMLSelectElement).value as EasingType
  })
}

function previewSelectedTransition(): void {
  const tr = timelineStore.selectedTransition
  if (!tr) return
  const toClip = clips.value.find((c) => c.clipId === tr.toClipId)
  if (!toClip) return
  timelineStore.playheadMs = Math.max(0, toClip.timelineStartMs - 500)
  timelineStore.isPlaying = true
}

function onTimelineKeyDown(e: KeyboardEvent): void {
  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (e.code === 'KeyS') {
    e.preventDefault()
    timelineStore.splitClipAtPlayhead()
  } else if ((e.code === 'Delete' || e.code === 'Backspace') && timelineStore.selectedClipId) {
    e.preventDefault()
    timelineStore.removeClip(timelineStore.selectedClipId)
  }
}

onMounted(() => {
  window.addEventListener('keydown', onTimelineKeyDown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onTimelineKeyDown)
})
</script>

<template>
  <section class="timeline-panel">
    <div class="panel-header">
      <div style="display: flex; align-items: center; gap: 8px">
        <span>磁吸多轨时间轴 (V1)</span>
        <span class="badge mono">{{ clips.length }} 片段 · {{ transitions.length }} 转场</span>
        <button
          class="btn btn-sm"
          title="在播放头位置切分片段 (S)"
          :disabled="!canSplit"
          @click="timelineStore.splitClipAtPlayhead()"
        >
          <Scissors :size="12" />
          <span>切分 (S)</span>
        </button>
      </div>
      <span class="mono" style="font-size: 11px; color: var(--text-muted)">
        总时长 {{ formatTimecodeMs(timelineStore.totalDurationMs) }}（已自动扣除转场重叠）
      </span>
    </div>

    <!-- 上下文属性条：选中片段或转场时显示 -->
    <div class="inspector-strip">
      <template v-if="timelineStore.selectedClip && selectedClipAsset">
        <span class="badge badge-accent">{{ getClipName(timelineStore.selectedClip.assetId) }}</span>
        <label class="strip-field">
          <span>入点</span>
          <input
            type="range"
            class="strip-range"
            :min="0"
            :max="Math.max(0, selectedClipAsset.durationMs - 200)"
            :step="50"
            :value="timelineStore.selectedClip.sourceInMs"
            @input="onClipInChange"
          />
          <span class="mono">{{ timelineStore.selectedClip.sourceInMs }}ms</span>
        </label>
        <label class="strip-field">
          <span>出点</span>
          <input
            type="range"
            class="strip-range"
            :min="200"
            :max="selectedClipAsset.durationMs"
            :step="50"
            :value="timelineStore.selectedClip.sourceOutMs"
            @input="onClipOutChange"
          />
          <span class="mono">{{ timelineStore.selectedClip.sourceOutMs }}ms</span>
        </label>
        <span class="badge mono">
          保留 {{ ((timelineStore.selectedClip.sourceOutMs - timelineStore.selectedClip.sourceInMs) / 1000).toFixed(2) }}s /
          {{ (selectedClipAsset.durationMs / 1000).toFixed(2) }}s
        </span>
        <label class="strip-field">
          <span>倍速</span>
          <select class="strip-select" :value="timelineStore.selectedClip.playbackRate" @change="onRateChange">
            <option :value="0.5">0.5x</option>
            <option :value="0.75">0.75x</option>
            <option :value="1">1.0x</option>
            <option :value="1.25">1.25x</option>
            <option :value="1.5">1.5x</option>
            <option :value="2">2.0x</option>
          </select>
        </label>
        <label class="strip-field">
          <span>画面适配</span>
          <select class="strip-select" :value="timelineStore.selectedClip.transform.fit" @change="onFitChange">
            <option value="cover">Cover 铺满</option>
            <option value="contain">Contain 完整</option>
          </select>
        </label>
        <button
          class="btn btn-sm"
          title="切分当前片段 (S)"
          :disabled="timelineStore.selectedClip.sourceOutMs - timelineStore.selectedClip.sourceInMs < 400"
          @click="timelineStore.splitClipAtPlayhead(timelineStore.selectedClip.clipId)"
        >
          <Scissors :size="12" />
          <span>切分</span>
        </button>
        <button class="btn btn-sm" title="前移" @click="timelineStore.moveClip(timelineStore.selectedClip.clipId, -1)">
          <ArrowLeft :size="12" />
        </button>
        <button class="btn btn-sm" title="后移" @click="timelineStore.moveClip(timelineStore.selectedClip.clipId, 1)">
          <ArrowRight :size="12" />
        </button>
        <button class="btn btn-sm btn-danger" title="移除片段 (Delete)" @click="timelineStore.removeClip(timelineStore.selectedClip.clipId)">
          <Trash2 :size="12" />
          <span>移除</span>
        </button>
      </template>

      <template v-else-if="timelineStore.selectedTransition">
        <span class="badge badge-amber">
          <Sparkles :size="11" />
          <span>转场属性</span>
        </span>
        <label class="strip-field">
          <span>Shader 特效</span>
          <select class="strip-select" :value="timelineStore.selectedTransition.type" @change="onTransitionTypeChange">
            <option v-for="opt in TRANSITION_OPTIONS" :key="opt.type" :value="opt.type">
              {{ opt.label }} ({{ opt.shortLabel }})
            </option>
          </select>
        </label>
        <label class="strip-field">
          <span>时长</span>
          <input
            type="range"
            class="strip-range"
            :min="200"
            :max="selectedTransitionMaxMs"
            :step="50"
            :value="timelineStore.selectedTransition.durationMs"
            @input="onTransitionDurationChange"
          />
          <span class="mono">{{ timelineStore.selectedTransition.durationMs }}ms</span>
        </label>
        <label class="strip-field">
          <span>缓动</span>
          <select class="strip-select" :value="timelineStore.selectedTransition.easing" @change="onTransitionEasingChange">
            <option value="easeInOutCubic">EaseInOutCubic</option>
            <option value="linear">Linear</option>
          </select>
        </label>
        <button class="btn btn-sm btn-active" @click="previewSelectedTransition">预览转场</button>
        <button
          class="btn btn-sm btn-danger"
          @click="timelineStore.removeTransition(timelineStore.selectedTransition.transitionId)"
        >
          <Trash2 :size="12" />
          <span>移除转场</span>
        </button>
      </template>

      <template v-else>
        <span style="font-size: 11.5px; color: var(--text-muted)">
          拖拽任意片段左右边缘手柄即可直接裁剪保留段落；按 S 切分、Delete 移除不需要的段落。
        </span>
      </template>
    </div>

    <!-- 轨道滚动区 -->
    <div class="timeline-scroll">
      <div
        ref="timelineCanvasRef"
        class="timeline-canvas"
        :style="{ width: `${trackWidthPx}px` }"
      >
        <!-- 时间刻度标尺（支持点击和拖拽 Scrubbing） -->
        <div
          class="ruler"
          @pointerdown="onRulerPointerDown"
          @pointermove="onRulerPointerMove"
          @pointerup="onRulerPointerUp"
          @pointercancel="onRulerPointerUp"
        >
          <div
            v-for="tick in ticks"
            :key="tick.sec"
            class="ruler-tick"
            :class="{ major: tick.major }"
            :style="{ left: `${tick.leftPx}px` }"
          >
            <span v-if="tick.major" class="ruler-label mono">{{ tick.sec }}s</span>
          </div>
        </div>

        <!-- 主视频轨 -->
        <div class="track-row" @click.self="timelineStore.selectClip(null)">
          <span class="track-tag">V1</span>

          <!-- 片段块（内置左右拖拽裁剪手柄与保留区间进度条） -->
          <div
            v-for="clip in clips"
            :key="clip.clipId"
            class="clip-block"
            :class="{
              alt: isAltClipColor(clip.assetId),
              selected: timelineStore.selectedClipId === clip.clipId,
              trimming: trimDrag?.clipId === clip.clipId
            }"
            :style="{
              left: `${msToPx(clip.timelineStartMs)}px`,
              width: `${Math.max(44, msToPx(clip.timelineDurationMs))}px`
            }"
            @click.stop="timelineStore.selectClip(clip.clipId)"
          >
            <div
              class="trim-handle left"
              title="拖拽调整入点（保留起点）"
              @pointerdown.stop="onTrimHandleDown($event, clip, 'left')"
              @pointermove.stop="onTrimHandleMove"
              @pointerup.stop="onTrimHandleUp"
              @pointercancel.stop="onTrimHandleUp"
            />
            <div
              class="trim-handle right"
              title="拖拽调整出点（保留终点）"
              @pointerdown.stop="onTrimHandleDown($event, clip, 'right')"
              @pointermove.stop="onTrimHandleMove"
              @pointerup.stop="onTrimHandleUp"
              @pointercancel.stop="onTrimHandleUp"
            />

            <div v-if="trimDrag?.clipId === clip.clipId" class="trim-hud mono">
              {{ getTrimHudText(clip) }}
            </div>

            <div class="clip-title">{{ getClipName(clip.assetId) }}</div>
            <div class="clip-sub mono">
              {{ (clip.timelineDurationMs / 1000).toFixed(2) }}s
              <span v-if="clip.playbackRate !== 1"> · {{ clip.playbackRate }}x</span>
              <span> · [{{ (clip.sourceInMs / 1000).toFixed(1) }}–{{ (clip.sourceOutMs / 1000).toFixed(1) }}s]</span>
            </div>

            <!-- 源素材保留区间可视化进度条 -->
            <div class="clip-retention-track" title="相对原片的保留段落范围">
              <div class="clip-retention-fill" :style="getRetentionStyle(clip)" />
            </div>
          </div>

          <!-- 转场重叠带与交互胶囊 -->
          <template v-for="(clip, idx) in clips" :key="`boundary-${clip.clipId}`">
            <template v-if="idx < clips.length - 1">
              <div
                v-if="getTransitionBetween(clip.clipId, clips[idx + 1].clipId)"
                class="transition-overlap"
                :style="{
                  left: `${msToPx(clips[idx + 1].timelineStartMs)}px`,
                  width: `${msToPx(getTransitionBetween(clip.clipId, clips[idx + 1].clipId)!.durationMs)}px`
                }"
              />

              <button
                class="transition-capsule"
                :class="{
                  active: Boolean(getTransitionBetween(clip.clipId, clips[idx + 1].clipId)),
                  selected:
                    timelineStore.selectedTransitionId ===
                    getTransitionBetween(clip.clipId, clips[idx + 1].clipId)?.transitionId
                }"
                :style="{
                  left: `${msToPx(
                    clips[idx + 1].timelineStartMs +
                      (getTransitionBetween(clip.clipId, clips[idx + 1].clipId)?.durationMs ?? 0) / 2
                  )}px`
                }"
                @click.stop="onClickBoundary(clip.clipId, clips[idx + 1].clipId)"
              >
                <Sparkles :size="10" />
                <span v-if="getTransitionBetween(clip.clipId, clips[idx + 1].clipId)">
                  {{ getTransitionShortLabel(getTransitionBetween(clip.clipId, clips[idx + 1].clipId)!.type) }}
                  {{ (getTransitionBetween(clip.clipId, clips[idx + 1].clipId)!.durationMs / 1000).toFixed(1) }}s
                </span>
                <span v-else>+ 转场</span>
              </button>
            </template>
          </template>
        </div>

        <!-- 红色全局播放头 -->
        <div
          class="playhead-line"
          :style="{ left: `${msToPx(timelineStore.playheadMs)}px` }"
        />
      </div>
    </div>
  </section>
</template>
