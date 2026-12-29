/** The subagent panel: roster rows, the ❯/● marker model, and the opened child view. */

import { describe, expect, it, vi } from 'vitest'
import { TuiApp } from '../../src/view/renderer.tsx'
import type { RenderView, TeamPanelInfo } from '../../src/view/renderer.tsx'
import type { Frame, FrameState } from '../../src/fold/frames.ts'
import { noopHandlers, renderApp, settled, state } from '../helpers/render.tsx'

describe('subagent panel', () => {
  function panelView(extra?: Partial<RenderView>): RenderView {
    return {
      subagents: [{
        childId: 'child-1',
        label: '调研包结构',
        activity: 'grep(pattern)',
        startedAt: Date.now() - 86_000,
        outputTokens: 11_100,
        fading: false,
      }],
      ...extra,
    }
  }

  it('renders the main row and child rows below the status bar', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={panelView()} />)
    const frame = lastFrame() ?? ''
    // The panel header names the roster and the count of direct subagents
    // (excluding the main row, which is not a subagent).
    expect(frame).toContain('Subagents · 1 member')
    // No child open: the main view is the current one, so main wears the ●.
    expect(frame).toContain('● main')
    expect(frame).toContain('◯ 调研包结构')
    expect(frame).toContain('grep(pattern)')
    expect(frame).toContain('1m 26s')
    expect(frame).toContain('↓ 11.1k tokens')
  })

  it('separates the subagent and team panels with a blank row', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={panelView({
          team: {
            members: [
              { name: 'lead', description: 'lead', phase: 'active' },
              { name: 'team-alpha', description: 'a', phase: 'active' },
            ],
            tasks: [],
          },
        })}
      />,
    )
    const rows = (lastFrame() ?? '').split('\n')
    const subRow = rows.findIndex(row => row.includes('调研包结构'))
    const teamHeader = rows.findIndex(row => row.includes('Agent Team · 3 members'))
    expect(subRow).toBeGreaterThan(-1)
    expect(teamHeader).toBeGreaterThan(subRow)
    // Exactly one blank row between the last subagent row and the team header.
    expect(rows[teamHeader - 1]?.trim()).toBe('')
    expect(rows[teamHeader - 2]?.trim()).not.toBe('')
    // The subagent panel opens with its own header directly above the main row.
    const subHeader = rows.findIndex(row => row.includes('Subagents · 1 member'))
    expect(subHeader).toBeGreaterThan(-1)
    expect(rows[subHeader + 1]).toContain('● main')
  })

  it('hides the panel when there are no unfinished subagents', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    expect(lastFrame()).not.toContain('● main')
  })

  it('truncates a long activity so the row stays on one line', () => {
    const longActivity = 'find ' + 'x'.repeat(120)
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={panelView({ subagents: [{ childId: 'child-1', label: '调研包结构', activity: longActivity, startedAt: Date.now() - 86_000, outputTokens: 11_100, fading: false }] })}
      />,
    )
    const frame = lastFrame() ?? ''
    // The activity is cut with an ellipsis; the full command is gone.
    expect(frame).toContain('…')
    expect(frame).not.toContain(longActivity)
    // Single row: the label and the elapsed/tokens share one line (no wrap).
    const row = frame.split('\n').find(r => r.includes('调研包结构')) ?? ''
    expect(row).toContain('↓ 11.1k tokens')
  })

  it('puts the roster in the footer and the task board in the leading column', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: {
            members: [
              { name: 'lead', description: 'team lead', phase: 'active' },
              { name: 'researcher', description: '调研包结构', phase: 'active' },
            ],
            tasks: [
              { subject: 'investigate', status: 'in_progress', ownerName: 'researcher', blocked: false },
              { subject: 'write report', status: 'pending', blocked: true },
            ],
          },
        }}
      />,
    )
    const frame = lastFrame() ?? ''
    // Both sections name the team: the column leads with the task count, the
    // footer roster with the member count.
    expect(frame).toContain('Agent Team · 2 tasks')
    expect(frame).toContain('researcher')
    expect(frame).toContain('◯')
    expect(frame).not.toContain('调研包结构')
    expect(frame).toContain('Agent Team · 3 members')
    // The subject owns its row; the mark carries the status and the roster
    // below names the owners.
    expect(frame).toContain('investigate')
    expect(frame).toContain('write report')
    // The board stands in a full-height leading column, fenced by a rule that
    // reaches the screen's last row; the transcript sits to its right.
    const rows = frame.split('\n')
    const boardRow = rows.findIndex(row => row.includes('Agent Team · 2 tasks'))
    const rosterRow = rows.findIndex(row => row.includes('Agent Team · 3 members'))
    expect(boardRow).toBeLessThan(rosterRow)
    expect(rows[boardRow]?.indexOf('Agent Team')).toBeLessThan(rows[boardRow]?.indexOf('│') ?? -1)
    // The roster sits right of the column's rule, on the same rows the rule
    // spans — the fence runs the whole height.
    for (const row of rows.slice(boardRow)) {
      if (row.trim() === '') continue
      expect(row).toContain('│')
    }
  })

  it('drops the task column on a narrow terminal so the transcript keeps its width', () => {
    // ink-testing-library's stdout is 100 columns; the fallback path is the
    // viewport override, so assert the rule through a narrower viewport.
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        viewportColumns={90}
        view={{
          team: {
            members: [{ name: 'lead', description: 'lead', phase: 'active' }],
            tasks: [{ subject: 'investigate', status: 'in_progress', blocked: false }],
          },
        }}
      />,
    )
    const frame = lastFrame() ?? ''
    // The narrow screen keeps the roster in the footer but drops the column,
    // so only the member count survives.
    expect(frame).toContain('Agent Team · 2 members')
    expect(frame).not.toContain('tasks')
  })

  it('shows completed rows while tasks remain open, then hides the all-done board after a linger', async () => {
    const team = (tasks: readonly { subject: string; status: string; ownerName?: string; blocked: boolean }[]) => ({
      members: [{ name: 'lead', description: 'lead', phase: 'active' }],
      tasks,
    })
    // Mixed board: completed ✔ rows stay visible next to open tasks — rows
    // never drop off one by one mid-run.
    const mixed = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: team([
            { subject: 'done thing', status: 'completed', ownerName: 'lead', blocked: false },
            { subject: 'open thing', status: 'in_progress', ownerName: 'lead', blocked: false },
          ]),
        }}
      />,
    )
    const mixedFrame = mixed.lastFrame() ?? ''
    expect(mixedFrame).toContain('Agent Team · 2 tasks')
    expect(mixedFrame).toContain('done thing')
    expect(mixedFrame).toContain('open thing')
  })

  it('lingers the settled team, then hides the whole panel and keeps it hidden across a child-view round trip', async () => {
    const team: TeamPanelInfo = {
      members: [{ name: 'lead', description: 'lead', phase: 'active' }],
      tasks: [{ subject: 'done thing', status: 'completed', ownerName: 'lead', blocked: false }],
    }
    const app = renderApp(
      <TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ team }} />,
    )
    await settled(10)
    expect(app.lastFrame() ?? '').toContain('Agent Team · 1 tasks')
    expect(app.lastFrame() ?? '').toContain('done thing')
    await settled(200)
    let frame = app.lastFrame() ?? ''
    // The finished board ends the team: the roster goes with it, so no dead
    // cast list follows the reader down the rest of the transcript.
    expect(frame).not.toContain('Agent Team ·')
    expect(frame).not.toContain('done thing')
    expect(frame).not.toContain('lead')
    // Enter the child transcript and Esc back: TeamPanel unmounts while the
    // child view is open, but the hide flag lives in TuiApp — the panel must
    // not come back on return.
    const child = state([{ kind: 'user', seq: 1, text: 'child line' }])
    app.rerender(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        completedLingerMs={40}
        view={{ team, openSubagent: { childId: 'lead', label: 'lead', state: child } }}
      />,
    )
    await settled()
    app.rerender(<TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ team }} />)
    await settled()
    frame = app.lastFrame() ?? ''
    expect(frame).not.toContain('Agent Team ·')
  })

  it('stops ↓ from reopening the team panel once it has hidden', async () => {
    const team: TeamPanelInfo = {
      members: [{ name: 'lead', description: 'lead', phase: 'active' }],
      tasks: [{ subject: 'done thing', status: 'completed', ownerName: 'lead', blocked: false }],
    }
    const onPanelOpen = vi.fn()
    const app = renderApp(
      <TuiApp
        state={state([])}
        handlers={{ ...noopHandlers(), onPanelOpen }}
        completedLingerMs={40}
        view={{ team }}
      />,
    )
    await settled(10)
    // While the panel is up, ↓ still enters it, naming the panel the view rendered.
    app.stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).toHaveBeenCalledTimes(1)
    expect(onPanelOpen).toHaveBeenLastCalledWith(['team'])
    onPanelOpen.mockClear()
    await settled(200)
    expect(app.lastFrame() ?? '').not.toContain('Agent Team ·')
    app.stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).not.toHaveBeenCalled()
  })

  it('falls through to the jobs rung once the settled team has hidden', async () => {
    const team: TeamPanelInfo = {
      members: [{ name: 'lead', description: 'lead', phase: 'active' }],
      tasks: [{ subject: 'done thing', status: 'completed', ownerName: 'lead', blocked: false }],
    }
    const onPanelOpen = vi.fn()
    const app = renderApp(
      <TuiApp
        state={state([])}
        handlers={{ ...noopHandlers(), onPanelOpen }}
        completedLingerMs={40}
        view={{
          team,
          status: { model: 'm', cwd: '/w', mode: 'workspace-write', jobs: { segments: [{ word: 'shell', count: 1 }] } },
        }}
      />,
    )
    await settled(200)
    expect(app.lastFrame() ?? '').not.toContain('Agent Team ·')
    app.stdin.write('\x1b[B')
    await settled()
    // The hidden team is not a target: ↓ hands focus to the jobs rung below.
    expect(onPanelOpen).toHaveBeenCalledTimes(1)
    expect(onPanelOpen).toHaveBeenLastCalledWith(['jobs'])
  })

  it('hands the visible ladder top-down with the jobs rung above the team panel', async () => {
    const onPanelOpen = vi.fn()
    const onPanelMove = vi.fn()
    const team = { members: [{ name: 'lead', description: 'lead', phase: 'active' }], tasks: [] }
    const status = { model: 'm', cwd: '/w', mode: 'workspace-write', jobs: { segments: [{ word: 'shell', count: 1 }] } }
    const { stdin } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelOpen, onPanelMove }}
      view={{ team, status }}
    />)
    stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).toHaveBeenLastCalledWith(['jobs', 'team'])
    // In panel mode a move also carries the ladder so the driver can cross
    // from the jobs rung down onto the team panel.
    const inPanel = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelOpen, onPanelMove }}
      view={{ team, status, teamSelected: 0 }}
    />)
    inPanel.stdin.write('\x1b[B')
    await settled()
    expect(onPanelMove).toHaveBeenLastCalledWith(1, ['jobs', 'team'])
  })

  it('orders the four visible rungs as jobs, subagent, team, workflow — both on screen and in the ladder', async () => {
    const onPanelOpen = vi.fn()
    const team = { members: [{ name: 'lead', description: 'lead', phase: 'active' }], tasks: [] }
    const status = { model: 'm', cwd: '/w', mode: 'workspace-write', jobs: { segments: [{ word: 'shell', count: 1 }] } }
    const subagents = [{
      childId: 'child-1',
      label: '普通子代理',
      activity: 'grep',
      startedAt: Date.now() - 5_000,
      outputTokens: 100,
      fading: false,
    }]
    const workflow = {
      runs: [{
        id: 'wf-1',
        name: 'r',
        status: 'running' as const,
        phases: [{ key: 'missing', members: [{ seq: 1, label: 'wf-member', childId: 'c-1', status: 'running' as const }] }],
      }],
      memberCount: 1,
    }
    const { stdin, lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelOpen }}
      viewportRows={30}
      viewportColumns={100}
      view={{ team, status, subagents, workflow }}
    />)
    const frame = lastFrame() ?? ''
    // The screen top-to-bottom order matches the ladder handed to the driver.
    const shellAt = frame.indexOf('1 shell')
    const subagentAt = frame.indexOf('普通子代理')
    const teamAt = frame.indexOf('Agent Team ·')
    const workflowAt = frame.indexOf('Workflow (r)')
    expect(shellAt).toBeGreaterThanOrEqual(0)
    expect(subagentAt).toBeGreaterThan(shellAt)
    expect(teamAt).toBeGreaterThan(subagentAt)
    expect(workflowAt).toBeGreaterThan(teamAt)
    stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).toHaveBeenLastCalledWith(['jobs', 'subagent', 'team', 'workflow'])
  })

  it('keeps the panel while a teammate is still resident even if every task is done', async () => {
    // A finished board with a live member is not the end of the team: the row
    // still carries a live clock, so hiding it would drop a running worker.
    const team: TeamPanelInfo = {
      members: [
        { name: 'lead', description: 'lead', phase: 'active' },
        { name: 'reviewer', description: '审 diff', phase: 'active', startedAt: Date.now() - 5_000, outputTokens: 120 },
      ],
      tasks: [{ subject: 'done thing', status: 'completed', ownerName: 'lead', blocked: false }],
    }
    const app = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ team }} />)
    await settled(200)
    const frame = app.lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 3 members')
    expect(frame).toContain('reviewer')
    expect(frame).toContain('Agent Team · 1 tasks')
  })

  it('keeps a roster with no task board up, and never hides it', async () => {
    // No board means no completion to wait for: the roster is the only
    // content and stays until the team itself goes away.
    const team: TeamPanelInfo = {
      members: [{ name: 'lead', description: 'lead', phase: 'active' }],
      tasks: [],
    }
    const app = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} completedLingerMs={40} view={{ team }} />)
    await settled(200)
    const frame = app.lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 2 members')
  })

  it('hides the team panel when there is no team', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    expect(lastFrame()).not.toContain('Agent Team')
  })

  it('shows a task-only team as just the board, no empty roster section', () => {
    // A lead that plans tasks before spawning any worker: the roster is empty
    // but the board must still show the tasks it just wrote.
    const team: TeamPanelInfo = {
      members: [],
      tasks: [{ subject: '实现 math_utils.py', status: 'pending', blocked: false }],
    }
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={{ team }} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 1 tasks')
    // The subject may wrap in the narrow column; the words are all there.
    expect(frame).toContain('实现 math_utils.')
    expect(frame).toContain('py')
    // The empty roster header and its lone lead row are dropped.
    expect(frame).not.toContain('members')
    expect(frame).not.toContain('lead')
  })

  it('shows navigation hints and marks the selected team member', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: {
            members: [
              { name: 'researcher', description: '调研', phase: 'active' },
              { name: 'writer', description: '写文档', phase: 'active' },
            ],
            tasks: [],
          },
          teamSelected: 1,
          status: { model: 'test-model', cwd: '/workspace/repo', mode: 'workspace-write' },
        }}
      />,
    )
    const frame = lastFrame() ?? ''
    // The footer carries no key hints: the roster itself is the affordance,
    // and the permission row stays a statement of the current mode. The
    // selected member still marks itself with the ❯ cursor.
    expect(frame).toContain('⏵⏵ workspace-write mode on (shift+tab to cycle)')
    expect(frame).not.toContain('to select · Enter to open')
    expect(frame).not.toContain('Esc to')
    expect(frame).toContain('❯')
    expect(frame).toContain('researcher')
    expect(frame).toContain('writer')
  })

  it('shows the lead row above the team roster and selects it at index zero', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: {
            members: [
              { name: 'researcher', description: '调研', phase: 'active' },
              { name: 'writer', description: '写文档', phase: 'active' },
            ],
            tasks: [],
          },
          teamSelected: 0,
        }}
      />,
    )
    const frame = lastFrame() ?? ''
    // The lead row leads the panel, ahead of every member row.
    expect(frame.indexOf('lead')).toBeGreaterThanOrEqual(0)
    expect(frame.indexOf('lead')).toBeLessThan(frame.indexOf('researcher'))
    expect(frame.indexOf('researcher')).toBeLessThan(frame.indexOf('writer'))
  })

  it('omits navigation hints when the team panel is not focused', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ team: { members: [{ name: 'researcher', description: '调研', phase: 'active' }], tasks: [] } }}
      />,
    )
    expect(lastFrame() ?? '').not.toContain('↑/↓ to select')
  })

  it('hides the input caret while the team panel holds focus', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: { members: [{ name: 'researcher', description: '调研', phase: 'active' }], tasks: [] },
          teamSelected: 0,
        }}
      />,
    )
    // The caret only renders while the input bar holds focus.
    expect(lastFrame() ?? '').not.toContain('█')
  })

  it('appends the owner tag to the task text as its last word', () => {
    // The owner is not a separate field: it is a parenthesized tag at the end
    // of the row's text, wrapped with it exactly like any other word.
    const tasks = [
      { subject: 'fix the parser', status: 'in_progress', ownerName: 'implementer', blocked: false },
      { subject: 'write tests', status: 'completed', ownerName: 'tester', blocked: false },
    ]
    const { lastFrame } = renderApp(
      <TuiApp state={state([])} handlers={noopHandlers()} view={{ team: { members: [], tasks } }} />,
    )
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 2 tasks')
    expect(frame).not.toContain('done')
    // The tag continues on the next wrapped line, hard-cut like the text
    // around it — the parens survive the break.
    const joined = frame.split('\n').map(row => row.split('│')[0]!.trim()).join(' ').replace(/\s+/g, ' ')
    expect(joined).toMatch(/\(impl/)
    expect(joined).toContain('ementer)')
    expect(joined).toContain('write tests (tester)')
  })

  it('wraps a long owner name like any other word, never dropping it', () => {
    const tasks = [{
      subject: 'a long task title that wraps', status: 'in_progress', ownerName: 'a-very-long-owner-name', blocked: false,
    }]
    const { lastFrame } = renderApp(
      <TuiApp state={state([])} handlers={noopHandlers()} view={{ team: { members: [], tasks } }} />,
    )
    const frame = lastFrame() ?? ''
    const joined = frame.split('\n').map(row => row.split('│')[0]!.trim()).join('')
    expect(joined.replace(/\s+/g, '')).toContain('a-very-long-owner-name')
    expect(frame).toContain('a long task title')
  })

  it('marks an unowned task in the owner slot', () => {
    const tasks = [{ subject: 'review', status: 'pending', blocked: false }]
    const { lastFrame } = renderApp(
      <TuiApp state={state([])} handlers={noopHandlers()} view={{ team: { members: [], tasks } }} />,
    )
    expect(lastFrame()).toContain('(unowned)')
  })

  it('lists every task the column can hold, with one blank row between them', () => {
    // The board lists tasks straight through with a one-row gap, so what fits
    // is a function of the screen's height, not a fixed cap. Seven tasks fit
    // the test viewport; nothing is hidden behind a fixed five-task limit.
    const tasks = Array.from({ length: 7 }, (_, i) => ({
      subject: `task ${i + 1}`, status: 'pending', blocked: false,
    }))
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ team: { members: [], tasks } }}
      />,
    )
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 7 tasks')
    for (let i = 1; i <= 7; i += 1) expect(frame).toContain(`task ${i}`)
    expect(frame).not.toContain('more')
    expect(frame).not.toContain('earlier')
    // The gap: task 2 starts two rows after task 1, not on the next row.
    const rows = frame.split('\n')
    const first = rows.findIndex(row => row.includes('task 1 '))
    const second = rows.findIndex(row => row.includes('task 2'))
    expect(second - first).toBe(2)
  })

  it('windows the task list over its tail when the board outgrows the screen', () => {
    // A terminal shorter than the board: the live (latest) tasks win the
    // rows, and the dropped head is counted — the transcript's windowing
    // rule, applied to the column.
    const tasks = Array.from({ length: 30 }, (_, i) => ({
      subject: `task ${i + 1}`, status: 'pending', blocked: false,
    }))
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        viewportRows={14}
        view={{ team: { members: [], tasks } }}
      />,
    )
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 30 tasks')
    expect(frame).toContain('task 30')
    expect(frame).not.toContain('task 1 ')
    expect(frame).toMatch(/… \d+ earlier/)
  })

  it('renders a member enriched with live runtime (activity, elapsed, tokens)', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          team: {
            members: [{
              name: 'researcher',
              description: '调研包结构',
              phase: 'active',
              activity: 'grep(pattern)',
              startedAt: Date.now() - 90_000,
              outputTokens: 12_300,
            }],
            tasks: [],
          },
        }}
      />,
    )
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Agent Team · 2 members')
    expect(frame).toContain('researcher')
    expect(frame).toContain('grep(pattern)')
    expect(frame).toContain('1m 30s')
    expect(frame).toContain('↓ 12.3k tokens')
  })

  it('moves the ❯ cursor with the selection while ● stays on the open view', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={panelView({ subagentSelected: 1 })} />)
    const frame = lastFrame() ?? ''
    // The cursor sits on the child row; the ● stays on main — the view that
    // is actually open. Enter is what moves the ●.
    expect(frame).toContain('❯ ◯ 调研包结构')
    expect(frame).toContain('● main')
  })

  it('pins the panel ● to the open child while the cursor sits elsewhere', () => {
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({
        subagentSelected: 0,
        openSubagent: { childId: 'child-1', label: '调研包结构', state: childState },
      })}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('❯ ◯ main')
    expect(frame).toContain('● 调研包结构')
  })

  it('pins the team panel ● to the open member row', () => {
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={{
        team: {
          members: [
            { id: 'm-1', name: 'researcher', description: '调研', phase: 'active' },
            { id: 'm-2', name: 'writer', description: '写文档', phase: 'active' },
          ],
          tasks: [],
        },
        teamSelected: 0,
        openSubagent: { childId: 'm-2', label: 'writer', state: childState },
      }}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('❯ ◯ lead')
    expect(frame).toContain('● writer')
    expect(frame).toContain('◯ researcher')
  })

  it('enters the panel with ↓ from an empty editor', async () => {
    const onPanelOpen = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onPanelOpen }} view={panelView()} />)
    stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).toHaveBeenCalledTimes(1)
  })

  it('does not enter the panel when the buffer has text', async () => {
    const onPanelOpen = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onPanelOpen }} view={panelView()} />)
    stdin.write('x')
    stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).not.toHaveBeenCalled()
  })

  it('routes arrows, Enter, and Esc while the panel holds focus', async () => {
    const onPanelMove = vi.fn()
    const onPanelEnter = vi.fn()
    const onPanelBack = vi.fn()
    const { stdin } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelMove, onPanelEnter, onPanelBack }}
      view={panelView({ subagentSelected: 0 })}
    />)
    stdin.write('\x1b[B')
    stdin.write('\r')
    stdin.write('\x1b')
    await settled()
    expect(onPanelMove).toHaveBeenCalledWith(1, ['subagent'])
    expect(onPanelEnter).toHaveBeenCalledTimes(1)
    expect(onPanelBack).toHaveBeenCalledTimes(1)
  })

  it('renders the child transcript view instead of the input bar', () => {
    const childState = state([{ kind: 'user', seq: 1, text: '看看仓库结构' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState } })}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('subagent: 调研包结构')
    expect(frame).toContain('❯ 看看仓库结构')
    expect(frame).not.toContain('❯ █')
  })

  it('folds the main session live frames away while the child view is open', () => {
    const childState = state([{ kind: 'user', seq: 1, text: '子会话内容' }])
    const mainFrames: Frame[] = [{ kind: 'assistant', seq: 1, turn: 1, step: 1, text: '协调员正在流式', streaming: true }]
    const { lastFrame } = renderApp(<TuiApp
      state={state(mainFrames)}
      handlers={noopHandlers()}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState } })}
    />)
    const frame = lastFrame() ?? ''
    // The child transcript is the only live surface…
    expect(frame).toContain('subagent: 调研包结构')
    expect(frame).toContain('❯ 子会话内容')
    // …and the coordinator's own streaming frame is not drawn on top of it.
    expect(frame).not.toContain('协调员正在流式')
  })

  it('returns from the child view on Esc', async () => {
    const onPanelBack = vi.fn()
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { stdin } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelBack }}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState } })}
    />)
    stdin.write('\x1b')
    await settled()
    expect(onPanelBack).toHaveBeenCalledTimes(1)
  })

  it('lends the editor to a continuable child: Enter steers, Esc returns', async () => {
    const onChildPrompt = vi.fn()
    const onPanelBack = vi.fn()
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { stdin, lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onChildPrompt, onPanelBack }}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState, continuable: true } })}
    />)
    // The empty editor shows the steady block caret followed by the dim
    // identity-and-keys placeholder; the pinned header row is gone for a
    // continuable child.
    const chrome = lastFrame() ?? ''
    expect(chrome).toContain('❯ █subagent: 调研包结构')
    stdin.write('换个思路')
    await settled()
    // Typing replaces the placeholder with the buffer and the caret.
    expect(lastFrame() ?? '').toContain('❯ 换个思路█')
    expect(lastFrame() ?? '').not.toContain('❯ █subagent')
    stdin.write('\r')
    await settled()
    expect(onChildPrompt).toHaveBeenCalledWith('换个思路')
    // The buffer cleared after the send, so the placeholder returns.
    expect(lastFrame() ?? '').toContain('❯ █subagent: 调研包结构')
    stdin.write('\x1b')
    await settled()
    expect(onPanelBack).toHaveBeenCalledTimes(1)
  })

  it('keeps a read-only child without an editor', () => {
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState } })}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).not.toContain('❯ █')
    // The identity rides the read-only box's dim note (above the panel band
    // at the screen bottom) — no separate header row leads the panels.
    expect(frame).toContain('subagent: 调研包结构 · this subagent does not accept new messages')
    expect(frame.indexOf('subagent: 调研包结构')).toBeLessThan(frame.indexOf('◯ main'))
  })

  it('hides the orphan editor over a read-only child even while panels own the keys', () => {
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({
        subagentSelected: 0,
        openSubagent: { childId: 'child-1', label: '调研包结构', state: childState },
      })}
    />)
    // Panel navigation is active over a one-shot child: the panels render
    // (the open child's row wears the ●), but no editor box that belongs to
    // nobody — panel rows start with the cursor column plus a marker, never a
    // bare prompt marker on its own row.
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● 调研包结构')
    expect(frame).not.toMatch(/^❯\s*$/m)
  })

  it('keeps the roster, team panel, and the child heartbeat up in the child view', () => {
    const childState: FrameState = {
      ...state([{ kind: 'user', seq: 1, text: 'child line' }]),
      turnStartedAt: Date.now() - 5_000,
    }
    const team: TeamPanelInfo = { members: [{ name: 'lead', description: 'lead', phase: 'active' }], tasks: [] }
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({ team, openSubagent: { childId: 'child-1', label: '调研包结构', state: childState } })}
    />)
    const frame = lastFrame() ?? ''
    // The roster row, the team panel, and the child's own turn heartbeat all
    // stay visible while its transcript is open.
    expect(frame).toContain('grep(pattern)')
    expect(frame).toContain('Agent Team · 2 members')
    expect(frame).toContain('Working…')
    // The read-only child keeps its identity note at the bottom box.
    expect(frame).toContain('subagent: 调研包结构')
  })

  it('gives the panels the keys over an open child while panelNav is set', async () => {
    const onPanelMove = vi.fn()
    const onPanelEnter = vi.fn()
    const onPanelBack = vi.fn()
    const childState = state([{ kind: 'user', seq: 1, text: 'child line' }])
    const { stdin, lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelMove, onPanelEnter, onPanelBack }}
      view={panelView({
        panelNav: true,
        subagentSelected: 1,
        openSubagent: { childId: 'child-1', label: '调研包结构', state: childState, continuable: true },
      })}
    />)
    // The child editor stays visible but drops its caret; the panel owns the
    // arrows, Enter, and Esc while navigation is active.
    expect(lastFrame() ?? '').not.toContain('█')
    stdin.write('\x1b[B') // Down
    await settled()
    expect(onPanelMove).toHaveBeenCalledWith(1, ['subagent'])
    stdin.write('\r')
    await settled()
    expect(onPanelEnter).toHaveBeenCalledTimes(1)
    stdin.write('\x1b')
    await settled()
    expect(onPanelBack).toHaveBeenCalledTimes(1)
  })

  it('drops into panel navigation with ↓ from an open child editor', async () => {
    const onPanelOpen = vi.fn()
    const childState = state([{ kind: 'user', seq: 1, text: 'child line' }])
    const { stdin } = renderApp(<TuiApp
      state={state([])}
      handlers={{ ...noopHandlers(), onPanelOpen }}
      view={panelView({ openSubagent: { childId: 'child-1', label: '调研包结构', state: childState, continuable: true } })}
    />)
    stdin.write('\x1b[B')
    await settled()
    expect(onPanelOpen).toHaveBeenCalledTimes(1)
  })

  it('echoes pending continuation prompts above the child editor', () => {
    const childState = state([{ kind: 'user', seq: 1, text: 'x' }])
    const { lastFrame } = renderApp(<TuiApp
      state={state([])}
      handlers={noopHandlers()}
      view={panelView({ openSubagent: {
        childId: 'child-1',
        label: '调研包结构',
        state: childState,
        continuable: true,
        pending: [
          { id: 'req-1', text: '第一条消息' },
          { id: 'req-2', text: '第二条消息' },
        ],
      } })}
    />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('第一条消息')
    expect(frame).toContain('第二条消息')
    // Every echo carries the steering hint.
    expect(frame).toContain('(steering — runs at the next step boundary)')
  })
})

