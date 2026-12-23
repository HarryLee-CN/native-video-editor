import { defineStore } from 'pinia'
import { ref } from 'vue'
import { runMockAgentStream } from '@/agent/mockAgent'
import { fetchBackendHealth, runAgentViaSSE } from '@/agent/sseClient'
import { cloneTimelineDSL } from '@/domain/compiler'
import { executeToolCallsDryRun } from '@/domain/toolExecutor'
import type {
  AgentMessage,
  AgentMode,
  AgentSSECallbacks,
  AgentToolCall,
  AgentTurnLog,
  BackendHealthInfo,
  LLMProviderKind
} from '@/types/agent'
import { useAssetStore } from './assetStore'
import { useTimelineStore } from './timelineStore'

let msgSeq = 1
let activeController: AbortController | null = null

function nowLabel(): string {
  const d = new Date()
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export const useAgentStore = defineStore('agent', () => {
  const assetStore = useAssetStore()
  const timelineStore = useTimelineStore()

  const mode = ref<AgentMode>('mock')
  const backendHealth = ref<BackendHealthInfo | null>(null)
  const backendError = ref<string | null>(null)
  const messages = ref<AgentMessage[]>([
    {
      id: `msg-welcome`,
      role: 'assistant',
      content:
        '你好！我是 AI 剪辑助手（原片不出端）。默认「离线 Mock」模式可零配置演示场景 1 指令剪辑；切换到「FastAPI SSE」即可联调 Python 双适配器后端。',
      status: 'done',
      mode: 'mock',
      provider: 'mock',
      model: 'ready',
      createdAt: nowLabel()
    }
  ])
  const turnLogs = ref<AgentTurnLog[]>([])
  const isRunning = ref(false)
  const activeTurnId = ref<string | null>(null)

  async function checkBackendHealth(): Promise<BackendHealthInfo | null> {
    backendError.value = null
    try {
      const info = await fetchBackendHealth()
      backendHealth.value = info
      return info
    } catch (err) {
      backendHealth.value = null
      backendError.value = err instanceof Error ? err.message : String(err)
      return null
    }
  }

  async function setMode(nextMode: AgentMode): Promise<void> {
    mode.value = nextMode
    if (nextMode === 'fastapi') {
      await checkBackendHealth()
    }
  }

  function stopGeneration(): void {
    if (activeController) {
      activeController.abort()
      activeController = null
    }
    const last = messages.value[messages.value.length - 1]
    if (last && last.role === 'assistant' && last.status === 'streaming') {
      last.status = 'interrupted'
      if (!last.content) last.content = '（已中断本轮生成）'
    }
    isRunning.value = false
    activeTurnId.value = null
  }

  function clearQuickUndoFlags(): void {
    for (const msg of messages.value) {
      msg.canQuickUndo = false
    }
  }

  function clearConversation(): void {
    stopGeneration()
    messages.value = messages.value.slice(0, 1)
  }

  async function sendMessage(rawPrompt: string): Promise<void> {
    const prompt = rawPrompt.trim()
    if (!prompt) return

    // 若上一轮仍在流式输出，主动中断避免状态竞态串台
    if (activeController) {
      activeController.abort()
      activeController = null
    }

    const turnId = `turn-${Date.now()}-${msgSeq++}`
    activeTurnId.value = turnId
    isRunning.value = true

    const controller = new AbortController()
    activeController = controller

    const historySnapshot = messages.value
      .filter((m) => m.id !== 'msg-welcome' && m.status === 'done' && m.content)
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content }))

    messages.value.push({
      id: `msg-u-${msgSeq++}`,
      role: 'user',
      content: prompt,
      status: 'done',
      createdAt: nowLabel()
    })

    const assistantId = `msg-a-${msgSeq++}`
    messages.value.push({
      id: assistantId,
      role: 'assistant',
      content: '',
      thinking: '',
      status: 'streaming',
      mode: mode.value,
      toolResults: [],
      createdAt: nowLabel()
    })

    const getAssistant = () => messages.value.find((m) => m.id === assistantId)
    const collectedCalls: AgentToolCall[] = []
    let traceId = turnId
    let usedProvider: LLMProviderKind = mode.value === 'mock' ? 'mock' : 'mock'
    let usedModel = mode.value === 'mock' ? 'deterministic-local-v1' : 'unknown'
    let latencyMs = 0

    const callbacks: AgentSSECallbacks = {
      onTurnStart: (payload) => {
        if (activeTurnId.value !== turnId) return
        traceId = payload.traceId
        usedProvider = payload.provider
        usedModel = payload.model
        const msg = getAssistant()
        if (msg) {
          msg.provider = payload.provider
          msg.model = payload.model
        }
      },
      onThinkingDelta: (payload) => {
        if (activeTurnId.value !== turnId) return
        const msg = getAssistant()
        if (msg) msg.thinking = (msg.thinking ?? '') + payload.delta
      },
      onToolCall: (payload) => {
        if (activeTurnId.value !== turnId) return
        collectedCalls.push(payload.call)
      },
      onAssistantDelta: (payload) => {
        if (activeTurnId.value !== turnId) return
        const msg = getAssistant()
        if (msg) msg.content += payload.delta
      },
      onTurnDone: (payload) => {
        if (activeTurnId.value !== turnId) return
        usedProvider = payload.provider
        usedModel = payload.model
        latencyMs = payload.latencyMs
        const msg = getAssistant()
        if (msg) {
          msg.provider = payload.provider
          msg.model = payload.model
          msg.latencyMs = payload.latencyMs
          if (payload.fallbackNote) {
            msg.thinking = `${msg.thinking ?? ''}\n[降级提示] ${payload.fallbackNote}`.trim()
          }
        }
      },
      onError: (payload) => {
        if (activeTurnId.value !== turnId) return
        const msg = getAssistant()
        if (msg) {
          msg.status = 'error'
          msg.content = msg.content ? `${msg.content}\n错误：${payload.message}` : `错误：${payload.message}`
        }
      }
    }

    try {
      const dslSnapshot = cloneTimelineDSL(timelineStore.present)
      // 确保所有本地素材元数据同步入 DSL，便于场景 2 apply_template_edit_plan 校验
      for (const [assetId, meta] of Object.entries(assetStore.assets)) {
        dslSnapshot.assets[assetId] = { ...meta }
      }

      // 若检测到场景 2 模版剪辑意图且已选定模版但尚未抽帧，自动触发端侧特征提取
      const isTemplateIntent = /(模版|模板|参考|仿剪|同款|卡点|照着)/.test(prompt)
      let activeTemplateCtx = assetStore.templateContext
      if (isTemplateIntent && assetStore.templateAssetId) {
        const expectedCandidates = Object.keys(assetStore.assets).filter((id) => id !== assetStore.templateAssetId).length
        if (!activeTemplateCtx || activeTemplateCtx.candidates.length !== expectedCandidates) {
          timelineStore.notify('正在端侧提取模版切点与 3×3 故事板拼图...', 'info')
          activeTemplateCtx = await assetStore.analyzeForTemplateEdit()
        }
      }

      if (mode.value === 'mock') {
        await runMockAgentStream(prompt, dslSnapshot, callbacks, controller.signal, activeTemplateCtx)
      } else {
        await runAgentViaSSE(
          {
            message: prompt,
            timeline: dslSnapshot,
            history: historySnapshot,
            templateContext: isTemplateIntent ? activeTemplateCtx : null
          },
          callbacks,
          controller.signal
        )
      }

      if (activeTurnId.value !== turnId) return
      const msg = getAssistant()

      if (collectedCalls.length > 0) {
        const exec = executeToolCallsDryRun(dslSnapshot, collectedCalls)
        if (msg) {
          msg.toolResults = exec.perCallResults
        }

        if (exec.valid) {
          const rev = timelineStore.commitAgentTransaction(
            exec.nextDsl,
            exec.focusPlayheadMs,
            `AI 执行 ${collectedCalls.length} 条剪辑指令`
          )
          clearQuickUndoFlags()
          if (msg) {
            msg.appliedRevision = rev
            msg.canQuickUndo = true
            msg.status = 'done'
          }
          turnLogs.value.unshift({
            traceId,
            userPrompt: prompt,
            mode: mode.value,
            provider: usedProvider,
            model: usedModel,
            latencyMs,
            valid: true,
            appliedRevision: rev,
            toolResults: exec.perCallResults,
            warnings: exec.warnings,
            errors: [],
            tokenStats: isTemplateIntent ? activeTemplateCtx?.tokenStats : undefined,
            timestamp: nowLabel()
          })
        } else {
          if (msg) {
            msg.status = 'error'
            msg.content = `${msg.content}\n端侧沙盒校验拦截，未修改当前时间轴：${exec.errors.join('；')}`
          }
          timelineStore.notify(`AI 剪辑方案未通过端侧校验，已安全拦截`, 'error')
          turnLogs.value.unshift({
            traceId,
            userPrompt: prompt,
            mode: mode.value,
            provider: usedProvider,
            model: usedModel,
            latencyMs,
            valid: false,
            toolResults: exec.perCallResults,
            warnings: exec.warnings,
            errors: exec.errors,
            timestamp: nowLabel()
          })
        }
      } else if (msg && msg.status === 'streaming') {
        msg.status = 'done'
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        const msg = getAssistant()
        if (msg && msg.status === 'streaming') {
          msg.status = 'interrupted'
        }
        return
      }
      const text = err instanceof Error ? err.message : String(err)
      const msg = getAssistant()
      if (msg) {
        msg.status = 'error'
        msg.content = `请求失败：${text}`
      }
      timelineStore.notify(`Agent 调用失败：${text}`, 'error')
    } finally {
      if (activeTurnId.value === turnId) {
        isRunning.value = false
        activeTurnId.value = null
        activeController = null
      }
    }
  }

  return {
    mode,
    backendHealth,
    backendError,
    messages,
    turnLogs,
    isRunning,
    activeTurnId,
    checkBackendHealth,
    setMode,
    stopGeneration,
    clearConversation,
    sendMessage
  }
})
