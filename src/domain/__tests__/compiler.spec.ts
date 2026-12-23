import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import {
  cloneTimelineDSL,
  compileMagneticTrack,
  compileTimelineDSL,
  createEmptyTimeline,
  resolveTimelineAt
} from '../compiler'
import { validateTimelineDSL } from '../validator'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'
import type { ClipNode, TimelineDSL, TransitionNode } from '@/types/timeline'

function makeClip(clipId: string, assetId: string, inMs: number, outMs: number, rate = 1): ClipNode {
  return {
    clipId,
    assetId,
    sourceInMs: inMs,
    sourceOutMs: outMs,
    timelineStartMs: 9999, // 故意给脏值，验证编译器会重算
    timelineDurationMs: 0,
    playbackRate: rate,
    volume: 1,
    transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
  }
}

function makeTransition(
  transitionId: string,
  fromClipId: string,
  toClipId: string,
  durationMs: number,
  type: TransitionNode['type'] = 'crossfade'
): TransitionNode {
  return {
    transitionId,
    fromClipId,
    toClipId,
    type,
    durationMs,
    easing: 'easeInOutCubic',
    params: { feather: 0.08 }
  }
}

function makeTwoClipDSL(): TimelineDSL {
  const dsl = createEmptyTimeline()
  dsl.assets = {
    'asset-a': {
      assetId: 'asset-a',
      fileName: 'a.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1000,
      codec: 'avc1.640028'
    },
    'asset-b': {
      assetId: 'asset-b',
      fileName: 'b.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1000,
      codec: 'avc1.640028'
    }
  }
  dsl.tracks[0].clips = [makeClip('c1', 'asset-a', 0, 4000), makeClip('c2', 'asset-b', 0, 4000)]
  dsl.tracks[0].transitions = [makeTransition('t1', 'c1', 'c2', 800, 'wipe_left')]
  return compileTimelineDSL(dsl).dsl
}

describe('compileMagneticTrack', () => {
  it('computes exact overlap duration for two clips with a transition', () => {
    const res = compileMagneticTrack(
      [makeClip('c1', 'a', 0, 4000), makeClip('c2', 'b', 0, 4000)],
      [makeTransition('t1', 'c1', 'c2', 800)]
    )
    expect(res.clips[0].timelineStartMs).toBe(0)
    expect(res.clips[0].timelineDurationMs).toBe(4000)
    expect(res.clips[1].timelineStartMs).toBe(3200)
    expect(res.clips[1].timelineDurationMs).toBe(4000)
    expect(res.totalDurationMs).toBe(7200)
    expect(res.warnings).toHaveLength(0)
  })

  it('clamps transition duration to 45% of shortest adjacent clip to prevent overlapping transitions', () => {
    const res = compileMagneticTrack(
      [
        makeClip('c1', 'a', 0, 3000),
        makeClip('c2', 'b', 0, 1000),
        makeClip('c3', 'c', 0, 3000)
      ],
      [
        makeTransition('t1', 'c1', 'c2', 900),
        makeTransition('t2', 'c2', 'c3', 900)
      ]
    )
    expect(res.transitions[0].durationMs).toBe(450)
    expect(res.transitions[1].durationMs).toBe(450)
    expect(res.clips[1].timelineStartMs).toBe(2550)
    expect(res.clips[2].timelineStartMs).toBe(3100)
    expect(res.totalDurationMs).toBe(6100)
    expect(res.warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('drops non-adjacent orphan transitions', () => {
    const res = compileMagneticTrack(
      [
        makeClip('c1', 'a', 0, 2000),
        makeClip('c2', 'b', 0, 2000),
        makeClip('c3', 'c', 0, 2000)
      ],
      [makeTransition('t-bad', 'c1', 'c3', 500)]
    )
    expect(res.transitions).toHaveLength(0)
    expect(res.totalDurationMs).toBe(6000)
  })
})

describe('resolveTimelineAt', () => {
  it('returns single clip before and after transition, and transition state inside overlap', () => {
    const dsl = makeTwoClipDSL()

    const before = resolveTimelineAt(dsl, 1500)
    expect(before?.mode).toBe('single')
    if (before?.mode === 'single') {
      expect(before.clip.clipId).toBe('c1')
      expect(before.sourceTimeMs).toBe(1500)
    }

    const mid = resolveTimelineAt(dsl, 3600)
    expect(mid?.mode).toBe('transition')
    if (mid?.mode === 'transition') {
      expect(mid.fromClip.clipId).toBe('c1')
      expect(mid.toClip.clipId).toBe('c2')
      expect(mid.fromSourceTimeMs).toBe(3600)
      expect(mid.toSourceTimeMs).toBe(400)
      expect(mid.rawProgress).toBeCloseTo(0.5, 4)
      expect(mid.easedProgress).toBeCloseTo(0.5, 4)
    }

    const after = resolveTimelineAt(dsl, 5000)
    expect(after?.mode).toBe('single')
    if (after?.mode === 'single') {
      expect(after.clip.clipId).toBe('c2')
      expect(after.sourceTimeMs).toBe(1800)
    }

    const end = resolveTimelineAt(dsl, 7200)
    expect(end?.mode).toBe('single')
    if (end?.mode === 'single') {
      expect(end.clip.clipId).toBe('c2')
      expect(end.sourceTimeMs).toBe(4000)
    }
  })
})

describe('validateTimelineDSL', () => {
  it('rejects missing assets and inverted trim ranges', () => {
    const dsl = makeTwoClipDSL()
    dsl.tracks[0].clips[0].assetId = 'missing-asset'
    dsl.tracks[0].clips[1].sourceInMs = 3500
    dsl.tracks[0].clips[1].sourceOutMs = 2000

    const res = validateTimelineDSL(dsl)
    expect(res.valid).toBe(false)
    expect(res.errors.some((e) => e.includes('missing-asset'))).toBe(true)
    expect(res.errors.some((e) => e.includes('sourceOutMs'))).toBe(true)
  })

  it('accepts valid DSL and recomputes dirty timelineStartMs', () => {
    const dsl = makeTwoClipDSL()
    dsl.tracks[0].clips[1].timelineStartMs = 99999
    const res = validateTimelineDSL(dsl)
    expect(res.valid).toBe(true)
    expect(res.sanitizedDsl.tracks[0].clips[1].timelineStartMs).toBe(3200)
  })
})

describe('Vue reactive Proxy & Pinia timelineStore regression', () => {
  it('clones and compiles a TimelineDSL wrapped in Vue ref() Proxy without DataCloneError', () => {
    const reactiveDsl = ref<TimelineDSL>(makeTwoClipDSL())
    const cloned = cloneTimelineDSL(reactiveDsl.value)
    expect(cloned.tracks[0].clips).toHaveLength(2)
    expect(cloned).not.toBe(reactiveDsl.value)

    const compiled = compileTimelineDSL(reactiveDsl.value)
    expect(compiled.dsl.project.totalDurationMs).toBe(7200)
  })

  it('appends assets, adds transition, trims, undoes, and redoes cleanly via timelineStore', () => {
    setActivePinia(createPinia())
    const assetStore = useAssetStore()
    const timelineStore = useTimelineStore()

    assetStore.assets['a1'] = {
      assetId: 'a1',
      fileName: 'clip-1.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1024,
      codec: 'avc1.640028'
    }
    assetStore.assets['a2'] = {
      assetId: 'a2',
      fileName: 'clip-2.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1024,
      codec: 'avc1.640028'
    }

    const c1 = timelineStore.appendAsset('a1')
    const c2 = timelineStore.appendAsset('a2')
    expect(c1).not.toBeNull()
    expect(c2).not.toBeNull()
    expect(timelineStore.clips).toHaveLength(2)
    expect(timelineStore.totalDurationMs).toBe(8000)

    const trId = timelineStore.setTransition(c1!.clipId, c2!.clipId, 'wipe_left', 800)
    expect(trId).toBeTruthy()
    expect(timelineStore.transitions).toHaveLength(1)
    expect(timelineStore.totalDurationMs).toBe(7200)

    timelineStore.trimClip(c1!.clipId, 0, 3000)
    expect(timelineStore.totalDurationMs).toBe(6200)

    timelineStore.undo()
    expect(timelineStore.totalDurationMs).toBe(7200)

    timelineStore.redo()
    expect(timelineStore.totalDurationMs).toBe(6200)
  })

  it('splits clip at playhead, migrates outgoing transition, and collapses drag-trim into one undo step', () => {
    setActivePinia(createPinia())
    const assetStore = useAssetStore()
    const timelineStore = useTimelineStore()

    assetStore.assets['a1'] = {
      assetId: 'a1',
      fileName: 'clip-1.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1024,
      codec: 'avc1.640028'
    }
    assetStore.assets['a2'] = {
      assetId: 'a2',
      fileName: 'clip-2.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1024,
      codec: 'avc1.640028'
    }

    timelineStore.setupDemoPair('a1', 'a2')
    const [origFirst, origSecond] = timelineStore.clips
    expect(timelineStore.transitions[0].fromClipId).toBe(origFirst.clipId)

    // 在 1500ms 处切分第一段
    timelineStore.playheadMs = 1500
    const ok = timelineStore.splitClipAtPlayhead()
    expect(ok).toBe(true)
    expect(timelineStore.clips).toHaveLength(3)
    expect(timelineStore.clips[0].sourceInMs).toBe(0)
    expect(timelineStore.clips[0].sourceOutMs).toBe(1500)
    expect(timelineStore.clips[1].sourceInMs).toBe(1500)
    expect(timelineStore.clips[1].sourceOutMs).toBe(4000)
    // 原第一段后的转场必须迁移到右半段
    expect(timelineStore.transitions).toHaveLength(1)
    expect(timelineStore.transitions[0].fromClipId).toBe(timelineStore.clips[1].clipId)
    expect(timelineStore.transitions[0].toClipId).toBe(origSecond.clipId)

    // 模拟一次连续拖拽裁剪（多帧无历史 + 松手只压 1 次快照）
    const beforeDrag = cloneTimelineDSL(timelineStore.present)
    timelineStore.trimClip(timelineStore.clips[0].clipId, 200, 1500, { pushHistory: false })
    timelineStore.trimClip(timelineStore.clips[0].clipId, 500, 1500, { pushHistory: false })
    timelineStore.pushHistorySnapshot(beforeDrag)
    expect(timelineStore.clips[0].sourceInMs).toBe(500)

    // 一次撤销应直接回到拖拽前（sourceInMs === 0）
    timelineStore.undo()
    expect(timelineStore.clips[0].sourceInMs).toBe(0)
    expect(timelineStore.clips).toHaveLength(3)

    // 再一次撤销应合回切分前（2 段）
    timelineStore.undo()
    expect(timelineStore.clips).toHaveLength(2)
  })
})
