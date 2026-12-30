/** The goal line in the footer: state predicate, row sharing, and the completion linger. */

import { describe, expect, it } from 'vitest'
import chalk from 'chalk'
import { TuiApp } from '../../src/view/renderer.tsx'
import type { GoalPanelInfo } from '../../src/view/renderer.tsx'
import { noopHandlers, renderApp, renderRaw, settled, state } from '../helpers/render.tsx'

describe('goal line', () => {
  const goal = (over?: Partial<GoalPanelInfo>): GoalPanelInfo => ({
    objective: '把整个测试套件跑通并修复失败用例',
    phase: 'active',
    roundsStarted: 3,
    maxGoalRounds: 10,
    activation: 'armed',
    ...over,
  })
  /** A status short enough that the goal shares its row on any test width. */
  const shortStatus = { model: 'm', cwd: '/w', mode: 'workspace-write' as const }
  /** A status long enough to take the whole row before the goal can join. */
  const longStatus = {
    model: 'DeepSeek V4.1 Flash (1017)',
    effort: 'high',
    cwd: '/home/zhangxu/claude_workspace/test/project',
    mode: 'workspace-write' as const,
    context: { used: 21_600, window: 800_000 },
  }

  it('closes the session line in the panels accent blue', () => {
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: goal(), status: shortStatus }} />)
      // The accent blue the Working marker and the panels use.
      expect(raw).toMatch(/\u001b\[38;2;165;216;255mgoal is ongoing/)
    } finally {
      chalk.level = previous
    }
  })

  it('shares the session line at its right edge when both fit', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: goal(), status: shortStatus }} />)
    const frame = lastFrame() ?? ''
    const rows = frame.split('\n')
    const factsRow = rows.findIndex(row => row.includes('m · /w'))
    expect(factsRow).toBeGreaterThan(-1)
    // The facts on the left, the goal at the right edge of the same row.
    expect(rows[factsRow]).toContain('goal is ongoing')
    expect(rows[factsRow]?.trimEnd().endsWith('goal is ongoing')).toBe(true)
    // Neither the objective nor the round count is part of the line.
    expect(frame).not.toContain('⎿')
    expect(frame).not.toContain('把整个测试套件跑通并修复失败用例')
    expect(frame).not.toContain('3/10')
  })

  it('takes the row below, still flush right, when the session facts fill it', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: goal(), status: longStatus }} />)
    const rows = (lastFrame() ?? '').split('\n')
    const factsRow = rows.findIndex(row => row.includes('21.6k/800k'))
    const goalRow = rows.findIndex(row => row.includes('goal is ongoing'))
    // The goal never wraps the facts: it moves to its own row instead.
    expect(rows[factsRow]).toContain('(3%)')
    expect(goalRow).toBe(factsRow + 1)
    expect(rows[goalRow]?.trimEnd().endsWith('goal is ongoing')).toBe(true)
  })

  it('fuses the activation into the state word, never showing the raw switch', () => {
    const rows = (info: GoalPanelInfo): string =>
      (renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: info }} />).lastFrame() ?? '')
        .split('\n').find(row => row.includes('goal is')) ?? ''
    // The words are the web client's English dictionary: an active goal reads
    // ongoing while armed, inactive once the switch is off.
    expect(rows(goal({ phase: 'active', activation: 'armed' }))).toContain('goal is ongoing')
    expect(rows(goal({ phase: 'active', activation: 'disarmed' }))).toContain('goal is inactive')
    expect(rows(goal({ phase: 'paused' }))).toContain('goal is paused')
    expect(rows(goal({ phase: 'complete' }))).toContain('goal is complete')
    expect(rows(goal({ phase: 'blocked', blockedReason: { code: 'round-limit', message: 'no rounds left' } }))).toContain('goal is blocked')
    // The raw armed/disarmed jargon never reaches the screen.
    expect(rows(goal({ phase: 'active', activation: 'armed' }))).not.toContain('armed')
  })

  it('clocks the run in parentheses while it is ongoing or finished', () => {
    const at = (ms: number) => goal({ createdAt: Date.now() - ms })
    const line = (info: GoalPanelInfo): string =>
      (renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: info }} />).lastFrame() ?? '')
        .split('\n').find(row => row.includes('goal is')) ?? ''
    // Seconds, minutes, hours: the shared format, inside parentheses.
    expect(line(at(45_000))).toContain('goal is ongoing (45s)')
    expect(line(at(135_000))).toContain('goal is ongoing (2m 15s)')
    expect(line(at(3_780_000))).toContain('goal is ongoing (1h 3m)')
    // A finished goal keeps its total: it is the one fact the five-second
    // linger can report.
    expect(line(goal({ phase: 'complete', activation: 'disarmed', createdAt: Date.now() - 750_000 })))
      .toContain('goal is complete (12m 30s)')
    // No running clock to report: paused, inactive, blocked.
    expect(line(goal({ phase: 'paused', activation: 'disarmed', createdAt: Date.now() - 750_000 })))
      .not.toContain('(')
    expect(line(goal({ phase: 'active', activation: 'disarmed', createdAt: Date.now() - 750_000 })).trim())
      .toBe('goal is inactive')
    // A goal just created (or without a creation time) shows no duration.
    expect(line(at(500))).not.toContain('(')
    expect(line(goal({ phase: 'active', activation: 'armed' }))).not.toContain('(')
  })

  it('appends the blocked reason code to the line', () => {
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={{ goal: goal({ phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'round-limit', message: 'Goal reached its limit.' } }) }}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('goal is blocked · round-limit')
    expect(frame).not.toContain('Goal reached its limit.')
    // A non-blocked goal carries no reason.
    const clean = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ goal: goal({ phase: 'active' }) }} />)
    expect(clean.lastFrame() ?? '').not.toContain('round-limit')
  })

  it('lingers on completion then hides, and cancels the hide for a new phase', async () => {
    const app = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ goal: goal({ phase: 'complete' }) }} />)
    await settled(10)
    expect(app.lastFrame() ?? '').toContain('goal is complete')
    await settled(200)
    expect(app.lastFrame() ?? '').not.toContain('goal is complete')
    // A new active goal flips goalComplete and cancels the hide.
    app.rerender(<TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ goal: goal({ phase: 'active' }) }} />)
    await settled()
    expect(app.lastFrame() ?? '').toContain('goal is ongoing')
  })

  it('sits in the footer, survives a child view, and yields to an overlay', () => {
    // No goal in the view: nothing renders.
    const bare = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    expect(bare.lastFrame() ?? '').not.toContain('goal is')
    // The goal is the session-level objective: it stays up over a child view.
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const child = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={{ goal: goal(), openSubagent: { childId: 'c-1', label: 'm', state: childState } }}
    />)
    expect(child.lastFrame() ?? '').toContain('goal is ongoing')
    // An overlay owns the screen bottom, the footer included: the goal yields.
    const approval = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={{ goal: goal(), overlay: { kind: 'approval', toolName: 'bash', reason: 'run rm -rf' } }}
    />)
    expect(approval.lastFrame() ?? '').not.toContain('goal is ongoing')
  })
})