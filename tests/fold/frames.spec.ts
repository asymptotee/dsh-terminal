/** The replayable session-event fold: frames, rendered lines, and plan lifetime. */

import { beforeEach, describe, expect, it } from 'vitest'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionEventType } from '@deepseek-ai/dsh-session'
import { createFrameState, foldAssistantStreamChunk, foldEvent, readableFailureMessage } from '../../src/fold/frames.ts'
import type { FoldDeps, FoldResult, Frame, FrameState, ToolPresentation } from '../../src/fold/frames.ts'

let nextSeq = 0
beforeEach(() => { nextSeq = 0 })
function ev<T extends SessionEventType>(type: T, data: SessionEvent<T>['data'], time = 0): SessionEvent<T> {
  nextSeq += 1
  return { type, seq: nextSeq, time, data } as SessionEvent<T>
}

function deps(
  tools: Record<string, ToolPresentation> = {},
  childLabels: ReadonlyMap<string, string> = new Map(),
  childErrors: ReadonlyMap<string, { message: string; code: string }> = new Map(),
  teamMemberName: (childId: string) => string | undefined = () => undefined,
): FoldDeps {
  return { tools: { get: name => tools[name] }, childLabels, childErrors, teamMemberName }
}

function assistant(text: string): SessionEvent<'assistant/message'> {
  return ev('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'test-provider', model: 'test-model' },
    }),
    stream: [],
  })
}

/**
 * Fold one live assistant stream chunk. The harness publishes streaming on the
 * agent-scoped assistant-stream bus (transient frames), not durable session
 * events, so the suite drives it through the dedicated fold with a synthetic
 * seq — mirroring how the driver routes each chunk frame.
 */
function streamChunk(state: FrameState, text: string, seq: number): FoldResult {
  return foldAssistantStreamChunk(state, 1, 1, { type: 'text-delta', index: 0, text }, 0, seq)
}

/** Fold a live reasoning chunk the same way. */
function streamReasoning(state: FrameState, text: string, seq: number, time: number): FoldResult {
  return foldAssistantStreamChunk(state, 1, 1, { type: 'reasoning-delta', index: 0, text }, time, seq)
}

/** Fold a full event sequence from an empty state and collect the output. */
function replay(events: readonly SessionEvent[], tools: Record<string, ToolPresentation> = {}): {
  lines: string[]
  state: ReturnType<typeof createFrameState>
} {
  const dep = deps(tools)
  let state = createFrameState()
  const lines: string[] = []
  for (const event of events) {
    const folded = foldEvent(state, event, dep)
    state = folded.state
    lines.push(...folded.lines)
  }
  return { lines, state }
}

describe('fold: user echoes', () => {
  it('echoes user-sourced text messages', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'user' },
      })),
      deps(),
    )
    expect(folded.lines).toEqual(['❯ hello\n'])
    expect(folded.state.frames).toEqual([{ kind: 'user', seq: 1, text: 'hello' }])
  })

  it('skips injected messages without a display form', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'injected' }],
        source: { kind: 'system-prompt' },
      })),
      deps(),
    )
    expect(folded.lines).toEqual([])
    expect(folded.state.frames).toEqual([])
  })

  it('skips empty text', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: '' }],
        source: { kind: 'user' },
      })),
      deps(),
    )
    expect(folded.lines).toEqual([])
    expect(folded.state.frames).toEqual([])
  })
})

describe('fold: the agent-control calls keep their tool cards', () => {
  const controlCall = (name: string, args: Record<string, unknown>): SessionEvent<'tool/call'> =>
    ev('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('ac1'),
      name,
      arguments: JSON.stringify(args),
    })

  const controlResult = (text: string, isError = false): SessionEvent<'tool/result'> =>
    ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('ac1'),
        content: [{ type: 'text', text }],
        isError,
      }),
    })

  const fold = (call: SessionEvent, result: SessionEvent): Frame | undefined => {
    let state = createFrameState()
    const dep = deps()
    for (const event of [call, result]) state = foldEvent(state, event, dep).state
    return state.frames[0]
  }

  it('leaves the agent-control results as their own content', () => {
    // No rewrite and no side reading: the card renders exactly what the tool
    // returned, which is what the expanded episode body shows.
    const roster = fold(
      controlCall('list_agents', { scope: 'children' }),
      controlResult('child-2 [running] — 统计 echo 行数'),
    )
    expect(roster?.kind).toBe('tool')
    if (roster?.kind === 'tool') {
      expect(roster.resultContent?.[0]).toMatchObject({ type: 'text', text: 'child-2 [running] — 统计 echo 行数' })
    }
    const failed = fold(
      controlCall('send_message', { agent_id: 'child-2', message: 'x' }),
      controlResult('agent not found', true),
    )
    if (failed?.kind === 'tool') expect(failed.isError).toBe(true)
  })
})

describe('fold: a loaded skill\'s line view', () => {
  // The plain-text line view (the fold's `lines` output, consumed by the
  // non-ink paths) states the load rather than echoing the model-facing
  // `<skill_content>` envelope; the ink card owns the body rendering.
  const call = (name: string): SessionEvent<'tool/call'> =>
    ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('sk1'), name: 'skill', arguments: JSON.stringify({ name }) })

  const result = (text: string, isError = false): SessionEvent<'tool/result'> =>
    ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: ToolCallId('sk1'), content: [{ type: 'text', text }], isError }),
    })

  const envelope = (name: string): string => [
    `<skill_content name="${name}">`,
    '<skill_resources>',
    'Base directory for this skill: /tmp/skills/' + name,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    '# Review',
    'Do the thing.',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')

  it('names the load instead of printing the envelope', () => {
    const { lines } = replay([call('repo-triage'), result(envelope('repo-triage'))])
    expect(lines).toContain('Loaded skill "repo-triage"\n')
    expect(lines.join('')).not.toContain('<skill_content')
  })

  it('keeps the raw block for a failed load', () => {
    const { lines } = replay([call('gone'), result('skill "gone" is unknown', true)])
    expect(lines.join('')).toContain('skill "gone" is unknown')
  })
})

describe('fold: the subagent delegation card', () => {
  // The subagent tool ships no presentation, so the call falls to the generic
  // card; the fold titles it with the model-written delegation description and
  // settles its activation result to a one-word status.
  const call = (args: string): SessionEvent<'tool/call'> =>
    ev('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('c1'),
      name: 'subagent',
      arguments: args,
    })

  const result = (text: string, isError = false, callId: ToolCallId = ToolCallId('c1')): SessionEvent<'tool/result'> =>
    ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text }],
        isError,
      }),
    })

  it('titles the card with the delegation description', () => {
    const { state } = replay([
      call('{"description":"探索 ten-lines.sh","prompt":"read the script"}'),
      result('started subagent a2b901fd-277a-44ea-970c-786e52b1cce5'),
    ])
    const frame = state.frames[0]
    expect(frame?.kind).toBe('tool')
    if (frame?.kind === 'tool') {
      expect(frame.call.card).toBe('generic')
      expect(frame.call.title).toBe('探索 ten-lines.sh')
    }
  })

  it('falls back to the tool name without a description', () => {
    const { state } = replay([
      call('{"prompt":"read the script"}'),
      result('started subagent a2b901fd-277a-44ea-970c-786e52b1cce5'),
    ])
    const frame = state.frames[0]
    if (frame?.kind === 'tool') expect(frame.call.title).toBe('subagent')
  })

  it('settles the activation to the bare started status', () => {
    const { state } = replay([
      call('{"description":"explore","prompt":"go"}'),
      result('started subagent a2b901fd-277a-44ea-970c-786e52b1cce5'),
    ])
    const frame = state.frames[0]
    expect(frame?.kind).toBe('tool')
    if (frame?.kind === 'tool') {
      expect(frame.resultContent?.[0]).toMatchObject({ type: 'text', text: 'started' })
      expect(frame.isError).toBeUndefined()
    }
  })

  it('prefaces a failed delegation with the bare failed status', () => {
    const { state } = replay([
      call('{"description":"explore","prompt":"go"}'),
      result('cannot resolve the selected child LLM route because the `llm` service is unavailable', true),
    ])
    const frame = state.frames[0]
    expect(frame?.kind).toBe('tool')
    if (frame?.kind === 'tool') {
      expect(frame.resultContent?.[0]).toMatchObject({
        type: 'text',
        text: 'failed: cannot resolve the selected child LLM route because the `llm` service is unavailable',
      })
      expect(frame.isError).toBe(true)
    }
  })

  it('leaves other tools\' results untouched', () => {
    const { state } = replay([
      ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c2'), name: 'bash', arguments: '{"command":"ls"}' }),
      result('started subagent something-else', false, ToolCallId('c2')),
    ])
    const frame = state.frames[0]
    expect(frame?.kind).toBe('tool')
    if (frame?.kind === 'tool') {
      expect(frame.resultContent?.[0]).toMatchObject({ type: 'text', text: 'started subagent something-else' })
    }
  })
})

describe('fold: notices', () => {
  it('folds a notice-form injection into a notice frame with the source summary and remaining body', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Background job subagent-1 finished.' },
          { type: 'text', text: 'Its closing message:' },
          { type: 'text', text: 'all done.' },
        ],
        // A merge-extensible notice producer without a sender id: the fold
        // reads its form/summary structurally, and — unlike a subagent
        // settlement — its body is part of the display.
        source: { kind: 'job-finished', form: 'notice', summary: 'Background job subagent-1 finished.' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(folded.lines).toEqual([
      '[notice] Background job subagent-1 finished.\n',
      '  Its closing message:\n',
      '  all done.\n',
    ])
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background job subagent-1 finished.',
      body: 'Its closing message:\nall done.',
    }])
  })

  it('folds a relay-form injection into a Message-from-agent account', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Agent child-1 sent a message: ' },
          { type: 'text', text: 'found the bug.' },
        ],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-1' } as unknown as MessageSource,
      })),
      deps(),
    )
    // The runtime's own preface (and the raw id inside it) never reaches the
    // row: the sender is named, the body carries the message.
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Message from agent "child-1"',
      body: 'found the bug.',
      agentMessage: true,
    }])
  })

  it('folds a team peer delivery into a clean notice naming the sender, not the message id', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Team message team-message-123 from judge:' },
          { type: 'text', text: '裁决：正方更有说服力。' },
        ],
        source: {
          kind: 'team-message',
          teamId: 'team-1',
          messageId: 'team-message-123',
          senderId: 'sess-judge',
          senderName: 'judge',
        } as unknown as MessageSource,
      })),
      deps(),
    )
    // Summary uses the friendly senderName and drops the long message id; the
    // delivered message becomes the body; no error line attaches.
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Message from agent "judge"',
      body: '裁决：正方更有说服力。',
      agentMessage: true,
    }])
  })

  it('reads merge-extensible notice kinds from other packages structurally', () => {
    // dsh-terminal does not import dsh-subagent, so its settlement/report source
    // kinds sit outside the compile-time MessageSource union; the fold reads
    // their form and summary fields structurally. The settlement's redundant
    // closing-message body is dropped, leaving the one-line summary.
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Background subagent child-1 finished.' },
          { type: 'text', text: 'done.' },
        ],
        source,
      })),
      deps(),
    )
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent child-1 finished.',
    }])
  })

  it('renames the sender session id in notice text to the friendly label', () => {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Background subagent child-1 finished.' },
          { type: 'text', text: 'closing note about child-1.' },
        ],
        source,
      })),
      deps({}, new Map([['child-1', 'architect']])),
    )
    // The friendly label replaces the raw session id in the summary (quoted);
    // the settlement body is suppressed, so only the renamed summary remains.
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent "architect" finished.',
    }])
  })

  it('keeps the raw id when the sender has no known label', () => {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Background subagent child-1 finished.' }],
        source,
      })),
      deps(),
    )
    expect(folded.state.frames[0]).toMatchObject({ kind: 'notice', summary: 'Background subagent child-1 finished.' })
  })

  it('attaches the captured error detail to a failed child settlement notice', () => {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 failed before it finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Background subagent child-1 failed before it finished.' }],
        source,
      })),
      deps({}, new Map(), new Map([['child-1', { message: 'Connection reset by peer', code: 'NETWORK_ERROR' }]])),
    )
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent child-1 failed before it finished.',
      error: { message: 'Connection reset by peer', code: 'NETWORK_ERROR' },
      settlementTone: 'error',
    }])
    expect(folded.lines).toContain('  Error: Connection reset by peer (code: NETWORK_ERROR)\n')
  })

  it('suppresses the closing-message body when the child failed', () => {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 failed before it finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Background subagent child-1 failed before it finished.' },
          { type: 'text', text: 'Its closing message:' },
          { type: 'text', text: 'partial work before the failure' },
        ],
        source,
      })),
      deps({}, new Map(), new Map([['child-1', { message: 'Rate limit exceeded', code: 'QUOTA' }]])),
    )
    // The failed notice shows only the summary and the cause, not the body.
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent child-1 failed before it finished.',
      error: { message: 'Rate limit exceeded', code: 'QUOTA' },
      settlementTone: 'error',
    }])
    expect(folded.lines).not.toContain('  partial work before the failure\n')
  })

  it('leaves the notice without an error when the child recovered or never failed', () => {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-1 finished.',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Background subagent child-1 finished.' }],
        source,
      })),
      // No childErrors entry: the child's last turn did not fail.
      deps(),
    )
    expect(folded.state.frames[0]).not.toHaveProperty('error')
  })

  it('does not attach an error to a relay even if the sender id matches', () => {
    const source = {
      kind: 'subagent-report',
      form: 'relay',
      senderSessionId: 'child-1',
    } as unknown as MessageSource
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'handoff content' }],
        source,
      })),
      deps({}, new Map(), new Map([['child-1', { message: 'boom', code: 'X' }]])),
    )
    expect(folded.state.frames[0]).not.toHaveProperty('error')
  })

  it('keeps the full text as body when the first content block is not text', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'report arrived.' },
        ],
        // No sender id: the full text is the notice body even when it equals
        // the summary (the settlement dedupe applies to sender ids only).
        source: { kind: 'job-finished', form: 'notice', summary: 'report arrived.' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'report arrived.',
      body: 'report arrived.',
    }])
  })

  it('folds a summary-only notice without a body', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'Background job subagent-1 finished.' }],
        source: {
          kind: 'subagent-settled', form: 'notice',
          summary: 'Background job subagent-1 finished.', senderSessionId: 'child-1',
        } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(folded.lines).toEqual(['[notice] Background job subagent-1 finished.\n'])
    expect(folded.state.frames).toEqual([{ kind: 'notice', seq: 1, summary: 'Background job subagent-1 finished.' }])
  })

  it('keeps context-form injections off the terminal stream', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'assembled context' }],
        source: { kind: 'system-prompt' },
      })),
      deps(),
    )
    expect(folded.lines).toEqual([])
    expect(folded.state.frames).toEqual([])
  })

  it('drops a notice injection with no displayable account', () => {
    // A plugin notice with neither a summary nor text has nothing to say.
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [],
        source: { kind: 'plugin-notice', form: 'notice' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(folded.lines).toEqual([])
    expect(folded.state.frames).toEqual([])
    // An agent relay names its sender even when the message body is empty.
    const relay = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-1' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(relay.state.frames).toEqual([{
      kind: 'notice',
      // The suite's seq counter is shared across events in one test.
      seq: relay.state.frames[0]!.seq,
      summary: 'Message from agent "child-1"',
      agentMessage: true,
    }])
  })

  // A tool-jobs settlement injects a single text block whose account is the
  // flattened `<kind> <label> [status: …]` summary; the fold reads the summary
  // off the source and rewrites it into a sentence. Fold one and return the
  // rendered notice frame.
  function foldJobNotice(account: string): Extract<Frame, { kind: 'notice' }> | undefined {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'background job bash-1 finished. Read its output with job_output.' }],
        source: { kind: 'tool-jobs', form: 'notice', summary: account } as unknown as MessageSource,
      })),
      deps(),
    )
    return folded.state.frames[0] as Extract<Frame, { kind: 'notice' }> | undefined
  }

  it('reads the goal tool wrap-up as a plain ● account, its instruction hidden', () => {
    // The upstream account is `<action>: <objective>`; the terminal says
    // `Goal complete: <objective>` on the standard ● row — no body (the body
    // is an instruction to the model, not text for the reader) and none of the
    // dim "message from elsewhere" treatment, which is for other agents.
    const fold = (summary: string, text: string): Frame | undefined => foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'tool-goal', form: 'notice', summary } as unknown as MessageSource,
      })),
      deps(),
    ).state.frames[0]
    const done = fold('complete: 延时10秒钟', '<goal_complete>\nObjective: "延时10秒钟"\nWrite the closing message now.\n</goal_complete>')
    expect(done).toMatchObject({ kind: 'notice', summary: 'Goal complete: 延时10秒钟', goalNotice: true })
    expect((done as Extract<Frame, { kind: 'notice' }>).body).toBeUndefined()
    // The blocked report keeps the same shape.
    const blocked = fold('blocked: 延时10秒钟', '<goal_blocked>\nBlocked: "too slow"\n</goal_blocked>')
    expect(blocked).toMatchObject({ kind: 'notice', summary: 'Goal blocked: 延时10秒钟', goalNotice: true })
    // An account without the action prefix falls through to the raw summary
    // rather than guessing at its shape.
    const unknown = fold('something else', 'text')
    expect(unknown).toMatchObject({ kind: 'notice', summary: 'something else' })
  })

  it('rewrites a bash settlement into a named sentence with its exit code', () => {
    const frame = foldJobNotice('bash sleep 5 && echo "done" [status: completed, exit code: 0]')
    expect(frame?.summary).toBe('Background command "sleep 5 && echo "done"" completed (exit code: 0)')
  })

  it('renders a killed settlement as "was killed" with the signal detail', () => {
    const frame = foldJobNotice('bash sleep 999 [status: killed, signal: SIGTERM]')
    expect(frame?.summary).toBe('Background command "sleep 999" was killed (signal: SIGTERM)')
  })

  it('renders a failed subagent settlement with its failure detail', () => {
    const frame = foldJobNotice('subagent refactor auth module [status: failed, max-tokens]')
    expect(frame?.summary).toBe('Background subagent "refactor auth module" failed (max-tokens)')
  })

  it('omits the parentheses when the settlement carries no detail', () => {
    const frame = foldJobNotice('workflow release [status: completed]')
    expect(frame?.summary).toBe('Background workflow "release" completed')
  })

  it('names an unknown job kind as a generic background job', () => {
    const frame = foldJobNotice('ralph iterate until green [status: completed]')
    expect(frame?.summary).toBe('Background job "iterate until green" completed')
  })

  it('passes a truncated account through untouched when the status bracket is cut', () => {
    // boundContextSummary caps the account at 120 chars, which can sever the
    // closing bracket; without a parseable tail the rewrite must not guess.
    const account = 'bash sleep 5 && echo "done" [status: completed, exit code: 0'
    expect(foldJobNotice(account)?.summary).toBe(account)
  })

  it('keeps a non-tool-jobs account that happens to mention a status verbatim', () => {
    // The rewrite is gated on the tool-jobs source kind, so another producer's
    // bracket-shaped text is not reinterpreted.
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'plugin note' }],
        source: { kind: 'job-finished', form: 'notice', summary: 'bash sleep [status: completed]' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect((folded.state.frames[0] as Extract<Frame, { kind: 'notice' }>).summary).toBe('bash sleep [status: completed]')
  })

  it('emits the rewritten sentence as the M2 notice line', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: 'background job bash-1 finished.' }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'bash ls [status: completed, exit code: 0]' } as unknown as MessageSource,
      })),
      deps(),
    )
    expect(folded.lines).toEqual(['[notice] Background command "ls" completed (exit code: 0)\n'])
  })

  // Agent Teams teammates settle whenever they go inactive, then wake again on
  // the next message; the routine completion notice would repeat the same
  // "finished" line for a member the team panel already tracks.
  function foldTeamSettlement(
    summary: string,
    options: { team?: boolean; error?: boolean } = {},
  ): FoldResult {
    const source = {
      kind: 'subagent-settled',
      form: 'notice',
      summary,
      senderSessionId: 'member-1',
    } as unknown as MessageSource
    const errors = options.error === true
      ? new Map([['member-1', { message: 'Connection reset by peer', code: 'NETWORK_ERROR' }]])
      : new Map()
    return foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        source,
      })),
      deps({}, new Map([['member-1', '负责校验：认领 task-2，写并运行 verify.sh']]), errors, id => options.team === true && id === 'member-1' ? 'verifier' : undefined),
    )
  }

  it('names a teammate relay by its roster name, not its spawn description', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Agent member-1 sent a message: ' },
          { type: 'text', text: 'task-1 done.' },
        ],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'member-1' } as unknown as MessageSource,
      })),
      deps({}, new Map([['member-1', 'PM：需求规格 PRD 与 README']]), new Map(), id => id === 'member-1' ? 'pm' : undefined),
    )
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Message from agent "pm"',
      body: 'task-1 done.',
      agentMessage: true,
    }])
  })

  it('hides a teammate\'s routine completion settlement', () => {
    for (const summary of [
      'Background subagent member-1 finished and will do no further work unless you send it more.',
      'Background subagent member-1 finished. It cannot receive follow-up messages.',
    ]) {
      const folded = foldTeamSettlement(summary, { team: true })
      expect(folded.state.frames).toEqual([])
      expect(folded.lines).toEqual([])
    }
  })

  it('keeps a non-team subagent\'s routine completion settlement', () => {
    const summary = 'Background subagent member-1 finished and will do no further work unless you send it more.'
    const folded = foldTeamSettlement(summary, { team: false })
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent "负责校验：认领 task-2，写并运行 verify.sh" finished and will do no further work unless you send it more.',
    }])
  })

  it('keeps abnormal teammate settlements visible with a marker tone', () => {
    for (const [summary, tone] of [
      ['Background subagent member-1 was stopped before it finished.', 'warn'],
      ['Background subagent member-1 ran out of room before it finished.', 'warn'],
      ['Background subagent member-1 declined the task.', 'warn'],
      ['Background subagent member-1 failed before it finished.', 'error'],
      ['Background subagent member-1 ended abnormally (weird) before it finished.', 'error'],
    ] as const) {
      const folded = foldTeamSettlement(summary, { team: true })
      expect(folded.state.frames).toHaveLength(1)
      expect(folded.state.frames[0]).toMatchObject({ kind: 'notice', settlementTone: tone })
    }
  })

  it('keeps a routine settlement without a marker tone', () => {
    const summary = 'Background subagent member-1 finished and will do no further work unless you send it more.'
    const folded = foldTeamSettlement(summary, { team: false })
    expect(folded.state.frames[0]).not.toHaveProperty('settlementTone')
  })

  it('keeps a teammate\'s settlement when its last turn failed', () => {
    const summary = 'Background subagent member-1 finished and will do no further work unless you send it more.'
    const folded = foldTeamSettlement(summary, { team: true, error: true })
    expect(folded.state.frames).toEqual([{
      kind: 'notice',
      seq: 1,
      summary: 'Background subagent "verifier" finished and will do no further work unless you send it more.',
      error: { message: 'Connection reset by peer', code: 'NETWORK_ERROR' },
      settlementTone: 'error',
    }])
  })
})

describe('fold: assistant streaming', () => {
  it('accumulates text deltas into one open frame and streams them verbatim', () => {
    let state = createFrameState()
    const lines: string[] = []
    for (const text of ['Hel', 'lo']) {
      const folded = streamChunk(state, text, -1)
      state = folded.state
      lines.push(...folded.lines)
    }
    expect(lines).toEqual(['Hel', 'lo'])
    expect(state.frames).toEqual([{ kind: 'assistant', seq: -1, turn: 1, step: 1, text: 'Hello', streaming: true }])
  })

  it('commits the stream: replaces text, closes the frame, and closes the line', () => {
    let state = createFrameState()
    const lines: string[] = []
    for (const text of ['Hel', 'lo']) {
      const folded = streamChunk(state, text, -1)
      state = folded.state
      lines.push(...folded.lines)
    }
    const committed = foldEvent(state, assistant('Hello'), deps())
    lines.push(...committed.lines)
    expect(lines).toEqual(['Hel', 'lo', '\n'])
    // The committed frame keeps the synthetic seq of the live frame that opened it.
    expect(committed.state.frames).toEqual([{ kind: 'assistant', seq: -1, turn: 1, step: 1, text: 'Hello', streaming: false }])
  })

  it('prints the committed text when no stream preceded it', () => {
    const { lines, state } = replay([assistant('answer')])
    expect(lines).toEqual(['answer\n'])
    expect(state.frames).toEqual([{ kind: 'assistant', seq: 1, turn: 1, step: 1, text: 'answer', streaming: false }])
  })

  it('does not reprint or pad a committed text already ending in a newline', () => {
    const streamed = streamChunk(createFrameState(), 'x\n', -1)
    const committed = foldEvent(streamed.state, assistant('x\n'), deps())
    expect([...streamed.lines, ...committed.lines]).toEqual(['x\n'])
  })

  it('folds reasoning deltas into the open frame thinking', () => {
    const first = streamReasoning(createFrameState(), 'think', -1, 1000)
    const second = streamReasoning(first.state, 'ing', -1, 2000)
    expect([...first.lines, ...second.lines]).toEqual([])
    expect(second.state.frames).toEqual([{
      kind: 'assistant',
      seq: -1,
      turn: 1,
      step: 1,
      text: '',
      streaming: true,
      // The second delta at t=2000 refreshes the span to one second already.
      thinking: { text: 'thinking', startedAt: 1000, seconds: 1 },
    }])
  })

  it('computes thinking seconds from event times at the commit point', () => {
    const started = streamReasoning(createFrameState(), 'hmm', -1, 10_000)
    const committed = foldEvent(started.state, {
      type: 'assistant/message',
      seq: 2,
      time: 14_600,
      data: { turn: 1, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'p', model: 'm' } }) },
    } as unknown as SessionEvent<'assistant/message'>, deps())
    expect(committed.state.frames).toEqual([{
      kind: 'assistant',
      seq: -1,
      turn: 1,
      step: 1,
      text: 'answer',
      streaming: false,
      thinking: { text: 'hmm', startedAt: 10_000, seconds: 5 },
    }])
  })

  it('computes thinking seconds when the turn ends mid-stream', () => {
    const started = streamReasoning(createFrameState(), 'hmm', -1, 1000)
    const ended = foldEvent(started.state, { type: 'turn/end', seq: 2, time: 4500, data: { turn: 1, reason: { kind: 'completed' } } } as SessionEvent<'turn/end'>, deps())
    expect(ended.state.frames[0]).toMatchObject({ kind: 'assistant', streaming: false, thinking: { text: 'hmm', seconds: 4 } })
  })

  it('extracts reasoning from a committed message with no stream', () => {
    const committed = {
      type: 'assistant/message',
      seq: 1,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: createAssistantMessage({
          content: [{ type: 'reasoning', text: 'why' }, { type: 'text', text: 'answer' }],
          source: { provider: 'p', model: 'm' },
        }),
      },
    } as unknown as SessionEvent<'assistant/message'>
    const { state } = replay([committed])
    expect(state.frames[0]).toMatchObject({ kind: 'assistant', text: 'answer', streaming: false, thinking: { text: 'why', seconds: 0 } })
  })

  it('recovers thinking seconds from the embedded stream on replay', () => {
    // A resume replays the durable message alone — no live deltas — so the
    // seconds come from the persisted stream timings: the commit time minus
    // the first reasoning chunk (the live clock's exact formula).
    const committed = ev('assistant/message', {
      turn: 1,
      step: 1,
      stream: [
        { type: 'chunk', time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
        { type: 'reasoning-chunks', time0: 1000, index: 0, dt: [10, 20], texts: ['wh', 'y'] },
        { type: 'chunk', time: 2500, chunk: { type: 'block-start', index: 1, blockType: 'text' } },
      ],
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: 'why' }, { type: 'text', text: 'answer' }],
        source: { provider: 'p', model: 'm' },
      }),
    }, 4000)
    const { state } = replay([committed])
    expect(state.frames[0]).toMatchObject({ kind: 'assistant', text: 'answer', streaming: false, thinking: { text: 'why', startedAt: 1000, seconds: 3 } })
  })

  it('falls back to the compacted run start when no raw block-start is recorded', () => {
    const committed = ev('assistant/message', {
      turn: 1,
      step: 1,
      stream: [
        { type: 'reasoning-chunks', time0: 2000, index: 0, dt: [10], texts: ['why'] },
      ],
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: 'why' }, { type: 'text', text: 'answer' }],
        source: { provider: 'p', model: 'm' },
      }),
    }, 5000)
    const { state } = replay([committed])
    expect(state.frames[0]).toMatchObject({ thinking: { text: 'why', startedAt: 2000, seconds: 3 } })
  })
})

describe('fold: tool cards', () => {
  it('falls back to a generic call card when the tool has no presentation', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'read_file', arguments: '{"path":"a.ts"}' }),
      deps(),
    )
    expect(folded.lines).toEqual(['[tool] read_file\n'])
    const frame = folded.state.frames[0]
    expect(frame).toMatchObject({ kind: 'tool', callId: 'c1', name: 'read_file', args: { path: 'a.ts' } })
    expect(frame).toMatchObject({ call: { card: 'generic', title: 'read_file', rawInput: { path: 'a.ts' } } })
  })

  it('falls back to the generic card for malformed logged arguments', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'read_file', arguments: 'not-json' }),
      deps(),
    )
    const frame = folded.state.frames[0]
    expect(frame).toMatchObject({ args: undefined, call: { card: 'generic', rawInput: 'not-json' } })
  })

  it('renders terminal call and result cards from the tool presentation', () => {
    const bash: ToolPresentation = {
      presentCall: () => ({ card: 'terminal', title: 'ls', cwd: '/tmp' }),
      presentResult: () => ({ card: 'terminal', title: 'ls', output: 'a.txt\n', exitCode: 0 }),
    }
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{"command":"ls"}' })
    const result = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'a.txt\n' }],
        isError: false,
      }),
    })
    const { lines, state } = replay([call, result], { bash })
    expect(lines).toEqual(['$ ls\n', 'a.txt\n', 'exit 0\n'])
    const frame = state.frames[0]
    expect(frame).toMatchObject({ call: { card: 'terminal' }, result: { card: 'terminal', exitCode: 0 } })
  })

  it('renders diff call and result cards', () => {
    const write: ToolPresentation = {
      presentCall: () => ({
        card: 'diff',
        title: 'Write a.ts',
        diffs: [{ path: 'a.ts', oldText: null, newText: 'x\n' }],
      }),
      presentResult: () => ({
        card: 'diff',
        title: 'Write a.ts',
        diffs: [{ path: 'a.ts', oldText: '', newText: 'x\n' }],
      }),
    }
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'write', arguments: '{}' })
    const result = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: ToolCallId('c1'), content: [], isError: false }),
    })
    const { lines } = replay([call, result], { write })
    expect(lines).toEqual(['[diff] Write a.ts\n', '  a.ts (new)\n', '  a.ts\n', '+ x\n'])
  })

  it('renders the raw result content when the tool has no result presentation', () => {
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'read_file', arguments: '{}' })
    const result = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('c1'),
        content: [{ type: 'text', text: 'a.ts content' }],
        isError: false,
      }),
    })
    const { lines } = replay([call, result])
    expect(lines).toEqual(['[tool] read_file\n', 'a.ts content\n'])
  })

  it('strips the outer console fence and carries the error flag on failed results', () => {
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{}' })
    const result = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('c1'),
        content: [{ type: 'text', text: '```console\nError: rejected\n```' }],
        isError: true,
      }),
    })
    const { lines, state } = replay([call, result])
    expect(lines).toEqual(['[tool] bash\n', 'Error: rejected\n'])
    // tool/result updates the pending tool frame in place — still frames[0].
    const frame = state.frames[0] as Extract<Frame, { kind: 'tool' }> | undefined
    expect(frame?.isError).toBe(true)
  })

  it('ignores an orphan tool result with no matching pending call', () => {
    const result = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: ToolCallId('c9'), content: [], isError: false }),
    })
    const { lines, state } = replay([result])
    expect(lines).toEqual([])
    expect(state.frames).toEqual([])
  })
})

describe('fold: todo plan', () => {
  it('renders the standing plan on write and clears it on turn/start', () => {
    const write = ev('todo/write', {
      todos: [
        { content: 'pending task', status: 'pending' },
        { content: 'active task', status: 'in_progress' },
        { content: 'done task', status: 'completed' },
      ],
    })
    const turnStart = ev('turn/start', { turn: 2 })
    const { lines, state } = replay([write, turnStart])
    expect(lines).toEqual([
      '● Todo list\n',
      '  ⎿  ◻ pending task\n',
      '     ◼ active task\n',
      '     ✔ done task\n',
    ])
    expect(state.plan).toBeUndefined()
  })

  it('hides the standing plan once every item is completed', () => {
    const { state } = replay([ev('todo/write', {
      todos: [
        { content: 'task one', status: 'completed' },
        { content: 'task two', status: 'completed' },
      ],
    })])
    expect(state.plan).toBeUndefined()
  })

  it('keeps the plan across assistant output until the next turn starts', () => {
    const { state } = replay([ev('todo/write', { todos: [{ content: 'task', status: 'pending' }] }), assistant('ok')])
    expect(state.plan).toEqual([{ content: 'task', status: 'pending' }])
  })
})

describe('fold: interruption marker', () => {
  it('appends the marker when the user aborts the turn', () => {
    const { lines, state } = replay([
      ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ])
    expect(lines).toEqual(['[interrupted] Interrupted\n'])
    expect(state.frames.at(-1)).toEqual({ kind: 'interrupted', seq: 1 })
  })

  it('does not mark non-user aborts or completed turns', () => {
    const legacy = replay([ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'legacy' } } })])
    expect(legacy.state.frames).toEqual([])
    const done = replay([ev('turn/end', { turn: 1, reason: { kind: 'completed' } })])
    expect(done.state.frames).toEqual([])
  })

  it('summarizes a completed turn with its duration and landing time', () => {
    const start = { ...ev('turn/start', { turn: 1 }), time: 0 }
    const end = { ...ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), time: 110_000 }
    const { lines, state } = replay([start, end])
    expect(state.frames.at(-1)).toEqual({ kind: 'completed', seq: 2, durationMs: 110_000, completedAt: 110_000 })
    // The clock segment is locale-dependent; the shape is fixed.
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^Worked for 1m 50s · done \d{1,2}:\d{2} (AM|PM)\n$/)
  })

  it('keeps the interrupted and error markers exclusive of the completion summary', () => {
    const aborted = replay([
      { ...ev('turn/start', { turn: 1 }), time: 0 },
      { ...ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }), time: 5_000 },
    ])
    expect(aborted.state.frames.map(frame => frame.kind)).toEqual(['interrupted'])
    const failed = replay([
      { ...ev('turn/start', { turn: 1 }), time: 0 },
      { ...ev('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'BOOM' } } }), time: 5_000 },
    ])
    expect(failed.state.frames.map(frame => frame.kind)).toEqual(['error'])
  })
})

describe('fold: active step', () => {
  it('opens the thinking clock on step/start and closes it on step/end', () => {
    const { state: open } = replay([ev('step/start', { turn: 1, step: 1 })])
    expect(open.activeStep).toEqual({ turn: 1, step: 1, startedAt: 0 })
    const { state: closed } = replay([
      ev('step/start', { turn: 1, step: 1 }),
      ev('step/end', { turn: 1, step: 1 }),
    ])
    expect(closed.activeStep).toBeUndefined()
  })

  it('ignores a stale step/end and clears the clock on turn/end', () => {
    const stale = replay([
      ev('step/start', { turn: 1, step: 2 }),
      ev('step/end', { turn: 1, step: 1 }),
    ])
    expect(stale.state.activeStep).toEqual({ turn: 1, step: 2, startedAt: 0 })
    const ended = replay([
      ev('step/start', { turn: 1, step: 1 }),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(ended.state.activeStep).toBeUndefined()
  })
})

describe('fold: turn clock', () => {
  it('opens the heartbeat clock on turn/start and holds it across step boundaries', () => {
    const started = replay([ev('turn/start', { turn: 1 })])
    expect(started.state.turnStartedAt).toBe(0)
    // The clock survives step/end so the heartbeat does not flicker between steps.
    const mid = replay([
      ev('turn/start', { turn: 1 }),
      ev('step/start', { turn: 1, step: 1 }),
      ev('step/end', { turn: 1, step: 1 }),
    ])
    expect(mid.state.turnStartedAt).toBe(0)
    expect(mid.state.activeStep).toBeUndefined()
  })

  it('clears the heartbeat clock on turn/end', () => {
    const ended = replay([
      ev('turn/start', { turn: 1 }),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(ended.state.turnStartedAt).toBeUndefined()
  })
})

describe('fold: per-turn token count', () => {
  // One settled step carrying its generated output count.
  const step = (turn: number, stepNumber: number, outputTokens: number): SessionEvent<'assistant/message'> =>
    ev('assistant/message', {
      turn,
      step: stepNumber,
      stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: 'x' }], source: { provider: 'p', model: 'm' } }),
      usage: { inputTokens: 10, outputTokens },
    })

  it('sums output tokens across a turn and resets on the next turn/start', () => {
    const within = replay([
      ev('turn/start', { turn: 1 }),
      step(1, 1, 800),
      step(1, 2, 1200),
    ])
    expect(within.state.turnTokens).toBe(2000)
    const across = replay([
      ev('turn/start', { turn: 1 }),
      step(1, 1, 800),
      ev('turn/start', { turn: 2 }),
      step(2, 1, 500),
    ])
    // The second turn starts fresh: only its own 500 counts.
    expect(across.state.turnTokens).toBe(500)
  })
})

describe('fold: commands', () => {
  it('renders a user slash command and pairs its settled outcome', () => {
    const run = ev('command/run', { commandId: CommandId('c1'), name: 'quit', args: '', source: { kind: 'user' } })
    const done = ev('command/done', { commandId: CommandId('c1'), kind: 'success', text: 'bye' })
    const { lines, state } = replay([run, done])
    expect(lines).toEqual(['/quit\n'])
    expect(state.frames).toEqual([{
      kind: 'command',
      seq: 1,
      commandId: CommandId('c1'),
      name: 'quit',
      args: '',
      done: { kind: 'success', text: 'bye' },
    }])
  })

  it('records an error outcome without a text payload', () => {
    const run = ev('command/run', { commandId: CommandId('c2'), name: 'compact', source: { kind: 'user' } })
    const done = ev('command/done', { commandId: CommandId('c2'), kind: 'error' })
    const { state } = replay([run, done])
    const frame = state.frames.at(-1)
    expect(frame).toMatchObject({ kind: 'command', name: 'compact', done: { kind: 'error' } })
    expect('args' in (frame as Extract<Frame, { kind: 'command' }>)).toBe(false)
  })

  it('ignores an orphan command settlement', () => {
    const done = ev('command/done', { commandId: CommandId('c9'), kind: 'success', text: 'x' })
    const { lines, state } = replay([done])
    expect(lines).toEqual([])
    expect(state.frames).toEqual([])
  })
})

describe('fold: turn boundaries', () => {
  it('closes streaming assistant frames on turn/end', () => {
    const streamed = streamChunk(createFrameState(), 'partial', -1)
    const ended = foldEvent(streamed.state, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), deps())
    expect(ended.state.frames).toEqual([{ kind: 'assistant', seq: -1, turn: 1, step: 1, text: 'partial', streaming: false }])
    expect(ended.state.openAssistant.size).toBe(0)
  })

  it('ignores unknown event families', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('request/header', { header: {} as never, reason: 'initial' }),
      deps(),
    )
    expect(folded.lines).toEqual([])
    expect(folded.state.frames).toEqual([])
  })
})

describe('fold: replay determinism', () => {
  it('folds the same event sequence into the same frames and lines', () => {
    // Live stream chunks are transient (assistant-stream bus), so replay
    // determinism covers the durable events only.
    const events = [
      ev('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })),
      assistant('Hello'),
      ev('todo/write', { todos: [{ content: 'task', status: 'in_progress' }] }),
      ev('turn/start', { turn: 2 }),
      ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    expect(replay(events)).toEqual(replay(events))
  })
})

describe('readableFailureMessage', () => {
  it('extracts the message from a standard nested JSON envelope', () => {
    expect(readableFailureMessage('{"error":{"type":"overloaded_error","message":"Overloaded"}}'))
      .toBe('Overloaded')
    expect(readableFailureMessage('{"message":"rate limited","code":429}'))
      .toBe('rate limited')
  })

  it('extracts the inner message from an SSE frame wrapping JSON', () => {
    const raw = '{"error":{"message":"event:error\\ndata:{\\"id\\":\\"r-1\\",\\"code\\":\\"rate_limit\\",\\"message\\":\\"Rate limit exceeded\\"}\\n\\n","type":"invalid_request_error"},"type":"error"}'
    expect(readableFailureMessage(raw)).toBe('Rate limit exceeded')
  })

  it('falls back to the raw text for plain-text and unparseable bodies', () => {
    expect(readableFailureMessage('Connection reset by peer')).toBe('Connection reset by peer')
    expect(readableFailureMessage('{"truncated":')).toBe('{"truncated":')
  })
})

describe('fold: main-agent turn failure', () => {
  it('appends a readable error frame when the turn ends in error', () => {
    const folded = foldEvent(
      createFrameState(),
      ev('turn/end', {
        turn: 1,
        reason: { kind: 'error', error: { message: '{"error":{"message":"Overloaded"}}', code: 'OVERLOADED' } },
      }),
      deps(),
    )
    expect(folded.state.frames).toEqual([{ kind: 'error', seq: 1, message: 'Overloaded', code: 'OVERLOADED' }])
    expect(folded.lines).toEqual(['[error] Error: Overloaded (code: OVERLOADED)\n'])
  })

  it('appends no error frame for a completed or user-cancelled turn', () => {
    const completed = foldEvent(createFrameState(), ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), deps())
    expect(completed.state.frames).toEqual([])
    const interrupted = foldEvent(
      createFrameState(),
      ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      deps(),
    )
    expect(interrupted.state.frames.map(frame => frame.kind)).toEqual(['interrupted'])
  })
})

describe('fold: abandoned pendings settle at turn boundaries', () => {
  it('settles a pending tool with a marker on turn/end so it can leave the live region', () => {
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{}' })
    const { state } = replay([call])
    expect(state.pendingTools.size).toBe(1)
    const ended = foldEvent(state, ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }), deps())
    expect(ended.state.pendingTools.size).toBe(0)
    // frames[0] is the settled tool; frames[1] is the interruption marker.
    const frame = ended.state.frames[0] as Extract<Frame, { kind: 'tool' }>
    expect(frame.result).toBeUndefined()
    expect(frame.resultContent).toEqual([{ type: 'text', text: '(turn ended — no result)' }])
  })

  it('marks a pending command on turn/end but keeps the registry for its late done', () => {
    const run = ev('command/run', { commandId: CommandId('c1'), name: 'quit', args: '', source: { kind: 'user' } })
    const { state } = replay([run])
    expect(state.pendingCommands.size).toBe(1)
    const ended = foldEvent(state, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), deps())
    // The marker shows the abandoned state, but a handler slower than the turn
    // still appends its command/done — the surviving entry lets it replace the
    // marker with the real result instead of being orphaned.
    expect(ended.state.pendingCommands.size).toBe(1)
    const frame = ended.state.frames[0] as Extract<Frame, { kind: 'command' }>
    expect(frame.done).toEqual({ kind: 'success', text: '(turn ended — no result)' })
    const done = ev('command/done', { commandId: CommandId('c1'), kind: 'success', text: 'compacted' })
    const after = foldEvent(ended.state, done, deps())
    const settled = after.state.frames[0] as Extract<Frame, { kind: 'command' }>
    expect(settled.done).toEqual({ kind: 'success', text: 'compacted' })
    expect(after.state.pendingCommands.size).toBe(0)
  })

  it('leaves a pending command alone at turn/start — /plan settles after the turn it kicks off', () => {
    // /plan's handler steers its argument as a user message and returns, so
    // the event order is command/run, turn/start, command/done: the boundary
    // belongs to the turn the command itself started and must not fabricate
    // an abandoned result for the live command.
    const run = ev('command/run', { commandId: CommandId('c1'), name: 'plan', args: ' 延时10秒', source: { kind: 'user' } })
    const started = foldEvent(replay([run]).state, ev('turn/start', { turn: 1 }), deps())
    expect(started.state.pendingCommands.size).toBe(1)
    const pending = started.state.frames[0] as Extract<Frame, { kind: 'command' }>
    expect(pending.done).toBeUndefined()
    const done = ev('command/done', { commandId: CommandId('c1'), kind: 'success', text: 'Plan mode on. Use /plan off to leave.' })
    const after = foldEvent(started.state, done, deps())
    const settled = after.state.frames[0] as Extract<Frame, { kind: 'command' }>
    expect(settled.done).toEqual({ kind: 'success', text: 'Plan mode on. Use /plan off to leave.' })
  })

  it('ignores a late tool result after the turn settled the pending call', () => {
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{}' })
    const { state } = replay([call])
    const ended = foldEvent(state, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), deps())
    const late = ev('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: ToolCallId('c1'), content: [{ type: 'text', text: 'late' }], isError: false }),
    })
    const after = foldEvent(ended.state, late, deps())
    const frame = after.state.frames[0] as Extract<Frame, { kind: 'tool' }>
    expect(frame.resultContent).toEqual([{ type: 'text', text: '(turn ended — no result)' }])
  })

  it('settles pendings at turn/start too, as replay insurance for a missing turn/end', () => {
    const call = ev('tool/call', { turn: 1, step: 1, callId: ToolCallId('c1'), name: 'bash', arguments: '{}' })
    const { state } = replay([call])
    const started = foldEvent(state, ev('turn/start', { turn: 2 }), deps())
    expect(started.state.pendingTools.size).toBe(0)
    const frame = started.state.frames[0] as Extract<Frame, { kind: 'tool' }>
    expect(frame.resultContent).toEqual([{ type: 'text', text: '(turn ended — no result)' }])
  })
})
