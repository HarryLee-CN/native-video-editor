import type { EasingType, TimelineDSL, TransitionType } from './timeline'

export type AgentMode = 'mock' | 'fastapi'
export type LLMProviderKind = 'mock' | 'openai_compatible' | 'gemini'

export interface MergeAssetItem {
  assetId: string
  sourceInMs?: number
  sourceOutMs?: number
  playbackRate?: number
}

export interface TransitionSpec {
  type: TransitionType
  durationMs: number
  easing?: EasingType
}

export interface TemplateSlotSpec {
  slotIndex: number
  assetId: string
  sourceInMs: number
  sourceOutMs: number
  playbackRate?: number
  transitionOut?: TransitionSpec | null
}

export type AgentToolCall =
  | {
      id: string
      name: 'merge_assets_with_transition'
      args: {
        items: MergeAssetItem[]
        transition?: TransitionSpec | null
        replaceTrack?: boolean
      }
    }
  | {
      id: string
      name: 'trim_clip'
      args: {
        clipId: string
        sourceInMs: number
        sourceOutMs: number
      }
    }
  | {
      id: string
      name: 'split_or_delete_clip'
      args: {
        action: 'split' | 'delete'
        clipId: string
        splitAtSourceMs?: number
      }
    }
  | {
      id: string
      name: 'set_transition'
      args: {
        fromClipId: string
        toClipId: string
        type: TransitionType | null
        durationMs?: number
        easing?: EasingType
      }
    }
  | {
      id: string
      name: 'apply_template_edit_plan'
      args: {
        slots: TemplateSlotSpec[]
        rationale?: string
      }
    }

export interface ToolCallExecResult {
  callId: string
  name: AgentToolCall['name']
  args: Record<string, unknown>
  status: 'ok' | 'clamped' | 'error'
  summary: string
  warnings: string[]
  error?: string
}

export interface DryRunBatchResult {
  valid: boolean
  nextDsl: TimelineDSL
  perCallResults: ToolCallExecResult[]
  warnings: string[]
  errors: string[]
  focusPlayheadMs?: number
}

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  thinking?: string
  status: 'streaming' | 'done' | 'interrupted' | 'error'
  mode?: AgentMode
  provider?: LLMProviderKind
  model?: string
  latencyMs?: number
  toolResults?: ToolCallExecResult[]
  appliedRevision?: number
  canQuickUndo?: boolean
  createdAt: string
}

export interface AgentTurnLog {
  traceId: string
  userPrompt: string
  mode: AgentMode
  provider: LLMProviderKind
  model: string
  latencyMs: number
  valid: boolean
  appliedRevision?: number
  toolResults: ToolCallExecResult[]
  warnings: string[]
  errors: string[]
  tokenStats?: TokenSavingsStats
  timestamp: string
}

export interface TemplateSlotFeature {
  slotIndex: number
  startMs: number
  endMs: number
  durationMs: number
  midTimeMs: number
  isBeatAligned: boolean
  dominantColorHex: string
  sharpnessScore: number
  label: string
}

export interface TemplateAnalysisResult {
  templateAssetId: string
  fileName: string
  durationMs: number
  analyzeMs: number
  slots: TemplateSlotFeature[]
  beatsMs: number[]
  contactSheetDataUrl: string
  contactSheetBytes: number
}

export interface CandidateFrameSample {
  timeMs: number
  sharpnessScore: number
  brightness: number
  dominantColorHex: string
}

export interface CandidateAssetFeature {
  assetId: string
  fileName: string
  durationMs: number
  contactSheetDataUrl: string
  contactSheetBytes: number
  frames: CandidateFrameSample[]
}

export interface TokenSavingsStats {
  naiveFrames: number
  naiveTokens: number
  contactSheetImages: number
  optimizedTokens: number
  savedPercent: number
  totalPayloadKb: number
  rawMediaBytes: number
}

export interface TemplateEditContext {
  template: TemplateAnalysisResult
  candidates: CandidateAssetFeature[]
  tokenStats: TokenSavingsStats
}

export interface BackendHealthInfo {
  status: 'ok'
  configuredProvider: LLMProviderKind
  activeProvider: LLMProviderKind
  model: string
  fallbackReason?: string | null
  availableProviders: LLMProviderKind[]
}

export interface AgentSSECallbacks {
  onTurnStart?: (payload: { traceId: string; provider: LLMProviderKind; model: string }) => void
  onThinkingDelta?: (payload: { traceId: string; delta: string }) => void
  onToolCall?: (payload: { traceId: string; call: AgentToolCall }) => void
  onAssistantDelta?: (payload: { traceId: string; delta: string }) => void
  onTurnDone?: (payload: {
    traceId: string
    provider: LLMProviderKind
    model: string
    latencyMs: number
    fallbackNote?: string | null
  }) => void
  onError?: (payload: { traceId?: string; message: string }) => void
}
