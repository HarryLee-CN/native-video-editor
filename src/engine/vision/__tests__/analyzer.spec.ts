import { describe, expect, it } from 'vitest'
import { planMockTurn } from '@/agent/mockAgent'
import { createEmptyTimeline } from '@/domain/compiler'
import { executeToolCallsDryRun } from '@/domain/toolExecutor'
import {
  computeColorHistogram,
  computeLaplacianSharpness,
  computeTokenSavingsStats,
  detectHardCuts,
  histogramL1Distance
} from '../Analyzer'
import type { TemplateEditContext } from '@/types/agent'

function solidFrame(r: number, g: number, b: number, w = 16, h = 16): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r
    buf[i + 1] = g
    buf[i + 2] = b
    buf[i + 3] = 255
  }
  return buf
}

function checkerFrame(w = 16, h = 16): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = (x + y) % 2 === 0 ? 255 : 0
      const i = (y * w + x) * 4
      buf[i] = v
      buf[i + 1] = v
      buf[i + 2] = v
      buf[i + 3] = 255
    }
  }
  return buf
}

describe('Analyzer vision & token math', () => {
  it('computes normalized RGB histogram distance accurately', () => {
    const hA = computeColorHistogram(solidFrame(20, 200, 120))
    const hSame = computeColorHistogram(solidFrame(20, 200, 120))
    const hDiff = computeColorHistogram(solidFrame(230, 20, 30))

    expect(histogramL1Distance(hA, hSame)).toBeCloseTo(0, 5)
    expect(histogramL1Distance(hA, hDiff)).toBeGreaterThan(0.8)
  })

  it('detects hard cuts and suppresses sub-minShotMs flicker', () => {
    const green = computeColorHistogram(solidFrame(10, 180, 110))
    const purple = computeColorHistogram(solidFrame(150, 30, 190))
    const amber = computeColorHistogram(solidFrame(230, 140, 20))

    const samples = [
      { timeMs: 0, hist: green },
      { timeMs: 1000, hist: green },
      { timeMs: 2250, hist: purple },
      { timeMs: 2500, hist: amber }, // 距上次切点仅 250ms，应被防抖忽略
      { timeMs: 2750, hist: purple }, // 恢复紫镜
      { timeMs: 3750, hist: amber }, // 真正切入琥珀镜
      { timeMs: 5500, hist: amber }
    ]

    const cuts = detectHardCuts(samples, 0.26, 600)
    expect(cuts).toEqual([2250, 3750])
  })

  it('scores high-contrast edges sharper than flat color', () => {
    const flat = computeLaplacianSharpness(solidFrame(120, 120, 120), 16, 16)
    const sharp = computeLaplacianSharpness(checkerFrame(16, 16), 16, 16)
    expect(sharp).toBeGreaterThan(flat)
  })

  it('calculates >80% Vision Token savings for storyboard contact sheets', () => {
    const stats = computeTokenSavingsStats(6000, [4000, 4000, 4000], 4, 140_000, 6_000_000)
    expect(stats.naiveFrames).toBe(36)
    expect(stats.savedPercent).toBeGreaterThan(80)
    expect(stats.totalPayloadKb).toBeCloseTo(136.7, 0)
  })
})

describe('Scenario 2 template alignment flow', () => {
  it('emits apply_template_edit_plan and compiles cleanly onto TimelineDSL', () => {
    const dsl = createEmptyTimeline()
    dsl.assets = {
      'tpl-1': {
        assetId: 'tpl-1',
        fileName: 'template.mp4',
        durationMs: 6000,
        width: 1280,
        height: 720,
        fps: 30,
        hasAudio: true,
        fileSizeBytes: 1000,
        codec: 'avc1.64001f'
      },
      'cand-1': {
        assetId: 'cand-1',
        fileName: 'ocean.mp4',
        durationMs: 4000,
        width: 1280,
        height: 720,
        fps: 30,
        hasAudio: true,
        fileSizeBytes: 1000,
        codec: 'avc1.64001f'
      },
      'cand-2': {
        assetId: 'cand-2',
        fileName: 'amber.mp4',
        durationMs: 4000,
        width: 1280,
        height: 720,
        fps: 30,
        hasAudio: true,
        fileSizeBytes: 1000,
        codec: 'avc1.64001f'
      }
    }

    const templateContext: TemplateEditContext = {
      template: {
        templateAssetId: 'tpl-1',
        fileName: 'template.mp4',
        durationMs: 6000,
        analyzeMs: 120,
        beatsMs: [50, 2200, 3800],
        contactSheetDataUrl: 'data:image/webp;base64,AA==',
        contactSheetBytes: 20000,
        slots: [
          {
            slotIndex: 0,
            startMs: 0,
            endMs: 2200,
            durationMs: 2200,
            midTimeMs: 1100,
            isBeatAligned: true,
            dominantColorHex: '#0f766e',
            sharpnessScore: 40,
            label: 'Slot 1 · 开场建立'
          },
          {
            slotIndex: 1,
            startMs: 2200,
            endMs: 3800,
            durationMs: 1600,
            midTimeMs: 3000,
            isBeatAligned: true,
            dominantColorHex: '#be185d',
            sharpnessScore: 55,
            label: 'Slot 2 · 节奏推进'
          },
          {
            slotIndex: 2,
            startMs: 3800,
            endMs: 6000,
            durationMs: 2200,
            midTimeMs: 4900,
            isBeatAligned: true,
            dominantColorHex: '#d97706',
            sharpnessScore: 48,
            label: 'Slot 3 · 收尾定格'
          }
        ]
      },
      candidates: [
        {
          assetId: 'cand-1',
          fileName: 'ocean.mp4',
          durationMs: 4000,
          contactSheetDataUrl: 'data:image/webp;base64,BB==',
          contactSheetBytes: 22000,
          frames: [{ timeMs: 600, sharpnessScore: 50, brightness: 0.4, dominantColorHex: '#0e7490' }]
        },
        {
          assetId: 'cand-2',
          fileName: 'amber.mp4',
          durationMs: 4000,
          contactSheetDataUrl: 'data:image/webp;base64,CC==',
          contactSheetBytes: 22000,
          frames: [{ timeMs: 1000, sharpnessScore: 60, brightness: 0.5, dominantColorHex: '#ea580c' }]
        }
      ],
      tokenStats: computeTokenSavingsStats(6000, [4000, 4000], 3, 64000, 4000000)
    }

    const plan = planMockTurn('请参考模版视频，将我的视频剪好', dsl, templateContext)
    expect(plan.toolCalls).toHaveLength(1)
    expect(plan.toolCalls[0].name).toBe('apply_template_edit_plan')

    const exec = executeToolCallsDryRun(dsl, plan.toolCalls)
    expect(exec.valid).toBe(true)
    expect(exec.nextDsl.tracks[0].clips).toHaveLength(3)
    expect(exec.nextDsl.tracks[0].transitions).toHaveLength(2)
    expect(exec.nextDsl.project.totalDurationMs).toBeGreaterThan(5000)
  })
})
