import type { AgentSSECallbacks, AgentToolCall, TemplateEditContext } from '@/types/agent'
import { TRANSITION_OPTIONS, type TimelineDSL, type TransitionType } from '@/types/timeline'

let mockCallSeq = 1

function nextId(): string {
  return `mock-tc-${mockCallSeq++}`
}

function detectTransitionType(text: string): TransitionType | null {
  if (/向左擦除|左擦|擦除转场/.test(text)) return 'wipe_left'
  if (/向右擦除|右擦/.test(text)) return 'wipe_right'
  if (/推进|放大|缩放|zoom/i.test(text)) return 'zoom_in'
  if (/向左推拉|推拉|滑动|slide/i.test(text)) return 'slide_left'
  if (/闪黑|黑场|dip/i.test(text)) return 'dip_to_black'
  if (/叠化|淡入淡出|交叉|渐变|crossfade|fade/i.test(text)) return 'crossfade'
  if (/擦除|wipe/i.test(text)) return 'wipe_left'
  return null
}

function parseDurationMs(segment: string, fallback = 800): number {
  const msMatch = segment.match(/(\d+(?:\.\d+)?)\s*(?:ms|毫秒)/i)
  if (msMatch) return Math.round(Number(msMatch[1]))
  const secMatch = segment.match(/(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
  if (secMatch) return Math.round(Number(secMatch[1]) * 1000)
  return fallback
}

function parseClipIndex(text: string): number {
  if (/第三段|第3段|clip\s*3/i.test(text)) return 2
  if (/第二段|第2段|后一段|clip\s*2/i.test(text)) return 1
  return 0
}

function labelOf(type: TransitionType): string {
  return TRANSITION_OPTIONS.find((t) => t.type === type)?.label ?? type
}

export interface MockPlanResult {
  thinking: string
  toolCalls: AgentToolCall[]
  reply: string
}

/**
 * 离线确定性 Mock 规划器（Scenario 1 中文/英文复合指令解析）
 * 无 API Key 或现场网络波动时也能一键丝滑演示完整「思考 -> Tool Call -> 端侧 Dry-Run -> 事务提交」闭环。
 */
function planTemplateAlignment(templateContext: TemplateEditContext): MockPlanResult {
  const { template, candidates, tokenStats } = templateContext
  if (candidates.length === 0) {
    return {
      thinking: '已拆解模版分镜，但未检测到非模版候选素材。',
      toolCalls: [],
      reply: '已拆解模版视频，但当前没有可用于填充的拍摄素材。请再导入至少 1 段拍摄素材。'
    }
  }

  const transitionTypes: TransitionType[] = ['wipe_left', 'zoom_in', 'crossfade']
  const usedRanges = new Map<string, Array<[number, number]>>()

  const slots = template.slots.map((slot, idx) => {
    const cand = candidates[idx % candidates.length]
    const hasNext = idx < template.slots.length - 1
    const trOverlapMs = hasNext ? Math.min(400, Math.floor(slot.durationMs * 0.25)) : 0
    const neededSourceMs = Math.min(cand.durationMs, slot.durationMs + trOverlapMs)

    // 优先围绕该素材最清晰的抽样帧取窗，并尽量避免与已有区间重叠
    const sortedFrames = [...cand.frames].sort((a, b) => b.sharpnessScore - a.sharpnessScore)
    const taken = usedRanges.get(cand.assetId) ?? []
    let chosenIn = 0
    let chosenOut = neededSourceMs

    let found = false
    for (const f of sortedFrames) {
      const start = Math.max(0, Math.min(cand.durationMs - neededSourceMs, f.timeMs - Math.round(neededSourceMs / 2)))
      const end = start + neededSourceMs
      const overlaps = taken.some(([a, b]) => Math.max(a, start) < Math.min(b, end) - 200)
      if (!overlaps) {
        chosenIn = Math.round(start)
        chosenOut = Math.round(end)
        found = true
        break
      }
    }
    if (!found && cand.durationMs >= neededSourceMs) {
      const offset = (taken.length * Math.round(cand.durationMs * 0.35)) % Math.max(1, cand.durationMs - neededSourceMs + 1)
      chosenIn = Math.round(offset)
      chosenOut = Math.round(offset + neededSourceMs)
    }

    taken.push([chosenIn, chosenOut])
    usedRanges.set(cand.assetId, taken)

    // 若素材略短于模版槽位，在 [0.85, 1.0] 内温和降速对齐节奏
    const actualSpan = Math.max(200, chosenOut - chosenIn)
    const targetDur = slot.durationMs + trOverlapMs
    const playbackRate =
      actualSpan < targetDur ? Number(Math.max(0.8, actualSpan / targetDur).toFixed(2)) : 1.0

    return {
      slotIndex: slot.slotIndex,
      assetId: cand.assetId,
      sourceInMs: chosenIn,
      sourceOutMs: chosenOut,
      playbackRate,
      transitionOut: hasNext
        ? {
            type: transitionTypes[idx % transitionTypes.length],
            durationMs: trOverlapMs,
            easing: 'easeInOutCubic' as const
          }
        : null
    }
  })

  const rationale = `按模版 ${template.slots.length} 个硬切分镜卡点对齐 ${candidates.length} 段素材（端侧拼图节省 ${tokenStats.savedPercent}% Vision Token）`
  const thinking = [
    `1. 端侧已完成模版「${template.fileName}」逆向拆解：检出 ${template.slots.length} 个镜头槽位、${template.beatsMs.length} 个音频节拍点（耗时 ${template.analyzeMs}ms）。`,
    `2. 传输优化：仅上传 ${tokenStats.contactSheetImages} 张 3×3 水印 Contact Sheet（${tokenStats.totalPayloadKb} KB），较逐帧直传节省 ${tokenStats.savedPercent}% Token。`,
    `3. 选片对齐：按清晰度优先 + 去重窗口将 ${candidates.length} 段素材填入 ${slots.length} 个槽位，并在节拍切点挂入 400ms WebGL2 转场。`
  ].join('\n')

  return {
    thinking,
    toolCalls: [
      {
        id: nextId(),
        name: 'apply_template_edit_plan',
        args: { slots, rationale }
      }
    ],
    reply: `已参考模版「${template.fileName}」完成 ${slots.length} 个分镜的选片与节奏卡点对齐！本次端云协同仅需 ${tokenStats.contactSheetImages} 张拼图（${tokenStats.totalPayloadKb} KB），节省约 ${tokenStats.savedPercent}% Vision Token，原片全程未上传。点击播放或按 Cmd/Ctrl+Z 可整轮撤销。`
  }
}

export function planMockTurn(
  message: string,
  dsl: TimelineDSL,
  templateContext?: TemplateEditContext | null
): MockPlanResult {
  const text = message.trim()
  const assetIds = Object.keys(dsl.assets)
  const track = dsl.tracks.find((t) => t.type === 'video')
  const clips = track?.clips ?? []

  // 0. 场景 2：参考模版视频对齐剪辑
  if (/(模版|模板|参考|仿剪|同款|卡点|照着)/.test(text)) {
    if (!templateContext) {
      return {
        thinking: '识别到场景 2 模版剪辑意图，但当前尚未完成模版分镜拆解。',
        toolCalls: [],
        reply: '请先在左侧点击「一键加载场景 2（模版 + 素材）」，或在任意视频卡片上点「设为模版」后再发送此指令。'
      }
    }
    return planTemplateAlignment(templateContext)
  }

  if (assetIds.length === 0) {
    return {
      thinking: '检查到当前本地素材库为空，无法生成可执行的剪辑原语。',
      toolCalls: [],
      reply: '当前还没有素材哦。请先在左侧点击「一键生成两段测试素材」，或拖入本地 MP4 文件后再发送剪辑指令。'
    }
  }

  const toolCalls: AgentToolCall[] = []
  const thinkingSteps: string[] = []
  const replyParts: string[] = []

  // 1. 删除片段
  if (/(删除|删掉|移除)/.test(text) && /(片段|段|素材)/.test(text) && !/转场/.test(text)) {
    const idx = Math.min(parseClipIndex(text), Math.max(0, clips.length - 1))
    const target = clips[idx]
    if (!target) {
      return {
        thinking: '当前时间轴为空，没有可删除的片段。',
        toolCalls: [],
        reply: '时间轴目前为空，没有可删除的片段。'
      }
    }
    thinkingSteps.push(`定位目标片段为第 ${idx + 1} 段 (${target.clipId})，调用 split_or_delete_clip(delete)。`)
    toolCalls.push({
      id: nextId(),
      name: 'split_or_delete_clip',
      args: { action: 'delete', clipId: target.clipId }
    })
    return {
      thinking: thinkingSteps.join('\n'),
      toolCalls,
      reply: `已移除第 ${idx + 1} 段素材（${target.clipId}），端侧已自动重排磁吸时间轴。`
    }
  }

  // 2. 切分片段
  if (/(切开|分割|拆成两段|一分为二)/.test(text)) {
    const idx = Math.min(parseClipIndex(text), Math.max(0, clips.length - 1))
    const target = clips[idx]
    if (!target) {
      return {
        thinking: '时间轴为空，无法执行切分。',
        toolCalls: [],
        reply: '请先把素材加入时间轴，再执行切分指令。'
      }
    }
    const secMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
    const splitAtSourceMs = secMatch
      ? target.sourceInMs + Math.round(Number(secMatch[1]) * 1000)
      : Math.round((target.sourceInMs + target.sourceOutMs) / 2)
    thinkingSteps.push(`定位第 ${idx + 1} 段 (${target.clipId})，在源时间码 ${splitAtSourceMs}ms 处执行切分。`)
    toolCalls.push({
      id: nextId(),
      name: 'split_or_delete_clip',
      args: { action: 'split', clipId: target.clipId, splitAtSourceMs }
    })
    return {
      thinking: thinkingSteps.join('\n'),
      toolCalls,
      reply: `已在第 ${idx + 1} 段 ${(splitAtSourceMs / 1000).toFixed(2)}s 处完成切分，可点击新片段或中间胶囊继续加转场。`
    }
  }

  // 3. 合并素材并加转场（场景 1 核心高频指令）
  const wantsMerge = /(合并|拼接|拼一起|串起来)/.test(text)
  const detectedType = detectTransitionType(text)
  const wantsRemoveTrans = /(去掉转场|移除转场|取消转场|不要转场|删除转场)/.test(text)

  if (wantsMerge) {
    const mergeItems = assetIds.slice(0, Math.max(2, assetIds.length)).map((id) => ({ assetId: id }))
    const trType: TransitionType = detectedType ?? 'crossfade'
    const trDurationMs = parseDurationMs(
      text.match(/转场[^，,。]{0,12}/)?.[0] ?? text,
      800
    )
    thinkingSteps.push(
      `检测到合并指令：选用素材 [${mergeItems.map((i) => i.assetId).join(', ')}]，`,
      `不手算 timelineStartMs，下发 merge_assets_with_transition 由端侧磁吸编译器重算重叠坐标。`
    )
    toolCalls.push({
      id: nextId(),
      name: 'merge_assets_with_transition',
      args: {
        items: mergeItems,
        transition: wantsRemoveTrans ? null : { type: trType, durationMs: trDurationMs, easing: 'easeInOutCubic' },
        replaceTrack: true
      }
    })
    replyParts.push(
      wantsRemoveTrans
        ? `已将 ${mergeItems.length} 段素材按顺序合并（无转场）。`
        : `已将 ${mergeItems.length} 段素材合并，并在相邻接缝挂载 ${(trDurationMs / 1000).toFixed(1)}s「${labelOf(trType)}」WebGL2 转场。`
    )
    return {
      thinking: thinkingSteps.join('\n'),
      toolCalls,
      reply: replyParts.join(' ')
    }
  }

  // 4. 复合指令检测：支持同一轮同时输出 trim_clip + set_transition（展示原子事务 Undo）
  const hasTrim = /(只留|保留|截取|裁剪|剪掉)/.test(text)
  if (hasTrim && clips.length > 0) {
    const idx = Math.min(parseClipIndex(text), clips.length - 1)
    const target = clips[idx]
    const asset = dsl.assets[target.assetId]
    const maxMs = asset?.durationMs ?? target.sourceOutMs
    let nextIn = target.sourceInMs
    let nextOut = target.sourceOutMs

    const rangeMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*(?:到|至|-|~)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
    const keepHeadMatch = text.match(/(?:只留|保留|留)\s*前\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
    const cutHeadMatch = text.match(/(?:剪掉|去掉|裁掉)\s*前\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
    const cutTailMatch = text.match(/(?:结尾|末尾|最后)\s*(?:剪掉|去掉|裁掉)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)|(?:剪掉|去掉)\s*(?:结尾|末尾|最后)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/i)

    if (rangeMatch) {
      nextIn = Math.round(Number(rangeMatch[1]) * 1000)
      nextOut = Math.round(Number(rangeMatch[2]) * 1000)
    } else if (keepHeadMatch) {
      nextIn = 0
      nextOut = Math.round(Number(keepHeadMatch[1]) * 1000)
    } else if (cutHeadMatch) {
      nextIn = Math.min(maxMs - 200, target.sourceInMs + Math.round(Number(cutHeadMatch[1]) * 1000))
    } else if (cutTailMatch) {
      const val = Number(cutTailMatch[1] ?? cutTailMatch[2])
      nextOut = Math.max(target.sourceInMs + 200, target.sourceOutMs - Math.round(val * 1000))
    } else {
      const genericSec = text.match(/(\d+(?:\.\d+)?)\s*(?:s|秒)/i)
      if (genericSec) {
        nextIn = 0
        nextOut = Math.round(Number(genericSec[1]) * 1000)
      }
    }

    thinkingSteps.push(`解析裁剪指令：将第 ${idx + 1} 段 (${target.clipId}) 调整为 [${nextIn}ms, ${nextOut}ms]。`)
    toolCalls.push({
      id: nextId(),
      name: 'trim_clip',
      args: {
        clipId: target.clipId,
        sourceInMs: nextIn,
        sourceOutMs: nextOut
      }
    })
    replyParts.push(`已将第 ${idx + 1} 段裁剪为 ${(nextIn / 1000).toFixed(1)}s–${(nextOut / 1000).toFixed(1)}s`)
  }

  // 5. 设置 / 更换 / 移除转场
  if (wantsRemoveTrans && clips.length >= 2) {
    thinkingSteps.push(`移除相邻片段 ${clips[0].clipId} -> ${clips[1].clipId} 间的转场。`)
    toolCalls.push({
      id: nextId(),
      name: 'set_transition',
      args: {
        fromClipId: clips[0].clipId,
        toClipId: clips[1].clipId,
        type: null
      }
    })
    replyParts.push('已移除两段之间的转场效果')
  } else if ((detectedType || /转场|特效/.test(text)) && clips.length >= 2) {
    const trType: TransitionType = detectedType ?? 'crossfade'
    const trSegment = text.match(/(?:换成|改成|设为|加|添加|转场)[^，,。]{0,18}/)?.[0] ?? text
    // 优先提取转场短语中的时长，避免误抓“前 3 秒”的 3s
    const durMs = parseDurationMs(
      detectedType
        ? text.slice(Math.max(0, text.search(/叠化|淡入|擦除|推进|放大|缩放|推拉|滑动|闪黑|黑场|crossfade|wipe|zoom|slide|dip/i)))
        : trSegment,
      800
    )
    thinkingSteps.push(`设置转场：${clips[0].clipId} -> ${clips[1].clipId} 为 ${trType} (${durMs}ms)。`)
    toolCalls.push({
      id: nextId(),
      name: 'set_transition',
      args: {
        fromClipId: clips[0].clipId,
        toClipId: clips[1].clipId,
        type: trType,
        durationMs: durMs,
        easing: 'easeInOutCubic'
      }
    })
    replyParts.push(`并将转场设为 ${(durMs / 1000).toFixed(1)}s「${labelOf(trType)}」`)
  }

  if (toolCalls.length > 0) {
    return {
      thinking: thinkingSteps.join('\n'),
      toolCalls,
      reply: `${replyParts.join('，')}。端侧已通过 Dry-Run 校验并合并为 1 步原子事务（按 Cmd/Ctrl+Z 可整轮撤销）。`
    }
  }

  // 兜底提示
  return {
    thinking: '未识别到明确的剪辑原语，返回可执行示例引导用户。',
    toolCalls: [],
    reply: '暂未匹配到具体的剪辑操作。你可以试试：「请将两段素材合并并加转场特效」、「第一段只留前 3 秒，中间换成向左擦除 0.8 秒」、「把转场换成推进放大 1 秒」或「把第一段从 2 秒处切开」。'
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new DOMException('Aborted', 'AbortError'))
      },
      { once: true }
    )
  })
}

export async function runMockAgentStream(
  message: string,
  dsl: TimelineDSL,
  callbacks: AgentSSECallbacks,
  signal?: AbortSignal,
  templateContext?: TemplateEditContext | null
): Promise<void> {
  const startedAt = performance.now()
  const traceId = `mock-${Date.now().toString(36)}`
  const plan = planMockTurn(message, dsl, templateContext)

  callbacks.onTurnStart?.({
    traceId,
    provider: 'mock',
    model: 'deterministic-local-v1'
  })

  // 流式吐出思考过程
  for (let i = 0; i < plan.thinking.length; i += 10) {
    await sleep(22, signal)
    callbacks.onThinkingDelta?.({ traceId, delta: plan.thinking.slice(i, i + 10) })
  }

  // 逐条吐出结构化 Tool Call
  for (const call of plan.toolCalls) {
    await sleep(110, signal)
    callbacks.onToolCall?.({ traceId, call })
  }

  // 流式吐出回复文案
  for (let i = 0; i < plan.reply.length; i += 8) {
    await sleep(18, signal)
    callbacks.onAssistantDelta?.({ traceId, delta: plan.reply.slice(i, i + 8) })
  }

  callbacks.onTurnDone?.({
    traceId,
    provider: 'mock',
    model: 'deterministic-local-v1',
    latencyMs: Math.round(performance.now() - startedAt)
  })
}
