/**
 * M2 session-event fold: durable session events become display frames in a
 * seq-ordered stream. The fold is pure and replayable — folding the same
 * event sequence twice yields the same frames and the same rendered lines —
 * so a resumed session rebuilds its display by replaying the log, and live
 * events append through the same path.
 * @module dsh-terminal/src/frames
 */

import type { AssistantStreamRecord, ContentBlock, MessageSource, SessionEvent, StreamChunk, TodoItem, ToolCallView, ToolResult, ToolResultView } from '../dsh-adapter/types.ts'
import {
  contentToText,
  renderCommandLine,
  renderCompletedLine,
  renderErrorLine,
  renderInterruptedLine,
  renderNoticeLines,
  renderPlanLines,
  renderToolCallLines,
  renderToolResultLines,
  renderUserLine,
} from './render.ts'


/** One display unit in the terminal session stream. */
export type Frame =
  | { kind: 'user'; seq: number; text: string }
  | {
    kind: 'assistant'
    seq: number
    turn: number
    step: number
    text: string
    streaming: boolean
    /** The folded reasoning stream; seconds resolve at the commit or close point. */
    thinking?: { text: string; startedAt: number; seconds: number }
  }
  | {
    kind: 'tool'
    seq: number
    turn: number
    step: number
    callId: string
    name: string
    /** The parsed call arguments; undefined when the logged JSON was malformed. */
    args: unknown
    call: ToolCallView
    /** When the call started (the log event's time): the live wait line's
     *  elapsed clock reads it. */
    startedAt?: number
    /** The completed card; absent while the call is pending. */
    result?: ToolResultView
    /** The raw result content, the fallback when the result view carries none. */
    resultContent?: readonly ContentBlock[]
    /** The result block reported failure; the UI renders it in red. */
    isError?: boolean
  }
  | {
    kind: 'command'
    seq: number
    commandId: string
    name: string
    /** Verbatim input after the command name; absent when recordInput is false. */
    args?: string
    /** The settled outcome; absent while the handler runs. */
    done?: { kind: 'success' | 'error'; text?: string }
  }
  | {
    kind: 'notice'
    seq: number
    /** The one-line account: the notice source's summary, or the relay content's opening text. */
    summary: string
    /** The remaining message text; absent when the message carries only the account. */
    body?: string
    /** Captured error detail of the settled child's last turn; present only when it failed. */
    error?: { message: string; code: string }
    /** A user-correctable slip (the unknown-command notice, injected locally
     *  by the driver): the transcript renders the row in the shared warning
     *  yellow (#ffd43b) instead of the settlement green. */
    tone?: 'warn'
    /** Marker-only tint for a subagent settlement that did not complete
     *  normally: the ● turns warning yellow for stopped / quota / refusal
     *  endings and red for failed endings; the summary text stays default. */
    settlementTone?: 'warn' | 'error'
    /** Another agent's message (a subagent report, a team peer delivery): the
     *  transcript folds it to its dim one-line account and opens the message
     *  body on a click, instead of the notice card's always-visible body. */
    agentMessage?: true
    /** The goal's own settlement (complete / blocked): a plain ● row with no
     *  body. Kept out of the dim "message from" treatment — it is the
     *  session's own event, not a message arriving from elsewhere. */
    goalNotice?: true
  }
  | {
    /** The user-interruption marker appended at a user-cancelled turn end. */
    kind: 'interrupted'
    seq: number
  }
  | {
    /** The turn-completion summary: how long the turn worked and when it
     *  landed, rendered as one dim line after the turn's last frame. */
    kind: 'completed'
    seq: number
    /** Wall time from turn/start to turn/end. */
    durationMs: number
    /** The turn/end wall time. */
    completedAt: number
  }
  | {
    /** The main-agent turn-failure marker, appended when the turn ended in error. */
    kind: 'error'
    seq: number
    /** The most readable message pulled from the provider failure body. */
    message: string
    /** The structured failure code. */
    code: string
  }

/** The fold's adopted display state: the stream plus the open/pending registries. */
export interface FrameState {
  /** The display stream in log order. */
  readonly frames: readonly Frame[]
  /** The standing todo plan; cleared on turn/start. */
  readonly plan: readonly TodoItem[] | undefined
  /** The step whose model call is in flight; the thinking indicator's clock source. */
  readonly activeStep: { turn: number; step: number; startedAt: number } | undefined
  /** When the in-flight turn started; the heartbeat's clock source. Set on
   *  turn/start, cleared on turn/end, so the heartbeat spans the whole turn
   *  (across its steps) instead of flickering step to step. */
  readonly turnStartedAt: number | undefined
  /** The last settled operation eligible to retain its live view. A new frame
   *  or a turn boundary releases it; the clock stops at the settlement time. */
  readonly episodeHandoff: { readonly seq: number; readonly tailSeq: number; readonly time: number } | undefined
  /** Output tokens generated so far this turn; reset on turn/start and summed
   *  across the turn's steps, so the heartbeat shows a per-turn figure. */
  readonly turnTokens: number
  /** Open (streaming) assistant frame index by `${turn}:${step}`. */
  readonly openAssistant: ReadonlyMap<string, number>
  /** Pending tool frame index by callId. */
  readonly pendingTools: ReadonlyMap<string, number>
  /** Pending command frame index by commandId. */
  readonly pendingCommands: ReadonlyMap<string, number>
}

/** The presentation surface the fold reads off a registered tool. */
export interface ToolPresentation {
  presentCall?(args: unknown): ToolCallView | undefined
  presentResult?(args: unknown, result: ToolResult): ToolResultView | undefined
}

/** What the fold needs from the environment: the registered tool presentations. */
export interface FoldDeps {
  /** Resolve a tool's presentation by name; absent tools fall back to the generic card. */
  tools: { get(name: string): ToolPresentation | undefined }
  /** Child session id → friendly label, used to rename raw session ids embedded in notice text. */
  childLabels: ReadonlyMap<string, string>
  /** Child session id → error detail of its last failed turn, shown on its settlement notice. */
  childErrors: ReadonlyMap<string, { message: string; code: string }>
  /** Resolve one child session id to its Agent Teams roster name, or undefined
   *  when the child is not a teammate. A teammate's routine completion notice
   *  is omitted; relays and abnormal settlements name it by this roster name
   *  instead of its spawn description. */
  teamMemberName: (childId: string) => string | undefined
}

/** The result of folding one event: the adopted state plus the lines it renders. */
export interface FoldResult {
  state: FrameState
  /** Terminal lines this event renders in the M2 plain-text view. */
  lines: readonly string[]
}

/**
 * The empty display state for a fresh or fully replayed session.
 * @returns an empty fold state.
 */
export function createFrameState(): FrameState {
  return { frames: [], plan: undefined, activeStep: undefined, turnStartedAt: undefined, episodeHandoff: undefined, turnTokens: 0, openAssistant: new Map(), pendingTools: new Map(), pendingCommands: new Map() }
}

const stepKey = (turn: number, step: number): string => `${turn}:${step}`

/** Copy the frame array with one slot replaced (indices stay valid). */
function replaceAt(frames: readonly Frame[], index: number, frame: Frame): readonly Frame[] {
  const next = [...frames]
  next[index] = frame
  return next
}

/** Parse logged call arguments; malformed JSON means no args, not a crash. */
function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    // Older or malformed logged arguments fall back to the generic card.
    return undefined
  }
}

/** Round a thinking span to whole seconds, never negative. */
function thinkingSeconds(thinking: { startedAt: number }, endTime: number): number {
  return Math.max(0, Math.round((endTime - thinking.startedAt) / 1000))
}

/**
 * Best-effort extraction of one human-readable message from a provider
 * failure body. Envelopes vary by backend: plain JSON with a nested
 * `message` (most providers), or an SSE error frame wrapping JSON (some
 * gateways). This pulls the innermost readable `message` it can find and
 * otherwise falls back to the raw text, so an unrecognized format still
 * surfaces verbatim instead of being dropped.
 * @param raw - the failure message exactly as the provider returned it.
 * @returns the most readable message found, or `raw` when nothing parses.
 */
export function readableFailureMessage(raw: string): string {
  // Recursively pull the first human-readable `message` out of a JSON value:
  // a string is itself the message; an object recurses into `message`, then
  // into a nested `error` envelope.
  const pull = (value: unknown): string | undefined => {
    if (typeof value === 'string') return value
    if (typeof value !== 'object' || value === null) return undefined
    const obj = value as Record<string, unknown>
    if (typeof obj.message === 'string') return obj.message
    if (obj.error !== undefined) return pull(obj.error)
    return undefined
  }
  // Layer 1: the whole body is JSON.
  let candidate = raw
  try {
    const pulled = pull(JSON.parse(raw))
    if (pulled !== undefined) candidate = pulled
  } catch {
    // Not JSON; keep the raw text for the later layers.
  }
  // Layer 2: the candidate may still be an SSE frame wrapping JSON.
  const dataMatch = /data:(\{[\s\S]*\})/.exec(candidate)
  if (dataMatch !== null) {
    try {
      const pulled = pull(JSON.parse(dataMatch[1]))
      if (pulled !== undefined) return pulled
    } catch {
      // Malformed data payload; fall through to the raw candidate.
    }
  }
  // Layer 3: fall back to the best we have.
  return candidate
}

/**
 * The terminal-visible injection forms of a message source. The source union
 * is merge-extensible across packages (a subagent settlement notice arrives
 * under a kind this package never imports), so eligibility is read off the
 * shared `form` field: a `notice` states what happened with a one-line
 * account, a `relay` carries another agent's addressed content.
 * @param source - the message's durable source attribution.
 * @returns the visible form, or undefined for model-side-only injections.
 */
function visibleNoticeForm(source: MessageSource): 'notice' | 'relay' | undefined {
  // Agent Teams peer deliveries carry no `form`; surface them like a relay so
  // the delivered message body renders in the recipient's view.
  if (source.kind === 'team-message') return 'relay'
  if (!('form' in source)) return undefined
  return source.form === 'notice' || source.form === 'relay' ? source.form : undefined
}

/** The one-line account of a notice-form source; merge-extensible kinds carry the same field. */
function noticeSummary(source: MessageSource): string | undefined {
  return 'form' in source && source.form === 'notice' ? source.summary : undefined
}

/** The terminal noun for a job kind, so the settlement notice names the work. */
function jobNoun(kind: string): string {
  if (kind === 'bash' || kind === 'pwsh') return 'command'
  if (kind === 'subagent') return 'subagent'
  if (kind === 'workflow') return 'workflow'
  return 'job'
}

/** The terminal verb for a job settlement status; detail rides in parentheses. */
function jobVerb(status: string): string {
  if (status === 'killed') return 'was killed'
  if (status === 'failed') return 'failed'
  return status
}

/**
 * Rewrite the goal tool's wrap-up account into a sentence. The upstream
 * account is `<action>: <objective>` (the action being the update the round
 * reported — `complete` or `blocked`); the terminal shows
 * `Goal complete: "<objective>"` instead, anchored as a statement about the
 * goal itself rather than about the tool. Any other shape passes through so a
 * producer's own wording is never mangled.
 * @param account - the upstream account.
 * @returns the rewritten sentence, or undefined when the shape is unknown.
 */
function goalSettlement(account: string): string | undefined {
  const match = account.match(/^(complete|blocked|edit|pause|resume): (.*)$/s)
  if (match === null) return undefined
  const [, action, objective] = match
  return objective === '' ? `Goal ${action}` : `Goal ${action}: ${objective}`
}

/**
 * Rewrite a tool-jobs settlement account into a natural sentence. The upstream
 * account is a flattened `<kind> <label> [status: <status>[, <detail>]]`; the
 * terminal shows `Background <noun> "<label>" <verb>[ (<detail>)]` instead.
 * Any summary that does not end in the status bracket (a 120-char truncation
 * can cut it, or a producer may vary the shape) passes through untouched.
 * @param summary - the upstream settlement account.
 * @returns the rewritten sentence, or the original when it cannot be parsed.
 */
function rewriteJobSettlement(summary: string): string {
  const match = summary.match(/ \[status: (running|stopping|completed|killed|failed)(?:, ([^\]]*))?\]$/)
  if (match === null || match.index === undefined) return summary
  const prefix = summary.slice(0, match.index)
  const status = match[1]
  const detail = match[2]
  const space = prefix.indexOf(' ')
  const kind = space === -1 ? prefix : prefix.slice(0, space)
  const label = space === -1 ? '' : prefix.slice(space + 1)
  const bracket = detail !== undefined && detail !== '' ? ` (${detail})` : ''
  return `Background ${jobNoun(kind)} "${label}" ${jobVerb(status)}${bracket}`
}

/** The upstream completion sentences a settled child reports when its turn
 *  ends normally: a continuable child can still be woken, a one-shot child
 *  cannot receive follow-ups. */
const ROUTINE_SETTLEMENT_SUFFIXES = [
  ' finished and will do no further work unless you send it more.',
  ' finished. It cannot receive follow-up messages.',
] as const

/** Whether a settlement account is the routine completion sentence. */
function isRoutineSettlement(summary: string): boolean {
  return ROUTINE_SETTLEMENT_SUFFIXES.some(suffix => summary.endsWith(suffix))
}

/** The marker tint of a non-routine subagent settlement: stopped, quota, and
 *  refusal endings are warnings; failures and abnormal endings are errors.
 *  Routine completions return undefined (the default green marker). */
function settlementTone(summary: string, hasError: boolean): 'warn' | 'error' | undefined {
  if (hasError || summary.endsWith(' failed before it finished.') || summary.endsWith(') before it finished.')) return 'error'
  if (summary.endsWith(' was stopped before it finished.')
    || summary.endsWith(' ran out of room before it finished.')
    || summary.endsWith(' declined the task.')) return 'warn'
  return undefined
}

/** Rewrite the subagent tool's result into a one-word status. The success
 *  render is `started subagent <uuid>` (the activation payload the tool
 *  prints); the card shows the bare `started` — the id lives in the roster
 *  and the relay frames, not on the card. A failure shows `failed: ` with the
 *  upstream reason verbatim.
 *  @param content - the tool-role message's result blocks.
 *  @param isError - the message's failure flag.
 *  @returns the display content blocks. */
function subagentResultContent(
  content: readonly ContentBlock[],
  isError: boolean,
): readonly ContentBlock[] {
  if (!isError && content.length === 1 && content[0]?.type === 'text'
    && /^started subagent \S+$/.test(content[0].text)) {
    return [{ type: 'text', text: 'started' }]
  }
  // The team spawn returns the created member as JSON (`{ member: { … } }`):
  // the card reads the bare status.
  if (!isError && content.length === 1 && content[0]?.type === 'text') {
    try {
      const value = JSON.parse(content[0].text) as unknown
      const member = typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>).member
        : undefined
      const status = typeof member === 'object' && member !== null
        ? (member as Record<string, unknown>).status
        : undefined
      if (typeof status === 'string' && status !== '') return [{ type: 'text', text: status }]
    } catch { /* not JSON: another tool's plain-text result */ }
  }
  if (isError) {
    const reason = contentToText(content, ' ').trim()
    if (reason !== '') return [{ type: 'text', text: `failed: ${reason}` }]
  }
  return content
}

/** Fold one terminal-visible injection; a message with no displayable account renders nothing. */
function noticeFrame(
  seq: number,
  source: MessageSource,
  content: readonly ContentBlock[],
  childLabels: ReadonlyMap<string, string>,
  childErrors: ReadonlyMap<string, { message: string; code: string }>,
  teamMemberName: (childId: string) => string | undefined,
): Extract<Frame, { kind: 'notice' }> | undefined {
  const [head, ...rest] = content
  const headIsText = head !== undefined && head.type === 'text'
  // An agent message (a child's relay, a team peer delivery) leads with the
  // runtime's own preface — `Agent <uuid> sent a message:`, `Team message
  // from <name>:` — in its head block. The terminal reads it as
  // `Message from agent "<label>"` instead: the roster label names the sender,
  // and the preface's raw id (or the runtime's own wording) never reaches the
  // row. A teammate prefers its unique roster name over the spawn
  // description its descriptor label carries. A notice uses its own summary,
  // and anything else falls back to the head text.
  const senderId = 'senderSessionId' in source ? (source as { senderSessionId?: string }).senderSessionId : undefined
  const senderLabel = senderId === undefined
    ? undefined
    : teamMemberName(senderId) ?? childLabels.get(senderId) ?? senderId.slice(0, 8)
  // The goal tool's wrap-up account is machine-shaped `<action>: <objective>`;
  // the terminal reads it as a plain sentence, named for what happened to the
  // goal rather than for the tool that touched it.
  const goalSummary = (source.kind as string) === 'tool-goal' ? goalSettlement(noticeSummary(source) ?? '') : undefined
  const rawSummary = goalSummary !== undefined
    ? goalSummary
    : visibleNoticeForm(source) === 'relay' && senderLabel !== undefined
      ? `Message from agent "${senderLabel}"`
      : source.kind === 'team-message'
        ? `Message from agent "${source.senderName}"`
        : noticeSummary(source) ?? (headIsText ? head.text : '')
  // The tool-jobs settlement account is a machine-shaped `<kind> <label>
  // [status: …]` string; read it into a sentence. The kind is out of the
  // terminal's compile-time union (it does not depend on dsh-tool-jobs), so
  // gate on it as a bare string, like the goal-source check in index.ts.
  const summary = (source.kind as string) === 'tool-jobs'
    ? rewriteJobSettlement(rawSummary)
    : rawSummary
  if (summary === '') return undefined
  // Notice content blocks are paragraphs (the account header, then the child's
  // message), so the body joins them one per line rather than concatenated.
  const body = contentToText(headIsText ? rest : content, '\n')
  // Relay/settlement notice text embeds the sender's raw session id; swap it
  // for the friendly roster label when known, so notices match the roster.
  const label = senderId === undefined
    ? undefined
    : teamMemberName(senderId) ?? childLabels.get(senderId)
  // Swap the raw session id for the friendly label, quoted so the agent name
  // reads as a distinct token inside the settlement sentence.
  const rename = (text: string): string =>
    label === undefined || senderId === undefined ? text : text.split(senderId).join(`"${label}"`)
  const renamedBody = rename(body)
  // A subagent settlement notice is the `notice` form carrying a sender session
  // id; capture it so the failure detail can attach and the redundant body can
  // drop. Relays, team peer deliveries, and plugin notices have no such id.
  const settlementSenderId = visibleNoticeForm(source) === 'notice' ? senderId : undefined
  const error = settlementSenderId !== undefined ? childErrors.get(settlementSenderId) : undefined
  // A teammate's routine completion is routine team traffic: the team panel
  // already tracks the member, and its repeated settle notices would read as
  // the same agent finishing again. Only the routine completion sentence is
  // hidden; failures, stops, and quota endings still show.
  if ((source.kind as string) === 'subagent-settled' && settlementSenderId !== undefined
    && error === undefined && isRoutineSettlement(summary) && teamMemberName(settlementSenderId) !== undefined) {
    return undefined
  }
  // A subagent settlement notice shows only its one-line summary — plus the red
  // error line when the child failed. Its "Its closing message:" body is
  // redundant in the terminal (the coordinator already holds the child's
  // output), so it is never displayed. Every other notice IS its content, so
  // the body renders.
  const showBody = settlementSenderId === undefined && renamedBody !== '' && goalSummary === undefined
  // Another agent's message folds to the dim account with its body on a click.
  const agentMessage = visibleNoticeForm(source) === 'relay'
  // Only the settlement marker changes color for non-routine endings: the
  // summary text keeps the default foreground so a long notice does not flood
  // the transcript, matching the panels' status-icon coloring.
  const tone = (source.kind as string) === 'subagent-settled' && settlementSenderId !== undefined
    ? settlementTone(summary, error !== undefined)
    : undefined
  return {
    kind: 'notice',
    seq,
    summary: rename(summary),
    ...showBody ? { body: renamedBody } : {},
    ...error === undefined ? {} : { error },
    ...tone === undefined ? {} : { settlementTone: tone },
    ...agentMessage ? { agentMessage: true as const } : {},
    // The goal's own settlement is the session speaking about itself: a plain
    // ● row, no dim, no body.
    ...goalSummary === undefined ? {} : { goalNotice: true as const },
  }
}

/**
 * The time the first reasoning activity happened in a persisted stream
 * record — the moment the live thinking clock started — or undefined when
 * the record carries none (an old log without the embedded stream). Both the
 * raw block-start chunk and the compacted reasoning run carry it; the
 * earliest wins.
 */
function reasoningStartTime(records: readonly AssistantStreamRecord[] | undefined): number | undefined {
  if (records === undefined) return undefined
  let start: number | undefined
  for (const record of records) {
    const time = record.type === 'reasoning-chunks'
      ? record.time0
      : record.type === 'chunk' && record.chunk.type === 'block-start' && record.chunk.blockType === 'reasoning'
        ? record.time
        : undefined
    if (time !== undefined) start = start === undefined ? time : Math.min(start, time)
  }
  return start
}

/** Join the reasoning blocks of a content sequence; other blocks are dropped. */
function contentToThinking(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'reasoning' }> => block.type === 'reasoning')
    .map(block => block.text)
    .join('')
}

/** The settlement marker for calls abandoned by a turn boundary. */
const ABANDONED_RESULT_TEXT = '(turn ended — no result)'

/**
 * Settle the pending tool/command registries at a turn boundary. A call the
 * ended turn abandoned never receives its result; leaving the frame mutable
 * forever would pin it — and every later frame — in the renderer's live region
 * (they could never settle into the append-only scrollback). The marker text
 * shows the abandoned state; a tool result arriving after the settlement is
 * ignored as an orphan by the existing guard. Commands differ: the boundary
 * never clears their registry, so a command/done landing after the marker
 * replaces it with the real result.
 */
function closeAbandonedPendings(
  frames: readonly Frame[],
  pendingTools: ReadonlyMap<string, number>,
  pendingCommands: ReadonlyMap<string, number>,
): readonly Frame[] {
  let out = frames
  for (const index of pendingTools.values()) {
    const existing = out[index]
    if (existing !== undefined && existing.kind === 'tool' && existing.result === undefined && existing.resultContent === undefined) {
      out = replaceAt(out, index, { ...existing, resultContent: [{ type: 'text', text: ABANDONED_RESULT_TEXT }] })
    }
  }
  for (const index of pendingCommands.values()) {
    const existing = out[index]
    if (existing !== undefined && existing.kind === 'command' && existing.done === undefined) {
      out = replaceAt(out, index, { ...existing, done: { kind: 'success', text: ABANDONED_RESULT_TEXT } })
    }
  }
  return out
}

/** Close every open assistant frame of a turn boundary, resolving thinking spans. */
function closeOpenAssistant(state: FrameState, endTime: number): { frames: readonly Frame[]; openAssistant: ReadonlyMap<string, number> } {
  let frames = state.frames
  const openAssistant = new Map<string, number>()
  for (const [key, index] of state.openAssistant) {
    const existing = frames[index]
    if (existing !== undefined && existing.kind === 'assistant' && existing.streaming) {
      const closed: Frame = existing.thinking === undefined
        ? { ...existing, streaming: false }
        : { ...existing, streaming: false, thinking: { ...existing.thinking, seconds: thinkingSeconds(existing.thinking, endTime) } }
      frames = replaceAt(frames, index, closed)
    } else {
      openAssistant.set(key, index)
    }
  }
  return { frames, openAssistant }
}

/**
 * Fold one live assistant stream chunk into the streaming frame. The harness
 * now publishes live streaming through the agent-scoped `agent/assistant-stream`
 * event (transient chunk frames) instead of durable `assistant/chunk` session
 * events, so the driver routes each chunk here with the turn/step recovered
 * from the attempt's opening frame and a synthetic seq (live frames carry no
 * durable session seq). The settlement `assistant/message` later replaces the
 * streamed text with the committed content, so a retry that accumulated stale
 * text still finalizes correctly.
 * @param state - the adopted frame state.
 * @param turn - the durable turn owning the stream.
 * @param step - the durable step owning the stream.
 * @param chunk - the live stream chunk.
 * @param time - the chunk's timestamp.
 * @param seq - synthetic frame id, stable across one attempt's chunks.
 * @returns the adopted next state and the lines the chunk renders.
 */
export function foldAssistantStreamChunk(
  state: FrameState,
  turn: number,
  step: number,
  chunk: StreamChunk,
  time: number,
  seq: number,
): FoldResult {
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return { state, lines: [] }
  const delta = chunk.type === 'text-delta'
  const index = state.openAssistant.get(stepKey(turn, step))
  const existing = index === undefined ? undefined : state.frames[index]
  if (index === undefined || existing === undefined || existing.kind !== 'assistant') {
    const thinking = delta ? undefined : { text: chunk.text, startedAt: time, seconds: 0 }
    const frame: Frame = {
      kind: 'assistant',
      seq,
      turn,
      step,
      text: delta ? chunk.text : '',
      streaming: true,
      ...thinking === undefined ? {} : { thinking },
    }
    return {
      state: {
        ...state,
        frames: [...state.frames, frame],
        openAssistant: new Map(state.openAssistant).set(stepKey(turn, step), state.frames.length),
      },
      lines: delta ? [chunk.text] : [],
    }
  }
  const updated: Frame = delta
    ? { ...existing, text: existing.text + chunk.text }
    : {
      ...existing,
      thinking: {
        text: (existing.thinking?.text ?? '') + chunk.text,
        startedAt: existing.thinking?.startedAt ?? time,
        // Each reasoning delta refreshes the span so the live UI ticks.
        seconds: thinkingSeconds({ startedAt: existing.thinking?.startedAt ?? time }, time),
      },
    }
  return {
    state: { ...state, frames: replaceAt(state.frames, index, updated) },
    lines: delta ? [chunk.text] : [],
  }
}

/**
 * Fold one durable session event into the display state.
 * @param state - the adopted frame state.
 * @param event - the durable event to fold.
 * @param deps - registered tool presentations.
 * @returns the adopted next state and the lines it renders.
 */
export function foldEvent(state: FrameState, event: SessionEvent, deps: FoldDeps): FoldResult {
  switch (event.type) {
    case 'user/message': {
      const { source, content } = event.data
      // Notice- and relay-form injections are terminal-visible: a background
      // subagent settling, a job finishing, another agent's report.
      if (visibleNoticeForm(source) !== undefined) {
        const notice = noticeFrame(event.seq, source, content, deps.childLabels, deps.childErrors, deps.teamMemberName)
        return notice === undefined
          ? { state, lines: [] }
          : {
            state: { ...state, frames: [...state.frames, notice] },
            lines: renderNoticeLines(notice),
          }
      }
      // Injected context and other non-user sources are not terminal echoes.
      if (source.kind !== 'user') return { state, lines: [] }
      const text = contentToText(content)
      if (text === '') return { state, lines: [] }
      return {
        state: { ...state, frames: [...state.frames, { kind: 'user', seq: event.seq, text }] },
        lines: [renderUserLine(text)],
      }
    }
    case 'assistant/message': {
      const { turn, step, message } = event.data
      // Accumulate this step's generated output into the per-turn total.
      const turnTokens = state.turnTokens + (event.data.usage?.outputTokens ?? 0)
      const text = contentToText(message.content)
      const thinkingText = contentToThinking(message.content)
      const index = state.openAssistant.get(stepKey(turn, step))
      const existing = index === undefined ? undefined : state.frames[index]
      if (index === undefined || existing === undefined || existing.kind !== 'assistant') {
        // No stream preceded this commit: print the committed text itself.
        // A resumed session replays the durable message alone — recover the
        // seconds the live path would have clocked (the commit time minus the
        // first reasoning chunk of the embedded stream) so the settled block
        // does not read `Thought for 0s`.
        const reasoningStart = reasoningStartTime(event.data.stream)
        const thinking = thinkingText === ''
          ? undefined
          : {
            text: thinkingText,
            startedAt: reasoningStart ?? event.time,
            seconds: reasoningStart === undefined ? 0 : thinkingSeconds({ startedAt: reasoningStart }, event.time),
          }
        // A tool-only step commits a message with no text and no reasoning.
        // Rendering it would put an empty row in the transcript, and that row
        // breaks the run of work around it: an episode above and an episode
        // below would never join. The step's tool calls already carry
        // everything there is to show.
        if (text === '' && thinking === undefined) {
          return { state: { ...state, turnTokens }, lines: [] }
        }
        const frame: Frame = {
          kind: 'assistant',
          seq: event.seq,
          turn,
          step,
          text,
          streaming: false,
          ...thinking === undefined ? {} : { thinking },
        }
        return {
          state: {
            ...state,
            frames: [...state.frames, frame],
            turnTokens,
            episodeHandoff: state.turnStartedAt !== undefined && thinking !== undefined && text.trim() === ''
              ? { seq: frame.seq, tailSeq: frame.seq, time: event.time } : undefined,
          },
          lines: text === '' ? [] : [text.endsWith('\n') ? text : text + '\n'],
        }
      }
      const updated: Frame = {
        ...existing,
        text,
        streaming: false,
        ...existing.thinking === undefined
          ? {}
          : { thinking: { ...existing.thinking, seconds: thinkingSeconds(existing.thinking, event.time) } },
      }
      const openAssistant = new Map(state.openAssistant)
      openAssistant.delete(stepKey(turn, step))
      return {
        state: {
          ...state,
          frames: replaceAt(state.frames, index, updated),
          openAssistant,
          turnTokens,
          episodeHandoff: state.turnStartedAt !== undefined && index === state.frames.length - 1
            && updated.thinking !== undefined && text.trim() === ''
            ? { seq: updated.seq, tailSeq: updated.seq, time: event.time } : state.episodeHandoff,
        },
        // The streamed deltas already went out; close the line unless the
        // committed text already ends on a newline.
        lines: text === '' || text.endsWith('\n') ? [] : ['\n'],
      }
    }
    case 'tool/call': {
      const { turn, step, callId, name, arguments: raw } = event.data
      const args = parseArgs(raw)
      // The subagent tool ships no presentation, so its card falls to the
      // generic fallback — the tool name alone, which says nothing about the
      // delegation. The call already carries the model-written short
      // description (the same label the roster and the child view use), so
      // the fallback card takes it as the title; every other tool keeps the
      // tool-name fallback.
      const description = args === undefined || args === null || typeof args !== 'object'
        ? undefined
        : (args as { description?: unknown }).description
      const fallbackTitle = name === 'subagent' && typeof description === 'string' && description !== ''
        ? description
        : name
      const call = deps.tools.get(name)?.presentCall?.(args)
        ?? { card: 'generic', title: fallbackTitle, rawInput: args === undefined ? raw : args }
      const frame: Frame = {
        kind: 'tool', seq: event.seq, turn, step, callId, name, args, call,
        // The call's start time: the live wait line's elapsed clock reads it.
        startedAt: event.time,
      }
      return {
        state: {
          ...state,
          frames: [...state.frames, frame],
          pendingTools: new Map(state.pendingTools).set(callId, state.frames.length),
        },
        lines: renderToolCallLines(frame),
      }
    }
    case 'tool/result': {
      // 0.1.7 moved the correlation and failure flag off the content block and
      // onto the tool-role message itself; the content is the result body.
      const { message, meta } = event.data
      const index = state.pendingTools.get(message.toolCallId)
      const existing = index === undefined ? undefined : state.frames[index]
      // An orphan result (no matching pending call) is not displayable.
      if (index === undefined || existing === undefined || existing.kind !== 'tool' || existing.callId !== message.toolCallId) {
        return { state, lines: [] }
      }
      const result = deps.tools.get(existing.name)?.presentResult?.(existing.args, {
        // ToolResult.content is declared mutable upstream; the message's
        // blocks are readonly — a shallow copy bridges the two.
        content: [...message.content],
        isError: message.isError ?? false,
        ...meta === undefined ? {} : { meta },
      })
      const updated: Extract<Frame, { kind: 'tool' }> = {
        ...existing,
        ...result === undefined ? {} : { result },
        resultContent: existing.name === 'subagent' || existing.name === 'spawn_teammate'
          ? subagentResultContent(message.content, message.isError ?? false)
          : message.content,
        ...message.isError ? { isError: true } : {},
      }
      const pendingTools = new Map(state.pendingTools)
      pendingTools.delete(message.toolCallId)
      const tail = state.frames.at(-1)
      // Parallel calls settle out of order. A result may hold its invocation
      // behind a later call in the same episode, but not behind visible prose.
      const episodeHandoff = state.turnStartedAt !== undefined && !updated.isError
        && tail?.kind === 'tool' && tail.turn === updated.turn && tail.step === updated.step
        ? { seq: updated.seq, tailSeq: tail.seq, time: event.time }
        : state.episodeHandoff
      return {
        state: { ...state, frames: replaceAt(state.frames, index, updated), pendingTools, episodeHandoff },
        lines: renderToolResultLines(updated),
      }
    }
    case 'command/run': {
      // Every command record is human-typed (the source union has one variant).
      const { commandId, name } = event.data
      const frame: Frame = {
        kind: 'command',
        seq: event.seq,
        commandId,
        name,
        ...event.data.args === undefined ? {} : { args: event.data.args },
      }
      return {
        state: {
          ...state,
          frames: [...state.frames, frame],
          pendingCommands: new Map(state.pendingCommands).set(commandId, state.frames.length),
        },
        lines: [renderCommandLine(frame)],
      }
    }
    case 'command/done': {
      const index = state.pendingCommands.get(event.data.commandId)
      const existing = index === undefined ? undefined : state.frames[index]
      if (index === undefined || existing === undefined || existing.kind !== 'command') {
        // An orphan settlement (no matching pending command) is not displayable.
        return { state, lines: [] }
      }
      const updated: Extract<Frame, { kind: 'command' }> = {
        ...existing,
        done: {
          kind: event.data.kind,
          ...event.data.text === undefined ? {} : { text: event.data.text },
        },
      }
      const pendingCommands = new Map(state.pendingCommands)
      pendingCommands.delete(event.data.commandId)
      return {
        state: { ...state, frames: replaceAt(state.frames, index, updated), pendingCommands },
        lines: [],
      }
    }
    case 'todo/write': {
      // A fully completed list is spent: the standing panel hides itself, and
      // the tool card in the stream stays as the settled record.
      const todos = event.data.todos
      const plan = todos.every(todo => todo.status === 'completed') ? undefined : todos
      return {
        state: { ...state, plan },
        lines: renderPlanLines(todos),
      }
    }
    case 'step/start':
      // One step is one model call plus its tool executions; the thinking
      // indicator clocks from here until the step settles.
      return {
        state: { ...state, activeStep: { turn: event.data.turn, step: event.data.step, startedAt: event.time } },
        lines: [],
      }
    case 'step/end':
      // A stale end for an earlier step must not clear a newer step's clock.
      return {
        state: state.activeStep !== undefined
          && state.activeStep.turn === event.data.turn
          && state.activeStep.step === event.data.step
          ? { ...state, activeStep: undefined }
          : state,
        lines: [],
      }
    case 'turn/start': {
      // Turn-scoped plan lifetime: the standing list clears on the next turn.
      // turnStartedAt clocks the heartbeat across the whole turn; turnTokens
      // resets so the per-turn output count starts fresh. Tool calls abandoned
      // by a turn that never logged its end (crash, replayed resume) settle
      // here as the boundary insurance. Commands are NOT turn-scoped and stay
      // untouched: /plan's handler steers its argument, so the turn it kicks
      // off logs turn/start before the command's own command/done lands —
      // settling here would mark a live command abandoned and orphan its real
      // result. The command's own settlement (or the turn/end insurance) owns it.
      const closed = closeOpenAssistant(state, event.time)
      const settled = closeAbandonedPendings(closed.frames, state.pendingTools, new Map())
      return {
        state: {
          ...state,
          ...closed,
          frames: settled,
          pendingTools: new Map(),
          pendingCommands: state.pendingCommands,
          plan: undefined,
          turnStartedAt: event.time,
          episodeHandoff: undefined,
          turnTokens: 0,
        },
        lines: [],
      }
    }
    case 'turn/end': {
      const closed = closeOpenAssistant(state, event.time)
      // Calls the ended turn abandoned settle with a marker: their frames stop
      // being mutable, so the renderer can move them (and everything after)
      // into the append-only scrollback instead of pinning them live forever.
      // The command registry survives the boundary anyway: a handler slower
      // than the turn appends its command/done afterwards, and that case
      // replaces the marker with the real result.
      const settled = closeAbandonedPendings(closed.frames, state.pendingTools, state.pendingCommands)
      const reason = event.data.reason
      // Only a user-initiated cancel leaves a visible marker; disposal and
      // parent cancels happen while the surface is already tearing down.
      const byUser = reason.kind === 'aborted' && reason.reason.kind === 'user'
      // A failed main-agent turn surfaces the concrete cause instead of
      // stopping the stream silently.
      const errorFrame = reason.kind === 'error'
        ? { kind: 'error' as const, seq: event.seq, message: readableFailureMessage(reason.error.message), code: reason.error.code }
        : undefined
      // A cleanly completed turn closes with the Claude Code-style summary:
      // how long it worked and when it landed. Aborted and failed turns carry
      // their own markers instead, and a turn whose start was never seen
      // (mid-log replay edges) has no duration to state.
      const completedFrame = reason.kind === 'completed' && state.turnStartedAt !== undefined
        ? {
          kind: 'completed' as const,
          seq: event.seq,
          durationMs: Math.max(0, event.time - state.turnStartedAt),
          completedAt: event.time,
        }
        : undefined
      const markerFrame = byUser
        ? { kind: 'interrupted' as const, seq: event.seq }
        : errorFrame ?? completedFrame
      return {
        state: {
          ...state,
          ...closed,
          frames: markerFrame === undefined ? settled : [...settled, markerFrame],
          pendingTools: new Map(),
          pendingCommands: state.pendingCommands,
          activeStep: undefined,
          turnStartedAt: undefined,
          episodeHandoff: undefined,
        },
        lines: byUser
          ? [renderInterruptedLine()]
          : errorFrame !== undefined
            ? [renderErrorLine(errorFrame)]
            : completedFrame !== undefined
              ? [renderCompletedLine(completedFrame.durationMs, completedFrame.completedAt)]
              : [],
      }
    }
    default:
      // Log-only families (request/header, seed markers, session lifecycle)
      // render nothing in the terminal stream.
      return { state, lines: [] }
  }
}
