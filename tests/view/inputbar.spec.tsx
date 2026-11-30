/** InputBar key handling: editing, history, interrupt, exit, and paste. */

import { describe, expect, it, vi } from 'vitest'
import chalk from 'chalk'
import { TuiApp } from '../../src/view/renderer.tsx'
import type { Frame } from '../../src/fold/frames.ts'
import { noopHandlers, renderApp, settled, state } from '../helpers/render.tsx'

describe('InputBar key handling', () => {
  it('shows the empty-buffer placeholder dim until the first character lands', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    await settled()
    // The empty editor carries the standing hint behind the caret.
    expect(lastFrame()).toContain('❯ █Ask DSH to do anything')
    // The first typed character replaces it, and clearing the buffer
    // (Ctrl+C with content) brings it back.
    stdin.write('hi')
    await settled()
    expect(lastFrame()).toContain('❯ hi█')
    expect(lastFrame()).not.toContain('Ask DSH to do anything')
    stdin.write('\x03')
    await settled()
    expect(lastFrame()).toContain('❯ █Ask DSH to do anything')
  })

  it('swallows a ctrl combo instead of typing its letter', async () => {
    // ctrl+o used to toggle the output clamp; retired, it must not fall
    // through to the editor as a typed `o` — an unbound control gesture
    // waits, it never edits the buffer.
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    stdin.write('hi')
    await settled()
    stdin.write('\x0f')
    await settled()
    expect(lastFrame()).toContain('❯ hi█')
    expect(lastFrame()).not.toContain('hio')
  })

  it('aligns a soft-wrapped continuation under the prompt content column', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    // One logical line longer than the 100-column test terminal: ink no
    // longer wraps it at column 0 — the editor pre-wraps it and every
    // continuation row indents two columns, aligning under the text after
    // the `❯ ` prompt.
    stdin.write('echo ' + 'a'.repeat(110))
    await settled()
    const rows = (lastFrame() ?? '').split('\n')
    const prompt = rows.findIndex(row => row.startsWith('❯ echo '))
    expect(prompt).toBeGreaterThan(-1)
    const continuation = rows[prompt + 1] ?? ''
    expect(continuation.startsWith('  a')).toBe(true)
    // The caret rides the wrapped row's end.
    expect(continuation).toContain('█')
  })

  it('caps the box instead of eating the screen on a wall of lines', async () => {
    const { lastFrame, stdin } = renderApp(
      <TuiApp
        state={state([])}
        handlers={noopHandlers()}
        view={{ status: { model: 'test-model', cwd: '/w', mode: 'auto' } }}
        viewportRows={20}
      />,
    )
    for (let index = 0; index < 18; index++) {
      stdin.write(`line number ${index}`)
      stdin.write('\x0a')
    }
    await settled(100)
    const frame = lastFrame() ?? ''
    // The box windows the buffer around the caret (the tail while typing):
    // a dim hint counts the rows above, and the frame rules and footer
    // survive — the box never grows past the screen.
    expect(frame).toContain('… 11 rows above')
    expect(frame).toContain('line number 17')
    expect(frame).not.toContain('line number 0\n')
    const rows = frame.split('\n')
    expect(rows.filter(row => row.includes('─')).length).toBeGreaterThanOrEqual(2)
    expect(frame).toContain('test-model')
  })

  it('types characters at the cursor and commits on Enter', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('hello')
    await settled()
    expect(lastFrame()).toContain('❯ hello█')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('hello')
    expect(lastFrame()).toContain('❯ █')
  })

  it('inserts a newline on Ctrl+J and submits the multiline buffer', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('line one')
    stdin.write('\x0a')
    stdin.write('line two')
    await settled()
    expect(lastFrame()).toContain('line one')
    expect(lastFrame()).toContain('line two')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('line one\nline two')
  })

  it('clears the buffer on Ctrl+C with content and interrupts with none', async () => {
    const onInterrupt = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onInterrupt }} />)
    stdin.write('x')
    await settled()
    stdin.write('\x03')
    await settled()
    expect(lastFrame()).toContain('❯ █')
    expect(onInterrupt).not.toHaveBeenCalled()
    stdin.write('\x03')
    await settled()
    expect(onInterrupt).toHaveBeenCalledTimes(1)
  })

  it('interrupts the turn on Esc without ever quitting', async () => {
    const onInterrupt = vi.fn()
    const onExit = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onInterrupt, onExit }} />)
    stdin.write('\x1b') // Esc
    await settled()
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onExit).not.toHaveBeenCalled()
  })

  it('requests exit on Ctrl+D', async () => {
    const onExit = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onExit }} />)
    stdin.write('\x04')
    await settled()
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('adopts the log history once the replay lands after mount', async () => {
    // The driver mounts the bar before the resume replay folds, so history
    // arrives in a later render.
    const { lastFrame, stdin, rerender } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    rerender(<TuiApp state={state([{ kind: 'user', seq: 1, text: 'past line' }])} handlers={noopHandlers()} />)
    await settled()
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ past line█')
  })

  it('restores the session log lines into the arrow history', async () => {
    const frames: Frame[] = [
      { kind: 'user', seq: 1, text: 'first' },
      { kind: 'user', seq: 2, text: 'second' },
    ]
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ second█')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ first█')
    // New submissions still append after the restored history.
    stdin.write('\x1b[B') // first → second...
    await settled()
    stdin.write('\x1b[B') // ...and past the end, back to the empty buffer
    await settled()
    stdin.write('third')
    stdin.write('\r')
    await settled()
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ third█')
  })

  it('restores executed commands into the arrow history in log order', async () => {
    const frames: Frame[] = [
      { kind: 'user', seq: 1, text: 'first' },
      { kind: 'command', seq: 2, commandId: 'c1', name: 'rename', args: ' nihao' },
      { kind: 'user', seq: 3, text: 'second' },
    ]
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(frames)} handlers={noopHandlers()} />)
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ second█')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ /rename nihao█')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ first█')
  })

  it('keeps walking the history after recalling a bare command line', async () => {
    // Recalling '/plan' restores text that matches the slash menu's prefix
    // rule; the menu must stay dismissed so the next ↑ reaches the older
    // entry instead of moving the menu selection (which reads as ↑ dead).
    const frames: Frame[] = [
      { kind: 'command', seq: 1, commandId: 'c1', name: 'status' },
      { kind: 'command', seq: 2, commandId: 'c2', name: 'plan' },
    ]
    const { lastFrame, stdin } = renderApp(<TuiApp
      state={state(frames)}
      handlers={noopHandlers()}
      view={{ commands: [{ name: 'status', description: 'Show session status' }, { name: 'plan', description: 'Enter or leave plan mode' }] }}
    />)
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ /plan█')
    expect(lastFrame()).not.toContain('Enter or leave plan mode')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ /status█')
  })

  it('recalls submitted lines through the history arrows', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
    stdin.write('first')
    stdin.write('\r')
    await settled()
    stdin.write('second')
    stdin.write('\r')
    await settled()
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ second█')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('❯ first█')
    stdin.write('\x1b[B')
    await settled()
    expect(lastFrame()).toContain('❯ second█')
  })

  it('moves the caret between buffer lines before touching history', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('one')
    stdin.write('\x0a')
    stdin.write('three')
    await settled()
    // ↑ from the second line's end lands on the first line, the column
    // clamped to its end; typing inserts there.
    stdin.write('\x1b[A')
    stdin.write('X')
    await settled()
    expect(lastFrame()).toContain('oneX')
    // ↓ returns to the second line, the column carried over from the first
    // (4) — the insert lands mid-word, exactly where the column says.
    stdin.write('\x1b[B')
    stdin.write('Y')
    await settled()
    expect(lastFrame()).toContain('threYe')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('oneX\nthreYe')
  })

  it('moves the caret across a wrapped line\'s display rows', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    // One long logical line — pasted without newlines — wrapping to two
    // display rows at the 100-column test terminal: ↑ walks the caret up a
    // display row, not into history.
    const long = 'x'.repeat(110)
    stdin.write(long)
    await settled()
    stdin.write('\x1b[A')
    stdin.write('Y')
    await settled()
    // The caret rode the second row's end (column 10) up to the first row's
    // column 10; the insert lands there, mid-row.
    const rows = (lastFrame() ?? '').split('\n').filter(row => row.includes('x'))
    expect(rows.length).toBe(2)
    expect(rows[0]).toContain('Y')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledTimes(1)
    const committed = onCommit.mock.calls[0]?.[0] ?? ''
    expect(committed.startsWith('x'.repeat(12) + 'Y')).toBe(true)
  })

  it("clamps the caret column when the target line is shorter", async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('ab')
    stdin.write('\x0a')
    stdin.write('longer')
    await settled()
    // Column 6 on the 2-column line above clamps to its end (2), so the
    // insert appends.
    stdin.write('\x1b[A')
    stdin.write('X')
    await settled()
    expect(lastFrame()).toContain('abX')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('abX\nlonger')
  })

  it('reaches history only from the first line of a multiline buffer', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('first entry')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('first entry')
    stdin.write('a')
    stdin.write('\x0a')
    stdin.write('b')
    await settled()
    // One up walks to the first line; the second, finding no line above,
    // recalls the history entry.
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('a')
    stdin.write('\x1b[A')
    await settled()
    expect(lastFrame()).toContain('first entry')
    expect(lastFrame()).not.toContain('a\nb')
  })

  it('moves the cursor and edits mid-buffer', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onCommit }} />)
    stdin.write('ac')
    stdin.write('\x1b[D')
    stdin.write('b')
    await settled()
    // The cursor sits just after the inserted character — over the `c`, not
    // between it and the `b`: the covered character keeps its place wearing
    // the caret's fill, so the text itself reads unchanged and the plain
    // block never appears mid-text.
    expect(lastFrame()).toContain('❯ abc')
    expect(lastFrame()).not.toContain('█')
    stdin.write('\r')
    await settled()
    expect(onCommit).toHaveBeenCalledWith('abc')
  })

  it('covers the character under a mid-text caret with the badge fill', async () => {
    const previous = chalk.level
    chalk.level = 3
    try {
      const app = renderApp(<TuiApp state={state([])} handlers={noopHandlers()} />)
      app.stdin.write('ac')
      app.stdin.write('\x1b[D')
      app.stdin.write('b')
      await settled()
      // The covered `c` inverts onto the white fill over deep
      // warm-charcoal; the plain block never appears mid-text.
      const raw = app.frames.at(-1) ?? ''
      expect(raw).toContain('\x1b[48;2;255;255;255m\x1b[38;2;34;38;46mc')
      expect(raw).not.toContain('ab█')
    } finally {
      chalk.level = previous
    }
  })

  it('quits on a second Ctrl+C with an empty buffer within a second', async () => {
    const onInterrupt = vi.fn()
    const onExit = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onInterrupt, onExit }} />)
    stdin.write('\x03')
    await settled()
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onExit).not.toHaveBeenCalled()
    stdin.write('\x03')
    await settled()
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('does not quit when the two Ctrl+C presses are far apart', async () => {
    const onExit = vi.fn()
    const { stdin } = renderApp(<TuiApp state={state([])} handlers={{ ...noopHandlers(), onExit }} />)
    stdin.write('\x03')
    await settled(1100)
    stdin.write('\x03')
    await settled()
    expect(onExit).not.toHaveBeenCalled()
  })
})


describe('back-to-bottom pill', () => {
  function overflowingFrames(): Frame[] {
    return Array.from({ length: 30 }, (_, i) => (
      { kind: 'assistant', seq: i + 1, turn: 1, step: 1, text: `line ${i + 1}`, streaming: false }
    ))
  }

  it('shows while scrolled up and returns on End', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(overflowingFrames())} handlers={noopHandlers()} />)
    await settled(60)
    expect(lastFrame()).not.toContain('Back to bottom')
    stdin.write('\x1b[<64;3;3M') // one wheel notch up
    await settled(40)
    expect(lastFrame()).toContain('↓ Back to bottom (Enter/End)')
    stdin.write('\x1b[F') // End jumps back to the live bottom
    await settled(40)
    expect(lastFrame()).not.toContain('Back to bottom')
  })

  it('returns on an empty-buffer Enter and keeps committing typed text', async () => {
    const onCommit = vi.fn()
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(overflowingFrames())} handlers={{ ...noopHandlers(), onCommit }} />)
    await settled(60)
    stdin.write('\x1b[<64;3;3M')
    await settled(40)
    expect(lastFrame()).toContain('Back to bottom')
    stdin.write('\r') // an empty Enter jumps instead of committing
    await settled(40)
    expect(onCommit).not.toHaveBeenCalled()
    expect(lastFrame()).not.toContain('Back to bottom')
    // A typed buffer keeps its commit meaning even while scrolled up — and
    // the submission snaps the view back to the live bottom.
    stdin.write('\x1b[<64;3;3M')
    await settled(40)
    expect(lastFrame()).toContain('Back to bottom')
    stdin.write('hi')
    stdin.write('\r')
    await settled(40)
    expect(onCommit).toHaveBeenCalledWith('hi')
    expect(lastFrame()).not.toContain('Back to bottom')
  })

  it('keeps the editor End (cursor to buffer end) while at the bottom', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(overflowingFrames())} handlers={noopHandlers()} />)
    await settled(60)
    stdin.write('ab')
    stdin.write('\x1b[D') // one column left: the caret sits between a and b
    stdin.write('\x1b[F') // End at the live bottom keeps its editor role
    await settled()
    expect(lastFrame()).toContain('ab█')
  })

  it('returns to the bottom when the pill itself is clicked', async () => {
    const { lastFrame, stdin } = renderApp(<TuiApp state={state(overflowingFrames())} handlers={noopHandlers()} />)
    await settled(60)
    stdin.write('\x1b[<64;3;3M') // one wheel notch up pops the pill
    await settled(40)
    const lines = lastFrame()!.split('\n')
    const pillRow = lines.findIndex(line => line.includes('Back to bottom'))
    expect(pillRow).toBeGreaterThan(-1)
    // Click inside the centered label: its column in the ANSI-stripped row,
    // mapped to 1-based SGR coordinates.
    const x = lines[pillRow].indexOf('Back') + 3
    stdin.write(`\x1b[<0;${x};${pillRow + 1}M`)
    await settled(40)
    expect(lastFrame()).not.toContain('Back to bottom')
  })
})
