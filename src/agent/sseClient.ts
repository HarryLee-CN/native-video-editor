import type { AgentSSECallbacks, BackendHealthInfo, TemplateEditContext } from '@/types/agent'
import type { TimelineDSL } from '@/types/timeline'

export interface ParsedSSEFrame {
  event: string
  data: unknown
}

/**
 * 纯函数：按 `\n\n` 帧边界解析 POST SSE 缓冲区，妥善保留跨 chunk 半包数据。
 */
export function parseSSEBuffer(rawBuffer: string): { frames: ParsedSSEFrame[]; remainder: string } {
  const normalized = rawBuffer.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n\n')
  const remainder = parts.pop() ?? ''
  const frames: ParsedSSEFrame[] = []

  for (const rawFrame of parts) {
    if (!rawFrame.trim()) continue
    const lines = rawFrame.split('\n')
    let eventName = ''
    const dataLines: string[] = []

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }

    if (!eventName || dataLines.length === 0) continue
    try {
      const parsed = JSON.parse(dataLines.join('\n'))
      frames.push({ event: eventName, data: parsed })
    } catch {
      // 忽略损坏的单帧
    }
  }

  return { frames, remainder }
}

function dispatchFrame(frame: ParsedSSEFrame, callbacks: AgentSSECallbacks): void {
  const payload = (frame.data ?? {}) as Record<string, unknown>
  switch (frame.event) {
    case 'turn_start':
      callbacks.onTurnStart?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onTurnStart']>>[0])
      break
    case 'thinking_delta':
      callbacks.onThinkingDelta?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onThinkingDelta']>>[0])
      break
    case 'tool_call':
      callbacks.onToolCall?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onToolCall']>>[0])
      break
    case 'assistant_delta':
      callbacks.onAssistantDelta?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onAssistantDelta']>>[0])
      break
    case 'turn_done':
      callbacks.onTurnDone?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onTurnDone']>>[0])
      break
    case 'error':
      callbacks.onError?.(payload as unknown as Parameters<NonNullable<AgentSSECallbacks['onError']>>[0])
      break
  }
}

export async function fetchBackendHealth(): Promise<BackendHealthInfo> {
  const res = await fetch('/api/health', { method: 'GET' })
  if (!res.ok) {
    throw new Error(`后端健康检查失败 (HTTP ${res.status})`)
  }
  return (await res.json()) as BackendHealthInfo
}

export interface AgentStreamRequest {
  message: string
  timeline: TimelineDSL
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  templateContext?: TemplateEditContext | null
}

/**
 * 通过 fetch(POST) + ReadableStream + TextDecoder({ stream: true }) 消费 FastAPI SSE 流。
 */
export async function runAgentViaSSE(
  request: AgentStreamRequest,
  callbacks: AgentSSECallbacks,
  signal?: AbortSignal
): Promise<void> {
  const response = await fetch('/api/agent/chat-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal
  })

  if (!response.ok) {
    throw new Error(`FastAPI 返回 HTTP ${response.status}，请确认 backend 服务已启动`)
  }
  if (!response.body) {
    throw new Error('响应缺少 ReadableStream')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const { frames, remainder } = parseSSEBuffer(buffer)
      buffer = remainder

      for (const frame of frames) {
        dispatchFrame(frame, callbacks)
      }
    }

    buffer += decoder.decode()
    if (buffer.trim()) {
      const { frames } = parseSSEBuffer(`${buffer}\n\n`)
      for (const frame of frames) {
        dispatchFrame(frame, callbacks)
      }
    }
  } finally {
    reader.releaseLock()
  }
}
