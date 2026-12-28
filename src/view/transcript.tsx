/**
 * The transcript's frame views: one component per frame kind (user echo,
 * assistant prose with markdown tables, notice, tool call/result cards,
 * slash-command row, interruption, error) plus the shared leaf renderers
 * (the reasoning window, the blinking in-flight dot, the `⎿` output block).
 * Pure presentation over a folded Frame.
 * @module dsh-terminal/src/transcript
 */

// The source-launch tsx hook compiles with classic JSX, so the React namespace
// must be imported even though the tsc build uses react-jsx; React.useEffect
// and React.JSX.Element below keep the import used.
import React, { useState } from 'react'
import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import type { Frame } from '../fold/frames.ts'
import { contentToText, stripOuterCodeFence } from '../fold/render.ts'
import { diffRowCounts, foldInvocationLine, formatClock, formatElapsed, padToWidth, toolLabel, trimNewline, truncateToWidth, unifiedDiffRows, wrapToWidth } from './text-helpers.ts'
import type { DiffRow } from './text-helpers.ts'
import { useTerminalWidth } from './use-terminal.ts'

/** Fraction of the terminal width a tool call line may occupy before its
 *  invocation shows in full, wrapping at the terminal width. */

/** How many reasoning lines the fixed thought window shows (the latest ones). */
const THOUGHT_WINDOW_LINES = 5

/** How many lines a collapsed write card previews before the `… +K lines`
 *  hint; a click on the card reveals the whole file. */
const WRITE_PREVIEW_LINES = 10

/** The opened episode's band: one shade below the user echo's `#3a3a3a`, so
 *  the model's revealed work never reads as the user's own input. */
const EPISODE_BODY_BACKGROUND = '#303030'

/** The in-flight dot's blink period: it toggles on/off every half second. */
const BLINK_DOT_INTERVAL_MS = 500

/** The React key of one frame: its identity across re-renders. */
export function frameKey(frame: Frame): string {
  switch (frame.kind) {
    case 'user':
    case 'assistant':
    case 'notice':
    case 'interrupted':
    case 'completed':
    case 'error':
      return `${frame.kind}:${frame.seq}`
    case 'tool':
      return `${frame.kind}:${frame.callId}`
    case 'command':
      return `${frame.kind}:${frame.commandId}`
  }
}

/** One transcript frame, dispatched to its kind's view. */
export function FrameRow({
  frame,
  approvalCallId,
  thinkingExpanded,
  thinkingHovered,
  thinkingHandoff,
  thinkingRef,
  writeExpanded,
}: {
  frame: Frame
  approvalCallId: string | undefined
  /** This frame's settled thinking block was clicked back open. */
  thinkingExpanded: boolean
  /** The pointer rests on this frame's settled thinking header. */
  thinkingHovered: boolean
  /** Keep the reasoning window open with its final elapsed time during handoff. */
  thinkingHandoff?: true | undefined
  /** Registers the thinking block's element for the renderer's hit-test
   *  measurements; frames without thinking never call it. */
  thinkingRef?: (el: unknown) => void
  /** This frame's write card was clicked open: it shows the whole file. */
  writeExpanded?: boolean
}): React.JSX.Element {
  // The user and command echoes pad each line to the full terminal width so
  // their background spans the row; every other frame renders its natural width.
  const width = useTerminalWidth()
  switch (frame.kind) {
    case 'user': {
      // Echo the submitted message with the same prompt style as the input bar:
      // the marker leads the first line, later lines indent two columns so a
      // multi-line submission stays aligned. A dark-gray background spans the
      // full row (each line is space-padded to the terminal width, measured by
      // display columns so CJK and emoji pad correctly) so the user's own input
      // reads as a distinct block. This styles only the scroll-region echo; the
      // live InputBar is untouched.
      const echoLines = frame.text.split('\n')
      return (
        <Box flexDirection="column">
          {echoLines.map((line, index) => (
            <Text key={index} backgroundColor="#3a3a3a">
              {padToWidth((index === 0 ? '❯ ' : '  ') + line, width)}
            </Text>
          ))}
        </Box>
      )
    }
    case 'notice':
      // The goal's own settlement: the standard ● row with no body to open.
      // It stays out of the dim "message from elsewhere" treatment — nothing
      // arrived, the session's own goal simply changed phase.
      if (frame.goalNotice === true) {
        return (
          <Text>
            <Text color="#51cf66">●</Text> {frame.summary}
          </Text>
        )
      }
      // Another agent's message: the dim one-line account, its body on a
      // click. Every other notice keeps the ● card with its body inline.
      if (frame.agentMessage === true) {
        if (!thinkingExpanded) {
          return (
            <Box paddingLeft={2}>
              <Text dimColor={!thinkingHovered}>{frame.summary}</Text>
            </Box>
          )
        }
        // Open: the body alone on the episode body's band — the same device
        // that makes a revealed episode read as one block.
        return (
          <Box ref={thinkingRef} flexDirection="column" width={width} backgroundColor={EPISODE_BODY_BACKGROUND}>
            <Box flexDirection="column" paddingLeft={2}>
              {frame.body === undefined
                ? null
                : wrapToWidth(trimNewline(frame.body), Math.max(1, width - 4)).map((line, index) => (
                  <Text key={index} dimColor>{line === '' ? ' ' : line}</Text>
                ))}
            </Box>
          </Box>
        )
      }
      return (
        <Box flexDirection="column">
          {frame.tone === 'warn'
            ? <Text color="#ffd43b">● {frame.summary}</Text>
            : frame.settlementTone === 'warn'
              ? <Text><Text color="#ffd43b">●</Text> {frame.summary}</Text>
              : frame.settlementTone === 'error'
                ? <Text><Text color="red">●</Text> {frame.summary}</Text>
                : <Text><Text color="#51cf66">●</Text> {frame.summary}</Text>}
          {frame.body === undefined ? null : <IndentedBlock text={trimNewline(frame.body)} />}
          {frame.error === undefined ? null : (
            <Text>
              <Text dimColor>  ⎿  </Text>
              <Text color="red">Error: {frame.error.message}</Text>
              <Text dimColor> (code: {frame.error.code})</Text>
            </Text>
          )}
        </Box>
      )
    case 'assistant': {
      const lines = frame.text.split('\n')
      // The marker sits on the first non-empty line; leading empty lines
      // (models often open a stream with a newline) render nothing at all.
      const first = lines.findIndex(line => line !== '')
      // Trailing empties collapse the same way — models often close a stream
      // with newlines before a tool call, and rendering them stacks blank
      // lines on top of the frame wrapper's own one-line margin. Paragraph
      // breaks inside the message are untouched.
      let last = lines.length - 1
      while (last >= 0 && lines[last] === '') last--
      const hasText = first !== -1 && thinkingHandoff !== true
      return (
        <Box flexDirection="column">
          {/* A committed thought can retain the live window without extending
              its recorded duration while the next transcript frame is pending. */}
          {frame.thinking !== undefined
            ? <ThinkingBlock thinking={frame.thinking} live={thinkingHandoff === true || (frame.streaming && frame.text === '')} expanded={thinkingExpanded} hovered={thinkingHovered} blockRef={thinkingRef} />
            : null}
          {/* The breathing row belongs to the box-text pair: with no text in
              the frame the box ends it, and the frame wrapper's own margin is
              the single blank line to the next frame. */}
          {frame.thinking !== undefined && hasText ? <Text> </Text> : null}
          {hasText ? assistantContent(lines.slice(first, last + 1)) : null}
        </Box>
      )
    }
    case 'tool':
      return (
        <ToolRow
          frame={frame}
          awaitingApproval={frame.callId === approvalCallId}
          writeExpanded={writeExpanded === true}
        />
      )
    case 'command':
      return <CommandRow frame={frame} width={width} />
    case 'interrupted':
      return <Text color="#ffd43b">● Interrupted · What should dsh do instead?</Text>
    case 'completed':
      // The Claude Code completion summary: one dim line stating how long the
      // turn worked and when it landed, closing out the turn's frames.
      return <Text dimColor>  Worked for {formatElapsed(frame.durationMs)} · done {formatClock(frame.completedAt)}</Text>
    case 'error':
      return (
        <Text>
          <Text color="red">● Error: {frame.message}</Text> <Text dimColor>(code: {frame.code})</Text>
        </Text>
      )
  }
}

/** The reasoning window. Live, the header dot blinks above a `│` rule —
 *  aligned onto the header's text column — carrying a fixed-height window over
 *  the latest rows, so the streaming surface stays compact however long the
 *  thought runs. Once thinking ends the block collapses to the one dim
 *  `Thought for Ns` row, lifting out of the dim under the pointer's hover; a
 *  click swaps the row for the reasoning in full — the open block is content
 *  alone, no header, on the episode body's dark band — and a click on the
 *  content collapses it back. Toggle and hover both hit-test in the renderer. */
function ThinkingBlock({
  thinking,
  live,
  expanded,
  hovered,
  blockRef,
}: {
  thinking: Extract<Frame, { kind: 'assistant' }>['thinking'] & object
  /** The reasoning stream is still open: the header dot blinks until it ends. */
  live: boolean
  /** A settled block the click swapped open: the content replaces the header. */
  expanded: boolean
  /** The pointer rests on the collapsed header row: it drops the dim. */
  hovered: boolean
  /** Registers the whole block's element so the renderer can measure its
   *  height — the click target is the collapsed header or the open content. */
  blockRef?: ((el: unknown) => void) | undefined
}): React.JSX.Element {
  const showBody = live || expanded
  // Reasoning lines are long prose; each wraps into full-width physical rows
  // (never clipped). The live box is a fixed-height window scrolling over the
  // latest rows so the streaming surface stays compact; the settled block the
  // user clicked open shows the reasoning in full — the live window always
  // scrolled past more than it held, and the deliberate expand should not
  // hand back less than the stream showed.
  // The row budget: the body's two-column indent, plus the live rule's own
  // two columns (`│ `) riding inside the same indent. Wrapping is by display
  // width (CJK rows occupy two columns) — a char-count wrap would overflow
  // the budget and ink's own re-wrap would strand the excess on the rule's
  // column, fusing content onto the line.
  const width = useTerminalWidth()
  const contentWidth = Math.max(1, width - (live ? 4 : 2))
  const physical = showBody ? wrapToWidth(thinking.text, contentWidth) : []
  const windowed = live ? physical.slice(-THOUGHT_WINDOW_LINES) : physical
  const body = (
    /* The body indents two columns onto the header's text column; live,
       a `│ ` rule leads each row there, marking the reasoning as an
       in-flight stream. The settled block the click opens stays plain. */
    <Box flexDirection="column" marginLeft={2}>
      {/* An empty paragraph still occupies its row: a zero-width Text
          collapses to zero height, which would both drop the paragraph
          break and desynchronize the toggle's predicted height delta. */}
      {windowed.map((line, index) => (
        <Text key={index} dimColor>{live ? `│ ${line === '' ? ' ' : line}` : (line === '' ? ' ' : line)}</Text>
      ))}
    </Box>
  )
  return (
    <Box flexDirection="column" {...(blockRef === undefined ? {} : { ref: blockRef })}>
      {/* The open block is the reasoning alone: the header only leads the
          collapsed row and the live stream. */}
      {live
        ? <Text><BlinkingDot /> Thinking for {thinking.seconds}s</Text>
        : expanded
          ? null
          : hovered
            ? <Text>  Thought for {thinking.seconds}s</Text>
            : <Text dimColor>  Thought for {thinking.seconds}s</Text>}
      {/* A block the click opened sits on the episode body's band, so both
          kinds of reveal read as the same device; the live stream stays
          plain — it is the working surface, not a recalled block. */}
      {showBody
        ? (expanded
          ? <Box flexDirection="column" width={width} backgroundColor={EPISODE_BODY_BACKGROUND}>{body}</Box>
          : body)
        : null}
    </Box>
  )
}

/** The shell tools, counted as commands in an episode's sentence. */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'pwsh', 'terminal'])

/** The content search tools, counted as patterns searched. Their result is a
 *  set of matches across files, so "files" would misreport what was done. */
export const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(['grep', 'glob'])

/** The file readers, counted as files read. */
export const READ_TOOL_NAMES: ReadonlySet<string> = new Set(['read', 'read_image'])

/** The session-state tools: the todo list and the goal. Their effect is
 *  already on screen in the Todo and Goal panels, so a per-call card repeats
 *  what the reader can see standing above the input bar. */
export const STATE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
])

/** The background-job tools: listing, reading, and stopping. One kind — they
 *  all act on the same jobs registry, and the output is the card's payload
 *  rather than the act, which the expanded episode still shows in full. */
export const JOB_TOOL_NAMES: ReadonlySet<string> = new Set(['job_list', 'job_output', 'job_kill'])

/**
 * The tools an episode absorbs. Everything else keeps its own card:
 *
 * - `write`, `edit`, `apply_patch` — the arguments are the interesting part
 *   (which file, which lines); behind a count a reader cannot tell what the
 *   model changed without opening every run.
 * - `exit_plan_mode` — its call carries the plan document the review panel
 *   anchors to, and once approved it becomes the `● User approved DSH's plan`
 *   verdict. Folding it would hide the plan.
 * - `workflow`, `web_*`, `skill`, `schedule_*`, the terminal-control tools —
 *   each is a distinct act whose own card says more than a count would, and
 *   some (a workflow run) are the only visible trace of work running
 *   elsewhere.
 *
 * The absorbed kinds are the ones a task spends its time in: thinking,
 * running commands, searching, reading files, driving the session's own state
 * and its background jobs. They repeat, so they are the ones worth counting.
 */
/** Every tool that acts on the agent system: delegating, listing, messaging,
 *  interrupting, and the shared task board. The run sentence counts them as
 *  one kind — what a reader needs is how much work went to agents, not which
 *  control call each one was (the expanded body still shows the original card
 *  for every call). */
export const AGENT_OPERATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'subagent',
  'spawn_teammate',
  'list_agents',
  'send_message',
  'interrupt_agent',
  'wait_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

export const FOLDABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SHELL_TOOL_NAMES,
  ...SEARCH_TOOL_NAMES,
  ...READ_TOOL_NAMES,
  ...AGENT_OPERATION_TOOL_NAMES,
  ...STATE_TOOL_NAMES,
  ...JOB_TOOL_NAMES,
])

/**
 * Whether one frame is a settled tool call that folds into an episode: one of
 * the five absorbed kinds (commands, searches, reads). An open call keeps its
 * own card (its dot is still blinking — the run is not over), and a failed one
 * does too (its red result is what a reader needs, so folding it behind a
 * count would hide the failure).
 * @param frame - the frame to test.
 * @returns whether the frame belongs in a collapsible run.
 */
export function isFoldableCall(frame: Frame): boolean {
  if (frame.kind !== 'tool') return false
  if (!FOLDABLE_TOOL_NAMES.has(frame.name)) return false
  if (frame.result === undefined && frame.resultContent === undefined) return false
  return frame.isError !== true
}

/** The count groupings a run can report, in the order the sentence lists them:
 *  search first (it is how a task usually starts), then commands, then reads.
 *  Each carries both tenses — a live run reports what it is doing, a settled
 *  one what it did. */
const RUN_GROUPS: readonly {
  readonly noun: string
  readonly past: string
  readonly present: string
  /** Count the occurrences (`updated state 2 times`) instead of the objects
   *  (`ran 2 shell commands`). The state and job tools act on a single
   *  standing thing — one todo list, one goal, one jobs registry — so their
   *  number is how often it was touched, not how many of it exist. */
  readonly counted?: true
  readonly matches: (name: string) => boolean
}[] = [
  { noun: 'pattern', past: 'searched for', present: 'searching for', matches: name => SEARCH_TOOL_NAMES.has(name) },
  { noun: 'shell command', past: 'ran', present: 'running', matches: name => SHELL_TOOL_NAMES.has(name) },
  { noun: 'file', past: 'read', present: 'reading', matches: name => READ_TOOL_NAMES.has(name) },
  // The agent calls read like the shell ones but name their subject: `ran 5
  // agent operations`.
  { noun: 'agent operation', past: 'ran', present: 'running', matches: name => AGENT_OPERATION_TOOL_NAMES.has(name) },
  // Session state: the todo list and the goal. The panels already show the
  // result, so the count is all the row needs to say.
  { noun: 'state', past: 'updated', present: 'updating', counted: true, matches: name => STATE_TOOL_NAMES.has(name) },
  { noun: 'background jobs', past: 'checked', present: 'checking', counted: true, matches: name => JOB_TOOL_NAMES.has(name) },
]

/** The bare count clause over a run, one clause per kind present, joined by
 *  commas: `searched for 1 pattern, ran 6 shell commands, read 1 file`.
 *  Kinds with no calls are omitted entirely. */
export function runClause(
  calls: readonly { readonly name: string }[],
  working = false,
): string {
  return RUN_GROUPS.flatMap(group => {
    const count = calls.filter(call => group.matches(call.name)).length
    if (count === 0) return []
    const verb = working ? group.present : group.past
    if (group.counted === true) {
      return [`${verb} ${group.noun} ${count} ${count === 1 ? 'time' : 'times'}`]
    }
    const noun = count === 1 ? group.noun : `${group.noun}s`
    return [`${verb} ${count} ${noun}`]
  }).join(', ')
}

/** The collapsed row's wording for a run of settled calls. The clauses carry
 *  their own verbs (`ran 2 shell commands`), so this is just the verb-cased
 *  form of the first clause joined to the rest. */
export function runLabel(calls: readonly { readonly name: string }[]): string {
  const clause = runClause(calls)
  if (clause === '') return ''
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}`
}

/**
 * The episode row's sentence: both facts when the run thought and acted,
 * the bare count for a run of pure calls, and `Thought for Ns` when —
 * impossible for a rendered episode, but the function stays total — nothing
 * ran. The seconds are the run's total thinking time, so several steps of
 * think-act read as one episode rather than one row per step.
 *
 * The verb is tense-marked: a run still working says `running`, a settled one
 * says `ran`. The wording is the cheapest signal that the row is live — the
 * dot says so too, but the dot is a glyph the eye reads as decoration while
 * the verb is read as meaning.
 * @param seconds - summed reasoning seconds across the run.
 * @param calls - the run's settled calls, in log order (their tool names
 *   decide which clauses appear and in what order).
 * @param working - the episode is still running (live reasoning or a call in
 *   flight).
 * @returns the collapsed sentence.
 */
export function episodeLabel(
  seconds: number,
  calls: readonly { readonly name: string }[],
  working = false,
): string {
  // Present tense while the reasoning is live, past once it settles: the row
  // is the model's own report of what it is doing.
  const thinking = working ? 'Thinking' : 'Thought'
  // The calls' own clause already carries its verbs, in lower case so it can
  // follow a sentence opener. A run with no reasoning has no opener, so its
  // first word takes the capital.
  const callClause = runClause(calls, working)
  if (seconds === 0) {
    return callClause === '' ? '' : `${callClause.charAt(0).toUpperCase()}${callClause.slice(1)}`
  }
  return callClause === ''
    ? `${thinking} for ${seconds}s`
    : `${thinking} for ${seconds}s, ${callClause}`
}

/**
 * Whether a frame is reasoning with no visible answer text — the shape an
 * episode absorbs. A frame that carries an answer keeps its own row: merging
 * would skip the prose between the reasoning and the commands, breaking the
 * reading order.
 *
 * Reasoning that is still streaming counts: the episode grows in place while
 * the model thinks, so a running task never sprouts a second header row for
 * the work it is in the middle of. The reasoning's text and seconds keep
 * updating inside the episode it belongs to.
 * @param frame - the frame to test.
 * @returns whether the frame is in-progress or settled reasoning alone.
 */
export function isReasoningOnly(frame: Frame): boolean {
  if (frame.kind !== 'assistant') return false
  if (frame.thinking === undefined) return false
  return frame.text.trim() === ''
}

/** Whether a reasoning part is still being written: its episode renders the
 *  live window over the latest rows, and the count keeps growing. */
export function isLiveThinking(frame: Frame): boolean {
  return frame.kind === 'assistant' && frame.streaming && frame.text.trim() === ''
}

/**
 * Whether a frame is a foldable call that has started and not yet finished.
 * It rides inside the episode as a live line (the blinking dot and the
 * invocation) instead of waiting for a card: the whole point of the collapsed
 * run is that a reader can see what is happening right now without opening it.
 * Only the absorbed kinds ride here; everything else keeps its own card while
 * it runs.
 * @param frame - the frame to test.
 * @returns whether the frame is an in-flight foldable call.
 */
export function isRunningCall(frame: Frame): boolean {
  if (frame.kind !== 'tool') return false
  if (!FOLDABLE_TOOL_NAMES.has(frame.name)) return false
  if (frame.result !== undefined || frame.resultContent !== undefined) return false
  return frame.isError !== true
}

/** One part of an episode, in log order: a reasoning block, or a shell call. */
export type EpisodePart =
  | {
    readonly kind: 'thinking'
    readonly seq: number
    readonly thinking: NonNullable<Extract<Frame, { kind: 'assistant' }>['thinking']>
    /** The reasoning stream is still open: its node renders the live window
     *  (`│ ` rule, latest rows) under the episode's header row. */
    readonly live: boolean
  }
  | {
    readonly kind: 'tool'
    readonly frame: Extract<Frame, { kind: 'tool' }>
    /** The call is still running: its node renders the live call line (the
     *  blinking dot and the invocation) under the episode's header row. */
    readonly running: boolean
    /** Preserve the invocation in the handoff, with time frozen at settlement. */
    readonly heldAt?: number
  }

/** Show live work first; hold the last invocation only in the gap between operations. */
function visibleEpisodeWork(parts: readonly EpisodePart[]): readonly EpisodePart[] {
  const live = parts.filter(part => part.kind === 'thinking' ? part.live : part.running)
  return live.length > 0 ? live : parts.filter(part => part.kind === 'tool' && part.heldAt !== undefined)
}

/** The `⎿`-block rows one text payload occupies: each line wraps at the
 *  terminal width behind its five-column connector indent. Output shows in
 *  full — no truncation budget, no expand hint. */
function blockRows(text: string, width: number): number {
  if (text === '') return 0
  let rows = 0
  for (const line of text.split('\n')) rows += wrapToWidth(`${' '.repeat(5)}${line === '' ? ' ' : line}`, width).length
  return rows
}

/** The invocation a call line shows. A diff call names its files; a whole-file
 *  write names the path alone, because the card under it already states that
 *  the file was written in full — the `(new)` marker would repeat that. A
 *  `skill` call names just the skill: its card states the load, and the
 *  `Load skill ` prefix would restate the label beside it. */
function callInvocationTitle(frame: Extract<Frame, { kind: 'tool' }>): string {
  const label = toolLabel(frame.name)
  if (frame.call.card !== 'diff') {
    const title = frame.call.title.startsWith(`${label} `) ? frame.call.title.slice(label.length + 1) : frame.call.title
    if (frame.name === 'skill' && title.startsWith('Load skill ')) return title.slice('Load skill '.length)
    return title
  }
  const wholeFile = frame.name === 'write'
  return frame.call.diffs
    .map(diff => `${diff.path}${!wholeFile && diff.oldText === null ? ' (new)' : ''}`)
    .join(', ')
}

/** The rows one tool call's `● Label(folded invocation)` line occupies: the
 *  invocation wraps at the hanging budget (the terminal width minus the
 *  `● Label(` lead-in), each continuation row aligning under the first
 *  content column. Mirrors ToolCallView's own rendering.
 *  The shared budget helper of the call line and its height mirror. */
function callLineWrap(frame: Extract<Frame, { kind: 'tool' }>, width: number): string[] {
  const label = toolLabel(frame.name)
  const title = callInvocationTitle(frame)
  const hang = stringWidth(label) + 3
  return wrapToWidth(`${foldInvocationLine(title)})`, Math.max(1, width - hang))
}

/** A whole-file write's card payload: the path, the written lines without the
 *  trailing newline's empty tail, and the digit width of the line-number
 *  gutter. Undefined for every other shape — an edit, a patch, a multi-file
 *  diff, or a failed call keeps the ordinary diff card. */
export interface WriteCardPayload {
  readonly path: string
  readonly lines: readonly string[]
  /** Digits the right-aligned line number occupies (`279` → 3). */
  readonly digits: number
}

/** Read the whole-file write a call settled into, or undefined when the card
 *  is any other shape. */
export function writeCardOf(frame: Extract<Frame, { kind: 'tool' }>): WriteCardPayload | undefined {
  if (frame.name !== 'write' || frame.isError === true) return undefined
  const result = frame.result
  if (result === undefined || result.card !== 'diff' || result.diffs.length !== 1) return undefined
  const diff = result.diffs[0]!
  const lines = diff.newText.split('\n')
  // A file whose content ends with a newline splits one empty tail off; the
  // written line count is the content's own, not that terminator's.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return { path: diff.path, lines, digits: String(lines.length).length }
}

/** The columns a body line's text starts at: the five-column connector indent,
 *  the right-aligned line number, and its single trailing space. */
function writeContentColumn(digits: number): number {
  return 5 + digits + 1
}

/** The physical rows one written line occupies: the text wraps at what the
 *  gutter leaves, its continuation rows aligning under the content column. */
function writeLineRows(line: string, digits: number, width: number): number {
  const content = Math.max(1, width - writeContentColumn(digits))
  return wrapToWidth(line === '' ? ' ' : line, content).length
}

/** Whether a write card has more content than its collapsed preview shows —
 *  the click target's test. Without this a short write is not clickable at
 *  all: there is nothing the toggle could reveal. */
export function writeCardIsExpandable(frame: Extract<Frame, { kind: 'tool' }>): boolean {
  const write = writeCardOf(frame)
  return write !== undefined && write.lines.length > WRITE_PREVIEW_LINES
}

/** The rows a write card occupies in either state, for the click toggle's
 *  staged height delta: the header row, the shown content lines (the preview
 *  or all of it), and the truncation hint while collapsed. */
export function writeCardRows(
  frame: Extract<Frame, { kind: 'tool' }>,
  width: number,
  expanded: boolean,
): number | undefined {
  const write = writeCardOf(frame)
  if (write === undefined) return undefined
  const shown = expanded ? write.lines.length : Math.min(WRITE_PREVIEW_LINES, write.lines.length)
  let rows = 1
  for (let index = 0; index < shown; index++) rows += writeLineRows(write.lines[index]!, write.digits, width)
  if (!expanded && shown < write.lines.length) rows += 1
  return rows
}

/** The lead-in every card body row hangs under — the `⎿` summary row and its
 *  continuation rows alike. */
const CARD_BODY_INDENT = '     '

/** The `⎿` connector the summary row carries; it is the same five columns the
 *  body continues under, so the two align. */
const CARD_CONNECTOR = '  ⎿  '

/** The diff card's connector indent. It sits OUTSIDE the tint, so a changed
 *  row's band begins at the line-number gutter instead of running to the
 *  screen's left edge. */
const DIFF_CONNECTOR_INDENT = CARD_BODY_INDENT

/** A loaded skill's card payload: the catalog name and the instructions body.
 *  The `<skill_content>` wrapper is the model-facing protocol frame — a reader
 *  wants to know which skill was loaded, and the instructions themselves are
 *  read by the model, not scrolled through in the transcript. */
export interface SkillCardPayload {
  readonly name: string
}

/** The `<skill_content>` envelope and the name attribute it carries.
 *  `renderSkillContent` is the only producer of this shape (the model-facing
 *  tool result and a user `/name` invocation alike). */
const SKILL_CONTENT_TAG = /<skill_content\b([^>]*)>/
const SKILL_NAME_ATTRIBUTE = /\bname="([^"]*)"/

/** Undo the attribute escaping `escapeAttr` applies upstream (`&`, `"`, `<`). */
function unescapeSkillAttribute(value: string): string {
  return value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
}

/** The skill a call loaded, or undefined when the result is any other shape —
 *  a failed call, a tool named `skill` whose body is not the envelope, or a
 *  result with no text at all. Those fall back to the raw block. */
export function skillCardOf(frame: Extract<Frame, { kind: 'tool' }>): SkillCardPayload | undefined {
  if (frame.name !== 'skill' || frame.isError === true) return undefined
  const text = stripOuterCodeFence(contentToText(frame.resultContent ?? []))
  const envelope = SKILL_CONTENT_TAG.exec(text)
  if (envelope === null) return undefined
  const name = SKILL_NAME_ATTRIBUTE.exec(envelope[1] ?? '')
  if (name === null || name[1] === '') return undefined
  return { name: unescapeSkillAttribute(name[1]!) }
}

/** The one-line account the card's `⎿` row carries. */
function skillSummaryLine(skill: SkillCardPayload): string {
  return `Loaded skill "${skill.name}"`
}

/** The rows a skill card occupies: its one summary row, wrapped at the width. */
function skillCardRows(skill: SkillCardPayload, width: number): number {
  return wrapToWidth(`${CARD_CONNECTOR}${skillSummaryLine(skill)}`, Math.max(1, width)).length
}

/** The columns a diff row's text starts at: the connector indent, the
 *  right-aligned widest line number, its trailing space, and the two-column
 *  sign (`+ ` / `- ` / `  `).
 *
 *  The visible lead is still `DIFF_CONNECTOR_INDENT`: the band eats `digits`
 *  columns of it and pads them back on the inside, so the numbers stay on the
 *  same column while the tint starts that much further left. */
function diffContentColumn(digits: number): number {
  return DIFF_CONNECTOR_INDENT.length + digits + 1 + 2
}

/** The digit width of a hunk's line-number gutter: the widest number either
 *  side reaches. A hunk's numbers are hunk-relative, so this is at worst the
 *  length of its own line count. */
function diffGutterDigits(rows: readonly DiffRow[]): number {
  let max = 1
  for (const row of rows) max = Math.max(max, row.oldLine ?? 0, row.newLine ?? 0)
  return String(max).length
}

/** One hunk's rows in reading order, with its line-number gutter resolved. */
function diffHunk(rows: readonly DiffRow[]): { rows: readonly DiffRow[]; digits: number } {
  return { rows, digits: diffGutterDigits(rows) }
}

/** The physical rows one diff row occupies: its text wraps at what the gutter
 *  leaves, continuation rows aligning under the content column. */
function diffRowHeight(row: DiffRow, digits: number, width: number): number {
  const content = Math.max(1, width - diffContentColumn(digits))
  return wrapToWidth(row.text === '' ? ' ' : row.text, content).length
}

/** The rows one diff result card occupies, mirroring DiffCard's layout: one
 *  path line per file, then the hunk listing under it, plus the summary row
 *  that opens the card. */
function diffCardRows(diffs: readonly { path: string; oldText: string | null; newText: string }[], width: number): number {
  let rows = 1
  for (const diff of diffs) {
    rows += 1
    const hunk = diffHunk(unifiedDiffRows(diff.oldText ?? '', diff.newText))
    for (const row of hunk.rows) rows += diffRowHeight(row, hunk.digits, width)
  }
  return rows
}

/** The rows one tool call's call line occupies: the wrapped line count. */
function callLineRows(frame: Extract<Frame, { kind: 'tool' }>, width: number): number {
  return callLineWrap(frame, width).length
}

/** The rows one settled tool call's card occupies, mirroring ToolResultView's
 *  every branch. `undefined` marks a shape the mirror does not cover, so the
 *  caller falls back to measuring after the fact. */
function toolCardRows(frame: Extract<Frame, { kind: 'tool' }>, width: number): number | undefined {
  if (frame.result === undefined && frame.resultContent === undefined) return 0
  // A skill card replaces the raw envelope with its one summary row. Episodes
  // never absorb `skill`, so this mirror only sees it if a future grouping
  // does; it keeps the fallback honest either way.
  const skill = skillCardOf(frame)
  if (skill !== undefined) return skillCardRows(skill, width)
  const result = frame.result
  if (result === undefined) return blockRows(stripOuterCodeFence(contentToText(frame.resultContent ?? [])), width)
  switch (result.card) {
    case 'terminal':
      return result.output === undefined || result.output === '' ? 0 : blockRows(trimNewline(result.output), width)
    case 'diff': {
      // A whole-file write renders its path, the line count, and a preview of
      // the content rather than a diff against nothing.
      const write = writeCardRows(frame, width, false)
      if (write !== undefined) return write
      return diffCardRows(result.diffs, width)
    }
    case 'generic':
      return blockRows(stripOuterCodeFence(contentToText(result.content ?? frame.resultContent ?? [])), width)
    case 'read': {
      let rows = 0
      for (const line of result.lines) rows += wrapToWidth(`${' '.repeat(5)}${line.number}: ${line.text}`, width).length
      return rows
    }
    case 'search':
    case 'web':
      return blockRows(stripOuterCodeFence(contentToText(frame.resultContent ?? [])), width)
  }
}

/**
 * The row count an EpisodeRow occupies, computed the way the component lays
 * itself out. The click toggle needs the number BEFORE the first paint: an
 * episode expands by swapping its one-line sentence for the whole body, and
 * without the exact delta staged up front the scroll correction lands one
 * frame late — the block visibly jumps and settles (worst at the live
 * bottom, where the whole window re-anchors).
 *
 * `undefined` means a card shape the mirror does not cover; the caller then
 * falls back to the post-commit measure and accepts the one-frame jump.
 * @param parts - the episode's parts, in order.
 * @param expanded - whether the body renders.
 * @param width - the terminal width in columns.
 * @returns the row count, or undefined when not computable.
 */
export function episodeRowHeight(
  parts: readonly EpisodePart[],
  expanded: boolean,
  width: number,
): number | undefined {
  if (expanded) {
    let rows = 0
    for (const [index, part] of parts.entries()) {
      const margin = index === 0 ? 0 : 1
      if (part.kind === 'thinking') {
        rows += margin + wrapToWidth(part.thinking.text, Math.max(1, width - 2)).length
        continue
      }
      const card = toolCardRows(part.frame, width)
      if (card === undefined) return undefined
      // The call line: the full invocation, wrapped at the terminal width.
      rows += margin + callLineRows(part.frame, width) + card
    }
    return rows
  }
  // Collapsed: the sentence and the live or held work beneath it.
  const liveParts = visibleEpisodeWork(parts)
  const seconds = parts.reduce((total, part) => total + (part.kind === 'thinking' ? part.thinking.seconds : 0), 0)
  const calls = parts.flatMap(part => (part.kind === 'tool'
    ? [{ name: part.frame.name }]
    : []))
  const sentence = episodeLabel(seconds, calls, liveParts.length > 0)
  let rows = sentence === '' ? 0 : 1
  for (const part of liveParts) {
    if (part.kind === 'thinking') {
      rows += wrapToWidth(part.thinking.text, Math.max(1, width - 4)).slice(-THOUGHT_WINDOW_LINES).length
    } else {
      // The running call: its own line breaks kept, each wrapped at the width
      // left after the connector's five-column indent — the same rows the
      // live block paints.
      rows += liveCallLines(part.frame, width, part.heldAt).length
    }
  }
  return rows
}

/**
 * One episode of think-act work, collapsed to a single sentence:
 * `● Thought for 7s, ran 3 shell commands`.
 *
 * The model reads, thinks, and runs a command — then repeats — and each repeat
 * arrives as its own step. Rendering one row per step turns a single task into
 * a column of near-identical counts; the episode folds the whole stretch into
 * the one fact a reader needs (how long it thought, how much it ran) and a
 * click reveals every part in order: reasoning as plain prose, then each
 * command's own card.
 */
export function EpisodeRow({
  parts,
  expanded,
  hovered,
  blockRef,
}: {
  parts: readonly EpisodePart[]
  /** The click swapped the episode open: the parts replace the sentence. */
  expanded: boolean
  /** The pointer rests on the collapsed sentence: it drops the dim. */
  hovered: boolean
  /** Registers the whole block's element so the renderer can measure its
   *  height — the click target is the sentence or the revealed content. */
  blockRef?: ((el: unknown) => void) | undefined
}): React.JSX.Element {
  const width = useTerminalWidth()
  const contentWidth = Math.max(1, width - 2)
  const seconds = parts.reduce((total, part) => total + (part.kind === 'thinking' ? part.thinking.seconds : 0), 0)
  // Every call the episode covers is counted; the verb says which of them have
  // finished (`ran` once all have, `running` while one is still in flight).
  const calls = parts.flatMap(part => (part.kind === 'tool'
    ? [{ name: part.frame.name }]
    : []))
  // The collapsed episode keeps its working header and the last invocation
  // across the gap between operations. Expanding still shows the real results.
  const liveParts = expanded ? [] : visibleEpisodeWork(parts)
  const working = liveParts.length > 0
  const sentence = episodeLabel(seconds, calls, working)
  // The settled row sits on the body text's column — two in, where a settled
  // `Thought for Ns` row already sits — instead of hugging the left edge.
  // The working row keeps the dot at the edge, so its label lands on that
  // same column by the dot's own two cells.
  const settledIndent = '  '
  return (
    <Box flexDirection="column" {...(blockRef === undefined ? {} : { ref: blockRef })}>
      {/* The open episode is its parts alone: the sentence only leads the
          collapsed state, matching the reasoning block's expand shape. A run
          with nothing settled yet has nothing to count — its one live line
          says more than an empty header would. */}
      {expanded || sentence === ''
        ? null
        : working
          ? <Text><BlinkingDot /> {sentence}</Text>
          : hovered
            ? <Text>{settledIndent}{sentence}</Text>
            : <Text dimColor>{settledIndent}{sentence}</Text>}
      {expanded
        ? (
          /* The revealed body sits on a dark band so the opened episode reads
             as one block against the surrounding transcript — the same
             device the user echo uses, one shade darker so the two never
             read as the same kind of row. */
          <Box flexDirection="column" width={width} backgroundColor={EPISODE_BODY_BACKGROUND}>
            {parts.map((part, index) => (
              part.kind === 'thinking'
                ? (
                  <Box key={`thinking:${part.seq}`} flexDirection="column" marginLeft={2} marginTop={index === 0 ? 0 : 1}>
                    {wrapToWidth(part.thinking.text, contentWidth).map((line, lineIndex) => (
                      <Text key={lineIndex} dimColor>{line === '' ? ' ' : line}</Text>
                    ))}
                  </Box>
                )
                : (
                  <Box key={part.frame.callId} flexDirection="column" marginTop={index === 0 ? 0 : 1}>
                    {/* An episode only absorbs foldable calls, and `write` is
                        not one — its card never appears here. */}
                    <ToolRow frame={part.frame} awaitingApproval={false} writeExpanded={false} />
                  </Box>
                )
            ))}
          </Box>
        )
        : liveParts.map(part => part.kind === 'thinking'
          ? (
            /* Collapsed and still thinking: the latest reasoning rows ride
               under the header on the live `│ ` rule, scrolling over the last
               THOUGHT_WINDOW_LINES so the surface stays compact however long
               the thought runs. */
            <Box key={`live:${part.seq}`} flexDirection="column" marginLeft={2}>
              {wrapToWidth(part.thinking.text, Math.max(1, width - 4))
                .slice(-THOUGHT_WINDOW_LINES)
                .map((line, lineIndex) => (
                  <Text key={lineIndex} dimColor>{`│ ${line === '' ? ' ' : line}`}</Text>
                ))}
            </Box>
          )
          : (
            /* Collapsed and running a call: a shell call shows the command
               itself, a wait shows what it is waiting for and for how long
               it has been waiting — the one place the model is visibly
               stuck. A settled invocation may stay visible until the next
               operation or transcript boundary.
               A multi-line invocation keeps its own line breaks, every line
               hanging under the `⎿` connector's text column, so the block
               reads as one command rather than a first line with a stray
               tail. */
            <Box
              key={`running:${part.frame.callId}`}
              flexDirection="column"
              marginTop={liveParts[0]?.kind === 'thinking' ? 1 : 0}
            >
              {liveCallLines(part.frame, width, part.heldAt).map((line, lineIndex) => (
                <Text key={lineIndex} dimColor>
                  {lineIndex === 0 ? '  ⎿  ' : '     '}
                  {line}
                </Text>
              ))}
            </Box>
          ))}
    </Box>
  )
}

/** One slash-command invocation: the Claude Code style echo line — the `❯`
 *  marker and the full-width background band, the command's own submission —
 *  then the settled outcome under the shared `⎿` output block. A silent
 *  success (no text) renders the echo alone. */
function CommandRow({ frame, width }: {
  frame: Extract<Frame, { kind: 'command' }>
  width: number
}): React.JSX.Element {
  const done = frame.done
  return (
    <Box flexDirection="column">
      <Text backgroundColor="#3a3a3a">
        {padToWidth(`❯ /${frame.name}${frame.args ?? ''}`, width)}
      </Text>
      {done !== undefined && (done.kind === 'error' || done.text !== undefined)
        ? <IndentedBlock
          text={done.text ?? 'command failed'}
          bright
          {...(done.kind === 'error' ? { error: true } : {})}
        />
        : null}
    </Box>
  )
}

/** One tool call card: the pending call view, then the completed result view. */
function ToolRow({
  frame,
  awaitingApproval,
  writeExpanded,
}: {
  frame: Extract<Frame, { kind: 'tool' }>
  awaitingApproval: boolean
  /** This frame's write card was clicked open: it shows the whole file. */
  writeExpanded: boolean
}): React.JSX.Element {
  const completed = frame.result !== undefined || frame.resultContent !== undefined
  // The reviewed plan is the exit_plan_mode call's own argument, so the frame
  // renders the plan itself instead of the generic call line — the web
  // client's submittedPlan() source, and the reason the plan survives the
  // answered overlay (and a session resume: the fold replays the same args).
  // Pending, it wears the review card ("Here is DSH's plan:"). Settled
  // approved, it collapses to the reference verdict reading: one ● line, then
  // the plan indented under the ⎿ connector, and the host's result text is
  // suppressed — the verdict line replaces it. A decline (the host throws, so
  // isError) keeps the review card with the red feedback result under it.
  const plan = planMarkdownOf(frame)
  if (plan !== undefined && completed && !frame.isError) {
    return (
      <Box flexDirection="column">
        <Text><Text color="#51cf66">●</Text> User approved DSH's plan</Text>
        {assistantContent(plan.split('\n'), '  ⎿  ', '     ')}
      </Box>
    )
  }
  return (
    <Box flexDirection="column">
      {plan === undefined
        ? <ToolCallView frame={frame} awaitingApproval={awaitingApproval} />
        : <PlanDocument plan={plan} />}
      {completed
        ? <ToolResultView frame={frame} writeExpanded={writeExpanded} />
        : null}
    </Box>
  )
}

/**
 * Read a reviewed plan from untrusted logged call arguments — the terminal's
 * submittedPlan(): the frame is an `exit_plan_mode` invocation and its parsed
 * arguments carry the plan markdown. The web client additionally requires a
 * `# heading` (its card needs a title); the terminal renders the document
 * as-is, so a headingless plan still renders.
 * @param frame - the tool frame to inspect.
 * @returns the plan markdown, or undefined for any other call.
 */
export function planMarkdownOf(frame: Extract<Frame, { kind: 'tool' }>): string | undefined {
  if (frame.name !== 'exit_plan_mode') return undefined
  const args: unknown = frame.args
  if (typeof args !== 'object' || args === null) return undefined
  const plan = (args as Record<string, unknown>).plan
  return typeof plan === 'string' && plan !== '' ? plan : undefined
}

/**
 * The plan-review document card: a full-width rule, the "Here is DSH's plan:"
 * lead, one breathing row, then the plan markdown rendered as light assistant
 * content. The approve/keep-planning decision lives in the bottom control bar,
 * never here.
 */
export function PlanDocument({ plan }: { plan: string }): React.JSX.Element {
  const width = useTerminalWidth()
  return (
    <Box flexDirection="column">
      <Text color="#a5d8ff">{'─'.repeat(width)}</Text>
      <Text> Here is DSH's plan:</Text>
      <Text> </Text>
      {assistantContent(plan.split('\n'), '  ')}
    </Box>
  )
}

/** A dim ● that blinks twice per second, marking in-flight work — live
 *  reasoning, a bash run, or a wait_agent block on the team. The blank frame
 *  keeps the dot's one-cell width so the row never shifts while it pulses. */
function BlinkingDot(): React.JSX.Element {
  const [on, setOn] = useState(true)
  React.useEffect(() => {
    const timer = setInterval(() => setOn(current => !current), BLINK_DOT_INTERVAL_MS)
    timer.unref()
    return () => { clearInterval(timer) }
  }, [])
  return on ? <Text dimColor>●</Text> : <Text> </Text>
}

/**
 * The live line an in-flight call shows under the episode's sentence. A shell
 * call shows its command; a wait shows what it waits for, how long it has
 * been waiting, and the cap it was given (`waiting for a teammate 23s · up to
 * 120s`) — a wait is the one call whose whole fact is elapsed time.
 * @param frame - the in-flight call.
 * @param now - the current clock for the wait's elapsed figure.
 * @returns the line's text.
 */
function liveCallLine(frame: Extract<Frame, { kind: 'tool' }>, now = Date.now()): string {
  if (frame.name !== 'wait_agent') return shellInvocation(frame)
  const args = typeof frame.args === 'object' && frame.args !== null ? frame.args as Record<string, unknown> : {}
  const cap = typeof args.timeout_ms === 'number' ? Math.round(args.timeout_ms / 1000) : 30
  const elapsed = Math.max(0, Math.round((now - (frame.startedAt ?? now)) / 1000))
  return `waiting for a teammate ${elapsed}s · up to ${cap}s`
}

/** The live call's rows, ready to render under the `⎿` connector. The
 *  invocation folds to one logical line (`; ` between statements, the shell
 *  one-liner reading the panels use too), then wraps at the width left after
 *  the connector's five columns — so a long command's continuation rows hang
 *  under the first row's text instead of running back to the screen edge. */
function liveCallLines(frame: Extract<Frame, { kind: 'tool' }>, width: number, heldAt?: number): string[] {
  return wrapToWidth(liveCallLine(frame, heldAt), Math.max(1, width - 5))
}

/**
 * A shell call's invocation on readable lines: the folded command, without
 * the `Bash(…)` wrapper. The episode's own sentence already names what the
 * row is doing, so the wrapper would restate it; the command is the fact a
 * reader wants. Long commands wrap at the terminal width — never clamped.
 * @param frame - the shell call.
 * @returns the folded command text.
 */
export function shellInvocation(frame: Extract<Frame, { kind: 'tool' }>): string {
  const label = toolLabel(frame.name)
  const title = frame.call.card === 'diff'
    ? frame.call.diffs.map(diff => `${diff.path}${diff.oldText === null ? ' (new)' : ''}`).join(', ')
    : frame.call.title.startsWith(`${label} `) ? frame.call.title.slice(label.length + 1) : frame.call.title
  return foldInvocationLine(title)
}

/** The Claude Code-style call line: a green dot (static dim while the call
 *  waits on an approval decision, blinking dim while a long-running bash or
 *  wait_agent call is still open), then the tool name in the default
 *  foreground. */
function ToolCallView({ frame, awaitingApproval }: { frame: Extract<Frame, { kind: 'tool' }>; awaitingApproval: boolean }): React.JSX.Element {
  const label = toolLabel(frame.name)
  // The long-running calls — a bash execution, or a wait_agent block on the
  // team — blink their dot dim while still open, distinct from a settled
  // call's green dot and an approval wait's static dim dot.
  const waiting = frame.result === undefined && frame.resultContent === undefined
    && (frame.name === 'wait_agent' || frame.name === 'bash')
  const dot = awaitingApproval
    ? <Text dimColor>●</Text>
    : waiting
      ? <BlinkingDot />
      : <Text color="#51cf66">●</Text>
  // The invocation shows in full, wrapping with a hanging indent: every
  // continuation row aligns under the call's own first content column
  // (`● Label(`), so a long command reads as one indented block.
  const width = useTerminalWidth()
  const lines = callLineWrap(frame, width)
  const [first, ...rest] = lines
  const hang = ' '.repeat(stringWidth(label) + 3)
  return (
    <Text>
      {dot} {label}({first}{rest.length > 0 ? `\n${rest.map(line => `${hang}${line}`).join('\n')}` : ''}
    </Text>
  )
}

/** The tool result card: a terminal/diff/read/generic/search/web view, or the
 *  raw result content when the card carries no text payload. */
function ToolResultView({
  frame,
  writeExpanded,
}: {
  frame: Extract<Frame, { kind: 'tool' }>
  /** This frame's write card was clicked open: it shows the whole file. */
  writeExpanded: boolean
}): React.JSX.Element {
  // A loaded skill's envelope is the model-facing protocol frame; the card
  // reads the payload out of it rather than printing the XML.
  const skill = skillCardOf(frame)
  if (skill !== undefined) return <SkillCard skill={skill} />
  const result = frame.result
  if (result === undefined) {
    const text = stripOuterCodeFence(contentToText(frame.resultContent ?? []))
    return text === '' ? <></> : <IndentedBlock text={trimNewline(text)} {...(frame.isError ? { error: true } : {})} />
  }
  switch (result.card) {
    case 'terminal':
      return result.output !== undefined && result.output !== ''
        ? <IndentedBlock text={trimNewline(result.output)} {...(frame.isError ? { error: true } : {})} />
        : <></>
    case 'diff': {
      // A whole-file write reads as what it did — a path, the line count, and
      // the content — not as a diff against an absent before-image.
      const write = writeCardOf(frame)
      if (write !== undefined) return <WriteCard write={write} expanded={writeExpanded} />
      return <DiffCard diffs={result.diffs} />
    }
    case 'generic': {
      const text = stripOuterCodeFence(contentToText(result.content ?? frame.resultContent ?? []))
      return text === '' ? <></> : <IndentedBlock text={trimNewline(text)} {...(frame.isError ? { error: true } : {})} />
    }
    case 'read': {
      return (
        <Box flexDirection="column">
          {result.lines.map((line, index) => (
            <Text key={line.number} dimColor>{index === 0 ? '  ⎿  ' : '     '}{line.number}: {line.text}</Text>
          ))}
        </Box>
      )
    }
    // search/web views carry no text payload; fall back to the raw result content.
    case 'search':
    case 'web': {
      const text = stripOuterCodeFence(contentToText(frame.resultContent ?? []))
      return text === '' ? <></> : <IndentedBlock text={trimNewline(text)} {...(frame.isError ? { error: true } : {})} />
    }
  }
}

/** A loaded skill's card: one dim `⎿` row naming the skill. The instructions
 *  themselves are the model's reading, not the transcript's — a page of prose
 *  spilled under every load would bury the work the call was made for, so the
 *  card states the load and nothing more. */
function SkillCard({ skill }: { skill: SkillCardPayload }): React.JSX.Element {
  return <Text dimColor>{CARD_CONNECTOR}{skillSummaryLine(skill)}</Text>
}

/** A whole-file write's card: one `⎿` row stating what was written, then the
 *  content under its own line-number gutter. Collapsed it previews the first
 *  lines and closes with an `… +K lines` hint; a click on the card reveals the
 *  file in full. The gutter, the count line and the connector are dim — the
 *  written text itself is the card's payload and stays at full brightness, on
 *  the plain background the surrounding transcript uses. */
function WriteCard({
  write,
  expanded,
}: {
  write: WriteCardPayload
  /** The click swapped the card open: every line shows, no hint row. */
  expanded: boolean
}): React.JSX.Element {
  const width = useTerminalWidth()
  const total = write.lines.length
  const shown = expanded ? total : Math.min(WRITE_PREVIEW_LINES, total)
  const hidden = total - shown
  const gutter = String(total).length
  const contentWidth = Math.max(1, width - writeContentColumn(gutter))
  return (
    <Box flexDirection="column">
      <Text dimColor>
         {'  ⎿  '}Wrote {total} {total === 1 ? 'line' : 'lines'} to {write.path}
      </Text>
      {write.lines.slice(0, shown).map((line, index) => {
        const number = String(index + 1).padStart(gutter)
        const physical = wrapToWidth(line === '' ? ' ' : line, contentWidth)
        return (
          <Box key={index} flexDirection="column">
            {physical.map((row, rowIndex) => (
              <Text key={rowIndex}>
                <Text dimColor>{rowIndex === 0 ? `     ${number} ` : ' '.repeat(writeContentColumn(gutter))}</Text>
                <Text>{row}</Text>
              </Text>
            ))}
          </Box>
        )
      })}
      {hidden > 0 ? <Text dimColor>{'     '}… +{hidden} {hidden === 1 ? 'line' : 'lines'}</Text> : null}
    </Box>
  )
}

/** The palette of a changed row, matching Claude Code's own diff rendering.
 *
 *  The band is only a faint tint — near-black on a dark theme — and the code
 *  text keeps the terminal's ordinary foreground, so a diff never turns into
 *  a block of white on colour. What carries the side is the *mark*: the line
 *  number and the `+`/`-` glyph wear the theme's add/delete colour, which is
 *  how Claude Code makes a changed row read at a glance from the gutter.
 *
 *  The terminal's background cannot be queried from here, so the dark set is
 *  the default; `DSH_DIFF_THEME=light` switches to the light set (pale blue
 *  and pink bands, dark marks) for a light terminal. */
interface DiffPalette {
  readonly addedBackground: string
  readonly removedBackground: string
  readonly addedMark: string
  readonly removedMark: string
}

const DIFF_PALETTE_DARK: DiffPalette = {
  addedBackground: '#145c14',
  removedBackground: '#6b1a1a',
  addedMark: '#40c057',
  removedMark: '#fa5252',
}

const DIFF_PALETTE_LIGHT: DiffPalette = {
  addedBackground: '#99ccff',
  removedBackground: '#ffcccc',
  addedMark: '#248a3d',
  removedMark: '#cf222e',
}

function diffPalette(): DiffPalette {
  return process.env['DSH_DIFF_THEME'] === 'light' ? DIFF_PALETTE_LIGHT : DIFF_PALETTE_DARK
}

/** A file diff: one `⎿`-led summary row counting what the change did, then
 *  each hunk under a line-number gutter, common lines shown as context and
 *  changed rows tinted in their side's colour. A multi-file diff repeats the
 *  pattern per file, each under its own path row.
 *
 *  The numbers are hunk-relative: the presentation layer keeps only each
 *  hunk's two texts and drops the original offsets, so a hunk from the middle
 *  of a file counts from 1.
 *
 *  The colour discipline is Claude Code's: a changed row's gutter and sign
 *  take the add/delete mark colour over a faint band, while the code text
 *  itself stays at the terminal's ordinary foreground — context rows dim only
 *  their gutter. */
function DiffCard({ diffs }: {
  diffs: readonly { path: string; oldText: string | null; newText: string }[]
}): React.JSX.Element {
  const width = useTerminalWidth()
  const palette = diffPalette()
  const hunks = diffs.map(diff => ({ diff, ...diffHunk(unifiedDiffRows(diff.oldText ?? '', diff.newText)) }))
  const totals = hunks.reduce(
    (sum, hunk) => {
      const { added, removed } = diffRowCounts(hunk.rows)
      return { added: sum.added + added, removed: sum.removed + removed }
    },
    { added: 0, removed: 0 },
  )
  const summary: string[] = []
  if (totals.added > 0) summary.push(`Added ${totals.added} ${totals.added === 1 ? 'line' : 'lines'}`)
  if (totals.removed > 0) summary.push(`removed ${totals.removed} ${totals.removed === 1 ? 'line' : 'lines'}`)
  // The `⎿` connector opens the card on its summary row; every content row
  // below hangs under it. A context row dims its gutter and leaves the code
  // at the ordinary foreground; a changed row tints the whole row and colours
  // its gutter and sign.
  return (
    <Box flexDirection="column">
      <Text dimColor>{'  ⎿  '}{summary.length === 0 ? 'No changes' : summary.join(', ')}</Text>
      {hunks.map(({ diff, rows, digits }) => {
        // A single-file diff does not repeat its path — the call line already
        // names it. A multi-file one needs the row to tell the files apart.
        const showPath = diffs.length > 1
        const contentWidth = Math.max(1, width - diffContentColumn(digits))
        // Wrap every row up front so a row's physical lines are known before the
        // band is drawn.
        const built = rows.map((row, index) => {
          const number = String(row.sign === '-' ? row.oldLine ?? 0 : row.newLine ?? row.oldLine ?? 0).padStart(digits)
          const physical = wrapToWidth(row.text === '' ? ' ' : row.text, contentWidth)
          const context = row.sign === ' '
          const band = row.sign === '+' ? palette.addedBackground : row.sign === '-' ? palette.removedBackground : undefined
          const mark = row.sign === '+' ? palette.addedMark : row.sign === '-' ? palette.removedMark : undefined
          return { row, index, number, physical, context, band, mark }
        })
        // The band is the width the code column itself is allowed: the line
        // number gutter, the sign column, then the full wrap budget. Every
        // row reaches the same right edge — a short line is padded to it, a
        // wrapped line fills it — so the tint reads as one column, not a
        // ragged per-line highlight.
        const bandWidth = 2 * digits + 3 + contentWidth
        return (
          <Box key={diff.path} flexDirection="column">
            {showPath ? <Text dimColor>{`     ${diff.path}`}</Text> : null}
            {built.map(({ row, number, physical, context, band, mark }, index) => (
              <Box key={index} flexDirection="column">
                {physical.map((text, rowIndex) => (
                  // The connector indent sits outside the band, so a tinted
                  // row starts at the gutter rather than the screen's left
                  // edge. Inside it, the gutter and sign carry the side's
                  // colour while the code stays on the terminal's default
                  // foreground — the row never becomes a painted block.
                  <Box key={rowIndex} flexDirection="row">
                    {/* The indent stops one gutter-width short of the
                        number, so the band starts just left of the digits;
                        the band pads the difference back inside it, keeping
                        the number on the same column as the summary row. */}
                    <Text>{' '.repeat(Math.max(0, DIFF_CONNECTOR_INDENT.length - digits))}</Text>
                    <Box
                      width={bandWidth}
                      {...(band === undefined ? {} : { backgroundColor: band })}
                    >
                      <Text>
                        <Text>{' '.repeat(digits)}</Text>
                        <Text dimColor={context} {...(mark === undefined ? {} : { color: mark })}>
                          {rowIndex === 0 ? `${number} ` : ' '.repeat(digits + 1)}
                        </Text>
                        <Text {...(mark === undefined ? {} : { color: mark })}>
                          {rowIndex === 0 ? (row.sign === ' ' ? '  ' : `${row.sign} `) : '  '}
                        </Text>
                        <Text>{text}</Text>
                      </Text>
                    </Box>
                  </Box>
                ))}
              </Box>
            ))}
          </Box>
        )
      })}
    </Box>
  )
}

/** The Claude Code-style output block: one `⎿` connector, then aligned
 *  lines — every line, output is never folded; a failed result renders red
 *  instead of dim, and a `bright` success renders white (the slash commands'
 *  results — tool outputs and notice bodies stay dim). */
function IndentedBlock({ text, error, bright }: {
  text: string
  error?: boolean
  bright?: boolean
}): React.JSX.Element {
  const lines = text.split('\n')
  // The `⎿` connector is always dim across the whole project, whether or not
  // the result is an error; only the content text takes the error color.
  const row = (line: string, index: number): React.JSX.Element => (
    <Text key={index}>
      <Text dimColor>{index === 0 ? '  ⎿  ' : '     '}</Text>
      {error
        ? <Text color="red">{line}</Text>
        : bright ? <Text color="#ffffff">{line}</Text> : <Text dimColor>{line}</Text>}
    </Text>
  )
  return (
    <Box flexDirection="column">
      {lines.map(row)}
    </Box>
  )
}

/** Split a line into styled runs: bold `**` spans and pale-blue `` `code` `` spans, Claude Code-style. */
function inlineSegments(line: string): readonly { bold: boolean; code: boolean; text: string }[] {
  const segments: { bold: boolean; code: boolean; text: string }[] = []
  let bold = false
  let code = false
  let buffer = ''
  const flush = (): void => {
    if (buffer !== '') segments.push({ bold, code, text: buffer })
    buffer = ''
  }
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i)
    if (!code && char === '*' && line.charAt(i + 1) === '*') {
      flush()
      bold = !bold
      i++
    } else if (!bold && char === '`') {
      flush()
      code = !code
    } else {
      buffer += char
    }
  }
  flush()
  return segments
}

/** Strip a leading `# ` heading prefix; undefined when the line is not a heading. */
function headingText(line: string): string | undefined {
  const match = /^#{1,6} /.exec(line)
  return match === null ? undefined : line.slice(match[0].length)
}

/** Whether a line is a markdown table separator row such as `| --- | :---: |`. */
function isTableSeparator(line: string): boolean {
  const t = line.trim()
  return /^[\s|:-]+$/.test(t) && t.includes('-') && t.includes('|')
}

/** Whether the line at `index` opens a markdown table: a `|`-led row followed by a separator row. */
function isTableStart(lines: readonly string[], index: number): boolean {
  const line = lines[index]
  if (line === undefined || !line.trim().startsWith('|')) return false
  return isTableSeparator(lines[index + 1] ?? '')
}

/** Split one `|`-delimited table row into trimmed cell strings. */
function tableCells(row: string): string[] {
  let t = row.trim()
  if (t.startsWith('|')) t = t.slice(1)
  if (t.endsWith('|')) t = t.slice(0, -1)
  return t.split('|').map(cell => cell.trim())
}

/** One cell's text without its inline markers — what the column widths and
 *  the padding are measured against. Markers are zero-width decoration: they
 *  style the run, they do not occupy a column. */
function cellPlain(cell: string | undefined): string {
  return inlineSegments(cell ?? '').map(segment => segment.text).join('')
}

/**
 * Render one markdown table block (header row, separator, body rows) as
 * box-bordered rows. Columns are padded to their widest cell measured by
 * display width, so CJK and emoji align correctly.
 *
 * Cells keep their inline markdown: each one comes back as styled runs, and
 * the padding is measured on the marker-stripped text, so a `` `cmd` `` cell
 * shows its command in the pale-blue inline-code style and still lines up
 * with its neighbours.
 * @returns one node array per table row, borders as plain strings.
 */
function renderTable(tableLines: readonly string[]): React.ReactNode[][] {
  const header = tableCells(tableLines[0])
  const body = tableLines.slice(2).map(tableCells)
  const columnCount = Math.max(header.length, ...body.map(row => row.length))
  const widths: number[] = []
  for (let col = 0; col < columnCount; col++) {
    let max = 0
    for (const cell of [header[col], ...body.map(row => row[col])]) {
      max = Math.max(max, stringWidth(cellPlain(cell)))
    }
    widths.push(max)
  }
  /** A cell's styled runs, padded to its column width on the plain text. The
   *  keys are column-scoped so two cells' runs never collide inside the row. */
  const cellNodes = (cell: string | undefined, width: number, col: number): React.ReactNode[] => {
    const segments = inlineSegments(cell ?? '')
    const padCount = Math.max(0, width - stringWidth(cellPlain(cell)))
    return [
      ...segments.map((segment, index) => segment.bold
        ? <Text key={`${col}-b${index}`} bold>{segment.text}</Text>
        : segment.code
          ? <Text key={`${col}-c${index}`} color="#a5d8ff">{segment.text}</Text>
          : <Text key={`${col}-t${index}`}>{segment.text}</Text>),
      ...padCount === 0 ? [] : [<Text key={`${col}-pad`}>{' '.repeat(padCount)}</Text>],
    ]
  }
  const rule = (left: string, joint: string, right: string): string =>
    left + widths.map(w => '─'.repeat(w + 2)).join(joint) + right
  const rowNodes = (cells: readonly string[]): React.ReactNode[] => [
    '│',
    ...widths.flatMap((w, col) => [' ', ...cellNodes(cells[col], w, col), ' ', '│']),
  ]
  return [
    [rule('┌', '┬', '┐')],
    rowNodes(header),
    [rule('├', '┼', '┤')],
    // A rule between every body row keeps adjacent rows visually separated.
    ...body.flatMap((row, idx) =>
      idx < body.length - 1 ? [rowNodes(row), [rule('├', '┼', '┤')]] : [rowNodes(row)],
    ),
    [rule('└', '┴', '┘')],
  ]
}

/**
 * Render the visible lines of an assistant message. Consecutive `|`-led lines
 * that form a markdown table are grouped and drawn as one bordered block; every
 * other line renders as before. The first visible line carries the `●` marker.
 * `marker` swaps that leading glyph (the plan-review card renders the plan
 * document with a plain two-space lead, or the approved plan with a `⎿`
 * connector whose `continuation` indent the later lines align under).
 */
export function assistantContent(lines: readonly string[], marker = '● ', continuation = '  '): React.JSX.Element[] {
  const elements: React.JSX.Element[] = []
  let markedFirst = false
  let i = 0
  while (i < lines.length) {
    if (isTableStart(lines, i)) {
      let end = i
      while (end < lines.length && lines[end].trim().startsWith('|')) end++
      const tableRows = renderTable(lines.slice(i, end))
      tableRows.forEach((row, r) => {
        const isFirst = !markedFirst && r === 0
        elements.push(<Text key={`table-${i}-${r}`}>{isFirst ? marker : continuation}{row}</Text>)
      })
      // The cells carry their own styled runs; the whole row stays one Text so
      // the border columns line up with the string rules around it.
      markedFirst = true
      i = end
      continue
    }
    const line = lines[i]
    const heading = headingText(line)
    const content = heading ?? line
    elements.push(
      <Text key={`line-${i}`}>
        {markedFirst ? continuation : marker}
        {heading !== undefined
          ? <Text bold>{content}</Text>
          : inlineSegments(content).map((segment, s) => segment.bold
            ? <Text key={s} bold>{segment.text}</Text>
            : segment.code
              ? <Text key={s} color="#a5d8ff">{segment.text}</Text>
              : segment.text)}
      </Text>,
    )
    markedFirst = true
    i++
  }
  return elements
}
