import { cloneTimelineDSL, compileTimelineDSL, getPrimaryVideoTrack } from '@/domain/compiler'
import { validateTimelineDSL } from '@/domain/validator'
import type { AgentToolCall, DryRunBatchResult, ToolCallExecResult } from '@/types/agent'
import {
  MIN_CLIP_DURATION_MS,
  TRANSITION_OPTIONS,
  VALID_TRANSITION_TYPES,
  type ClipNode,
  type TimelineDSL,
  type TransitionType
} from '@/types/timeline'

let execClipSeq = 100
let execTransSeq = 100

function nextClipId(prefix = 'clip-ai'): string {
  return `${prefix}-${execClipSeq++}`
}

function nextTransId(prefix = 'tr-ai'): string {
  return `${prefix}-${execTransSeq++}`
}

function transitionLabel(type: TransitionType): string {
  return TRANSITION_OPTIONS.find((t) => t.type === type)?.label ?? type
}

/**
 * 端侧 Dry-Run 两级校验沙盒与 Tool Call 批处理执行器
 *
 * 严格约束：
 * 1. 全程基于 cloneTimelineDSL(baseDsl) 草稿执行，绝不污染活跃渲染 Store；
 * 2. 每执行完一条原语立即重跑 compileTimelineDSL()，保证同一轮内链式调用看到最新坐标；
 * 3. 硬错误（不存在的 assetId / clipId / 非法转场 / 非相邻片段）直接拦截并标记 valid=false；
 * 4. 软越界（转场时长超短边 45%）交由磁吸编译器自动钳制并输出 warning。
 */
export function executeToolCallsDryRun(baseDsl: TimelineDSL, calls: AgentToolCall[]): DryRunBatchResult {
  let draft = cloneTimelineDSL(baseDsl)
  const perCallResults: ToolCallExecResult[] = []
  const allWarnings: string[] = []
  const allErrors: string[] = []
  let focusPlayheadMs: number | undefined

  for (const call of calls) {
    const callWarnings: string[] = []
    let summary = ''

    try {
      switch (call.name) {
        case 'merge_assets_with_transition': {
          const { items, transition, replaceTrack = true } = call.args
          if (!Array.isArray(items) || items.length === 0) {
            throw new Error('items 不能为空数组')
          }
          if (transition && !VALID_TRANSITION_TYPES.includes(transition.type)) {
            throw new Error(`未注册的转场类型: ${String(transition.type)}`)
          }

          const newClips: ClipNode[] = []
          for (const item of items) {
            const asset = draft.assets[item.assetId]
            if (!asset) {
              throw new Error(`素材 assetId "${item.assetId}" 不存在`)
            }
            const inMs = Math.max(0, Math.round(item.sourceInMs ?? 0))
            const outMs = Math.min(asset.durationMs, Math.round(item.sourceOutMs ?? asset.durationMs))
            if (outMs <= inMs) {
              throw new Error(`素材 ${item.assetId} 的裁剪区间非法 (${inMs}ms..${outMs}ms)`)
            }
            const rate = item.playbackRate ?? 1
            if ((outMs - inMs) / rate < MIN_CLIP_DURATION_MS) {
              throw new Error(`素材 ${item.assetId} 裁剪后时长不足 ${MIN_CLIP_DURATION_MS}ms`)
            }
            newClips.push({
              clipId: nextClipId('clip-ai'),
              assetId: item.assetId,
              sourceInMs: inMs,
              sourceOutMs: outMs,
              timelineStartMs: 0,
              timelineDurationMs: 0,
              playbackRate: rate,
              volume: 0.9,
              transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
            })
          }

          const track = getPrimaryVideoTrack(draft)
          if (replaceTrack) {
            track.clips = newClips
            track.transitions = []
          } else {
            track.clips.push(...newClips)
          }

          if (transition && newClips.length >= 2) {
            for (let i = 0; i < newClips.length - 1; i++) {
              track.transitions.push({
                transitionId: nextTransId('tr-ai'),
                fromClipId: newClips[i].clipId,
                toClipId: newClips[i + 1].clipId,
                type: transition.type,
                durationMs: Math.round(transition.durationMs),
                easing: transition.easing ?? 'easeInOutCubic',
                params: { feather: 0.08 }
              })
            }
          }

          const compiled = compileTimelineDSL(draft)
          draft = compiled.dsl
          callWarnings.push(...compiled.warnings)

          const compiledTrack = getPrimaryVideoTrack(draft)
          if (compiledTrack.transitions.length > 0 && compiledTrack.clips.length >= 2) {
            const firstTr = compiledTrack.transitions[0]
            const toClip = compiledTrack.clips.find((c) => c.clipId === firstTr.toClipId)
            if (toClip) {
              focusPlayheadMs = toClip.timelineStartMs + firstTr.durationMs / 2
            }
          } else {
            focusPlayheadMs = 0
          }

          summary = transition
            ? `合并 ${newClips.length} 段素材并添加 ${transitionLabel(transition.type)} 转场 (${transition.durationMs}ms)`
            : `合并 ${newClips.length} 段素材（无转场）`
          break
        }

        case 'trim_clip': {
          const { clipId, sourceInMs, sourceOutMs } = call.args
          const track = getPrimaryVideoTrack(draft)
          const clip = track.clips.find((c) => c.clipId === clipId)
          if (!clip) {
            throw new Error(`找不到片段 clipId "${clipId}"`)
          }
          const asset = draft.assets[clip.assetId]
          if (!asset) {
            throw new Error(`片段 ${clipId} 关联的素材 ${clip.assetId} 不存在`)
          }

          const inMs = Math.round(sourceInMs)
          let outMs = Math.round(sourceOutMs)
          if (inMs < 0) {
            throw new Error(`sourceInMs (${inMs}ms) 不能小于 0`)
          }
          if (outMs > asset.durationMs) {
            callWarnings.push(`sourceOutMs (${outMs}ms) 超出原片时长，已钳制至 ${asset.durationMs}ms`)
            outMs = asset.durationMs
          }
          if (outMs <= inMs) {
            throw new Error(`裁剪区间非法：sourceOutMs (${outMs}ms) <= sourceInMs (${inMs}ms)`)
          }
          if ((outMs - inMs) / clip.playbackRate < MIN_CLIP_DURATION_MS) {
            throw new Error(`裁剪后播放时长不足 ${MIN_CLIP_DURATION_MS}ms`)
          }

          clip.sourceInMs = inMs
          clip.sourceOutMs = outMs

          const compiled = compileTimelineDSL(draft)
          draft = compiled.dsl
          callWarnings.push(...compiled.warnings)

          const updated = getPrimaryVideoTrack(draft).clips.find((c) => c.clipId === clipId)
          if (updated) {
            focusPlayheadMs = updated.timelineStartMs
          }
          summary = `裁剪 ${clipId} 至 [${(inMs / 1000).toFixed(2)}s – ${(outMs / 1000).toFixed(2)}s]`
          break
        }

        case 'split_or_delete_clip': {
          const { action, clipId, splitAtSourceMs } = call.args
          const track = getPrimaryVideoTrack(draft)
          const idx = track.clips.findIndex((c) => c.clipId === clipId)
          if (idx === -1) {
            throw new Error(`找不到片段 clipId "${clipId}"`)
          }

          if (action === 'delete') {
            track.clips.splice(idx, 1)
            track.transitions = track.transitions.filter((t) => t.fromClipId !== clipId && t.toClipId !== clipId)
            const compiled = compileTimelineDSL(draft)
            draft = compiled.dsl
            callWarnings.push(...compiled.warnings)
            focusPlayheadMs = 0
            summary = `已删除片段 ${clipId}`
          } else {
            const target = track.clips[idx]
            const cutMs = Math.round(splitAtSourceMs ?? (target.sourceInMs + target.sourceOutMs) / 2)
            if (cutMs <= target.sourceInMs + MIN_CLIP_DURATION_MS || cutMs >= target.sourceOutMs - MIN_CLIP_DURATION_MS) {
              throw new Error(
                `切点 ${cutMs}ms 超出可切区间 (${target.sourceInMs + MIN_CLIP_DURATION_MS}ms – ${target.sourceOutMs - MIN_CLIP_DURATION_MS}ms)`
              )
            }
            const rightClip: ClipNode = {
              ...cloneTimelineDSL(draft).tracks[0].clips[idx],
              clipId: nextClipId('clip-ai'),
              sourceInMs: cutMs,
              sourceOutMs: target.sourceOutMs,
              timelineStartMs: 0,
              timelineDurationMs: 0
            }
            target.sourceOutMs = cutMs

            // 把原片段的出向转场迁移至右半段
            for (const tr of track.transitions) {
              if (tr.fromClipId === target.clipId) {
                tr.fromClipId = rightClip.clipId
              }
            }
            track.clips.splice(idx + 1, 0, rightClip)

            const compiled = compileTimelineDSL(draft)
            draft = compiled.dsl
            callWarnings.push(...compiled.warnings)

            const updatedRight = getPrimaryVideoTrack(draft).clips.find((c) => c.clipId === rightClip.clipId)
            if (updatedRight) {
              focusPlayheadMs = updatedRight.timelineStartMs
            }
            summary = `在 ${(cutMs / 1000).toFixed(2)}s 处将 ${clipId} 切分为两段`
          }
          break
        }

        case 'set_transition': {
          const { fromClipId, toClipId, type, durationMs = 800, easing = 'easeInOutCubic' } = call.args
          const track = getPrimaryVideoTrack(draft)
          const fromIdx = track.clips.findIndex((c) => c.clipId === fromClipId)
          const toIdx = track.clips.findIndex((c) => c.clipId === toClipId)
          if (fromIdx === -1 || toIdx === -1) {
            throw new Error(`转场引用了不存在的片段 (${fromClipId} -> ${toClipId})`)
          }
          if (toIdx !== fromIdx + 1) {
            throw new Error(`转场只能挂载在紧邻片段之间 (${fromClipId} 与 ${toClipId} 不相邻)`)
          }

          if (type === null) {
            track.transitions = track.transitions.filter(
              (t) => !(t.fromClipId === fromClipId && t.toClipId === toClipId)
            )
            const compiled = compileTimelineDSL(draft)
            draft = compiled.dsl
            callWarnings.push(...compiled.warnings)
            summary = `已移除 ${fromClipId} → ${toClipId} 的转场`
          } else {
            if (!VALID_TRANSITION_TYPES.includes(type)) {
              throw new Error(`未注册的转场类型: ${String(type)}`)
            }
            const existing = track.transitions.find(
              (t) => t.fromClipId === fromClipId && t.toClipId === toClipId
            )
            const reqDur = Math.round(durationMs)
            let trId: string
            if (existing) {
              existing.type = type
              existing.durationMs = reqDur
              existing.easing = easing
              trId = existing.transitionId
            } else {
              trId = nextTransId('tr-ai')
              track.transitions.push({
                transitionId: trId,
                fromClipId,
                toClipId,
                type,
                durationMs: reqDur,
                easing,
                params: { feather: 0.08 }
              })
            }

            const compiled = compileTimelineDSL(draft)
            draft = compiled.dsl
            callWarnings.push(...compiled.warnings)

            const compiledTrack = getPrimaryVideoTrack(draft)
            const finalTr = compiledTrack.transitions.find((t) => t.transitionId === trId)
            const toClip = compiledTrack.clips.find((c) => c.clipId === toClipId)
            if (finalTr && toClip) {
              focusPlayheadMs = toClip.timelineStartMs + finalTr.durationMs / 2
            }
            summary = `设置 ${fromClipId} → ${toClipId} 转场为 ${transitionLabel(type)} (${finalTr?.durationMs ?? reqDur}ms)`
          }
          break
        }

        case 'apply_template_edit_plan': {
          const { slots, rationale } = call.args
          if (!Array.isArray(slots) || slots.length === 0) {
            throw new Error('slots 不能为空')
          }
          const ordered = [...slots].sort((a, b) => a.slotIndex - b.slotIndex)
          const newClips: ClipNode[] = []
          const newTrans = []

          for (const slot of ordered) {
            const asset = draft.assets[slot.assetId]
            if (!asset) {
              throw new Error(`模版槽位 #${slot.slotIndex} 引用了不存在的素材 ${slot.assetId}`)
            }
            const inMs = Math.max(0, Math.round(slot.sourceInMs))
            const outMs = Math.min(asset.durationMs, Math.round(slot.sourceOutMs))
            if (outMs <= inMs) {
              throw new Error(`模版槽位 #${slot.slotIndex} 裁剪区间非法`)
            }
            newClips.push({
              clipId: nextClipId('clip-tpl'),
              assetId: slot.assetId,
              sourceInMs: inMs,
              sourceOutMs: outMs,
              timelineStartMs: 0,
              timelineDurationMs: 0,
              playbackRate: slot.playbackRate ?? 1,
              volume: 0.9,
              transform: { fit: 'cover', scale: 1, offsetX: 0, offsetY: 0 }
            })
          }

          for (let i = 0; i < ordered.length - 1; i++) {
            const trOut = ordered[i].transitionOut
            if (trOut) {
              if (!VALID_TRANSITION_TYPES.includes(trOut.type)) {
                throw new Error(`未注册的转场类型: ${String(trOut.type)}`)
              }
              newTrans.push({
                transitionId: nextTransId('tr-tpl'),
                fromClipId: newClips[i].clipId,
                toClipId: newClips[i + 1].clipId,
                type: trOut.type,
                durationMs: Math.round(trOut.durationMs),
                easing: trOut.easing ?? 'easeInOutCubic',
                params: { feather: 0.08 }
              })
            }
          }

          const track = getPrimaryVideoTrack(draft)
          track.clips = newClips
          track.transitions = newTrans
          const compiled = compileTimelineDSL(draft)
          draft = compiled.dsl
          callWarnings.push(...compiled.warnings)
          focusPlayheadMs = 0
          summary = rationale ? `已应用模版剪辑方案（${newClips.length} 镜）：${rationale}` : `已应用模版剪辑方案（${newClips.length} 镜）`
          break
        }
      }

      allWarnings.push(...callWarnings)
      perCallResults.push({
        callId: call.id,
        name: call.name,
        args: call.args as unknown as Record<string, unknown>,
        status: callWarnings.length > 0 ? 'clamped' : 'ok',
        summary,
        warnings: callWarnings
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      allErrors.push(`[${call.name}] ${message}`)
      perCallResults.push({
        callId: call.id,
        name: call.name,
        args: call.args as unknown as Record<string, unknown>,
        status: 'error',
        summary: `校验阻断：${message}`,
        warnings: [],
        error: message
      })
    }
  }

  if (allErrors.length > 0) {
    return {
      valid: false,
      nextDsl: baseDsl,
      perCallResults,
      warnings: allWarnings,
      errors: allErrors
    }
  }

  const finalCheck = validateTimelineDSL(draft)
  if (!finalCheck.valid) {
    return {
      valid: false,
      nextDsl: baseDsl,
      perCallResults,
      warnings: [...allWarnings, ...finalCheck.warnings],
      errors: finalCheck.errors
    }
  }

  return {
    valid: true,
    nextDsl: finalCheck.sanitizedDsl,
    perCallResults,
    warnings: [...allWarnings, ...finalCheck.warnings],
    errors: [],
    focusPlayheadMs
  }
}
