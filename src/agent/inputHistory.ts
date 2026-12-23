export const PROMPT_HISTORY_STORAGE_KEY = 'nve-prompt-history'
export const MAX_PROMPT_HISTORY = 50

export interface PromptHistoryState {
  history: string[]
  index: number // -1 表示未进入历史浏览态（当前输入为草稿）
  value: string
  draft: string
}

export interface PromptCursor {
  selectionStart: number
  selectionEnd: number
}

export interface NavigateResult {
  handled: boolean
  index: number
  value: string
  draft: string
}

export function loadPromptHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(PROMPT_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(-MAX_PROMPT_HISTORY)
  } catch {
    return []
  }
}

export function savePromptHistory(items: string[]): void {
  try {
    window.localStorage.setItem(
      PROMPT_HISTORY_STORAGE_KEY,
      JSON.stringify(items.slice(-MAX_PROMPT_HISTORY))
    )
  } catch {
    // 忽略隐私模式或配额异常
  }
}

export function pushPromptHistory(history: string[], rawPrompt: string): string[] {
  const prompt = rawPrompt.trim()
  if (!prompt) return history
  const deduped = history.filter((item) => item !== prompt)
  deduped.push(prompt)
  return deduped.slice(-MAX_PROMPT_HISTORY)
}

export function navigatePromptHistory(
  state: PromptHistoryState,
  direction: 'up' | 'down',
  cursor: PromptCursor
): NavigateResult {
  const { history, index, value, draft } = state
  if (history.length === 0 || cursor.selectionStart !== cursor.selectionEnd) {
    return { handled: false, index, value, draft }
  }

  const pos = Math.max(0, Math.min(cursor.selectionStart, value.length))

  if (direction === 'up') {
    const onFirstLine = value.slice(0, pos).indexOf('\n') === -1
    if (!onFirstLine) {
      return { handled: false, index, value, draft }
    }
    if (index === -1) {
      const nextIndex = history.length - 1
      return { handled: true, index: nextIndex, value: history[nextIndex], draft: value }
    }
    const nextIndex = Math.max(0, index - 1)
    return { handled: true, index: nextIndex, value: history[nextIndex], draft }
  }

  // direction === 'down'
  if (index === -1) {
    return { handled: false, index, value, draft }
  }
  const onLastLine = value.slice(pos).indexOf('\n') === -1
  if (!onLastLine) {
    return { handled: false, index, value, draft }
  }
  if (index >= history.length - 1) {
    return { handled: true, index: -1, value: draft, draft: '' }
  }
  const nextIndex = index + 1
  return { handled: true, index: nextIndex, value: history[nextIndex], draft }
}
