import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { cloneTimelineDSL, compileTimelineDSL, createEmptyTimeline, getPrimaryVideoTrack } from '@/domain/compiler'
import { validateTimelineDSL } from '@/domain/validator'
import { exportTimelineToMp4 } from '@/engine/export/Mp4Exporter'
import { telemetryTracker } from '@/engine/telemetry'
import { useAssetStore } from './assetStore'
import {
  MIN_CLIP_DURATION_MS,
  type ClipNode,
  type EasingType,
  type EngineTelemetry,
  type ExportState,
  type TimelineDSL,
  type TransitionNode,
  type TransitionType
} from '@/types/timeline'

const MAX_UNDO_HISTORY = 50
let clipSeq = 1
let transSeq = 1
let exportAbortController: AbortController | null = null

export const useTimelineStore = defineStore('timeline', () => {
  const assetStore = useAssetStore()

  const present = ref<TimelineDSL>(createEmptyTimeline())
  const past = ref<TimelineDSL[]>([])
  const future = ref<TimelineDSL[]>([])

  const playheadMs = ref(0)
  const isPlaying = ref(false)
  const selectedClipId = ref<string | null>(null)
  const selectedTransitionId = ref<string | null>(null)
  const inspectorOpen = ref(true)
  const rightPanelTab = ref<'agent' | 'inspector'>('agent')
  const inspectorTab = ref<'dsl' | 'telemetry' | 'logs' | 'storyboard'>('dsl')
  const lastWarnings = ref<string[]>([])
  const toastMessage = ref<{ text: string; kind: 'info' | 'success' | 'error' } | null>(null)

  const telemetry = ref<EngineTelemetry>(telemetryTracker.getSnapshot())
  telemetryTracker.subscribe((snap) => {
    telemetry.value = snap
  })

  const exportState = ref<ExportState>({
    status: 'idle',
    progress: 0,
    currentFrame: 0,
    totalFrames: 0,
    stageLabel: '',
    errorMessage: null,
    outputSizeBytes: 0,
    storageMode: 'idle'
  })

  let toastTimer: ReturnType<typeof setTimeout> | null = null
  function notify(text: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    toastMessage.value = { text, kind }
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastMessage.value = null
    }, 3600)
  }

  const videoTrack = computed(() => present.value.tracks.find((t) => t.type === 'video') ?? null)
  const clips = computed(() => videoTrack.value?.clips ?? [])
  const transitions = computed(() => videoTrack.value?.transitions ?? [])
  const totalDurationMs = computed(() => present.value.project.totalDurationMs)
  const canUndo = computed(() => past.value.length > 0)
  const canRedo = computed(() => future.value.length > 0)

  const selectedClip = computed<ClipNode | null>(() =>
    clips.value.find((c) => c.clipId === selectedClipId.value) ?? null
  )
  const selectedTransition = computed<TransitionNode | null>(() =>
    transitions.value.find((t) => t.transitionId === selectedTransitionId.value) ?? null
  )

  function syncAssetsIntoDsl(dsl: TimelineDSL): void {
    for (const [assetId, meta] of Object.entries(assetStore.assets)) {
      dsl.assets[assetId] = { ...meta }
    }
  }

  function commitMutation(mutator: (draft: TimelineDSL) => void, pushHistory = true): string[] {
    const draft = cloneTimelineDSL(present.value)
    syncAssetsIntoDsl(draft)
    mutator(draft)

    const { dsl: compiled, warnings } = compileTimelineDSL(draft)
    compiled.revision = present.value.revision + 1

    if (pushHistory) {
      past.value.push(cloneTimelineDSL(present.value))
      if (past.value.length > MAX_UNDO_HISTORY) {
        past.value.shift()
      }
      future.value = []
    }

    present.value = compiled
    lastWarnings.value = warnings
    if (playheadMs.value > compiled.project.totalDurationMs) {
      playheadMs.value = compiled.project.totalDurationMs
    }
    return warnings
  }

  function undo(): void {
    const prev = past.value.pop()
    if (!prev) return
    future.value.push(cloneTimelineDSL(present.value))
    present.value = cloneTimelineDSL(prev)
    if (playheadMs.value > prev.project.totalDurationMs) {
      playheadMs.value = prev.project.totalDurationMs
    }
    if (!prev.tracks[0]?.clips.some((c) => c.clipId === selectedClipId.value)) {
      selectedClipId.value = null
    }
    if (!prev.tracks[0]?.transitions.some((t) => t.transitionId === selectedTransitionId.value)) {
      selectedTransitionId.value = null
    }
    notify('已撤销上一步操作', 'info')
  }

  function redo(): void {
    const next = future.value.pop()
    if (!next) return
    past.value.push(cloneTimelineDSL(present.value))
    present.value = cloneTimelineDSL(next)
    if (playheadMs.value > next.project.totalDurationMs) {
      playheadMs.value = next.project.totalDurationMs
    }
    notify('已重做操作', 'info')
  }

  function appendAsset(assetId: string): ClipNode | null {
    const meta = assetStore.assets[assetId]
    if (!meta) return null

    let created: ClipNode | null = null
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const clip: ClipNode = {
        clipId: `clip-${clipSeq++}`,
        assetId,
        sourceInMs: 0,
        sourceOutMs: meta.durationMs,
        timelineStartMs: 0,
        timelineDurationMs: meta.durationMs,
        playbackRate: 1,
        volume: 1,
        transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
      }
      track.clips.push(clip)
      created = clip
    })

    if (created) {
      selectedClipId.value = (created as ClipNode).clipId
      selectedTransitionId.value = null
      notify(`已添加片段：${meta.fileName}`, 'success')
    }
    return created
  }

  /** 一键挂载生成的双测试片段并默认加上 800ms 向左擦除转场 */
  function setupDemoPair(assetIdA: string, assetIdB: string): void {
    const metaA = assetStore.assets[assetIdA]
    const metaB = assetStore.assets[assetIdB]
    if (!metaA || !metaB) return

    const idA = `clip-${clipSeq++}`
    const idB = `clip-${clipSeq++}`
    const trId = `tr-${transSeq++}`

    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      track.clips = [
        {
          clipId: idA,
          assetId: assetIdA,
          sourceInMs: 0,
          sourceOutMs: metaA.durationMs,
          timelineStartMs: 0,
          timelineDurationMs: metaA.durationMs,
          playbackRate: 1,
          volume: 0.9,
          transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
        },
        {
          clipId: idB,
          assetId: assetIdB,
          sourceInMs: 0,
          sourceOutMs: metaB.durationMs,
          timelineStartMs: 0,
          timelineDurationMs: metaB.durationMs,
          playbackRate: 1,
          volume: 0.9,
          transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
        }
      ]
      track.transitions = [
        {
          transitionId: trId,
          fromClipId: idA,
          toClipId: idB,
          type: 'wipe_left',
          durationMs: 800,
          easing: 'easeInOutCubic',
          params: { feather: 0.08 }
        }
      ]
    })

    selectedTransitionId.value = trId
    selectedClipId.value = null
    // 直接把播放头定位到转场正中间，让用户第一眼就看到双纹理 Shader 效果！
    playheadMs.value = Math.max(0, metaA.durationMs - 400)
    notify('已生成两段 H.264 测试 MP4 并加载 Wipe Left 转场', 'success')
  }

  function pushHistorySnapshot(snapshot: TimelineDSL): void {
    past.value.push(cloneTimelineDSL(snapshot))
    if (past.value.length > MAX_UNDO_HISTORY) {
      past.value.shift()
    }
    future.value = []
  }

  function trimClip(
    clipId: string,
    sourceInMs: number,
    sourceOutMs: number,
    options?: { pushHistory?: boolean }
  ): ClipNode | null {
    const pushHistory = options?.pushHistory ?? true
    const warnings = commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const clip = track.clips.find((c) => c.clipId === clipId)
      if (!clip) return
      const asset = draft.assets[clip.assetId]
      const maxMs = asset ? asset.durationMs : sourceOutMs
      const clampedIn = Math.max(0, Math.min(Math.round(sourceInMs), maxMs - MIN_CLIP_DURATION_MS))
      const clampedOut = Math.max(clampedIn + MIN_CLIP_DURATION_MS, Math.min(Math.round(sourceOutMs), maxMs))
      clip.sourceInMs = clampedIn
      clip.sourceOutMs = clampedOut
    }, pushHistory)
    if (pushHistory && warnings.length > 0) {
      notify(warnings[0], 'info')
    }
    return clips.value.find((c) => c.clipId === clipId) ?? null
  }

  function splitClipAtPlayhead(explicitClipId?: string): boolean {
    const currentClips = clips.value
    if (currentClips.length === 0) return false

    const t = playheadMs.value
    let target: ClipNode | undefined

    if (explicitClipId) {
      target = currentClips.find((c) => c.clipId === explicitClipId)
    } else {
      const sel = selectedClip.value
      if (
        sel &&
        t > sel.timelineStartMs + MIN_CLIP_DURATION_MS &&
        t < sel.timelineStartMs + sel.timelineDurationMs - MIN_CLIP_DURATION_MS
      ) {
        target = sel
      } else {
        target = currentClips.find(
          (c) =>
            t > c.timelineStartMs + MIN_CLIP_DURATION_MS &&
            t < c.timelineStartMs + c.timelineDurationMs - MIN_CLIP_DURATION_MS
        )
      }
      if (!target && sel) target = sel
    }

    if (!target) {
      notify('请先将播放头移动到片段内部或选中一个片段', 'info')
      return false
    }

    if (target.sourceOutMs - target.sourceInMs < MIN_CLIP_DURATION_MS * 2) {
      notify(`片段过短（至少需 ${(MIN_CLIP_DURATION_MS * 2) / 1000}s 才可切分）`, 'info')
      return false
    }

    const minSplitSourceMs = target.sourceInMs + MIN_CLIP_DURATION_MS
    const maxSplitSourceMs = target.sourceOutMs - MIN_CLIP_DURATION_MS
    const rawFromPlayhead =
      t > target.timelineStartMs && t < target.timelineStartMs + target.timelineDurationMs
        ? Math.round(target.sourceInMs + (t - target.timelineStartMs) * target.playbackRate)
        : NaN
    const splitAtSourceMs =
      Number.isFinite(rawFromPlayhead) && rawFromPlayhead >= minSplitSourceMs && rawFromPlayhead <= maxSplitSourceMs
        ? rawFromPlayhead
        : Math.round((target.sourceInMs + target.sourceOutMs) / 2)

    const targetId = target.clipId
    const newRightId = `clip-${clipSeq++}`

    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const idx = track.clips.findIndex((c) => c.clipId === targetId)
      if (idx === -1) return
      const left = track.clips[idx]
      const right: ClipNode = {
        ...cloneTimelineDSL(draft).tracks[0].clips[idx],
        clipId: newRightId,
        sourceInMs: splitAtSourceMs,
        sourceOutMs: left.sourceOutMs,
        timelineStartMs: 0,
        timelineDurationMs: 0
      }
      left.sourceOutMs = splitAtSourceMs

      // 原片段的出向转场迁移至右半段，保持接缝转场关系正确
      for (const tr of track.transitions) {
        if (tr.fromClipId === left.clipId) {
          tr.fromClipId = right.clipId
        }
      }
      track.clips.splice(idx + 1, 0, right)
    })

    selectedClipId.value = newRightId
    selectedTransitionId.value = null
    notify(`已在 ${(splitAtSourceMs / 1000).toFixed(2)}s 处切分片段，可拖拽首尾手柄或删除不需要的段落`, 'success')
    return true
  }

  function updateClipProps(
    clipId: string,
    patch: { playbackRate?: number; volume?: number; fit?: 'contain' | 'cover' }
  ): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const clip = track.clips.find((c) => c.clipId === clipId)
      if (!clip) return
      if (patch.playbackRate !== undefined) clip.playbackRate = patch.playbackRate
      if (patch.volume !== undefined) clip.volume = patch.volume
      if (patch.fit !== undefined) clip.transform.fit = patch.fit
    })
  }

  function moveClip(clipId: string, delta: -1 | 1): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const idx = track.clips.findIndex((c) => c.clipId === clipId)
      const target = idx + delta
      if (idx === -1 || target < 0 || target >= track.clips.length) return
      const [item] = track.clips.splice(idx, 1)
      track.clips.splice(target, 0, item)
    })
  }

  function removeClip(clipId: string): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      track.clips = track.clips.filter((c) => c.clipId !== clipId)
      track.transitions = track.transitions.filter((t) => t.fromClipId !== clipId && t.toClipId !== clipId)
    })
    if (selectedClipId.value === clipId) selectedClipId.value = null
    notify('已移除片段', 'info')
  }

  function setTransition(
    fromClipId: string,
    toClipId: string,
    type: TransitionType,
    durationMs = 800,
    easing: EasingType = 'easeInOutCubic'
  ): string {
    let createdOrUpdatedId = ''
    const warnings = commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const existing = track.transitions.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId)
      if (existing) {
        existing.type = type
        existing.durationMs = durationMs
        existing.easing = easing
        createdOrUpdatedId = existing.transitionId
      } else {
        const id = `tr-${transSeq++}`
        track.transitions.push({
          transitionId: id,
          fromClipId,
          toClipId,
          type,
          durationMs,
          easing,
          params: { feather: 0.08 }
        })
        createdOrUpdatedId = id
      }
    })
    selectedTransitionId.value = createdOrUpdatedId
    selectedClipId.value = null
    if (warnings.length > 0) notify(warnings[0], 'info')
    return createdOrUpdatedId
  }

  function updateTransitionById(
    transitionId: string,
    patch: { type?: TransitionType; durationMs?: number; easing?: EasingType; feather?: number }
  ): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      const tr = track.transitions.find((t) => t.transitionId === transitionId)
      if (!tr) return
      if (patch.type !== undefined) tr.type = patch.type
      if (patch.durationMs !== undefined) tr.durationMs = patch.durationMs
      if (patch.easing !== undefined) tr.easing = patch.easing
      if (patch.feather !== undefined) tr.params = { ...(tr.params ?? {}), feather: patch.feather }
    })
  }

  function removeTransition(transitionId: string): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      track.transitions = track.transitions.filter((t) => t.transitionId !== transitionId)
    })
    if (selectedTransitionId.value === transitionId) selectedTransitionId.value = null
    notify('已移除转场', 'info')
  }

  function selectClip(clipId: string | null): void {
    selectedClipId.value = clipId
    if (clipId) selectedTransitionId.value = null
  }

  function selectTransition(transitionId: string | null): void {
    selectedTransitionId.value = transitionId
    if (transitionId) selectedClipId.value = null
  }

  function applyRawDSLJson(jsonString: string): { valid: boolean; errors: string[]; warnings: string[] } {
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonString)
    } catch (err) {
      return {
        valid: false,
        errors: [`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`],
        warnings: []
      }
    }

    const result = validateTimelineDSL(parsed)
    if (!result.valid) {
      return { valid: false, errors: result.errors, warnings: [] }
    }

    past.value.push(cloneTimelineDSL(present.value))
    if (past.value.length > MAX_UNDO_HISTORY) past.value.shift()
    future.value = []

    const next = result.sanitizedDsl
    next.revision = present.value.revision + 1
    present.value = next
    lastWarnings.value = result.warnings
    if (playheadMs.value > next.project.totalDurationMs) {
      playheadMs.value = next.project.totalDurationMs
    }
    notify('已通过校验并应用 TimelineDSL JSON', 'success')
    return { valid: true, errors: [], warnings: result.warnings }
  }

  /**
   * 事务级提交：一轮 AI 对话内包含的多条 Tool Call 合并压入 1 个不可变快照，
   * 支持 Cmd/Ctrl+Z 一键完整回滚整轮 AI 修改。
   */
  function commitAgentTransaction(
    nextDsl: TimelineDSL,
    focusPlayheadMs?: number,
    toastLabel = '已应用 AI 剪辑方案'
  ): number {
    isPlaying.value = false
    past.value.push(cloneTimelineDSL(present.value))
    if (past.value.length > MAX_UNDO_HISTORY) past.value.shift()
    future.value = []

    const committed = cloneTimelineDSL(nextDsl)
    committed.revision = present.value.revision + 1
    present.value = committed

    if (typeof focusPlayheadMs === 'number' && Number.isFinite(focusPlayheadMs)) {
      playheadMs.value = Math.max(0, Math.min(committed.project.totalDurationMs, focusPlayheadMs))
    } else if (playheadMs.value > committed.project.totalDurationMs) {
      playheadMs.value = committed.project.totalDurationMs
    }

    if (!committed.tracks[0]?.clips.some((c) => c.clipId === selectedClipId.value)) {
      selectedClipId.value = null
    }
    if (!committed.tracks[0]?.transitions.some((t) => t.transitionId === selectedTransitionId.value)) {
      selectedTransitionId.value = null
    }

    notify(`${toastLabel} (rev #${committed.revision})`, 'success')
    return committed.revision
  }

  async function startExport(): Promise<void> {
    if (exportState.value.status === 'exporting') return
    if (clips.value.length === 0) {
      notify('请先添加至少一段视频片段到时间轴', 'error')
      return
    }

    isPlaying.value = false
    exportAbortController = new AbortController()
    exportState.value = {
      status: 'exporting',
      progress: 0,
      currentFrame: 0,
      totalFrames: 0,
      stageLabel: '正在初始化端侧编码器...',
      errorMessage: null,
      outputSizeBytes: 0,
      storageMode: 'idle'
    }

    try {
      const result = await exportTimelineToMp4({
        dsl: cloneTimelineDSL(present.value),
        files: assetStore.getAllFiles(),
        demuxedAssets: assetStore.getAllDemuxed(),
        audioBuffers: assetStore.getAllAudioBuffers(),
        signal: exportAbortController.signal,
        onProgress: (info) => {
          exportState.value = {
            ...exportState.value,
            progress: info.progress,
            currentFrame: info.currentFrame,
            totalFrames: info.totalFrames,
            stageLabel: info.stageLabel,
            storageMode: info.storageMode
          }
        }
      })

      exportState.value.status = 'done'
      exportState.value.outputSizeBytes = result.sizeBytes
      exportState.value.storageMode = result.storageMode
      notify(
        `导出成功：${result.fileName} (${(result.sizeBytes / (1024 * 1024)).toFixed(2)} MB)`,
        'success'
      )
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        exportState.value.status = 'cancelled'
        exportState.value.stageLabel = '已取消导出'
        notify('已取消 MP4 导出', 'info')
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        exportState.value.status = 'error'
        exportState.value.errorMessage = msg
        notify(`导出失败：${msg}`, 'error')
      }
    } finally {
      exportAbortController = null
    }
  }

  function cancelExport(): void {
    exportAbortController?.abort()
  }

  function openInspectorTab(tab: 'dsl' | 'telemetry' | 'logs' | 'storyboard'): void {
    inspectorOpen.value = true
    rightPanelTab.value = 'inspector'
    inspectorTab.value = tab
  }

  function toggleMuteTrack(): void {
    commitMutation((draft) => {
      const track = getPrimaryVideoTrack(draft)
      track.muted = !track.muted
    }, false)
  }

  return {
    present,
    past,
    future,
    playheadMs,
    isPlaying,
    selectedClipId,
    selectedTransitionId,
    inspectorOpen,
    rightPanelTab,
    inspectorTab,
    lastWarnings,
    toastMessage,
    telemetry,
    exportState,
    videoTrack,
    clips,
    transitions,
    totalDurationMs,
    canUndo,
    canRedo,
    selectedClip,
    selectedTransition,
    notify,
    undo,
    redo,
    appendAsset,
    setupDemoPair,
    pushHistorySnapshot,
    trimClip,
    splitClipAtPlayhead,
    updateClipProps,
    moveClip,
    removeClip,
    setTransition,
    updateTransitionById,
    removeTransition,
    selectClip,
    selectTransition,
    applyRawDSLJson,
    commitAgentTransaction,
    startExport,
    cancelExport,
    openInspectorTab,
    toggleMuteTrack
  }
})
