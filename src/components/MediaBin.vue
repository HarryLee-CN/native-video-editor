<script setup lang="ts">
import { Film, LayoutTemplate, Plus, Sparkles, Star, Upload } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import { formatTimecodeMs } from '@/domain/compiler'
import { useAssetStore } from '@/stores/assetStore'
import { useTimelineStore } from '@/stores/timelineStore'

const assetStore = useAssetStore()
const timelineStore = useTimelineStore()

const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragging = ref(false)

const assetList = computed(() => Object.values(assetStore.assets))

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function handleFiles(files: FileList | File[] | null): Promise<void> {
  if (!files || files.length === 0) return
  try {
    const imported = await assetStore.importFiles(files)
    for (const meta of imported) {
      timelineStore.appendAsset(meta.assetId)
    }
    timelineStore.notify(`成功导入 ${imported.length} 段本地素材（0 上传）`, 'success')
  } catch (err) {
    timelineStore.notify(err instanceof Error ? err.message : '导入素材失败', 'error')
  }
}

function onInputChange(e: Event): void {
  const target = e.target as HTMLInputElement
  void handleFiles(target.files)
  target.value = ''
}

function onDrop(e: DragEvent): void {
  isDragging.value = false
  void handleFiles(e.dataTransfer?.files ?? null)
}

async function handleGenerateDemo(): Promise<void> {
  try {
    const [a, b] = await assetStore.generateDemoAssets()
    timelineStore.setupDemoPair(a.assetId, b.assetId)
  } catch (err) {
    timelineStore.notify(err instanceof Error ? err.message : '生成测试素材失败', 'error')
  }
}

async function handleSetupScenario2(): Promise<void> {
  try {
    const ctx = await assetStore.setupScenario2Demo()
    timelineStore.notify(
      `场景 2 就绪：检出 ${ctx.template.slots.length} 个模版分镜，拼图节省 ${ctx.tokenStats.savedPercent}% Token`,
      'success'
    )
    timelineStore.inspectorOpen = true
    timelineStore.rightPanelTab = 'agent'
  } catch (err) {
    timelineStore.notify(err instanceof Error ? err.message : '场景 2 初始化失败', 'error')
  }
}

function toggleTemplate(assetId: string): void {
  if (assetStore.templateAssetId === assetId) {
    assetStore.setTemplateAsset(null)
    timelineStore.notify('已取消模版标记', 'info')
  } else {
    assetStore.setTemplateAsset(assetId)
    timelineStore.notify('已设为模版视频，发送场景 2 指令时将自动端侧抽帧拆解', 'info')
  }
}
</script>

<template>
  <aside class="media-bin">
    <div class="panel-header">
      <span>本地素材库 ({{ assetList.length }})</span>
      <span class="badge badge-green">原片不出端</span>
    </div>

    <div class="media-actions">
      <div
        class="dropzone"
        :class="{ dragging: isDragging }"
        @click="fileInputRef?.click()"
        @dragover.prevent="isDragging = true"
        @dragleave.prevent="isDragging = false"
        @drop.prevent="onDrop"
      >
        <Upload :size="18" />
        <div class="dropzone-title">
          {{ assetStore.isImporting ? '正在解析 MP4 moov...' : '点击或拖入本地 MP4 / MOV' }}
        </div>
        <div class="dropzone-sub">仅持有 File 句柄 · File.slice 按需读取</div>
        <input
          ref="fileInputRef"
          type="file"
          accept="video/mp4,video/quicktime,.mp4,.mov"
          multiple
          hidden
          @change="onInputChange"
        />
      </div>

      <button
        class="btn btn-primary"
        :disabled="assetStore.isGeneratingDemo || assetStore.isGeneratingScenario2 || !timelineStore.telemetry.webCodecsSupported"
        @click="handleGenerateDemo"
      >
        <Sparkles :size="14" />
        <span>{{ assetStore.isGeneratingDemo ? '正在编码生成测试 MP4...' : '一键生成两段测试素材' }}</span>
      </button>

      <button
        class="btn btn-template-demo"
        :disabled="assetStore.isGeneratingScenario2 || assetStore.isAnalyzing || !timelineStore.telemetry.webCodecsSupported"
        @click="handleSetupScenario2"
      >
        <LayoutTemplate :size="14" />
        <span>
          {{
            assetStore.isGeneratingScenario2 || assetStore.isAnalyzing
              ? '正在生成并端侧拆解模版...'
              : '一键加载场景 2（模版 + 素材）'
          }}
        </span>
      </button>
    </div>

    <div class="asset-list">
      <div v-if="assetList.length === 0" class="callout" style="text-align: center; color: var(--text-muted)">
        暂无素材。点击上方按钮秒测「场景 1 指令剪辑」或「场景 2 模版对齐」。
      </div>

      <div
        v-for="asset in assetList"
        :key="asset.assetId"
        class="asset-card"
        :class="{ 'is-template': assetStore.templateAssetId === asset.assetId }"
      >
        <div class="asset-row">
          <img
            v-if="assetStore.thumbnails[asset.assetId]"
            :src="assetStore.thumbnails[asset.assetId]"
            class="asset-thumb"
            :alt="asset.fileName"
          />
          <div v-else class="asset-thumb">
            <Film :size="16" />
          </div>
          <div class="asset-info">
            <div class="asset-name" :title="asset.fileName">{{ asset.fileName }}</div>
            <div class="asset-meta mono">
              {{ asset.width }}×{{ asset.height }} · {{ asset.fps }}fps
            </div>
            <div class="asset-meta mono">
              {{ formatTimecodeMs(asset.durationMs) }} · {{ formatSize(asset.fileSizeBytes) }}
              <span v-if="asset.hasAudio"> · 含音频</span>
            </div>
          </div>
        </div>
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 4px; flex-wrap: wrap">
          <span
            v-if="assetStore.templateAssetId === asset.assetId"
            class="badge badge-purple"
          >
            ★ 模版视频
          </span>
          <span v-else class="badge">{{ asset.isSynthetic ? '合成 H.264' : asset.codec.slice(0, 12) }}</span>

          <div style="display: flex; gap: 4px">
            <button
              class="btn btn-sm"
              :class="{ 'btn-purple-active': assetStore.templateAssetId === asset.assetId }"
              :title="assetStore.templateAssetId === asset.assetId ? '取消模版标记' : '设为模版视频'"
              @click="toggleTemplate(asset.assetId)"
            >
              <Star :size="11" />
              <span>{{ assetStore.templateAssetId === asset.assetId ? '模版' : '设为模版' }}</span>
            </button>
            <button class="btn btn-sm" @click="timelineStore.appendAsset(asset.assetId)">
              <Plus :size="12" />
              <span>加入</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>
