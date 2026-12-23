<script setup lang="ts">
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  XCircle
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  loadPromptHistory,
  navigatePromptHistory,
  pushPromptHistory,
  savePromptHistory
} from '@/agent/inputHistory'
import { useAgentStore } from '@/stores/agentStore'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'

interface SlashCommand {
  cmd: string
  label: string
  desc: string
  kind: 'send' | 'fill' | 'action'
  payload?: string
}

const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: '/merge', label: '合并加转场', desc: '合并所有素材并添加叠化转场', kind: 'send', payload: '请将两段素材合并并加转场特效' },
  { cmd: '/template', label: '模版卡点剪辑', desc: '参考模版视频自动对齐剪辑', kind: 'send', payload: '请参考模版视频，将我的视频剪好' },
  { cmd: '/trim', label: '裁剪片段', desc: '填入裁剪示例指令', kind: 'fill', payload: '第一段只留前 3 秒' },
  { cmd: '/transition', label: '切换转场', desc: '填入转场切换示例指令', kind: 'fill', payload: '把转场换成推进放大 1 秒' },
  { cmd: '/undo', label: '撤销时间轴', desc: '撤销上一步剪辑操作', kind: 'action' },
  { cmd: '/clear', label: '清空对话', desc: '清除当前消息记录', kind: 'action' }
]

const QUICK_PROMPTS = [
  '请参考模版视频，将我的视频剪好',
  '请将两段素材合并并加转场特效',
  '第一段只留前 3 秒，中间换成向左擦除 0.8 秒',
  '把转场换成推进放大 1 秒'
]

const agentStore = useAgentStore()
const assetStore = useAssetStore()
const timelineStore = useTimelineStore()

const promptInput = ref('')
const textareaRef = ref<HTMLTextAreaElement | null>(null)
const chatListRef = ref<HTMLElement | null>(null)
const expandedThinking = ref<Record<string, boolean>>({})

const promptHistory = ref<string[]>(loadPromptHistory())
const historyIndex = ref(-1)
const draftText = ref('')
const isProgrammaticEdit = ref(false)
const slashMenuDismissed = ref(false)
const slashActiveIndex = ref(0)
const copiedMsgId = ref<string | null>(null)
let copyTimer: number | null = null

const isSlashOpen = computed(() => {
  if (slashMenuDismissed.value) return false
  return promptInput.value.startsWith('/') && !promptInput.value.includes('\n')
})

const filteredSlashCommands = computed(() => {
  if (!isSlashOpen.value) return []
  const query = promptInput.value.slice(1).trim().toLowerCase()
  if (!query) return SLASH_COMMANDS
  return SLASH_COMMANDS.filter(
    (item) =>
      item.cmd.slice(1).toLowerCase().includes(query) ||
      item.label.toLowerCase().includes(query) ||
      item.desc.toLowerCase().includes(query)
  )
})

const historyHintText = computed(() => {
  if (historyIndex.value === -1 || promptHistory.value.length === 0) return ''
  const pos = promptHistory.value.length - historyIndex.value
  return `历史 ${pos}/${promptHistory.value.length} · ↑↓ 切换 · Esc 返回草稿`
})

function toggleThinking(msgId: string): void {
  expandedThinking.value[msgId] = !expandedThinking.value[msgId]
}

async function scrollToBottom(): Promise<void> {
  await nextTick()
  if (chatListRef.value) {
    chatListRef.value.scrollTop = chatListRef.value.scrollHeight
  }
}

function resizeTextarea(): void {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  const totalHeight = el.scrollHeight + 2 // 补足 box-sizing: border-box 下的上下 1px 边框
  const clamped = Math.max(38, Math.min(120, totalHeight))
  el.style.height = `${clamped}px`
  el.style.overflowY = totalHeight > 120 ? 'auto' : 'hidden'
}

function focusComposer(moveToEnd = true): void {
  void nextTick(() => {
    const el = textareaRef.value
    if (!el || el.disabled) return
    el.focus()
    if (moveToEnd) {
      const len = el.value.length
      el.setSelectionRange(len, len)
    }
    resizeTextarea()
  })
}

watch(
  () => [agentStore.messages.length, agentStore.messages[agentStore.messages.length - 1]?.content],
  () => {
    void scrollToBottom()
  }
)

watch(promptInput, () => {
  if (!isProgrammaticEdit.value && historyIndex.value !== -1) {
    historyIndex.value = -1
    draftText.value = ''
  }
  isProgrammaticEdit.value = false
  slashMenuDismissed.value = false
  slashActiveIndex.value = 0
  void nextTick(() => resizeTextarea())
})

function recordHistory(text: string): void {
  const next = pushPromptHistory(promptHistory.value, text)
  promptHistory.value = next
  savePromptHistory(next)
  historyIndex.value = -1
  draftText.value = ''
}

function setPromptProgrammatically(text: string, moveToEnd = true): void {
  isProgrammaticEdit.value = true
  promptInput.value = text
  if (moveToEnd) {
    focusComposer(true)
  } else {
    void nextTick(() => resizeTextarea())
  }
}

async function submit(customPrompt?: string): Promise<void> {
  const text = (customPrompt ?? promptInput.value).trim()
  if (!text || agentStore.isRunning) return
  recordHistory(text)
  if (!customPrompt) {
    setPromptProgrammatically('', false)
  }
  await agentStore.sendMessage(text)
}

function executeSlashCommand(item: SlashCommand): void {
  slashMenuDismissed.value = true
  if (item.kind === 'send' && item.payload) {
    setPromptProgrammatically('', false)
    void submit(item.payload)
    return
  }
  if (item.kind === 'fill' && item.payload) {
    historyIndex.value = -1
    draftText.value = ''
    setPromptProgrammatically(item.payload, true)
    return
  }
  if (item.cmd === '/undo') {
    setPromptProgrammatically('', false)
    timelineStore.undo()
    return
  }
  if (item.cmd === '/clear') {
    setPromptProgrammatically('', false)
    agentStore.clearConversation()
  }
}

function onKeyDown(e: KeyboardEvent): void {
  // 中文 / 日文输入法候选词上屏时，严禁触发发送或历史翻页
  if (e.isComposing || e.keyCode === 229) return

  if (isSlashOpen.value && filteredSlashCommands.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      slashActiveIndex.value = (slashActiveIndex.value + 1) % filteredSlashCommands.value.length
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      slashActiveIndex.value =
        (slashActiveIndex.value - 1 + filteredSlashCommands.value.length) %
        filteredSlashCommands.value.length
      return
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      executeSlashCommand(filteredSlashCommands.value[slashActiveIndex.value])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      slashMenuDismissed.value = true
      return
    }
  }

  if (e.key === 'Escape') {
    if (agentStore.isRunning) {
      e.preventDefault()
      agentStore.stopGeneration()
      return
    }
    if (historyIndex.value !== -1) {
      e.preventDefault()
      const restore = draftText.value
      historyIndex.value = -1
      draftText.value = ''
      setPromptProgrammatically(restore, true)
      return
    }
  }

  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const el = textareaRef.value
    if (el) {
      const result = navigatePromptHistory(
        {
          history: promptHistory.value,
          index: historyIndex.value,
          value: promptInput.value,
          draft: draftText.value
        },
        e.key === 'ArrowUp' ? 'up' : 'down',
        {
          selectionStart: el.selectionStart ?? 0,
          selectionEnd: el.selectionEnd ?? 0
        }
      )
      if (result.handled) {
        e.preventDefault()
        historyIndex.value = result.index
        draftText.value = result.draft
        setPromptProgrammatically(result.value, true)
        return
      }
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    void submit()
  }
}

function editUserPrompt(text: string): void {
  historyIndex.value = -1
  draftText.value = ''
  setPromptProgrammatically(text, true)
}

function findPrevUserPrompt(assistantIndex: number): string | null {
  for (let i = assistantIndex - 1; i >= 0; i--) {
    if (agentStore.messages[i].role === 'user') {
      return agentStore.messages[i].content
    }
  }
  return null
}

function retryAssistantTurn(assistantIndex: number): void {
  const prev = findPrevUserPrompt(assistantIndex)
  if (!prev || agentStore.isRunning) return
  void submit(prev)
}

async function copyMessage(msgId: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copiedMsgId.value = msgId
    if (copyTimer !== null) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      if (copiedMsgId.value === msgId) copiedMsgId.value = null
    }, 1500)
  } catch {
    timelineStore.notify('复制失败，请检查浏览器剪贴板权限', 'error')
  }
}

function quickUndo(msgId: string): void {
  timelineStore.undo()
  const msg = agentStore.messages.find((m) => m.id === msgId)
  if (msg) msg.canQuickUndo = false
}

function onGlobalKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && agentStore.isRunning) {
    e.preventDefault()
    agentStore.stopGeneration()
  }
}

function onFocusEvent(): void {
  focusComposer(true)
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeyDown)
  window.addEventListener('nve:focus-agent-input', onFocusEvent)
  resizeTextarea()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeyDown)
  window.removeEventListener('nve:focus-agent-input', onFocusEvent)
  if (copyTimer !== null) window.clearTimeout(copyTimer)
})
</script>

<template>
  <div class="agent-copilot">
    <!-- 模式切换与后端状态条 -->
    <div class="agent-mode-bar">
      <div class="mode-switch">
        <button
          class="mode-pill"
          :class="{ active: agentStore.mode === 'mock' }"
          @click="agentStore.setMode('mock')"
        >
          离线 Mock
        </button>
        <button
          class="mode-pill"
          :class="{ active: agentStore.mode === 'fastapi' }"
          @click="agentStore.setMode('fastapi')"
        >
          FastAPI SSE
        </button>
      </div>

      <div style="display: flex; align-items: center; gap: 4px">
        <span
          v-if="agentStore.mode === 'mock'"
          class="badge badge-green"
        >
          本地零依赖
        </span>
        <button
          v-else
          class="badge"
          :class="agentStore.backendHealth ? 'badge-green' : 'badge-red'"
          title="点击重新检测后端健康状态"
          @click="agentStore.checkBackendHealth()"
        >
          <RotateCcw :size="9" />
          <span>
            {{
              agentStore.backendHealth
                ? `${agentStore.backendHealth.activeProvider}`
                : '未连接'
            }}
          </span>
        </button>

        <button class="btn btn-icon btn-sm" title="清空对话" @click="agentStore.clearConversation()">
          <Trash2 :size="11" />
        </button>
      </div>
    </div>

    <!-- 后端降级或断连提示 -->
    <div
      v-if="agentStore.mode === 'fastapi' && agentStore.backendError"
      class="callout callout-error"
      style="margin: 8px 10px 0; font-size: 11px"
    >
      未检测到 127.0.0.1:8000 FastAPI 服务；可先切回「离线 Mock」演示，或启动后端后重试。
    </div>
    <div
      v-else-if="agentStore.mode === 'fastapi' && agentStore.backendHealth?.fallbackReason"
      class="callout callout-warn"
      style="margin: 8px 10px 0; font-size: 11px"
    >
      {{ agentStore.backendHealth.fallbackReason }}
    </div>

    <!-- 对话消息流 -->
    <div ref="chatListRef" class="chat-list">
      <div
        v-for="(msg, msgIdx) in agentStore.messages"
        :key="msg.id"
        class="chat-msg"
        :class="msg.role"
      >
        <template v-if="msg.role === 'user'">
          <div class="bubble-user">
            {{ msg.content }}
          </div>
          <div class="msg-actions user">
            <button
              class="msg-action-btn"
              title="编辑回填到输入框"
              @click="editUserPrompt(msg.content)"
            >
              <Pencil :size="10" />
              <span>编辑</span>
            </button>
            <button
              class="msg-action-btn"
              title="重新发送"
              :disabled="agentStore.isRunning"
              @click="submit(msg.content)"
            >
              <RotateCcw :size="10" />
              <span>重发</span>
            </button>
          </div>
        </template>

        <div v-else class="bubble-assistant">
          <div class="assistant-meta">
            <span style="display: inline-flex; align-items: center; gap: 4px; font-weight: 600">
              <Sparkles :size="11" style="color: var(--accent)" />
              <span>AI 剪辑师</span>
            </span>
            <div style="display: inline-flex; align-items: center; gap: 5px">
              <span class="mono" style="font-size: 10px; color: var(--text-muted)">
                <template v-if="msg.provider">{{ msg.provider }}</template>
                <template v-if="msg.latencyMs"> · {{ msg.latencyMs }}ms</template>
              </span>
              <button
                v-if="msg.content"
                class="msg-action-btn"
                title="复制回复"
                @click="copyMessage(msg.id, msg.content)"
              >
                <Check v-if="copiedMsgId === msg.id" :size="10" style="color: var(--green)" />
                <Copy v-else :size="10" />
              </button>
            </div>
          </div>

          <!-- 可折叠思考过程 -->
          <div v-if="msg.thinking" class="thinking-box">
            <button class="thinking-toggle" @click="toggleThinking(msg.id)">
              <ChevronDown v-if="expandedThinking[msg.id]" :size="11" />
              <ChevronRight v-else :size="11" />
              <span>推理与协议约束</span>
            </button>
            <div v-if="expandedThinking[msg.id]" class="thinking-text mono">
              {{ msg.thinking }}
            </div>
          </div>

          <!-- Tool Call 沙盒执行卡片 -->
          <div v-if="msg.toolResults && msg.toolResults.length > 0" class="tool-cards">
            <div
              v-for="tc in msg.toolResults"
              :key="tc.callId"
              class="tool-card"
              :class="tc.status"
            >
              <div class="tool-card-head">
                <span class="mono tool-name">{{ tc.name }}</span>
                <span
                  class="badge"
                  :class="tc.status === 'error' ? 'badge-red' : tc.status === 'clamped' ? 'badge-amber' : 'badge-green'"
                >
                  <XCircle v-if="tc.status === 'error'" :size="10" />
                  <AlertTriangle v-else-if="tc.status === 'clamped'" :size="10" />
                  <CheckCircle2 v-else :size="10" />
                  <span>
                    {{ tc.status === 'error' ? '校验阻断' : tc.status === 'clamped' ? '自动钳制' : 'Dry-Run 通过' }}
                  </span>
                </span>
              </div>
              <div class="tool-summary">{{ tc.summary }}</div>
              <div v-for="(w, idx) in tc.warnings" :key="idx" class="tool-warn">
                • {{ w }}
              </div>
            </div>
          </div>

          <div class="assistant-content">
            {{ msg.content || (msg.status === 'streaming' ? '正在规划剪辑指令...' : '') }}
          </div>

          <div
            v-if="msg.appliedRevision || msg.status === 'error' || msg.status === 'interrupted'"
            class="assistant-footer"
          >
            <span v-if="msg.appliedRevision" class="badge mono">已提交 rev #{{ msg.appliedRevision }}</span>
            <span v-else class="badge badge-amber">{{ msg.status === 'error' ? '执行失败' : '已中断' }}</span>

            <div style="display: inline-flex; align-items: center; gap: 5px">
              <button
                v-if="(msg.status === 'error' || msg.status === 'interrupted') && findPrevUserPrompt(msgIdx)"
                class="btn btn-sm"
                :disabled="agentStore.isRunning"
                @click="retryAssistantTurn(msgIdx)"
              >
                <RotateCcw :size="11" />
                <span>重试</span>
              </button>
              <button
                v-if="msg.canQuickUndo && timelineStore.canUndo"
                class="btn btn-sm"
                @click="quickUndo(msg.id)"
              >
                <Undo2 :size="11" />
                <span>撤销本轮</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 场景 2 模版拆解就绪提示条 -->
    <div v-if="assetStore.templateContext" class="template-ready-bar">
      <span class="mono">
        模版 {{ assetStore.templateContext.template.slots.length }} 分镜 · 省
        <strong style="color: var(--green)">{{ assetStore.templateContext.tokenStats.savedPercent }}%</strong>
        Token
      </span>
      <button
        class="btn btn-sm btn-purple-active"
        @click="timelineStore.openInspectorTab('storyboard')"
      >
        查看故事板
      </button>
    </div>

    <!-- 场景 1 & 2 快捷指令芯片 -->
    <div class="quick-prompts">
      <button
        v-for="chip in QUICK_PROMPTS"
        :key="chip"
        class="quick-chip"
        :disabled="agentStore.isRunning"
        @click="submit(chip)"
      >
        {{ chip }}
      </button>
    </div>

    <!-- 输入框容器（含历史提示条 + 斜杠命令菜单 + 快捷键提示） -->
    <div class="composer-wrap">
      <div v-if="isSlashOpen && filteredSlashCommands.length > 0" class="slash-menu">
        <button
          v-for="(item, idx) in filteredSlashCommands"
          :key="item.cmd"
          class="slash-item"
          :class="{ active: idx === slashActiveIndex }"
          @mousedown.prevent="executeSlashCommand(item)"
          @mouseenter="slashActiveIndex = idx"
        >
          <span class="mono slash-cmd">{{ item.cmd }}</span>
          <span class="slash-desc">{{ item.label }} · {{ item.desc }}</span>
        </button>
      </div>

      <div v-if="historyHintText" class="history-hint-bar mono">
        {{ historyHintText }}
      </div>

      <div class="agent-composer">
        <textarea
          ref="textareaRef"
          v-model="promptInput"
          class="composer-input"
          rows="1"
          placeholder="输入剪辑指令（/ 快捷命令，↑↓ 历史）"
          :disabled="agentStore.isRunning"
          @keydown="onKeyDown"
        />
        <button
          v-if="agentStore.isRunning"
          class="btn btn-danger composer-btn"
          title="中断流式输出 (Esc)"
          @click="agentStore.stopGeneration()"
        >
          <Square :size="13" />
          <span>停止</span>
        </button>
        <button
          v-else
          class="btn btn-primary composer-btn"
          :disabled="!promptInput.trim()"
          @click="submit()"
        >
          <Send :size="13" />
          <span>发送</span>
        </button>
      </div>

      <div class="composer-shortcuts">
        Enter 发送 · Shift+Enter 换行 · ↑↓ 历史 · / 命令 · ⌘K 聚焦
      </div>
    </div>
  </div>
</template>
