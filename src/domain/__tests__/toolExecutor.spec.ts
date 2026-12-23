import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { planMockTurn } from '@/agent/mockAgent'
import { parseSSEBuffer } from '@/agent/sseClient'
import { compileTimelineDSL, createEmptyTimeline } from '@/domain/compiler'
import { executeToolCallsDryRun } from '@/domain/toolExecutor'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'
import type { TimelineDSL } from '@/types/timeline'

function makeFixtureDSL(): TimelineDSL {
  const dsl = createEmptyTimeline()
  dsl.assets = {
    'asset-1': {
      assetId: 'asset-1',
      fileName: 'a.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1000,
      codec: 'avc1.64001f'
    },
    'asset-2': {
      assetId: 'asset-2',
      fileName: 'b.mp4',
      durationMs: 4000,
      width: 1280,
      height: 720,
      fps: 30,
      hasAudio: true,
      fileSizeBytes: 1000,
      codec: 'avc1.64001f'
    }
  }
  return dsl
}

function makeMergedDSL(): TimelineDSL {
  const base = makeFixtureDSL()
  const res = executeToolCallsDryRun(base, [
    {
      id: 'tc-1',
      name: 'merge_assets_with_transition',
      args: {
        items: [{ assetId: 'asset-1' }, { assetId: 'asset-2' }],
        transition: { type: 'crossfade', durationMs: 800 }
      }
    }
  ])
  return res.nextDsl
}

describe('executeToolCallsDryRun', () => {
  it('merges two assets with transition and computes exact overlap duration', () => {
    const base = makeFixtureDSL()
    const res = executeToolCallsDryRun(base, [
      {
        id: 'tc-1',
        name: 'merge_assets_with_transition',
        args: {
          items: [{ assetId: 'asset-1' }, { assetId: 'asset-2' }],
          transition: { type: 'wipe_left', durationMs: 800 }
        }
      }
    ])
    expect(res.valid).toBe(true)
    expect(res.nextDsl.tracks[0].clips).toHaveLength(2)
    expect(res.nextDsl.tracks[0].transitions).toHaveLength(1)
    expect(res.nextDsl.project.totalDurationMs).toBe(7200)
    // 原 DSL 未被污染
    expect(base.tracks[0].clips).toHaveLength(0)
  })

  it('executes compound trim + set_transition batch in one transaction and clamps overflow', () => {
    const dsl = makeMergedDSL()
    const [c1, c2] = dsl.tracks[0].clips
    const res = executeToolCallsDryRun(dsl, [
      { id: 't1', name: 'trim_clip', args: { clipId: c1.clipId, sourceInMs: 0, sourceOutMs: 1200 } },
      { id: 't2', name: 'set_transition', args: { fromClipId: c1.clipId, toClipId: c2.clipId, type: 'zoom_in', durationMs: 900 } }
    ])
    expect(res.valid).toBe(true)
    // 短边 1200ms * 0.45 = 540ms 自动钳制
    expect(res.nextDsl.tracks[0].transitions[0].durationMs).toBe(540)
    expect(res.warnings.length).toBeGreaterThan(0)
    expect(res.perCallResults[1].status).toBe('clamped')
    expect(res.nextDsl.project.totalDurationMs).toBe(4660)
  })

  it('splits and deletes clips cleanly', () => {
    const dsl = makeMergedDSL()
    const c1 = dsl.tracks[0].clips[0]
    const splitRes = executeToolCallsDryRun(dsl, [
      { id: 's1', name: 'split_or_delete_clip', args: { action: 'split', clipId: c1.clipId, splitAtSourceMs: 2000 } }
    ])
    expect(splitRes.valid).toBe(true)
    expect(splitRes.nextDsl.tracks[0].clips).toHaveLength(3)

    const delRes = executeToolCallsDryRun(splitRes.nextDsl, [
      { id: 'd1', name: 'split_or_delete_clip', args: { action: 'delete', clipId: c1.clipId } }
    ])
    expect(delRes.valid).toBe(true)
    expect(delRes.nextDsl.tracks[0].clips).toHaveLength(2)
  })

  it('rejects hard errors without mutating base DSL', () => {
    const dsl = makeMergedDSL()
    const res = executeToolCallsDryRun(dsl, [
      { id: 'bad', name: 'merge_assets_with_transition', args: { items: [{ assetId: 'ghost-asset' }] } }
    ])
    expect(res.valid).toBe(false)
    expect(res.errors[0]).toContain('ghost-asset')
    expect(res.nextDsl.tracks[0].clips).toHaveLength(2)
  })
})

describe('parseSSEBuffer', () => {
  it('handles half-packet chunks and preserves incomplete remainder', () => {
    const chunk1 = 'event: thinking_delta\ndata: {"traceId":"t1","delta":"正在'
    const first = parseSSEBuffer(chunk1)
    expect(first.frames).toHaveLength(0)
    expect(first.remainder).toContain('thinking_delta')

    const chunk2 = `${first.remainder}分析"}\n\nevent: assistant_delta\ndata: {"traceId":"t1","delta":"完成"}\n\n`
    const second = parseSSEBuffer(chunk2)
    expect(second.frames).toHaveLength(2)
    expect(second.frames[0]).toEqual({ event: 'thinking_delta', data: { traceId: 't1', delta: '正在分析' } })
    expect(second.frames[1]).toEqual({ event: 'assistant_delta', data: { traceId: 't1', delta: '完成' } })
    expect(second.remainder).toBe('')
  })
})

describe('planMockTurn', () => {
  it('plans compound trim + transition for Scenario 1 Chinese instruction', () => {
    const dsl = makeMergedDSL()
    const plan = planMockTurn('第一段只留前 3 秒，中间换成向左擦除 0.8 秒', dsl)
    expect(plan.toolCalls).toHaveLength(2)
    expect(plan.toolCalls[0].name).toBe('trim_clip')
    expect(plan.toolCalls[1].name).toBe('set_transition')
    if (plan.toolCalls[1].name === 'set_transition') {
      expect(plan.toolCalls[1].args.type).toBe('wipe_left')
      expect(plan.toolCalls[1].args.durationMs).toBe(800)
    }
  })
})

describe('timelineStore atomic Agent transaction undo', () => {
  it('rolls back a 2-tool batch in a single undo()', () => {
    setActivePinia(createPinia())
    const assetStore = useAssetStore()
    const timelineStore = useTimelineStore()

    assetStore.assets['asset-1'] = makeFixtureDSL().assets['asset-1']
    assetStore.assets['asset-2'] = makeFixtureDSL().assets['asset-2']
    timelineStore.setupDemoPair('asset-1', 'asset-2')
    const beforeDur = timelineStore.totalDurationMs
    expect(beforeDur).toBe(7200)

    const [c1, c2] = timelineStore.clips
    const batch = executeToolCallsDryRun(compileTimelineDSL(timelineStore.present).dsl, [
      { id: 't1', name: 'trim_clip', args: { clipId: c1.clipId, sourceInMs: 0, sourceOutMs: 3000 } },
      { id: 't2', name: 'set_transition', args: { fromClipId: c1.clipId, toClipId: c2.clipId, type: 'zoom_in', durationMs: 800 } }
    ])
    expect(batch.valid).toBe(true)

    timelineStore.commitAgentTransaction(batch.nextDsl, batch.focusPlayheadMs, '测试原子事务')
    expect(timelineStore.totalDurationMs).toBe(6200)
    expect(timelineStore.transitions[0].type).toBe('zoom_in')

    // 一次撤销同时回滚 trim 和转场修改
    timelineStore.undo()
    expect(timelineStore.totalDurationMs).toBe(7200)
    expect(timelineStore.transitions[0].type).toBe('wipe_left')
  })
})
