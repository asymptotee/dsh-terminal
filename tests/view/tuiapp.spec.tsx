/** TuiApp rendering: transcript frames, the fullscreen window, and the chrome band. */

import { describe, expect, it, vi } from 'vitest'
import chalk from 'chalk'
import os from 'node:os'
import stringWidth from 'string-width'
import { Box } from 'ink'
import { TuiApp, padToWidth, truncateToWidth } from '../../src/view/renderer.tsx'
import type { RenderView } from '../../src/view/renderer.tsx'
import { FrameRow } from '../../src/view/transcript.tsx'
import type { Frame, FrameState } from '../../src/fold/frames.ts'
import { noopHandlers, openShellRun, renderApp, renderRaw, settled, state } from '../helpers/render.tsx'

describe('TuiApp rendering', () => {
  it('renders the empty stream with the input marker', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    expect(lastFrame()).toContain('❯ █')
  })

  it('renders user echoes, assistant text, and streaming frames in order', () => {
    const frames: Frame[] = [
      { kind: 'user', seq: 1, text: 'hello' },
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: 'Hel', streaming: true },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('❯ hello')
    expect(frame).toContain('● Hel')
    expect(frame.indexOf('❯ hello')).toBeLessThan(frame.indexOf('● Hel'))
  })

  it('keeps exactly one blank row around the expanded thought box in both frame shapes', () => {
    const thinking = { text: 'reasoning prose', startedAt: Date.now(), seconds: 9 }
    // The settled box only shows while the click toggle has it open, so the
    // spacing invariant is asserted through FrameRow with the toggle on, in
    // the same one-row-margin wrapper the transcript list uses.
    const expanded = (frame: Frame) => (
      <Box flexDirection="column" marginBottom={1}>
        <FrameRow frame={frame} approvalCallId={undefined} thinkingExpanded thinkingHovered={false} />
      </Box>
    )
    // Thinking + text: one breathing row between the reasoning and the text.
    const first = renderApp(expanded({ kind: 'assistant', seq: 1, turn: 1, step: 1, text: 'Here we go', streaming: false, thinking }))
    let lines = (first.lastFrame() ?? '').split('\n')
    // The open block is the reasoning alone (no header); it fits one line.
    let border = lines.findIndex(line => line.includes('reasoning prose'))
    let next = lines.findIndex(line => line.includes('● Here we go'))
    expect(next - border).toBe(2)
    // Thinking without text: the reasoning ends the frame, and only the frame
    // wrapper's margin separates it from the next call — not margin doubled.
    const second = renderApp(
      <Box flexDirection="column">
        {expanded({ kind: 'assistant', seq: 1, turn: 1, step: 1, text: '', streaming: false, thinking })}
        {expanded({ kind: 'tool', seq: 2, turn: 1, step: 1, callId: 'c1', name: 'bash', args: {}, call: { card: 'terminal', title: 'ls' } })}
      </Box>,
    )
    lines = (second.lastFrame() ?? '').split('\n')
    border = lines.findIndex(line => line.includes('reasoning prose'))
    next = lines.findIndex(line => line.includes('● Bash(ls)'))
    expect(next - border).toBe(2)
  })

  it('collapses trailing newlines of assistant text to the single frame margin', async () => {
    // A settled call so the episode path is not what is under test here: this
    // asserts the assistant frame's own trailing-newline handling.
    const frames: Frame[] = [
      { kind: 'assistant', seq: 1, turn: 1, step: 1, text: 'Hello there\n\n\n', streaming: false },
      { kind: 'tool', seq: 2, turn: 1, step: 1, callId: 'c1', name: 'bash', args: {}, call: { card: 'terminal', title: 'ls' }, result: { card: 'terminal', output: 'a.txt' } },
    ]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = app.lastFrame() ?? ''
    // Exactly one blank line — the frame wrapper's margin — between the text
    // and the next row; the model's trailing newlines render nothing.
    expect(frame).toContain('● Hello there\n\n  Ran 1 shell command')
    expect(frame).not.toContain('Hello there\n\n\n')
  })

  it('separates frames with a blank line', () => {
    const frames: Frame[] = [
      { kind: 'user', seq: 1, text: 'hello' },
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: 'answer', streaming: false },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    // The user echo pads its line to full width, so allow trailing spaces.
    expect(lastFrame()).toMatch(/❯ hello.*\n\n+● answer/)
  })

  it('folds a multiline invocation into a one-line semicolon summary', async () => {
    // A running shell call renders on the episode's `⎿` line without the
    // `Bash(…)` wrapper; the fold is what keeps it to one row.
    const frames: Frame[] = [{
      kind: 'tool', seq: 1, turn: 1, step: 1, callId: 'c1', name: 'bash',
      args: { command: 'set -x\ncd /work\nmkdir smoke' },
      call: { card: 'terminal', title: 'set -x\ncd /work\nmkdir smoke' },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    expect(await settled(60) ?? app.lastFrame()).toBeDefined()
    // Newlines fold to `; ` — shell one-liner reading, the same fold the
    // panel activity uses — and the short fold renders complete, unclamped.
    expect(app.lastFrame() ?? '').toContain('  ⎿  set -x; cd /work; mkdir smoke')
  })

  it('folds a multiline invocation and shows the whole fold, wrapped', async () => {
    const script = Array.from({ length: 8 }, (_, i) => `step number ${i + 1} runs`).join('\n')
    const frames: Frame[] = [{
      kind: 'tool', seq: 1, turn: 1, step: 1, callId: 'c1', name: 'bash',
      args: { command: script },
      call: { card: 'terminal', title: script },
    }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    await settled(60)
    // Folded to `; ` — and the whole fold shows, wrapping at the width; no
    // ellipsis, no hidden steps, no ctrl+o.
    const frame = lastFrame() ?? ''
    expect(frame).toContain('  ⎿  step number 1 runs; step number 2 runs')
    expect(frame).toContain('step number 8 runs')
    expect(frame).not.toContain('…')
  })

  it('echoes a multi-line user message aligned under the prompt', () => {
    const frames: Frame[] = [{ kind: 'user', seq: 1, text: 'line one\nline two' }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const rows = (lastFrame() ?? '').split('\n')
    const one = rows.findIndex(row => row.includes('line one'))
    const two = rows.findIndex(row => row.includes('line two'))
    // The marker leads the first line; the continuation indents to align.
    expect(rows[one]).toContain('❯ line one')
    expect(rows[two]).toContain('  line two')
  })

  it('pads content to the terminal width by display columns', () => {
    // CJK counts double: '你好 hi' is 2+2+1+2 = 7 columns, padded out to 20.
    expect(stringWidth(padToWidth('你好 hi', 20))).toBe(20)
    // The prompt marker plus a short message pads to the full row width.
    expect(stringWidth(padToWidth('❯ hi', 100))).toBe(100)
    // Content already past the target is returned unchanged (no negative pad).
    expect(padToWidth('x'.repeat(30), 20)).toBe('x'.repeat(30))
  })

  it('truncates text to a display-width budget with an ellipsis', () => {
    expect(truncateToWidth('abcdef', 10)).toBe('abcdef')   // fits: unchanged
    expect(truncateToWidth('abcdef', 4)).toBe('abc…')      // cut to 3 + ellipsis
    // CJK counts double, so the cut respects display width, not char count.
    expect(stringWidth(truncateToWidth('你好你好', 5))).toBeLessThanOrEqual(5)
    expect(truncateToWidth('anything', 0)).toBe('')        // no room: empty
  })

  const agentFrame = (callId: string, description: string, prompt: string, settled = true): Frame => ({
    kind: 'tool', seq: 5, turn: 1, step: 1, callId, name: 'subagent',
    args: { description, prompt },
    call: { card: 'generic', title: description, rawInput: {} },
    ...settled ? { resultContent: [{ type: 'text', text: 'started' }] } : {},
  })

  /** A settled `skill` call whose result is the model-facing envelope the
   *  upstream tool renders, attribute-escaped the way `renderSkillContent`
   *  emits it. */
  const skillFrame = (callId: string, name: string, instructions: readonly string[]): Frame => ({
    kind: 'tool', seq: 5, turn: 1, step: 1, callId, name: 'skill',
    args: { name },
    call: { card: 'generic', title: `Load skill ${name}`, kind: 'read', rawInput: name } as never,
    resultContent: [{
      type: 'text',
      text: [
        `<skill_content name="${name}">`,
        '<skill_resources>',
        'Base directory for this skill: /tmp/skills/' + name,
        '</skill_resources>',
        '',
        '<skill_instructions>',
        ...instructions,
        '</skill_instructions>',
        '</skill_content>',
      ].join('\n'),
    }],
  })

  /** The same frame with the attribute-escaped name a skill carrying a quote
   *  would produce. */
  const escapedNameFrame = (): Frame => ({
    kind: 'tool', seq: 6, turn: 1, step: 1, callId: 'c9', name: 'skill',
    args: { name: 'a"b' },
    call: { card: 'generic', title: 'Load skill a"b', kind: 'read', rawInput: 'a"b' } as never,
    resultContent: [{ type: 'text', text: '<skill_content name="a&quot;b">\n<skill_instructions>\nx\n</skill_instructions>\n</skill_content>' }],
  })

  it('counts agent-control calls in the episode sentence and shows the original cards when opened', async () => {
    const call = (seq: number, name: string, args: Record<string, unknown>): Frame => ({
      kind: 'tool', seq, turn: 1, step: 1, callId: `ac-${seq}`, name,
      args, call: { card: 'generic', title: name, rawInput: args },
      resultContent: [{ type: 'text', text: 'ok' }],
    })
    const frames = [
      call(1, 'list_agents', {}),
      call(2, 'send_message', { agent_id: 'child-1', message: '再看看有没有别的脚本' }),
      call(3, 'interrupt_agent', { agent_id: 'child-2' }),
    ]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    await settled(60)
    let text = app.lastFrame() ?? ''
    // Collapsed: one episode sentence, one operation each.
    expect(text).toContain('Ran 3 agent operations')
    // Opened: the original tool cards, in order.
    const row = text.split('\n').findIndex(line => line.includes('Ran 3 agent operations'))
    app.stdin.write(`\x1b[<0;3;${row + 1}M`)
    await settled(80)
    text = app.lastFrame() ?? ''
    expect(text).toContain('● List_agents(list_agents)')
    expect(text).toContain('● Send_message(send_message)')
    expect(text).toContain('● Interrupt_agent(interrupt_agent)')
  })

  it('folds an agent message to a dim account and opens its body on click', async () => {
    const message: Frame = {
      kind: 'notice', seq: 9,
      summary: 'Message from agent "summarizer"',
      body: '【ten-lines.sh 总结】\n一、脚本做什么\n连续 10 条 echo。',
      agentMessage: true,
    }
    const app = renderApp(<TuiApp state={state([message])} handlers={noopHandlers()} viewportRows={24} />)
    await settled(60)
    let text = app.lastFrame() ?? ''
    // Collapsed: the dim account alone — no dot, no connector, no body.
    expect(text).toContain('Message from agent "summarizer"')
    // Two columns off the left edge, the transcript's shared lead.
    expect(text.split('\n').find(line => line.includes('Message from agent'))?.startsWith('  Message from agent')).toBe(true)
    expect(text).not.toContain('●')
    expect(text).not.toContain('⎿')
    expect(text).not.toContain('ten-lines.sh 总结')
    // A click opens the body (no account line, no connector).
    const row = text.split('\n').findIndex(line => line.includes('Message from agent'))
    const expandCount = app.frames.length
    app.stdin.write(`\x1b[<0;3;${row + 1}M`)
    await settled(80)
    text = app.lastFrame() ?? ''
    expect(text).toContain('【ten-lines.sh 总结】')
    expect(text).toContain('一、脚本做什么')
    expect(text).not.toContain('Message from agent')
    expect(text).not.toContain('⎿')
    // The body keeps the two-column lead too.
    expect(text.split('\n').find(line => line.includes('【ten-lines.sh 总结】'))?.startsWith('  ')).toBe(true)
    expect(app.frames.length - expandCount).toBe(1)
    // A second click folds it back.
    const bodyRow = text.split('\n').findIndex(line => line.includes('一、脚本做什么'))
    app.stdin.write(`\x1b[<0;3;${bodyRow + 1}M`)
    await settled(80)
    expect(app.lastFrame()).toContain('Message from agent "summarizer"')
  })

  it('folds an agent call into the episode and opens to its original card', async () => {
    const list = agentFrame('sa1', '探索 ten-lines.sh', '阅读 ten-lines.sh 的完整内容。')
    const app = renderApp(<TuiApp state={state([list])} handlers={noopHandlers()} viewportRows={24} />)
    await settled(60)
    let text = app.lastFrame() ?? ''
    // Collapsed: the episode sentence counts the operation like a shell call.
    expect(text).toContain('Ran 1 agent operation')
    expect(text).not.toContain('阅读 ten-lines.sh')
    // Opened: the original tool card.
    const row = text.split('\n').findIndex(line => line.includes('Ran 1 agent operation'))
    app.stdin.write(`\x1b[<0;3;${row + 1}M`)
    await settled(80)
    text = app.lastFrame() ?? ''
    expect(text).toContain('● Subagent(探索 ten-lines.sh)')
  })

  it('keeps a failed delegation as the unfolded error card', async () => {
    const failedFrame: Frame = {
      kind: 'tool', seq: 5, turn: 1, step: 1, callId: 'sa2', name: 'subagent',
      args: { description: '调研包结构', prompt: '调研包结构并报告。' },
      call: { card: 'generic', title: '调研包结构', rawInput: {} },
      resultContent: [{ type: 'text', text: 'failed: cannot resolve the child LLM route' }],
      isError: true,
    }
    const { lastFrame } = renderApp(<TuiApp state={state([failedFrame])} handlers={noopHandlers()} />)
    // The failure stays the standard red card — no folded sentence.
    expect(lastFrame()).toContain('Subagent(调研包结构)')
    expect(lastFrame()).toContain('failed: cannot resolve the child LLM route')
    expect(lastFrame()).not.toContain('Launched 1 agent')
  })

  it('shows a long tool invocation whole, wrapping with a hanging indent', async () => {
    const longCmd = 'echo ' + 'x'.repeat(150)
    const frames: Frame[] = [{
      kind: 'tool', seq: 1, turn: 1, step: 1, callId: 'c1', name: 'bash',
      args: { command: longCmd }, call: { card: 'terminal', title: longCmd },
      result: { card: 'terminal', output: 'ok' },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    expect(await openShellRun(app)).toBe(true)
    // The invocation wraps at the terminal width — no ellipsis, no clamp.
    expect(app.lastFrame()).not.toContain('…')
    // The call line spans several physical rows: the wrapped continuation
    // carries the full x run across them, each row hanging-indented under
    // the call's own first content column (`● Bash(` — 7 columns).
    const rows = (app.lastFrame() ?? '').split('\n').filter(row => row.includes('x'))
    expect(rows.length).toBeGreaterThan(1)
    expect(rows[0]).toContain('● Bash(echo ')
    for (const row of rows.slice(1)) {
      expect(row.startsWith(' '.repeat(7))).toBe(true)
    }
  })

  it('renders a message committed mid-step as a steering echo', () => {
    const view: RenderView = { pendingUser: [{ id: 'm1', text: 'wake pro-jsonl' }] }
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={view} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('❯ wake pro-jsonl')
    expect(frame).toContain('steering')
  })

  it('aligns a multi-line steering echo under the prompt', () => {
    const view: RenderView = { pendingUser: [{ id: 'm2', text: 'line one\nline two' }] }
    const { lastFrame } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} view={view} />)
    const rows = (lastFrame() ?? '').split('\n')
    const one = rows.findIndex(row => row.includes('line one'))
    const two = rows.findIndex(row => row.includes('line two'))
    expect(rows[one]).toContain('❯ line one')
    expect(rows[two]).toContain('  line two')
  })

  it('renders a markdown table as an aligned bordered grid', () => {
    const text = [
      '任务板：',
      '| 任务 | ID | 就绪 |',
      '| --- | --- | --- |',
      '| 任务A：分析架构 | task-1 | ✅ |',
      '| 任务B | task-2 | ✅ |',
    ].join('\n')
    const frames: Frame[] = [{ kind: 'assistant', seq: 1, turn: 1, step: 1, text, streaming: false }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    const rows = frame.split('\n')
    const top = (rows.find(row => row.includes('┌')) ?? '').trim()
    const mid = (rows.find(row => row.includes('├')) ?? '').trim()
    const bottom = (rows.find(row => row.includes('└')) ?? '').trim()
    expect(top).not.toBe('')
    // Every horizontal rule spans the same display width, so CJK columns align.
    expect(stringWidth(top)).toBe(stringWidth(mid))
    expect(stringWidth(top)).toBe(stringWidth(bottom))
    // Two body rows get a rule between them, so adjacent rows stay separated:
    // one rule under the header plus one between the two body rows.
    expect(rows.filter(row => row.includes('├'))).toHaveLength(2)
    // Cells render; the raw separator row is consumed, not shown as pipes.
    expect(frame).toContain('task-1')
    expect(frame).not.toContain('| --- |')
  })

  it('keeps inline markdown inside a table cell and still aligns the column', async () => {
    // Cells used to render as raw strings: a `code` cell showed its backticks
    // and a **bold** cell its asterisks. The markers now style the run and are
    // measured away, so the border columns stay even.
    const text = [
      '| 命令 | 说明 |',
      '| --- | --- |',
      '| `python3 -m unittest discover -s tests -t .` | 跑测试 |',
      '| **pnpm test** | 快速 |',
    ].join('\n')
    const frames: Frame[] = [{ kind: 'assistant', seq: 1, turn: 1, step: 1, text, streaming: false }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    await settled(60)
    const plain = app.lastFrame() ?? ''
    // Markers gone, text intact, columns aligned.
    expect(plain).not.toContain('`')
    expect(plain).not.toContain('**')
    expect(plain).toContain('│ python3 -m unittest discover -s tests -t . │ 跑测试 │')
    expect(plain).toContain('│ pnpm test')
    // The code run and the bold run carry their styles.
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
      expect(raw).toMatch(/\u001b\[38;2;165;216;255mpython3 -m unittest/)
      expect(raw).toMatch(/\u001b\[1mpnpm test\u001b\[22m/)
    } finally {
      chalk.level = previous
    }
  })

it('leaves a lone pipe line as plain text when no separator row follows', () => {
    const frames: Frame[] = [{ kind: 'assistant', seq: 1, turn: 1, step: 1, text: 'a | b', streaming: false }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('a | b')
    expect(frame).not.toContain('┌')
  })

  it('renders the goal settlement as a plain ● row, not the dim message treatment', async () => {
    const frames: Frame[] = [{ kind: 'notice', seq: 1, summary: 'Goal complete: 延时10秒钟', goalNotice: true }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const text = app.lastFrame() ?? ''
    expect(text).toContain('● Goal complete: 延时10秒钟')
    // Not the dim "message from elsewhere" account: the row is a normal ● line.
    const row = text.split('\n').find(line => line.includes('Goal complete')) ?? ''
    expect(row.trimStart().startsWith('●')).toBe(true)
    // No body to open, so a click changes nothing.
    const before = app.frames.length
    app.stdin.write('\x1b[<0;3;1M')
    await settled(60)
    expect(app.frames.length).toBe(before)
  })

  it('renders a notice frame with its account line and whole body', () => {
    const frames: Frame[] = [
      { kind: 'notice', seq: 1, summary: 'Background subagent child-1 finished.', body: 'a\nb\nc\nd\ne\nf\ng\nh' },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● Background subagent child-1 finished.')
    // Output shows in full — every body line, no expand hint.
    expect(frame).toContain('⎿  a')
    expect(frame).toContain('h')
    expect(frame).not.toContain('more lines')
  })

  it('renders a notice frame without a body as just its account line', () => {
    const frames: Frame[] = [
      { kind: 'notice', seq: 1, summary: 'Background subagent child-1 settled.' },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● Background subagent child-1 settled.')
    expect(frame).not.toContain('⎿')
  })

  it('tints only the settlement marker for non-routine endings', () => {
    // #51cf66 / #ffd43b / red — the marker carries the state; the summary
    // text keeps the terminal default foreground so long notices stay calm.
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = (tone?: 'warn' | 'error') => renderRaw(<TuiApp
        state={state([{
          kind: 'notice', seq: 1, summary: 'Background subagent child-1 ran out of room before it finished.',
          ...tone === undefined ? {} : { settlementTone: tone },
        }])}
        handlers={noopHandlers()}
      />)
      expect(raw(undefined)).toMatch(/\u001b\[38;2;81;207;102m●\u001b\[39m Background subagent/)
      expect(raw('warn')).toMatch(/\u001b\[38;2;255;212;59m●\u001b\[39m Background subagent/)
      expect(raw('error')).toMatch(/\u001b\[31m●\u001b\[39m Background subagent/)
      // The text itself carries no foreground color of its own.
      expect(raw('warn')).not.toMatch(/\[38;2;255;212;59m[^\u001b]*ran out of room/)
    } finally {
      chalk.level = previous
    }
  })

  it('puts the assistant marker on the first non-empty line, not a leading newline', () => {
    const frames: Frame[] = [
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: '\nanswer', streaming: false },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● answer')
    expect(frame).not.toContain('●\n')
  })

  it('renders bold markdown without the asterisk markers', () => {
    const frames: Frame[] = [
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: '现在是 **2026年8月26日** 星期三', streaming: false },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('2026年8月26日')
    expect(frame).not.toContain('**')
    expect(frame).not.toContain('*2026')
  })

  it('renders inline code and headings without their markers', () => {
    const frames: Frame[] = [
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: '# 标题\n运行 `pnpm test` 验证', streaming: false },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● 标题')
    expect(frame).not.toContain('# 标题')
    expect(frame).toContain('pnpm test')
    expect(frame).not.toContain('`')
  })

  it('renders nothing for an assistant frame with only whitespace', () => {
    const frames: Frame[] = [
      { kind: 'assistant', seq: 2, turn: 1, step: 1, text: '\n', streaming: false },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    expect(lastFrame()).not.toContain('●')
  })

  // Settled thinking collapses to the one dim line; the click-to-expand state
  // is the renderer's, so the expanded body is asserted through FrameRow with
  // the toggle on.
  function thinkingFrame(text: string, over?: Partial<Extract<Frame, { kind: 'assistant' }>>): Frame {
    return {
      kind: 'assistant',
      seq: 2,
      turn: 1,
      step: 1,
      text: 'answer',
      streaming: false,
      thinking: { text, startedAt: 0, seconds: 4 },
      ...over,
    }
  }
  function expandedRow(frame: Frame) {
    return <FrameRow frame={frame} approvalCallId={undefined} thinkingExpanded thinkingHovered={false} />
  }

  it('collapses settled thinking to the dim Thought-for line alone', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([thinkingFrame('first idea\nsecond idea')])} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The collapsed row carries no dot and no reasoning, sits on the body
    // text's column (two in, where the live dot's label was), and still
    // precedes the visible text, mirroring the model's order.
    expect(frame).toContain('  Thought for 4s')
    expect(frame.indexOf('Thought for 4s')).toBeLessThan(frame.indexOf('● answer'))
    expect(frame).not.toContain('● Thought')
    expect(frame).not.toContain('first idea')
    expect(frame).not.toContain('second idea')
    expect(frame).not.toContain('⎿')
  })

  it('registers the thinking block element through the ref for hit-testing', () => {
    const ref = vi.fn()
    renderApp(<FrameRow frame={thinkingFrame('reasoning prose')} approvalCallId={undefined} thinkingExpanded={false} thinkingHovered={false} thinkingRef={ref} />)
    expect(ref).toHaveBeenCalled()
    expect(ref.mock.calls.some(call => call[0] != null)).toBe(true)
  })

  it('keeps the live reasoning visible with the blinking dot', () => {
    const frames: Frame[] = [thinkingFrame('live idea', { streaming: true, text: '', thinking: { text: 'live idea', startedAt: 0, seconds: 1 } })]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● Thinking for 1s')
    // The live window hangs on a rule aligned to the header's text column.
    expect(frame).toContain('  │ live idea')
  })

  it('windows the live reasoning box to the latest lines', () => {
    const text = Array.from({ length: 10 }, (_, i) => `idea ${i + 1}`).join('\n')
    const frames: Frame[] = [thinkingFrame(text, { streaming: true, text: '', thinking: { text, startedAt: 0, seconds: 4 } })]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The streaming box is fixed-height: the latest rows scroll through it.
    expect(frame).toContain('idea 6')
    expect(frame).toContain('idea 10')
    expect(frame).not.toContain('idea 1\n')
    expect(frame).not.toContain('idea 5')
  })

  it('shows the whole reasoning when the settled block is expanded', () => {
    const text = Array.from({ length: 10 }, (_, i) => `idea ${i + 1}`).join('\n')
    const { lastFrame } = renderApp(expandedRow(thinkingFrame(text)))
    const frame = lastFrame() ?? ''
    // The open block is the reasoning alone — the header stays collapsed —
    // and it is the reasoning in full: the live window scrolled past more
    // than it held, so the deliberate expand must not hand back less.
    expect(frame).not.toContain('Thought for')
    expect(frame).toContain('idea 1\n')
    expect(frame).toContain('idea 5')
    expect(frame).toContain('idea 10')
  })

  it('paints the expanded reasoning on the same band an opened episode uses', async () => {
    // Both kinds of reveal are the same device, so the opened block wears the
    // episode body's `#303030` across the full width. ink fills the band cell
    // by cell through chalk, so the assertion reads the raw escapes.
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(expandedRow(thinkingFrame('one short line')))
      const band = raw.split('\n').find(line => line.includes('one short line')) ?? ''
      expect(band).toContain('[48;2;48;48;48m')
      // Content this short can only reach the terminal edge by the fill.
      expect(band).toMatch(/\s{60,}\u001b\[49m\s*$/)
      // The live stream is not a recalled block: it keeps its plain surface.
      const live = renderRaw(
        <FrameRow
          frame={thinkingFrame('live idea', { streaming: true, text: '', thinking: { text: 'live idea', startedAt: 0, seconds: 1 } })}
          approvalCallId={undefined}
          thinkingExpanded={false}
          thinkingHovered={false}
        />,
      )
      expect(live).not.toContain('[48;2;48;48;48m')
    } finally {
      chalk.level = previous
    }
  })

  it('keeps an empty reasoning paragraph occupying its row when expanded', () => {
    const { lastFrame } = renderApp(expandedRow(thinkingFrame('para one\n\npara two')))
    const lines = (lastFrame() ?? '').split('\n')
    const first = lines.findIndex(line => line.includes('para one'))
    const second = lines.findIndex(line => line.includes('para two'))
    // The blank paragraph between them keeps its row: a collapsed empty Text
    // would drop the break AND desynchronize the toggle's height prediction
    // (the real-machine flash this guards against).
    expect(second - first).toBe(2)
  })

  it('wraps wide CJK reasoning by display width, never past the rule', () => {
    const cjk = '思'.repeat(60) // 120 display columns at two per character
    const frames: Frame[] = [thinkingFrame(cjk, { streaming: true, text: '', thinking: { text: cjk, startedAt: 0, seconds: 1 } })]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const rows = (lastFrame() ?? '').split('\n').filter(line => line.includes('思'))
    // 120 columns at the 96-column live budget wrap into exactly two rows,
    // each led by the rule: a char-count wrap would overflow the budget and
    // ink's own re-wrap would strand the excess on the rule's column.
    expect(rows).toHaveLength(2)
    expect(rows.every(row => row.trimStart().startsWith('│'))).toBe(true)
  })

  it('wraps long reasoning lines into full-width rows without clipping', () => {
    const long = 'x'.repeat(200)
    const { lastFrame } = renderApp(expandedRow(thinkingFrame(long, { thinking: { text: long, startedAt: 0, seconds: 1 } })))
    const frame = lastFrame() ?? ''
    // 200 columns at the width-minus-2 content column (the body's own
    // indent) wrap into three physical rows, the whole text visible, no clip
    // marker.
    const inside = frame.split('\n').filter(line => line.includes('x'))
    expect(inside).toHaveLength(3)
    expect(frame).not.toContain('…')
    expect(frame).toContain('x'.repeat(98))
    expect(frame).toContain('x'.repeat(4))
  })

  it('sizes the thought window to the reasoning length below the cap', () => {
    const { lastFrame } = renderApp(expandedRow(thinkingFrame('only two')))
    const inside = (lastFrame() ?? '').split('\n').filter(line => line.includes('only two'))
    expect(inside).toHaveLength(1)
  })

  it('shows the whole reasoning when it fits the window', () => {
    const { lastFrame } = renderApp(expandedRow(thinkingFrame('first idea\nsecond idea')))
    const frame = lastFrame() ?? ''
    expect(frame).not.toContain('Thought for')
    expect(frame).toContain('first idea')
    expect(frame).toContain('second idea')
  })

  it('keeps only the collapsed header when the visible text is empty', () => {
    const frames: Frame[] = [thinkingFrame('deep thought', { text: '\n', thinking: { text: 'deep thought', startedAt: 0, seconds: 2 } })]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Thought for 2s')
    expect(frame).not.toContain('deep thought')
    expect(frame).not.toContain('●\n')
  })

  it('renders a terminal tool card with command, output, and exit pill', async () => {
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 3,
      turn: 1,
      step: 1,
      callId: 'c1',
      name: 'bash',
      args: { command: 'ls' },
      call: { card: 'terminal', title: 'ls' },
      result: { card: 'terminal', output: 'a.txt\n', exitCode: 0 },
    }]
    // A tall viewport: the revealed card must fit, or the transcript scrolls
    // it out of view and the assertion reads an empty window.
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    // A settled call starts folded behind its count row.
    expect(app.lastFrame()).toContain('Ran 1 shell command')
    expect(await openShellRun(app)).toBe(true)
    const frame = app.lastFrame() ?? ''
    expect(frame).toContain('● Bash(ls)')
    expect(frame).toContain('⎿  a.txt')
  })

  it('shows a sibling tool result that lands after a newer frame has overtaken it', async () => {
    // Both calls are pending, so each keeps its own card: the episode path
    // only folds settled calls, and this test is about the orphan-result
    // reconciliation.
    const first: Frame = {
      kind: 'tool', seq: 3, turn: 1, step: 1, callId: 'c1', name: 'subagent',
      args: { description: '调查 subagent 包结构' },
      call: { card: 'generic', title: '调查 subagent 包结构' },
    }
    const second: Frame = {
      kind: 'tool', seq: 4, turn: 1, step: 1, callId: 'c2', name: 'subagent',
      args: { description: '统计仓库包数量' },
      call: { card: 'generic', title: '统计仓库包数量' },
    }
    const { lastFrame, rerender } = renderApp(<TuiApp state={state([first, second])} handlers={noopHandlers()} />)
    await settled()
    // Both delegation calls are consecutive and in flight: they join one
    // episode, whose sentence counts the operations.
    expect(lastFrame()).toContain('Running 2 agent operations')
    const settledFirst: Frame = { ...first, resultContent: [{ type: 'text', text: 'started subagent child-1' }] }
    rerender(<TuiApp state={state([settledFirst, second])} handlers={noopHandlers()} />)
    await settled()
    // The result attached to ITS OWN call: the sibling is still pending, so
    // the episode still reads the present tense — a result that had landed on
    // the sibling (or gone missing) could not leave exactly one of the pair
    // open.
    expect(lastFrame()).toContain('Running 2 agent operations')
    // Settle the sibling too: the episode closes to the past tense.
    const settledSecond: Frame = { ...second, resultContent: [{ type: 'text', text: 'started subagent child-2' }] }
    rerender(<TuiApp state={state([settledFirst, settledSecond])} handlers={noopHandlers()} />)
    await settled()
    expect(lastFrame()).toContain('Ran 2 agent operations')
  })

  it('aligns continuation output lines under the connector text', async () => {
    const frames: Frame[] = [{
      kind: 'tool', seq: 5, turn: 1, step: 1, callId: 'c3', name: 'bash',
      args: { command: 'ls' },
      call: { card: 'terminal', title: 'ls' },
      result: { card: 'terminal', output: 'a.txt\nb.txt\n', exitCode: 0 },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    expect(await openShellRun(app)).toBe(true)
    const frame = app.lastFrame() ?? ''
    expect(frame).toContain('  ⎿  a.txt')
    expect(frame).toContain('     b.txt')
  })

  it('renders a whole-file write as a line count and the content', () => {
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 4,
      turn: 1,
      step: 1,
      callId: 'c2',
      name: 'write',
      args: {},
      call: {
        card: 'diff',
        title: 'Write a.ts',
        diffs: [{ path: 'a.ts', oldText: null, newText: 'x\n' }],
      },
      result: {
        card: 'diff',
        title: 'Write a.ts',
        diffs: [{ path: 'a.ts', oldText: null, newText: 'x\n' }],
      },
    }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The call line names the file without the `(new)` marker: the card below
    // already states that the whole file was written.
    expect(frame).toContain('● Write(a.ts)')
    expect(frame).not.toContain('(new)')
    // The result line counts the written lines, and the content follows under
    // its line-number gutter.
    expect(frame).toContain('Wrote 1 line to a.ts')
    expect(frame).toMatch(/1 x/)
  })

  it('previews ten lines of a long write and hints at the rest', () => {
    const content = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 5,
      turn: 1,
      step: 1,
      callId: 'c3',
      name: 'write',
      args: {},
      call: { card: 'diff', title: 'Write b.ts', diffs: [{ path: 'b.ts', oldText: null, newText: content }] },
      result: { card: 'diff', title: 'Write b.ts', diffs: [{ path: 'b.ts', oldText: null, newText: content }] },
    }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={40} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Wrote 25 lines to b.ts')
    // The preview stops at the tenth line and names what it held back.
    expect(frame).toContain('line 10')
    expect(frame).not.toContain('line 11')
    expect(frame).toContain('… +15 lines')
  })

  it('reveals a long write in full on a click', async () => {
    const content = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 6,
      turn: 1,
      step: 1,
      callId: 'c4',
      name: 'write',
      args: {},
      call: { card: 'diff', title: 'Write c.ts', diffs: [{ path: 'c.ts', oldText: null, newText: content }] },
      result: { card: 'diff', title: 'Write c.ts', diffs: [{ path: 'c.ts', oldText: null, newText: content }] },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={40} />)
    await settled(60)
    let text = app.lastFrame() ?? ''
    expect(text).toContain('… +15 lines')
    // The card's own rows are the target: click the call line, which leads it.
    const row = text.split('\n').findIndex(line => line.includes('Wrote 25 lines'))
    expect(row).toBeGreaterThanOrEqual(0)
    app.stdin.write(`\x1b[<0;3;${row}M`)
    await settled(80)
    const opened = app.lastFrame() ?? ''
    expect(opened).toContain('line 25')
    expect(opened).not.toContain('… +15 lines')
    // A second click folds it back to the preview.
    const bodyRow = opened.split('\n').findIndex(line => line.includes('line 25'))
    app.stdin.write(`\x1b[<0;3;${bodyRow}M`)
    await settled(80)
    expect(app.lastFrame() ?? '').toContain('… +15 lines')
  })

  it('keeps a short write inert and styles only the gutter dim', async () => {
    const content = Array.from({ length: 4 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const frame: Frame = {
      kind: 'tool',
      seq: 7,
      turn: 1,
      step: 1,
      callId: 'c5',
      name: 'write',
      args: {},
      call: { card: 'diff', title: 'Write d.ts', diffs: [{ path: 'd.ts', oldText: null, newText: content }] },
      result: { card: 'diff', title: 'Write d.ts', diffs: [{ path: 'd.ts', oldText: null, newText: content }] },
    }
    const app = renderApp(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
    await settled(60)
    const before = app.lastFrame() ?? ''
    expect(before).toContain('Wrote 4 lines to d.ts')
    // Nothing is held back, so there is no hint row and clicking changes nothing.
    expect(before).not.toContain('… +')
    const row = before.split('\n').findIndex(line => line.includes('Wrote 4 lines'))
    app.stdin.write(`\x1b[<0;3;${row}M`)
    await settled(80)
    expect(app.lastFrame()).toBe(before)
    // The connector, the count and the line number are dim; the written text
    // itself is not — no escape wraps it, so it keeps the terminal's default
    // foreground on the plain background.
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
      expect(raw).toMatch(/\u001b\[2m  ⎿  Wrote 4 lines to d\.ts\u001b\[22m/)
      expect(raw).toMatch(/\u001b\[2m     1 \u001b\[22mline 1/)
    } finally {
      chalk.level = previous
    }
  })

  it('renders a loaded skill as one summary row, not the model-facing envelope', () => {
    const frame = skillFrame('c6', 'repo-triage', ['# Repository triage', '', 'Answer four questions.'])
    const { lastFrame } = renderApp(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
    const text = lastFrame() ?? ''
    // The call line names the skill once: the `Load skill ` prefix the tool's
    // own presentation adds would restate the `Skill(` label beside it.
    expect(text).toContain('● Skill(repo-triage)')
    // The summary states which skill was loaded; the XML envelope never
    // reaches the screen.
    expect(text).toContain('Loaded skill "repo-triage"')
    expect(text).not.toContain('· 3 lines')
    expect(text).not.toContain('<skill_content')
    expect(text).not.toContain('<skill_instructions>')
    // The instructions are the model's reading, not a transcript body.
    expect(text).not.toContain('Answer four questions.')
  })

  it('keeps a skill card inert to a click', async () => {
    const frame = skillFrame('c7', 'repo-triage', ['# Repository triage', '', 'Answer four questions.'])
    const app = renderApp(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={40} />)
    await settled(60)
    const before = app.lastFrame() ?? ''
    const row = before.split('\n').findIndex(line => line.includes('Loaded skill "repo-triage"'))
    expect(row).toBeGreaterThanOrEqual(0)
    app.stdin.write(`\x1b[<0;3;${row}M`)
    await settled(80)
    // A skill card has no body to toggle: the click changes nothing.
    expect(app.lastFrame()).toBe(before)
  })

  it('unescapes the skill name the envelope attribute carries', () => {
    const { lastFrame } = renderApp(<TuiApp state={state([escapedNameFrame()])} handlers={noopHandlers()} viewportRows={30} />)
    expect(lastFrame() ?? '').toContain('Loaded skill "a"b"')
  })

  it('falls back to the raw block when a skill result is not the envelope', () => {
    const frame: Frame = {
      kind: 'tool',
      seq: 31,
      turn: 1,
      step: 1,
      callId: 'c8',
      name: 'skill',
      args: { name: 'gone' },
      call: { card: 'generic', title: 'Load skill gone', kind: 'read', rawInput: 'gone' } as never,
      resultContent: [{ type: 'text', text: 'skill "gone" is unknown or no longer available' }],
      isError: true,
    }
    const { lastFrame } = renderApp(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
    const text = lastFrame() ?? ''
    // An error keeps the ordinary result block, in red, with no summary row.
    expect(text).not.toContain('Loaded skill')
    expect(text).toContain('is unknown or no longer available')
  })

  it('renders long tool output whole, with no expand hint', async () => {
    const long = Array.from({ length: 35 }, (_, i) => `line ${i + 1}`).join('\n')
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 9,
      turn: 1,
      step: 1,
      callId: 'c4',
      name: 'bash',
      args: { command: 'seq 35' },
      call: { card: 'terminal', title: 'seq 35' },
      result: { card: 'terminal', output: long, exitCode: 0 },
    }]
    // A tall window: the whole 35-line card has to fit, or the transcript
    // scrolls the top of it out of view.
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={40} />)
    expect(await openShellRun(app)).toBe(true)
    const frame = app.lastFrame() ?? ''
    expect(frame).toContain('⎿  line 1')
    expect(frame).toContain('line 35')
    expect(frame).not.toContain('more lines')
  })

  it('does not truncate output within the limit', async () => {
    const lines = Array.from({ length: 3 }, (_, i) => `line ${i + 1}`).join('\n')
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 10,
      turn: 1,
      step: 1,
      callId: 'c5',
      name: 'bash',
      args: { command: 'seq 3' },
      call: { card: 'terminal', title: 'seq 3' },
      result: { card: 'terminal', output: lines, exitCode: 0 },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    expect(await openShellRun(app)).toBe(true)
    expect(app.lastFrame()).toContain('line 3')
    expect(app.lastFrame()).not.toContain('more lines')
  })

  it('types l as a character even when the buffer is empty', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    stdin.write('l')
    await settled()
    expect(lastFrame()).toContain('❯ l█')
  })

  it('inserts a bracketed multi-line paste as distinct lines', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    // A real paste arrives wrapped in bracketed-paste markers; usePaste delivers
    // the inner text on its own channel, so its newlines never trip Enter-commit.
    stdin.write('[200~line one\nline two[201~')
    await settled()
    const rows = (lastFrame() ?? '').split('\n')
    const one = rows.findIndex(row => row.includes('line one'))
    const two = rows.findIndex(row => row.includes('line two'))
    expect(one).toBeGreaterThanOrEqual(0)
    expect(two).toBeGreaterThanOrEqual(0)
    // Distinct rows: the newlines split the buffer instead of overlapping via CR.
    expect(one).not.toBe(two)
    // The prompt marker leads the first pasted line; the caret sits on the last
    // (the buffer end), and the text stays in the editor (not committed).
    expect(rows[one]).toContain('❯ line one')
    expect(rows[two]).toContain('line two█')
  })

  it('normalizes CR line endings from a non-bracketed paste', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    // Terminals without bracketed-paste support route CR-separated text through
    // useInput; the insert path normalizes CR to LF so lines do not overlap.
    stdin.write('line one\rline two')
    await settled()
    const rows = (lastFrame() ?? '').split('\n')
    const one = rows.findIndex(row => row.includes('line one'))
    const two = rows.findIndex(row => row.includes('line two'))
    expect(one).toBeGreaterThanOrEqual(0)
    expect(two).toBeGreaterThanOrEqual(0)
    expect(one).not.toBe(two)
  })

  it('does not commit a pasted newline as a turn', async () => {
    const committed: string[] = []
    const handlers = { ...noopHandlers(), onCommit: (text: string) => { committed.push(text) } }
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={handlers} />)
    stdin.write('[200~line one\nline two[201~')
    await settled()
    expect(committed).toEqual([])
  })

  it('renders the standing plan panel pinned above the input bar', () => {
    const plan = [
      { content: 'task one', status: 'in_progress' as const },
      { content: 'task two', status: 'pending' as const },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state([], plan)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The first line carries the `⎿` connector at absolute column two (the
    // transcript's tool-output alignment); continuations align at column five.
    const rows = frame.split('\n')
    expect(rows.find(row => row.includes('task one'))?.startsWith('  ⎿  ')).toBe(true)
    expect(rows.find(row => row.includes('task two'))?.startsWith('     ◻')).toBe(true)
    // The header is the label plus the item count, matching the sibling
    // panels' `Header · N` format; it carries no status dot.
    expect(frame).toContain('Todos · 2 items')
    expect(frame).not.toContain('● Todo')
    // The panel is pinned directly above the input bar: below the stream's
    // welcome block, above the `❯` input marker.
    expect(frame.indexOf('DeepSeek Harness — Terminal')).toBeLessThan(frame.indexOf('Todos · 2 items'))
    expect(frame.indexOf('Todos · 2 items')).toBeLessThan(frame.indexOf('❯'))
  })

  it('hides finished todos and reveals them on a click', async () => {
    const plan = [
      { content: 'plan the work', status: 'completed' as const },
      { content: 'scaffold files', status: 'completed' as const },
      { content: 'write the parser', status: 'in_progress' as const },
      { content: 'add tests', status: 'pending' as const },
    ]
    const app = renderApp(<TuiApp state={state([], plan)} handlers={noopHandlers()} viewportRows={24} />)
    await settled(80)
    let text = app.lastFrame() ?? ''
    // Collapsed: the open items alone, closing with a dim count of what the
    // panel held back. The header keeps the plan's total in either state.
    expect(text).toContain('Todos · 4 items')
    expect(text).toContain('write the parser')
    expect(text).toContain('add tests')
    expect(text).not.toContain('plan the work')
    expect(text).toContain('… 2 completed')
    // A click on any of its rows shows the whole plan in its own order.
    const row = text.split('\n').findIndex(line => line.includes('write the parser'))
    app.stdin.write(`\x1b[<0;3;${row + 1}M`)
    await settled(100)
    text = app.lastFrame() ?? ''
    expect(text).toContain('plan the work')
    expect(text).toContain('scaffold files')
    expect(text).not.toContain('… 2 completed')
    expect(text.indexOf('plan the work')).toBeLessThan(text.indexOf('write the parser'))
    // A second click folds it back.
    const expandedRow = text.split('\n').findIndex(line => line.includes('plan the work'))
    app.stdin.write(`\x1b[<0;3;${expandedRow + 1}M`)
    await settled(100)
    text = app.lastFrame() ?? ''
    expect(text).not.toContain('plan the work')
    expect(text).toContain('… 2 completed')
  })

  it('leaves a plan with nothing finished inert to a click', async () => {
    const plan = [
      { content: 'one', status: 'in_progress' as const },
      { content: 'two', status: 'pending' as const },
    ]
    const app = renderApp(<TuiApp state={state([], plan)} handlers={noopHandlers()} viewportRows={24} />)
    await settled(80)
    const before = app.lastFrame() ?? ''
    expect(before).not.toContain('completed')
    const row = before.split('\n').findIndex(line => line.includes('Todos ·'))
    app.stdin.write(`\x1b[<0;3;${row + 1}M`)
    await settled(100)
    // Nothing was hidden, so there is nothing the toggle could change.
    expect(app.lastFrame()).toBe(before)
  })

  it('renders the user-interruption marker after the interrupted turn', () => {
    const frames: Frame[] = [{ kind: 'interrupted', seq: 3 }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● Interrupted')
    expect(frame).toContain('· What should dsh do instead?')
  })

  it('renders the heartbeat above the input bar while a turn is in flight', () => {
    const working: FrameState = { ...state([]), turnStartedAt: Date.now() }
    const { lastFrame } = renderApp(<TuiApp state={working} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('⠋ Working… (0s)')
    expect(frame.indexOf('Working…')).toBeLessThan(frame.indexOf('❯'))
  })

  it('shows the per-turn output token count in the heartbeat', () => {
    const working: FrameState = { ...state([]), turnStartedAt: Date.now(), turnTokens: 3400 }
    const { lastFrame } = renderApp(<TuiApp state={working} handlers={noopHandlers()} />)
    expect(lastFrame()).toContain('⠋ Working… (0s · ↓ 3.4k tokens)')
  })

  it('pins the heartbeat below the plan and keeps the label while a tool is pending', () => {
    const plan = [{ content: 'task one', status: 'in_progress' as const }]
    const thinking: FrameState = {
      ...state([], plan),
      turnStartedAt: Date.now(),
    }
    const { lastFrame } = renderApp(<TuiApp state={thinking} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame.indexOf('Todos · 1 item')).toBeLessThan(frame.indexOf('Working…'))
    // A step covers the model call and its tool executions: the heartbeat
    // stays up — and keeps its single label — while a tool runs.
    const busy: FrameState = { ...thinking, pendingTools: new Map([['c1', 0]]) }
    expect(renderApp(<TuiApp state={busy} handlers={noopHandlers()} />).lastFrame()).toContain('Working…')
  })

  it('renders the completed-turn summary as one dim line', () => {
    const frames: Frame[] = [
      { kind: 'assistant', seq: 1, turn: 1, step: 1, text: 'done', streaming: false },
      { kind: 'completed', seq: 2, durationMs: 110_000, completedAt: 1_760_000_000_000 },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Worked for 1m 50s · done')
    // The summary follows the turn's last frame, closing it out.
    expect(frame.indexOf('● done')).toBeLessThan(frame.indexOf('Worked for'))
  })

  it('renders a failed generic tool result bare, without the console fence', () => {
    const fenced = '```console\nError: the user rejected escalating\n```'
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 5,
      turn: 1,
      step: 1,
      callId: 'c5',
      name: 'bash',
      args: {},
      call: { card: 'generic', title: 'printf', rawInput: {} },
      result: { card: 'generic', content: [{ type: 'text', text: fenced }] },
      resultContent: [{ type: 'text', text: fenced }],
      isError: true,
    }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Error: the user rejected escalating')
    expect(frame).not.toContain('```')
  })

  it('renders the raw result content when the tool card has no result view', async () => {
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 5,
      turn: 1,
      step: 1,
      callId: 'c3',
      // A standalone tool so the card renders without opening a run; the raw
      // result fallback is what this test is about.
      name: 'write',
      args: {},
      call: { card: 'generic', title: 'write', rawInput: {} },
      resultContent: [{ type: 'text', text: 'file content\n' }],
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    await settled()
    expect(app.lastFrame()).toContain('file content')
  })

  it('renders a read card as numbered lines without the raw envelope', async () => {
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 11,
      turn: 1,
      step: 1,
      callId: 'c6',
      name: 'read',
      args: { file_path: '/tmp/test.txt' },
      call: { card: 'generic', title: 'Read /tmp/test.txt', kind: 'read', rawInput: {} },
      result: {
        card: 'read',
        path: '/tmp/test.txt',
        offset: 1,
        lines: [
          { number: 1, text: 'first line' },
          { number: 2, text: 'second line' },
        ],
        totalLines: 2,
      },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    // A read folds into its run like any non-write/edit tool.
    expect(await openShellRun(app)).toBe(true)
    const frame = app.lastFrame() ?? ''
    // The call label is not repeated inside the invocation.
    expect(frame).toContain('● Read(/tmp/test.txt)')
    expect(frame).toContain('1: first line')
    expect(frame).toContain('2: second line')
    expect(frame).not.toContain('(End of file)')
    expect(frame).not.toContain('<path>')
  })

  it('renders a diff card whole, hunk-relative line numbers and all', async () => {
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 13,
      turn: 1,
      step: 1,
      callId: 'c8',
      name: 'edit',
      args: {},
      call: { card: 'diff', title: 'Edit a.ts', diffs: [] },
      result: {
        card: 'diff',
        title: 'Edit a.ts',
        diffs: [{
          path: 'a.ts',
          oldText: Array.from({ length: 5 }, (_, i) => `old ${i + 1}`).join('\n'),
          newText: Array.from({ length: 5 }, (_, i) => `new ${i + 1}`).join('\n'),
        }],
      },
    }]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The summary counts the hunk, and the single-file path is not repeated.
    expect(frame).toContain('Added 5 lines, removed 5 lines')
    expect(frame).not.toContain('⎿  a.ts')
    // Every row shows, each under its own line number — no expand hint.
    expect(frame).toMatch(/1 - old 1/)
    expect(frame).toMatch(/5 \+ new 5/)
    expect(frame).not.toContain('more lines')
  })

  it('interleaves an edit hunk and bands only the changed rows', async () => {
    const oldText = ['/*', ' * title', ' *', ' * body', ' */'].join('\n')
    const newText = ['/*', ' * title', ' *', ' * body', ' *', ' * more', ' */'].join('\n')
    const frame: Frame = {
      kind: 'tool',
      seq: 14,
      turn: 1,
      step: 1,
      callId: 'c9',
      name: 'edit',
      args: {},
      call: { card: 'diff', title: 'Edit b.c', diffs: [{ path: 'b.c', oldText: null, newText: '' }] },
      result: { card: 'diff', title: 'Edit b.c', diffs: [{ path: 'b.c', oldText, newText }] },
    }
    const app = renderApp(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
    await settled(60)
    const text = app.lastFrame() ?? ''
    expect(text).toContain('Added 2 lines')
    expect(text).not.toContain('removed')
    // Context rows share the two sides, so the comment keeps one row per line
    // rather than listing both sides out.
    expect(text).toMatch(/1 {3}\/\*/)
    expect(text).toMatch(/6 \+ {2}\* more/)
    // The line following a shared row keeps counting on the new side.
    expect(text).toMatch(/7 {4}\*\//)
    // Only the changed rows sit on a band; the context rows do not.
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
      // The band starts one gutter-width left of the number, not at the screen's
      // edge: five indent columns minus the gutter, then the tint.
      expect(raw).toMatch(/ {4}\u001b\[48;2;20;92;20m[^\n]*\+/)
      expect(raw).not.toMatch(/\u001b\[48;2;107;26;26m/)
      expect(raw).not.toMatch(/^\u001b\[48;2;20;92;20m/m)
      // A context row carries no background at all.
      const contextRow = raw.split('\n').find(line => line.includes('* title')) ?? ''
      expect(contextRow).not.toContain('\u001b[48;')
    } finally {
      chalk.level = previous
    }
  })

  it('bands removed rows red in a replacement hunk', async () => {
    const oldText = ['keep', 'gone', 'last'].join('\n')
    const newText = ['keep', 'fresh', 'last'].join('\n')
    const frame: Frame = {
      kind: 'tool',
      seq: 15,
      turn: 1,
      step: 1,
      callId: 'c10',
      name: 'edit',
      args: {},
      call: { card: 'diff', title: 'Edit c.c', diffs: [{ path: 'c.c', oldText: null, newText: '' }] },
      result: { card: 'diff', title: 'Edit c.c', diffs: [{ path: 'c.c', oldText, newText }] },
    }
    const previous = chalk.level
    chalk.level = 3
    try {
      const raw = renderRaw(<TuiApp state={state([frame])} handlers={noopHandlers()} viewportRows={30} />)
      // Both bands appear, each with white text, in reading order.
      // The band is faint and the gutter carries the side's colour; the code text
// itself keeps the terminal's foreground.
      expect(raw).toMatch(/ {4}\u001b\[48;2;107;26;26m[^\n]*gone/)
      expect(raw).toMatch(/ {4}\u001b\[48;2;20;92;20m[^\n]*fresh/)
      expect(raw).not.toContain('\u001b[38;2;255;255;255m')
      // The band is the code column's full wrap budget, so every changed row
      // reaches the same right edge — a short line is padded to it rather than
      // ending where its own text does.
      const banded = raw.split('\n')
        .filter(line => line.includes('gone') || line.includes('fresh'))
        .map(line => stringWidth(line.replace(/\u001b\[[0-9;]*m/g, '')))
      expect(banded).toHaveLength(2)
      expect(banded[0]).toBe(banded[1])
      // The shared rows keep the default foreground.
      const keepRow = raw.split('\n').find(line => line.includes('keep')) ?? ''
      expect(keepRow).not.toContain('\u001b[48;')
    } finally {
      chalk.level = previous
    }
  })

  it('renders a long read card whole', async () => {
    const lines = Array.from({ length: 9 }, (_, i) => ({ number: i + 1, text: `line ${i + 1}` }))
    const frames: Frame[] = [{
      kind: 'tool',
      seq: 12,
      turn: 1,
      step: 1,
      callId: 'c7',
      name: 'read',
      args: { file_path: '/tmp/test.txt' },
      call: { card: 'generic', title: 'Read /tmp/test.txt', kind: 'read', rawInput: {} },
      result: { card: 'read', path: '/tmp/test.txt', offset: 1, lines, totalLines: 9 },
    }]
    const app = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} viewportRows={30} />)
    // A read folds into its run; the card's own rendering is under test here.
    expect(await openShellRun(app)).toBe(true)
    const frame = app.lastFrame() ?? ''
    // The first numbered line carries the `⎿` connector like every other card.
    expect(frame).toContain('⎿  1: line 1')
    // Every numbered line shows — no expand hint anywhere.
    expect(frame).toContain('9: line 9')
    expect(frame).not.toContain('more lines')
  })

  it('renders a slash command with its settled outcome', () => {
    const frames: Frame[] = [
      { kind: 'command', seq: 6, commandId: 'c1', name: 'quit', args: '' },
      {
        kind: 'command',
        seq: 7,
        commandId: 'c2',
        name: 'compact',
        args: ' -1',
        done: { kind: 'success', text: 'compacted' },
      },
      {
        kind: 'command',
        seq: 8,
        commandId: 'c3',
        name: 'bogus',
        done: { kind: 'error', text: 'no such file' },
      },
      // A silent success: the echo alone, no connector and no blank line.
      { kind: 'command', seq: 9, commandId: 'c4', name: 'clear', done: { kind: 'success' } },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // The echo line is the user-submission treatment: the ❯ marker leads the
    // command (the band background is ANSI, stripped by the harness).
    expect(frame).toContain('❯ /quit')
    expect(frame).toContain('❯ /compact -1')
    expect(frame).toContain('❯ /bogus')
    expect(frame).toContain('❯ /clear')
    // Settled outcomes hang under the shared ⎿ output block.
    expect(frame).toContain('⎿  compacted')
    expect(frame).toContain('⎿  no such file')
    expect((frame.match(/⎿/g) ?? []).length).toBe(2)
  })

  it('renders a notice overlay above the input bar', () => {
    const { lastFrame } = renderApp(
      <TuiApp state={state([])} handlers={noopHandlers()} view={{ overlay: { kind: 'notice', text: 'unknown command: /x' } }} />,
    )
    const frame = lastFrame() ?? ''
    expect(frame.indexOf('unknown command: /x')).toBeLessThan(frame.indexOf('❯ █'))
  })

  it('renders a warn-toned notice frame in the transcript stream', () => {
    const frames: Frame[] = [
      { kind: 'notice', seq: -1, summary: 'Unknown command: /bogus', tone: 'warn' },
      { kind: 'user', seq: 1, text: 'later message' },
    ]
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('● Unknown command: /bogus')
    // A stream frame like any other: later content lands below it.
    expect(frame.indexOf('Unknown command')).toBeLessThan(frame.indexOf('later message'))
  })

  it('renders the status bar with model, effort, cwd, and mode', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ status: { model: 'test-model', cwd: `${os.homedir()}/repo`, mode: 'read-only', effort: 'max' } }}
      />,
    )
    const frame = lastFrame() ?? ''
    // One reading sentence: the effort is a property of the route in effect,
    // so it trails the model name and precedes the directory.
    expect(frame).toContain('test-model · max · ~/repo')
    // The mode sits on its own row below the model line.
    expect(frame.indexOf('read-only')).toBeGreaterThan(frame.indexOf('~/repo'))
  })

  it('keeps the model line whole when no effort is recorded', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ status: { model: 'test-model', cwd: `${os.homedir()}/repo` } }}
      />,
    )
    const frame = lastFrame() ?? ''
    // No dangling separator where the effort would have been.
    expect(frame).toContain('test-model · ~/repo')
    expect(frame).not.toContain('test-model ·  ·')
  })

  it('renders the welcome block with title, model, and cwd', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ status: { model: 'test-model', cwd: '/workspace/repo' } }}
      />,
    )
    const frame = lastFrame() ?? ''
    expect(frame).toContain('DeepSeek Harness — Terminal')
    expect(frame).toContain('model: test-model')
    expect(frame).toContain('cwd: /workspace/repo')
    expect(frame.indexOf('model: test-model')).toBeLessThan(frame.indexOf('cwd: /workspace/repo'))
  })

  it('renders the context ratio in the status bar', () => {
    const { lastFrame } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{
          status: {
            model: 'test-model',
            cwd: '/workspace/repo',
            context: { used: 63_000, window: 786_400 },
          },
        }}
      />,
    )
    expect(lastFrame()).toContain('context: 63k/786.4k (8%)')
  })

  it('renders every frame appended into the stream', () => {
    const frames: Frame[] = [1, 2, 3, 4, 5].map(seq => ({ kind: 'user' as const, seq, text: `m${seq}` }))
    const { lastFrame } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    const frame = lastFrame() ?? ''
    // All frames are present, oldest first; the terminal scrolls, not the TUI.
    for (let seq = 1; seq <= 5; seq++) {
      expect(frame.indexOf(`❯ m${seq}`)).toBeGreaterThanOrEqual(0)
    }
    expect(frame.indexOf('❯ m1')).toBeLessThan(frame.indexOf('❯ m5'))
  })

  it('renders the approval panel at the screen bottom, hiding the input box and status bar', async () => {
    const onApproval = vi.fn()
    const { lastFrame, stdin } = renderApp(
      <TuiApp
        state={state([{ kind: 'user', seq: 1, text: 'hi' }])}
        handlers={{ ...noopHandlers(), onApproval }}
        view={{
          overlay: { kind: 'approval', toolName: 'bash', reason: 'run rm -rf', detail: 'rm -rf build' },
          status: { model: 'test-model', cwd: '/workspace/repo' },
        }}
      />,
    )
    let frame = lastFrame() ?? ''
    // The panel's rows: tinted title, the pending call's detail leading, the
    // asker's reason hanging below it, question, options with the ❯ marker,
    // and the Esc hint.
    expect(frame).toContain('Bash command')
    expect(frame).toContain('rm -rf build')
    expect(frame).toContain('run rm -rf')
    expect(frame.indexOf('rm -rf build')).toBeLessThan(frame.indexOf('run rm -rf'))
    expect(frame).toContain('Do you want to proceed?')
    expect(frame).toContain('❯ 1. Yes')
    expect(frame).toContain('2. No')
    expect(frame).toContain('Esc to cancel')
    // The question owns the bottom: no input caret, no status bar facts.
    expect(frame).not.toContain('█')
    expect(frame).not.toContain('test-model')
    stdin.write('\x1b[B') // Down: select No
    await settled()
    frame = lastFrame() ?? ''
    expect(frame).toContain('❯ 2. No')
    expect(frame).toContain('1. Yes')
    stdin.write('\r') // Enter commits the selection
    await settled()
    expect(onApproval).toHaveBeenCalledWith('reject')
    stdin.write('\x1b[A') // Up: back to Yes
    await settled()
    stdin.write('\r')
    await settled()
    expect(onApproval).toHaveBeenCalledWith('allow')
    stdin.write('n')
    await settled()
    expect(onApproval).toHaveBeenLastCalledWith('reject')
    stdin.write('\x1b') // Esc cancels (withdrawn, not rejected)
    await settled()
    expect(onApproval).toHaveBeenLastCalledWith('cancel')
  })
})

