<script setup lang="ts">
import { Check, Copy, RefreshCw, Sparkles } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { useAgentStore } from '@/stores/agentStore'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'

const timelineStore = useTimelineStore()
const agentStore = useAgentStore()
const assetStore = useAssetStore()

const activeTab = computed({
  get: () => timelineStore.inspectorTab,
  set: (v) => {
    timelineStore.inspectorTab = v
  }
})

const jsonText = ref(JSON.stringify(timelineStore.present, null, 2))
const isDirty = ref(false)
const validationErrors = ref<string[]>([])
const validationWarnings = ref<string[]>([])
const copied = ref(false)

watch(
  () => timelineStore.present,
  (dsl) => {
    if (!isDirty.value) {
      jsonText.value = JSON.stringify(dsl, null, 2)
    }
  },
  { deep: true }
)

const leakStatus = computed(() => timelineStore.telemetry.liveFramesInMemory <= 24)
const dslSizeKb = computed(() => (new Blob([jsonText.value]).size / 1024).toFixed(2))

function onEditorInput(): void {
  isDirty.value = true
}

function resetFromStore(): void {
  jsonText.value = JSON.stringify(timelineStore.present, null, 2)
  isDirty.value = false
  validationErrors.value = []
  validationWarnings.value = []
}

function applyJson(): void {
  const res = timelineStore.applyRawDSLJson(jsonText.value)
  validationErrors.value = res.errors
  validationWarnings.value = res.warnings
  if (res.valid) {
    isDirty.value = false
    jsonText.value = JSON.stringify(timelineStore.present, null, 2)
  }
}

async function copyJson(): Promise<void> {
  await navigator.clipboard.writeText(jsonText.value)
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}

async function runManualAnalyze(): Promise<void> {
  try {
    const ctx = await assetStore.analyzeForTemplateEdit()
    timelineStore.notify(
      `拆解完成：${ctx.template.slots.length} 个分镜，节省 ${ctx.tokenStats.savedPercent}% Token`,
      'success'
    )
  } catch (err) {
    timelineStore.notify(err instanceof Error ? err.message : '端侧拆解失败', 'error')
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
</script>

<template>
  <div class="inspector-inner">
    <div class="drawer-tabs">
      <button class="drawer-tab" :class="{ active: activeTab === 'storyboard' }" @click="activeTab = 'storyboard'">
        故事板
      </button>
      <button class="drawer-tab" :class="{ active: activeTab === 'dsl' }" @click="activeTab = 'dsl'">
        DSL
      </button>
      <button class="drawer-tab" :class="{ active: activeTab === 'telemetry' }" @click="activeTab = 'telemetry'">
        显存
      </button>
      <button class="drawer-tab" :class="{ active: activeTab === 'logs' }" @click="activeTab = 'logs'">
        日志({{ agentStore.turnLogs.length }})
      </button>
    </div>

    <!-- Tab: 故事板 Contact Sheet & Vision Token 节省对比 -->
    <div v-if="activeTab === 'storyboard'" class="drawer-body">
      <template v-if="!assetStore.templateContext">
        <div class="callout" style="color: var(--text-secondary)">
          尚未生成端侧特征与 Contact Sheet 故事板。请在左侧点击「一键加载场景 2（模版 + 素材）」，或将任意本地 MP4 标为「模版视频」后点击下方按钮。
        </div>
        <button
          class="btn btn-purple-active"
          :disabled="!assetStore.templateAssetId || assetStore.isAnalyzing"
          @click="runManualAnalyze"
        >
          <Sparkles :size="13" />
          <span>{{ assetStore.isAnalyzing ? '端侧 64×36 分析中...' : '立即端侧拆解模版与拼图' }}</span>
        </button>
      </template>

      <template v-else>
        <!-- Token 经济学对比 -->
        <div class="token-hero">
          <div>
            <div class="metric-label">Vision Token 压降</div>
            <div class="token-pct mono">-{{ assetStore.templateContext.tokenStats.savedPercent }}%</div>
          </div>
          <div style="text-align: right; font-size: 11px; color: var(--text-secondary)">
            <div class="mono">
              逐帧直传: {{ assetStore.templateContext.tokenStats.naiveFrames }} 图 /
              {{ assetStore.templateContext.tokenStats.naiveTokens.toLocaleString() }} tok
            </div>
            <div class="mono" style="color: var(--accent-text)">
              拼图方案: {{ assetStore.templateContext.tokenStats.contactSheetImages }} 张 /
              {{ assetStore.templateContext.tokenStats.optimizedTokens.toLocaleString() }} tok
            </div>
            <div class="mono" style="color: var(--green)">
              传输 {{ assetStore.templateContext.tokenStats.totalPayloadKb }} KB（原片
              {{ formatMb(assetStore.templateContext.tokenStats.rawMediaBytes) }} · 0 上传）
            </div>
          </div>
        </div>

        <!-- 模版硬切槽位列表 -->
        <div class="metric-card">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px">
            <span style="font-size: 11.5px; font-weight: 600">
              模版镜头拆解 ({{ assetStore.templateContext.template.slots.length }} Slots)
            </span>
            <span class="mono" style="font-size: 10px; color: var(--text-muted)">
              {{ assetStore.templateContext.template.beatsMs.length }} 节拍 ·
              {{ assetStore.templateContext.template.analyzeMs }}ms
            </span>
          </div>
          <div class="slot-list">
            <div
              v-for="slot in assetStore.templateContext.template.slots"
              :key="slot.slotIndex"
              class="slot-row"
            >
              <span class="slot-dot" :style="{ background: slot.dominantColorHex }" />
              <span style="flex: 1; font-size: 11px">
                {{ slot.label }}
                <span v-if="slot.isBeatAligned" style="color: var(--amber-text)">♪</span>
              </span>
              <span class="mono" style="font-size: 10.5px; color: var(--text-secondary)">
                {{ (slot.durationMs / 1000).toFixed(2) }}s
              </span>
            </div>
          </div>
        </div>

        <!-- 模版 Contact Sheet 预览 -->
        <div class="sheet-card">
          <div class="sheet-head">
            <span class="badge badge-purple">★ 模版分镜拼图</span>
            <span class="mono" style="font-size: 10px; color: var(--text-muted)">
              {{ (assetStore.templateContext.template.contactSheetBytes / 1024).toFixed(1) }} KB
            </span>
          </div>
          <img
            :src="assetStore.templateContext.template.contactSheetDataUrl"
            class="sheet-img"
            alt="Template Storyboard"
          />
        </div>

        <!-- 候选素材 3×3 水印 Contact Sheet -->
        <div
          v-for="(cand, idx) in assetStore.templateContext.candidates"
          :key="cand.assetId"
          class="sheet-card"
        >
          <div class="sheet-head">
            <span class="badge badge-accent">S{{ idx + 1 }} · {{ cand.fileName }}</span>
            <span class="mono" style="font-size: 10px; color: var(--text-muted)">
              {{ (cand.contactSheetBytes / 1024).toFixed(1) }} KB
            </span>
          </div>
          <img
            :src="cand.contactSheetDataUrl"
            class="sheet-img"
            :alt="cand.fileName"
          />
        </div>

        <button class="btn btn-sm" :disabled="assetStore.isAnalyzing" @click="runManualAnalyze">
          <RefreshCw :size="11" />
          <span>重新端侧分析</span>
        </button>
      </template>
    </div>

    <!-- Tab: 双向可编辑 TimelineDSL JSON -->
    <div v-else-if="activeTab === 'dsl'" class="drawer-body">
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px">
        <span class="badge mono">rev #{{ timelineStore.present.revision }} · {{ dslSizeKb }} KB</span>
        <div style="display: flex; gap: 4px">
          <button class="btn btn-sm" title="重置为当前状态" @click="resetFromStore">
            <RefreshCw :size="11" />
          </button>
          <button class="btn btn-sm" @click="copyJson">
            <Check v-if="copied" :size="11" style="color: var(--green)" />
            <Copy v-else :size="11" />
            <span>{{ copied ? '已复制' : '复制' }}</span>
          </button>
        </div>
      </div>

      <textarea
        v-model="jsonText"
        class="json-editor"
        spellcheck="false"
        @input="onEditorInput"
      />

      <button class="btn btn-primary" :disabled="!isDirty" @click="applyJson">
        校验并应用 TimelineDSL JSON
      </button>

      <div v-if="validationErrors.length > 0" class="callout callout-error">
        <div style="font-weight: 600; margin-bottom: 4px">校验阻断（Hard Error）</div>
        <div v-for="(err, idx) in validationErrors" :key="idx">• {{ err }}</div>
      </div>

      <div v-if="validationWarnings.length > 0 || timelineStore.lastWarnings.length > 0" class="callout callout-warn">
        <div style="font-weight: 600; margin-bottom: 4px">自动钳制提示（Clamping）</div>
        <div v-for="(w, idx) in validationWarnings.length ? validationWarnings : timelineStore.lastWarnings" :key="idx">
          • {{ w }}
        </div>
      </div>
    </div>

    <!-- Tab: 显存与解码管线监控 -->
    <div v-else-if="activeTab === 'telemetry'" class="drawer-body">
      <div class="metric-grid">
        <div class="metric-card">
          <div class="metric-label">活跃解码器 / 上限</div>
          <div class="metric-value mono">
            {{ timelineStore.telemetry.activeDecoders }} / {{ timelineStore.telemetry.maxDecoders }}
          </div>
        </div>
        <div class="metric-card">
          <div class="metric-label">在途 GPU VideoFrame</div>
          <div class="metric-value mono" :style="{ color: leakStatus ? 'var(--green)' : 'var(--red)' }">
            {{ timelineStore.telemetry.liveFramesInMemory }}
          </div>
        </div>
        <div class="metric-card">
          <div class="metric-label">累计解码帧</div>
          <div class="metric-value mono">{{ timelineStore.telemetry.framesDecoded }}</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">已释放 close() 帧</div>
          <div class="metric-value mono">{{ timelineStore.telemetry.framesClosed }}</div>
        </div>
      </div>

      <div class="metric-card" style="display: flex; flex-direction: column; gap: 6px">
        <div style="display: flex; justify-content: space-between; font-size: 11.5px">
          <span style="color: var(--text-muted)">最近一次 Seek 耗时</span>
          <span class="mono">{{ timelineStore.telemetry.lastSeekMs }} ms</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11.5px">
          <span style="color: var(--text-muted)">WebCodecs 硬解/硬编</span>
          <span class="badge" :class="timelineStore.telemetry.webCodecsSupported ? 'badge-green' : 'badge-red'">
            {{ timelineStore.telemetry.webCodecsSupported ? '已支持' : '不支持' }}
          </span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11.5px; align-items: center; gap: 6px">
          <span style="color: var(--text-muted)">渲染后端</span>
          <span class="mono" style="font-size: 10.5px; text-align: right">{{ timelineStore.telemetry.webglBackend }}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11.5px">
          <span style="color: var(--text-muted)">导出落盘策略</span>
          <span class="mono" style="font-size: 10.5px">
            {{
              timelineStore.telemetry.exportStorageMode === 'opfs-stream'
                ? 'OPFS 流式写盘'
                : timelineStore.telemetry.exportStorageMode === 'memory-fallback'
                  ? 'ArrayBuffer 回退'
                  : '待导出'
            }}
          </span>
        </div>
      </div>

      <div v-if="timelineStore.telemetry.lastDecoderError" class="callout callout-error">
        <div style="font-weight: 600; margin-bottom: 2px">最近解码器错误</div>
        <div class="mono" style="font-size: 10.5px; word-break: break-all">
          {{ timelineStore.telemetry.lastDecoderError }}
        </div>
      </div>

      <div class="callout" style="font-size: 11px">
        <strong>显存防泄漏说明：</strong>所有解码帧经 <code>WeakSet&lt;VideoFrame&gt;</code> 记账，渲染后 <code>finally</code> 必调 <code>safeCloseFrame()</code>；Ring Buffer 上限 10 帧，DecoderPool LRU 上限 2，稳定态 <code>Live GPU Frames &lt;= 24</code>。
      </div>
    </div>

    <!-- Tab: 实时 Tool Call 审计日志 -->
    <div v-else class="drawer-body">
      <div v-if="agentStore.turnLogs.length === 0" class="callout" style="color: var(--text-muted)">
        暂无 Agent 执行记录。请在「AI 助手」面板发送剪辑指令。
      </div>

      <div v-for="log in agentStore.turnLogs" :key="log.traceId" class="log-card">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px">
          <span class="mono" style="font-size: 10.5px; color: var(--accent)">{{ log.traceId }}</span>
          <span class="badge" :class="log.valid ? 'badge-green' : 'badge-red'">
            {{ log.valid ? `rev #${log.appliedRevision}` : '已拦截' }}
          </span>
        </div>
        <div style="font-size: 11.5px; font-weight: 550; margin-top: 4px">{{ log.userPrompt }}</div>
        <div class="mono" style="font-size: 10px; color: var(--text-muted); margin-top: 2px">
          {{ log.mode }} · {{ log.provider }} / {{ log.model }} · {{ log.latencyMs }}ms · {{ log.timestamp }}
        </div>
        <div v-if="log.tokenStats" class="mono" style="font-size: 10px; color: var(--green); margin-top: 3px">
          拼图 {{ log.tokenStats.totalPayloadKb }} KB · 省 {{ log.tokenStats.savedPercent }}% Vision Token
        </div>
        <pre class="log-json mono">{{ JSON.stringify(log.toolResults.map((t) => ({ name: t.name, args: t.args, status: t.status })), null, 2) }}</pre>
        <div v-if="log.warnings.length > 0" class="tool-warn">
          <div v-for="(w, idx) in log.warnings" :key="idx">• {{ w }}</div>
        </div>
        <div v-if="log.errors.length > 0" style="color: var(--red); font-size: 10.5px; margin-top: 4px">
          <div v-for="(e, idx) in log.errors" :key="idx">• {{ e }}</div>
        </div>
      </div>
    </div>
  </div>
</template>
