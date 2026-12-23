import { describe, expect, it } from 'vitest'
import {
  MAX_PROMPT_HISTORY,
  navigatePromptHistory,
  pushPromptHistory
} from '../inputHistory'

describe('inputHistory', () => {
  it('trims, deduplicates, moves repeat to newest, and caps length', () => {
    let history: string[] = []
    history = pushPromptHistory(history, '  ')
    expect(history).toEqual([])

    history = pushPromptHistory(history, '第一条')
    history = pushPromptHistory(history, '第二条')
    history = pushPromptHistory(history, '  第一条  ')
    expect(history).toEqual(['第二条', '第一条'])

    for (let i = 0; i < MAX_PROMPT_HISTORY + 10; i++) {
      history = pushPromptHistory(history, `msg-${i}`)
    }
    expect(history.length).toBe(MAX_PROMPT_HISTORY)
    expect(history[history.length - 1]).toBe(`msg-${MAX_PROMPT_HISTORY + 9}`)
  })

  it('stashes draft on ArrowUp, walks history, clamps at oldest, and restores draft on ArrowDown', () => {
    const history = ['第一条', '第二条']

    // 从草稿按 ↑
    const r1 = navigatePromptHistory(
      { history, index: -1, value: '我的草稿', draft: '' },
      'up',
      { selectionStart: 4, selectionEnd: 4 }
    )
    expect(r1).toEqual({ handled: true, index: 1, value: '第二条', draft: '我的草稿' })

    // 继续按 ↑
    const r2 = navigatePromptHistory(
      { history, index: r1.index, value: r1.value, draft: r1.draft },
      'up',
      { selectionStart: 3, selectionEnd: 3 }
    )
    expect(r2).toEqual({ handled: true, index: 0, value: '第一条', draft: '我的草稿' })

    // 最早一条继续按 ↑ 钳制在 0
    const r3 = navigatePromptHistory(
      { history, index: r2.index, value: r2.value, draft: r2.draft },
      'up',
      { selectionStart: 0, selectionEnd: 0 }
    )
    expect(r3).toEqual({ handled: true, index: 0, value: '第一条', draft: '我的草稿' })

    // 按 ↓ 回到较新一条
    const r4 = navigatePromptHistory(
      { history, index: r3.index, value: r3.value, draft: r3.draft },
      'down',
      { selectionStart: 3, selectionEnd: 3 }
    )
    expect(r4).toEqual({ handled: true, index: 1, value: '第二条', draft: '我的草稿' })

    // 再按 ↓ 恢复草稿
    const r5 = navigatePromptHistory(
      { history, index: r4.index, value: r4.value, draft: r4.draft },
      'down',
      { selectionStart: 3, selectionEnd: 3 }
    )
    expect(r5).toEqual({ handled: true, index: -1, value: '我的草稿', draft: '' })
  })

  it('does not hijack arrows when caret is in middle line of multiline text or has selection', () => {
    const history = ['历史一条']
    const multiline = '第一行\n第二行\n第三行'

    const midUp = navigatePromptHistory(
      { history, index: -1, value: multiline, draft: '' },
      'up',
      { selectionStart: 5, selectionEnd: 5 }
    )
    expect(midUp.handled).toBe(false)

    const midDown = navigatePromptHistory(
      { history, index: 0, value: multiline, draft: '草稿' },
      'down',
      { selectionStart: 5, selectionEnd: 5 }
    )
    expect(midDown.handled).toBe(false)

    const selected = navigatePromptHistory(
      { history, index: -1, value: 'abc', draft: '' },
      'up',
      { selectionStart: 0, selectionEnd: 2 }
    )
    expect(selected.handled).toBe(false)
  })

  it('ignores empty history and down arrow when not browsing history', () => {
    expect(
      navigatePromptHistory(
        { history: [], index: -1, value: '', draft: '' },
        'up',
        { selectionStart: 0, selectionEnd: 0 }
      ).handled
    ).toBe(false)

    expect(
      navigatePromptHistory(
        { history: ['a'], index: -1, value: 'draft', draft: '' },
        'down',
        { selectionStart: 5, selectionEnd: 5 }
      ).handled
    ).toBe(false)
  })
})
