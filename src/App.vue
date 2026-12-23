<script setup lang="ts">
import {
  Clapperboard,
  Code2,
  Download,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Redo2,
  Sparkles,
  Sun,
  Undo2,
  X
} from 'lucide-vue-next'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import AgentCopilot from './components/AgentCopilot.vue'
import MediaBin from './components/MediaBin.vue'
import PlayerViewport from './components/PlayerViewport.vue'
import ProtocolInspector from './components/ProtocolInspector.vue'
import TimelinePanel from './components/TimelinePanel.vue'
import { useTimelineStore } from './stores/timelineStore'

const timelineStore = useTimelineStore()

const theme = ref<'dark' | 'light'>(
  document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
)

function toggleTheme(): void {
  const next = theme.value === 'dark' ? 'light' : 'dark'
  theme.value = next
  if (next === 'light') {
    document.documentElement.dataset.theme = 'light'
  } else {
    delete document.documentElement.dataset.theme
  }
  window.localStorage.setItem('nve-theme', next)
}

function onShortcut(e: KeyboardEvent): void {
  const meta = e.metaKey || e.ctrlKey
  if (meta && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    timelineStore.inspectorOpen = true
    timelineStore.rightPanelTab = 'agent'
    void nextTick(() => {
      window.dispatchEvent(new CustomEvent('nve:focus-agent-input'))
    })
    return
  }

  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  if (meta && e.key.toLowerCase() === 'z') {
    e.preventDefault()
    if (e.shiftKey) timelineStore.redo()
    else timelineStore.undo()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onShortcut)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onShortcut)
})
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">
          <div class="brand-mark">
            <Clapperboard :size="15" />
          </div>
          <span>Native Video Editor</span>
        </div>
        <span class="badge badge-accent">Phase 3 · 端云协同 AI 剪辑</span>
        <span class="badge mono">WebCodecs + SBD + FastAPI</span>
      </div>

      <div class="topbar-center">
        <button
          class="btn btn-icon"
          title="撤销 (Cmd/Ctrl+Z)"
          :disabled="!timelineStore.canUndo"
          @click="timelineStore.undo()"
        >
          <Undo2 :size="14" />
        </button>
        <button
          class="btn btn-icon"
          title="重做 (Cmd/Ctrl+Shift+Z)"
          :disabled="!timelineStore.canRedo"
          @click="timelineStore.redo()"
        >
          <Redo2 :size="14" />
        </button>
      </div>

      <div class="topbar-right">
        <div v-if="timelineStore.exportState.status === 'exporting'" class="export-progress-wrap">
          <span class="mono" style="font-size: 11px; color: var(--accent-text)">
            {{ Math.round(timelineStore.exportState.progress * 100) }}% · {{ timelineStore.exportState.stageLabel }}
          </span>
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${timelineStore.exportState.progress * 100}%` }" />
          </div>
          <button class="btn btn-icon btn-sm" title="取消导出" @click="timelineStore.cancelExport()">
            <X :size="12" />
          </button>
        </div>

        <button
          v-else
          class="btn btn-primary"
          :disabled="timelineStore.clips.length === 0 || !timelineStore.telemetry.webCodecsSupported"
          @click="timelineStore.startExport()"
        >
          <Download :size="14" />
          <span>导出 MP4</span>
        </button>

        <button
          class="btn"
          title="切换日间/夜间皮肤"
          @click="toggleTheme"
        >
          <Sun v-if="theme === 'dark'" :size="14" />
          <Moon v-else :size="14" />
          <span>{{ theme === 'dark' ? '日间' : '夜间' }}</span>
        </button>

        <button
          class="btn"
          :class="{ 'btn-active': timelineStore.inspectorOpen }"
          @click="timelineStore.inspectorOpen = !timelineStore.inspectorOpen"
        >
          <PanelRightClose v-if="timelineStore.inspectorOpen" :size="14" />
          <PanelRightOpen v-else :size="14" />
          <span>AI / 协议</span>
        </button>
      </div>
    </header>

    <main class="workspace-body">
      <div class="studio-main">
        <div class="upper-stage">
          <MediaBin />
          <PlayerViewport />
        </div>
        <TimelinePanel />
      </div>

      <aside v-if="timelineStore.inspectorOpen" class="inspector-drawer">
        <div class="panel-header right-switcher-header">
          <div class="right-switcher">
            <button
              class="switcher-btn"
              :class="{ active: timelineStore.rightPanelTab === 'agent' }"
              @click="timelineStore.rightPanelTab = 'agent'"
            >
              <Sparkles :size="12" />
              <span>AI 助手</span>
            </button>
            <button
              class="switcher-btn"
              :class="{ active: timelineStore.rightPanelTab === 'inspector' }"
              @click="timelineStore.rightPanelTab = 'inspector'"
            >
              <Code2 :size="12" />
              <span>协议 Inspector</span>
            </button>
          </div>
          <button class="btn btn-icon btn-sm" title="收起侧栏" @click="timelineStore.inspectorOpen = false">
            <X :size="13" />
          </button>
        </div>

        <AgentCopilot v-show="timelineStore.rightPanelTab === 'agent'" />
        <ProtocolInspector v-show="timelineStore.rightPanelTab === 'inspector'" />
      </aside>
    </main>

    <div
      v-if="timelineStore.toastMessage"
      class="toast"
      :class="timelineStore.toastMessage.kind"
    >
      {{ timelineStore.toastMessage.text }}
    </div>
  </div>
</template>
