/**
 * dsh-terminal — interactive terminal UI driver. The patch layer
 * rides over dsh-base without Host, HTTP, or browser plugins; this plugin
 * creates (or resumes) one Agent through the core registry, folds the durable
 * session event stream into display frames, and renders them through the ink
 * terminal UI (the frame stream plus the multiline input bar). Input steers
 * through the Agent's durable inbox without waiting for the owned turn, so a
 * submitted line lands at the running turn's next step boundary; Ctrl+D
 * flushes the Session and exits.
 *
 * A resumed session rebuilds its display by replaying the persisted log
 * through the same fold before live events attach.
 *
 * @module dsh-terminal
 */

import { randomUUID } from 'node:crypto'
import type { AgentSetup, AgentTeamProjectionState, ApprovalOutcome, AssistantStreamFrame, CommandDescriptor, CommandRuntime, Context, GoalProjectionState, ModelSelection, SessionEvent, SkillCatalogService } from './dsh-adapter/types.ts'
import { createUserMessage, installModelSelection, SessionId, z } from './dsh-adapter/services.ts'
import './dsh-adapter/effects.ts'
import { createFrameState, foldAssistantStreamChunk, foldEvent, readableFailureMessage } from './fold/frames.ts'
import type { FoldDeps, Frame, FrameState } from './fold/frames.ts'
import { teamToolPresentation } from './fold/team-present.ts'
import { createInkRenderer, foldInvocationLine } from './view/renderer.tsx'
import type { ApprovalChoice, CommandInfo, PanelOpenTarget, PickerPopupView, GoalPanelInfo, GoalPhase, JobDetailView, JobsListRow, JobsListView, Overlay, QuestionAnswer, QuestionItem, RenderView, StatusJobsSummary, SubagentRow, TeamPanelInfo, TeamTaskRow, TuiRenderer, WorkflowMemberRow, WorkflowMemberStatus, WorkflowPanelInfo, WorkflowPhaseGroup, WorkflowRunRow, WorkflowRunStatus } from './view/renderer.tsx'

// Re-exported so driver suites import the renderer contract without reaching
// the ink view's .tsx module directly (the host aggregate compiles specs).
export type { InputHandlers, OpenSubagent, Overlay, RenderView, SubagentRow, TuiRenderer } from './view/renderer.tsx'

/** Stable Cordis plugin name. */
export const name = 'tui'

/** Core services required before the interactive turn loop can start. */
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'sessionProjections']

/** Plugin config: the resume target resolved from the startup provider. */
export interface Config {
  /** Persisted session id to resume; undefined starts a fresh session. */
  resume?: string
  /** Resume this working directory's most recent session (`-c`/`--continue`). */
  continueLatest?: boolean
  /** Resolved absolute `--cwd` target: the fresh session's project directory
   *  and the `-c` lookup scope; undefined keeps the launch directory. An
   *  explicit `resume` ignores it — that session carries its own. */
  cwd?: string
}

export const Config: z<Config> = z.object({
  resume: z.string(),
  continueLatest: z.boolean(),
  cwd: z.string(),
})

/** The header facts `--continue` needs from one stored-session snapshot. The
 *  persistence service sits outside the adapter contract, so it is read
 *  structurally — the sandboxPolicy pattern, no upstream import. */
interface StoredSessionSnapshot {
  readonly header: {
    readonly id: string
    readonly createdAt: number
    readonly cwd?: string
    readonly origin?: string
  }
}

/**
 * One directory's most recent top-level session id, or undefined when the
 * store holds none. Subagent children are not user conversations, and other
 * directories' sessions belong to their own workspaces.
 * @param ctx - plugin context carrying the host's persistence service.
 * @param dir - the directory whose sessions count (`--cwd` or the launch one).
 */
async function latestWorkspaceSessionId(ctx: Context, dir: string): Promise<string | undefined> {
  const persistence = ctx.get('sessionPersistence') as
    | { list(): Promise<readonly StoredSessionSnapshot[]> }
    | undefined
  if (persistence === undefined) return undefined
  let latest: StoredSessionSnapshot | undefined
  for (const snapshot of await persistence.list()) {
    const header = snapshot.header
    if (header.cwd !== dir || header.origin === 'subagent') continue
    if (latest === undefined || header.createdAt > latest.header.createdAt) latest = snapshot
  }
  return latest?.header.id
}

/** How long the exit flush may take before the driver exits without it. */
export const EXIT_FLUSH_TIMEOUT_MS = 5_000

/** Streaming chunks fold into one render per this window. */
export const STREAM_RENDER_INTERVAL_MS = 80

/** How long a settled subagent's panel row stays visible before it is removed. */
export const SUBAGENT_FADE_MS = 5_000

/** The heartbeat tick: subagent rows refresh and fade, thinking seconds advance. */
const SUBAGENT_PANEL_TICK_MS = 1_000

/**
 * Await a durability flush, bounded: a listener that never settles must not
 * strand the process (and the now-ignored input bar) forever. The bound timer
 * is cleared when the flush settles, so a fast flush leaves nothing holding
 * the event loop open on the way out.
 * @param flush - the flush operation to bound.
 * @param timeoutMs - how long to wait before giving up.
 * @param warn - one-line warning sink for the timeout case.
 * @returns when the flush settles or the timeout elapses.
 */
export async function flushWithTimeout(
  flush: () => Promise<unknown>,
  timeoutMs: number,
  warn: (message: string) => void,
): Promise<void> {
  let expire: () => void = () => {}
  const timeoutPromise = new Promise<void>((resolve) => { expire = resolve })
  const timeout = setTimeout(() => { expire() }, timeoutMs)
  try {
    const outcome = await Promise.race([
      flush().then(() => 'flushed' as const),
      timeoutPromise.then(() => 'expired' as const),
    ])
    if (outcome === 'expired') warn('dsh: warn: session flush timed out; exiting anyway\n')
  } finally {
    clearTimeout(timeout)
  }
}

/** One workflow member folded from a `tool-workflow/agent-start` event plus
 *  the outcome its paired `agent-end` carries. */
interface WorkflowMemberState {
  /** The agent()'s 1-based sequence within the run; a failed start consumes
   *  the number without emitting events, so gaps are normal. */
  seq: number
  label: string
  /** The exact phase string; undefined when the agent() call declared none. */
  phase: string | undefined
  childId: string
  outcome: 'completed' | 'failed' | 'cancelled' | undefined
}

/** One durable workflow run folded from the four `tool-workflow/*` events. */
interface WorkflowRunState {
  /** The branded WorkflowRunId keys the map fine as a plain string. */
  id: string
  name: string
  stopReason: 'completed' | 'cancelled' | 'error' | undefined
  /** True once any event for this run crossed the live bus (post-replay); a
   *  replayed run without a run-end is 'interrupted' unless live events prove
   *  it is still running. */
  liveSeen: boolean
  /** Insertion order = seq order; keyed by seq for O(1) agent-end pairing. */
  members: Map<number, WorkflowMemberState>
}

/** One background job as the driver tracks it: the registry's view fields.
 *  Live and settled rows share the table — the settled ones are the
 *  Background list's session history. */
interface JobDisplayState {
  id: string
  kind: string
  label: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  progress: string | undefined
  detail: string | undefined
  startedAt: number
  finishedAt: number | undefined
}

/** The registry's event stream, shaped structurally so the driver never
/** One job projection as the registry hands it out (view or event payload). */
interface JobViewShape {
  id: string
  kind: string
  label: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  progress?: string
  detail?: string
  startedAt: number
  finishedAt?: number
}

/** The registry's event stream, shaped structurally so the driver never
 *  imports the upstream union at runtime. Lifecycle events carry the job's
 *  post-commit projection; `output` carries only the id and the ring's new
 *  total, so an observer reads from its own cursor. */
type JobRegistryEvent =
  | { type: 'registered' | 'progress' | 'stopping' | 'removed'; job: JobViewShape }
  | { type: 'settled'; job: JobViewShape; cause: 'producer' | 'kill' | 'teardown' }
  | { type: 'output'; id: string; total: number }

/** Cap of the expanded job's retained output tail (bytes ≈ chars, ASCII-ish). */
const JOB_OUTPUT_BUFFER_MAX = 8_000

/** How long the job detail's first `x` stays armed before the second press is
 *  needed again (the web kill button's same re-arm window). */
const JOB_KILL_ARM_MS = 3_000

/** How many settled jobs the Background list keeps as the session's history;
 *  older ones drop off the tail (registration order). */
const JOBS_HISTORY_MAX = 100

/** One unfinished direct subagent tracked for the panel below the status bar. */
/** Structural face of the shared picker waterfall every plugin command that
 *  asks the user to choose dispatches. Matched by shape, so plugin packages
 *  stay optional siblings the terminal never imports. */
interface PickerRequestShape {
  readonly pickerId: string
  readonly kind: 'scale' | 'list'
  readonly title: string
  readonly options: readonly { value: string; label: string; note?: string; description?: string }[]
  readonly currentIndex?: number
  readonly scaleEnds?: { readonly low: string; readonly high: string }
  readonly signal?: AbortSignal
}
type PickerAnswerShape = { readonly value: string } | { readonly cancelled: true }

interface ChildEntry {
  /** The child's display label: its delegation description once the descriptor arrives. */
  label: string
  /** The child accepts human continuation prompts (its descriptor mode is
   *  `continuable`); one-shot and unknown children stay read-only. */
  continuable: boolean
  /** When the child's first observed event landed. */
  startedAt: number
  /** The child's folded frames — the same pure fold as the main stream. */
  state: FrameState
  /** True once the child's agent left the registry (its run settled). */
  fading: boolean
  /** When the fading row leaves the panel. */
  fadeAt: number | undefined
}

/** Process-facing effects of one interactive run; the renderer owns stdin/stdout. */
interface TuiIo {
  stderr: { write(chunk: string): unknown }
  /** Request process exit with `code` after the tree disposes. */
  exit(code: number): void
}

/** The process streams the driver writes; tests substitute captures. */
export const internals: { stderr: TuiIo['stderr'] } = {
  stderr: process.stderr,
}

/** Report an unexpected driver failure and request a failing exit. */
function fail(io: TuiIo, error: unknown): void {
  io.stderr.write(`dsh: ${error instanceof Error ? error.message : String(error)}\n`)
  io.exit(1)
}

/**
 * Run one interactive session until the user requests exit. Exported for the
 * driver suites, which inject a capturing renderer; `apply` wires the ink view.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - validated resume config.
 * @param io - process-facing effects.
 * @param renderer - the presentation seam the driver drives.
 */
export async function run(ctx: Context, config: Config, io: TuiIo, renderer: TuiRenderer): Promise<void> {
  // Loader siblings mount concurrently. Await the complete application before
  // creating an Agent so its scoped tools and adapters are not half-composed.
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  const selection = defaultModel.currentSelection()
  // The session's project directory: the resolved --cwd target, else the
  // launch directory. A fresh session records it in the header, and the rc.3
  // working-directory service seeds the session's effective directory from
  // that header — so tools, the model's `Current working directory:` context,
  // and the status bar below all follow it without the process cwd changing.
  const projectDir = config.cwd ?? process.cwd()
  // `-c` resolves that directory's most recent stored session; an explicit
  // --resume id always wins (that session carries its own recorded directory,
  // which --cwd never overrides). A --continue with nothing to resume falls
  // back to a fresh session with a notice, rather than failing the launch.
  const resumeId = config.resume ?? (config.continueLatest === true
    ? await latestWorkspaceSessionId(ctx, projectDir)
    : undefined)
  const continueMissed = config.resume === undefined && config.continueLatest === true && resumeId === undefined
  // This bundle composes no preset roster, so the model-facing rows sit in the
  // host plane and the agent reads them from the global layer. Selection is
  // agent-owned since the 0.2.2 line: the configured route rides agentOptions
  // for a fresh session, and a resume re-records it — keeping the durable
  // effort when the config omits one — before the scoped switch notices are
  // installed (the dsh-headless wiring pattern).
  const setup: AgentSetup = (agentCtx, agent) => {
    if (resumeId !== undefined) {
      const previous = agent.model.current()
      const configured: ModelSelection = { ...selection }
      if (configured.reasoningEffort === undefined && previous !== undefined
        && previous.provider === configured.provider && previous.model === configured.model
        && previous.reasoningEffort !== undefined) {
        configured.reasoningEffort = previous.reasoningEffort
      }
      agent.model.select(configured)
    }
    installModelSelection(agentCtx)
  }
  const agentOptions = { ...selection }
  const handle = resumeId === undefined
    ? await agents.create({
      sessionId: SessionId(`session-${randomUUID()}`),
      meta: { cwd: projectDir },
      agentOptions,
      setup,
    })
    : await agents.resume({
      resumeSessionId: SessionId(resumeId),
      agentOptions,
      setup,
    })
  const agent = handle.agent

  // The Agent Teams runtime owns the authoritative team state through the
  // `agentTeam` session projection; the driver re-reads it whenever a team
  // event crosses the session bus rather than re-folding the events itself, so
  // the rendered roster and task board cannot drift from the runtime's state.
  const sessionProjections = ctx.sessionProjections

  // Rebuild the display from the durable log before the live stream attaches:
  // a resumed session's seeded events are not re-broadcast, so the fold runs
  // over them once here and live events fold through the same path below.
  // Child session id → friendly label, captured from every child's descriptor
  // event on the global bus, so relay/settlement notice text can rename the
  // raw session id it embeds to match the roster.
  const childLabels = new Map<string, string>()
  // Child session id → its descriptor's mode (`one-shot`/`continuable`),
  // captured at the same point as the label; it decides whether the child's
  // transcript view offers an input box (continuation prompts).
  const childModes = new Map<string, string>()
  // Durable workflow runs folded from the four `tool-workflow/*` session
  // events (the recorder writes them into this session for top-level runs),
  // rebuilt by the replay on resume and advanced live on the session bus.
  const workflowRuns = new Map<string, WorkflowRunState>()
  /** Every workflow member child id ever seen; add-only, so the roster and
   *  the panelTick reap never touch them — the panel's Enter must keep
   *  working for a member transcript. */
  const workflowChildIds = new Set<string>()
  /** Background jobs by id, in registration order. Live jobs and the
   *  session's settled history both live here: the Background list shows the
   *  settled rows under its `Earlier in this session` header, so rows are
   *  kept (capped at JOBS_HISTORY_MAX settled) rather than retired. */
  const jobsRows = new Map<string, JobDisplayState>()
  /** Job id → the tool call that registered it. The registry's projection
   *  omits `toolCall`, but the durable `job/registered` event carries it, and
   *  that pairing is what tells a job the model is still waiting on (a
   *  foreground call) from one it has handed off (background, or a foreground
   *  call promoted on timeout). See {@link jobIsDetached}. */
  const jobCalls = new Map<string, string>()
  /** The Background list is open below the input bar (opened from the
   *  footer's jobs segment; Esc closes it back there). */
  let jobsListOpen = false
  /** The job whose live output is expanded; its read cursor and buffer. */
  let jobsOpen: string | undefined
  let jobsOpenCursor = 0
  let jobsOpenBuffer = ''
  let jobsOpenLossy = false
  /** The armed kill gesture: the target row's id and the epoch ms of the
   *  first press. Armed while within JOB_KILL_ARM_MS and the target is
   *  unchanged; derived at projection time, so the panel tick re-render
   *  disarms it without a dedicated timer. */
  let jobsKillArmedId: string | undefined
  let jobsKillArmedAt: number | undefined
  // Child session id → the error detail of its last failed turn, so the child's
  // settlement notice can show the concrete cause instead of just "failed".
  // Cleared by any later non-error turn, so a child that recovered shows none.
  const childErrors = new Map<string, { message: string; code: string }>()
  // Follow-ups submitted while a step is in flight queue behind the running
  // turn, so their durable user/message echo is delayed; render one local echo
  // per such submission now (keyed by message id) and drop it the moment the
  // real event lands, so input is never silently swallowed while the agent is busy.
  const pendingUser: { id: string; text: string }[] = []
  // Continuation prompts sent to a child are only claimed by its inbox at the
  // next step/turn boundary, so their durable user/message echo is delayed the
  // same way; the echo is keyed by the prompt's requestId (persisted as the
  // landed message's source.rpcId) and dropped when that event lands.
  const childPending = new Map<string, { id: string; text: string }[]>()
  // The official Agent Teams tools register without presentation, so a local
  // table renders their calls; every other tool reads the presentation its own
  // registration carries (absent tools fall back to the generic card).
  const registeredTools = ctx.get('tools')
  const deps: FoldDeps = {
    tools: { get: name => teamToolPresentation(name) ?? registeredTools?.get(name) },
    childLabels,
    childErrors,
    // Read lazily: the team roster is seeded from the projection before the
    // replay and refreshed on every team event, so this closure sees it. The
    // owned main session is the Team Lead: once a team exists, its relays
    // reach teammates with the Lead's session id, which would otherwise
    // truncate to `session-`.
    teamMemberName: childId => childId === agent.session.id
      ? (teamBase === undefined ? undefined : 'lead')
      : teamBase?.members.find(member => member.id === childId)?.name,
  }
  let state = createFrameState()
  // The status bar shows the effective sandbox mode: the policy service folds
  // the session's override onto the deployment default (config or env).
  const policy = ctx.get('sandboxPolicy') as
    | { resolve(request: { session: unknown }): { mode: string; workspaceRoot: string } }
    | undefined
  const sandboxMode = policy?.resolve({ session: agent.session }).mode
  // The badge prefers the permission preset selection: the service derives it
  // from the logged knob overrides (a preset key, `auto`, or `custom`), while
  // the raw sandbox knob would badge the Auto preset as danger-full-access,
  // hiding the reviewer that guards its open sandbox. Structural read, the
  // same pattern as sandboxPolicy — no upstream import.
  const permissionPresets = ctx.get('permissionPresets') as
    | {
      current(session: unknown): string
      catalog(): { options: readonly { value: string; name: string }[] }
      set(session: unknown, name: string): void
    }
    | undefined
  // The session's effective working directory: the rc.3 working-directory
  // service seeds it from the header's project (--cwd or the launch dir) and
  // owns every committed change afterwards (a model directory switch, an SDK
  // set). The status bar reads it live instead of snapshotting the launch
  // directory. Structural read, the sandboxPolicy pattern — no upstream import.
  const workingDirectory = ctx.get('workingDirectory') as
    | { get(session: unknown): string }
    | undefined
  // The continuation seam for opened child transcripts: one human message
  // addressed to a continuable direct child. Structural read, the same
  // pattern as sandboxPolicy — no upstream import. The requestId is minted by
  // us and persisted as the landed message's source.rpcId, the key the local
  // echo reconciles against; success resolves once the child inbox admits the
  // message, its execution is independent of the call.
  const subagents = ctx.get('subagents') as
    | {
      prompt(request: {
        requestId: string
        parentSessionId: string
        childSessionId: string
        mode: 'continuable'
        delivery: 'queue' | 'steer'
        content: readonly { type: 'text'; text: string }[]
      }, signal: AbortSignal): Promise<{ messageId: string }>
    }
    | undefined
  // The background-jobs registry: a structured read like every other service
  // the driver touches, so no upstream runtime import crosses the boundary.
  // `readAt` is the observer's non-consuming read (the model's `read` cursor
  // must stay untouched); `list` is owner-fenced to this session.
  const jobs = ctx.get('jobs') as
    | {
      list(caller?: unknown): readonly JobViewShape[]
      readAt(id: string, from: number, caller?: unknown): { chunks: readonly { text: string }[]; next: number; lossy: boolean }
      kill(id: string, caller?: unknown, reason?: string): 'requested' | 'already-finished'
      events: {
        subscribe(filter: { owner: string }, listener: (event: JobRegistryEvent) => void): () => void
      }
    }
    | undefined
  const childPromptSignal = new AbortController().signal
  const skills = ctx.get('skills') as SkillCatalogService | undefined
  const skillCwd = (): string => workingDirectory?.get(agent.session) ?? agent.session.header.cwd ?? projectDir
  let skillCandidates: readonly CommandInfo[] = []
  let skillCatalogCwd: string | undefined
  let view: RenderView = {
    status: {
      model: selection.model,
      // The effective directory: the service's committed value (a resumed
      // session may carry changes past its header), else the project target.
      cwd: workingDirectory?.get(agent.session) ?? projectDir,
      ...sandboxMode === undefined ? {} : { mode: sandboxMode },
      ...selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort },
    },
    // A --continue that found nothing to resume says so instead of silently
    // opening a fresh session; the notice clears on the first submission.
    ...(continueMissed
      ? { overlay: { kind: 'notice' as const, text: 'no stored session for this directory; started a new one' } }
      : {}),
  }
  // The footer's context ratio needs the model's window, and the effort badge
  // shows the effective reasoning strength (the selection when set, otherwise
  // the adapter's default). Adapters that disclose neither leave the footer
  // without those segments. The lookup can hit the provider, so it runs in
  // the background: the first frame never waits on it, and the footer fills
  // in when the info resolves.
  let contextWindow: number | undefined
  let latestUsed: number | undefined
  /** The adapter's default effort for the model (when it discloses one); the
   *  badge falls back to it whenever no selection carries an effort. */
  let resolvedDefaultEffort: string | undefined
  /** The readable model name per `provider/model` route, filled from the
   *  adapter's catalog. Adapters fronting a gateway often use opaque ids
   *  (`mode-7f5c…`) and carry the legible name separately, so the footer must
   *  not print the id when a name exists. */
  const modelNames = new Map<string, string>()
  /** The route whose name the footer is currently showing. */
  let shownModelRoute: string | undefined
  /** Resolve (and cache) the readable name for one route, then adopt it on
   *  the status bar. A catalog failure leaves the id in place. */
  const adoptModelName = (provider: string, model: string): Promise<void> => {
    const route = `${provider}/${model}`
    const cached = modelNames.get(route)
    if (cached !== undefined) {
      if (view.status !== undefined && view.status.model !== cached) {
        view = { ...view, status: { ...view.status, model: cached } }
      }
      shownModelRoute = route
      return Promise.resolve()
    }
    shownModelRoute = route
    const llm = ctx.get('llm') as
      | { listModels(provider: string): Promise<readonly { id: string; name: string }[]> }
      | undefined
    if (llm === undefined || typeof llm.listModels !== 'function') return Promise.resolve()
    return llm.listModels(provider).then((models) => {
      for (const entry of models) {
        // A name equal to the id adds nothing; keep the id as-is then.
        if (entry.name !== undefined && entry.name !== '' && entry.name !== entry.id) {
          modelNames.set(`${provider}/${entry.id}`, entry.name)
        }
      }
      const name = modelNames.get(route)
      // A switch may have landed while the catalog was loading: only adopt
      // the name if this route is still the one on screen, and only render
      // when the text actually changes (a catalog whose names match their
      // ids costs no extra frame).
      if (name === undefined || shownModelRoute !== route || view.status === undefined) return
      if (view.status.model === name) return
      view = { ...view, status: { ...view.status, model: name } }
      scheduleRender(true)
    }).catch(() => undefined)
  }
  /** Point the footer at the agent's current route, naming it when known. */
  const refreshModelBadge = (): void => {
    const current = agent.model.current()
    if (current === undefined || view.status === undefined) return
    const route = `${current.provider}/${current.model}`
    const name = modelNames.get(route)
    const shown = name ?? current.model
    if (view.status.model !== shown) view = { ...view, status: { ...view.status, model: shown } }
    void adoptModelName(current.provider, current.model)
  }
  /** The open picker popup's state; undefined keeps it closed. */
  let pickerState: (PickerRequestShape & { selected: number }) | undefined
  /** Settles the open picker's waterfall request with the user's verdict. */
  let pickerSettle: ((answer: PickerAnswerShape) => void) | undefined
  void (async () => {
    const info = (await ctx.get('llm')
      ?.resolveModelInfo(selection.provider, selection.model)
      .catch(() => undefined)) as
      | { context?: { contextWindow: number }; reasoning?: { defaultEffort?: string } }
      | undefined
    const window = info?.context?.contextWindow
    resolvedDefaultEffort = info?.reasoning?.defaultEffort
    // The agent-owned selection wins: a resume re-records the durable effort,
    // and a mid-session switch must beat this one-shot lookup.
    const effort = agent.model.current()?.reasoningEffort ?? selection.reasoningEffort ?? info?.reasoning?.defaultEffort
    if (window === undefined && effort === undefined) {
      // Nothing to fill in: keep the single initial render below as the only
      // frame a no-info session ever paints, and resolve the name quietly.
      void adoptModelName(selection.provider, selection.model)
      return
    }
    contextWindow = window
    view = view.status === undefined
      ? view
      : {
        ...view,
        status: {
          ...view.status,
          ...window === undefined ? {} : { context: { used: latestUsed ?? 0, window } },
          ...effort === undefined ? {} : { effort },
        },
      }
    renderer.render(state, withPanel(view))
    // The catalog lookup for the footer's readable name runs after the first
    // paint and re-renders when it lands — awaiting it here would delay
    // startup behind a provider round trip.
    void adoptModelName(selection.provider, selection.model)
  })()
  // Streaming chunks arrive far faster than the terminal can redraw: fold them
  // into one render per window, while non-stream events (commands, approvals,
  // settled messages) render immediately.
  // The subagent panel's roster: unfinished direct children of the owned
  // session, each carrying its own fold. The panel slice is computed per
  // render rather than stored in the base view, so every render path picks up
  // roster changes without threading them through the overlay/status setters.
  const children = new Map<string, ChildEntry>()
  let panelSelected: number | undefined
  /** The selected team-member row in the team panel; undefined keeps focus elsewhere. */
  let teamSelected: number | undefined
  /** The selected workflow row (0 = main); undefined keeps focus elsewhere. */
  let workflowSelected: number | undefined
  /** The jobs cursor (1-based over the Background list's display order —
   *  live rows newest-first, then settled history): defined while the
   *  footer's rung holds the focus or the list is open. */
  let jobsSelected: number | undefined
  let openChild: string | undefined
  // The panels own the keys while a child transcript is open (↓ dropped into
  // navigation from the child view); without it a retained selection is only
  // the row highlight and the child keeps the keyboard.
  let panelNav = false

  /** The child's latest visible activity: the most recent tool card's title. */
  function childActivity(childState: FrameState): string | undefined {
    const last = childState.frames.at(-1)
    if (last === undefined || last.kind !== 'tool') return undefined
    // A panel row is one physical line: the shared fold turns a multiline
    // script's title into its `; ` one-liner, then the row's width clamp
    // takes over.
    const folded = foldInvocationLine(last.call.title)
    return folded === '' ? undefined : folded
  }

  /**
   * The subagent panel rows in roster insertion order, excluding team members —
   * a teammate is rendered (and navigated) in the team panel instead, so listing
   * it here too would duplicate it across both panels.
   */
  function rosterRows(): SubagentRow[] {
    const teamMemberIds = new Set(teamBase?.members.map(member => member.id) ?? [])
    return [...children.entries()]
      // Teammates render (and navigate) in the team panel and workflow members
      // in the workflow panel; listing either here too would duplicate rows.
      .filter(([childId]) => !teamMemberIds.has(childId) && !workflowChildIds.has(childId))
      .map(([childId, entry]) => {
        const activity = childActivity(entry.state)
        return {
          childId,
          label: entry.label,
          ...activity === undefined ? {} : { activity },
          startedAt: entry.startedAt,
          outputTokens: entry.state.turnTokens,
          fading: entry.fading,
        }
      })
  }

  /**
   * Fold one durable `tool-workflow/*` event into the run map — the same model
   * as the web client's workflow-run definition: members pair by seq, orphan
   * agent-ends (a failed start consumed the seq without emitting events) and
   * events for unknown runs are ignored, and a run without a run-end derives
   * 'interrupted' unless a live event proves it is still running. `live`
   * distinguishes the replay loop from the session bus.
   */
  const trackWorkflow = (event: SessionEvent, live: boolean): void => {
    switch (event.type) {
      case 'tool-workflow/run-start': {
        const run: WorkflowRunState = {
          id: event.data.runId,
          name: event.data.name,
          stopReason: undefined,
          liveSeen: live,
          members: new Map(),
        }
        workflowRuns.set(run.id, run)
        return
      }
      case 'tool-workflow/agent-start': {
        const run = workflowRuns.get(event.data.runId)
        if (run === undefined) return
        if (live) run.liveSeen = true
        const { seq, label, phase, childId } = event.data
        run.members.set(seq, { seq, label, phase, childId, outcome: undefined })
        workflowChildIds.add(childId)
        // Label backfill: a workflow child's descriptor carries no label, so
        // the agent-start label is the child's display identity — for the
        // fold's notices, a later foldChildEvent entry, and an entry that
        // already exists (either arrival order works).
        childLabels.set(childId, label)
        const entry = children.get(childId)
        if (entry !== undefined) entry.label = label
        return
      }
      case 'tool-workflow/agent-end': {
        const run = workflowRuns.get(event.data.runId)
        if (run === undefined) return
        if (live) run.liveSeen = true
        const member = run.members.get(event.data.seq)
        if (member === undefined) return
        member.outcome = event.data.outcome
        return
      }
      case 'tool-workflow/run-end': {
        const run = workflowRuns.get(event.data.runId)
        if (run === undefined) return
        run.stopReason = event.data.stopReason
        return
      }
      default:
        return
    }
  }

  /**
   * Refresh the team panel's projection-derived data. Members keep their session
   * id so withPanel can enrich each with its live child runtime (activity,
   * elapsed, tokens) at render time — those fields move on child events and the
   * panel tick, not on team events, so enriching per render keeps them fresh.
   * Cleared while no team exists, so the panel stays hidden until the first
   * teammate is spawned.
   */
  let teamBase: { members: { id: string; name: string; description: string; phase: string }[]; tasks: TeamTaskRow[] } | undefined
  function refreshTeam(): void {
    // The 0.2.2 registry's stateOf is untyped (the StateMap augmentations are
    // gone); the team state's face comes from the adapter's structural type.
    const team = sessionProjections?.stateOf(agent.session, 'agentTeam') as AgentTeamProjectionState | null | undefined
    const activeTasks = team == null ? [] : team.tasks.filter(task => task.status !== 'deleted')
    // The panel shows while the team holds any roster OR any task: a lead
    // plans tasks before spawning workers (team_task_create with an empty
    // roster), and the members-only guard used to blank the board exactly
    // then — hiding the very tasks the lead had just written.
    if (team == null || (team.members.length === 0 && activeTasks.length === 0)) {
      teamBase = undefined
      return
    }
    teamBase = {
      members: team.members.map(member => ({ id: member.id, name: member.name, description: member.description, phase: member.phase })),
      tasks: activeTasks
        .map(task => {
          const ownerName = task.ownerId === undefined
            ? undefined
            : team.members.find(member => member.id === task.ownerId)?.name
          return {
            subject: task.subject,
            status: task.status,
            ...ownerName === undefined ? {} : { ownerName },
            // A task stays blocked while any blocker is not yet completed.
            blocked: task.blockedBy.some(blockerId => team.tasks.find(candidate => candidate.id === blockerId)?.status !== 'completed'),
          }
        }),
    }
  }

  /** Enrich the projection members with their live child runtime for the panel. */
  function teamPanel(): TeamPanelInfo | undefined {
    if (teamBase === undefined) return undefined
    return {
      members: teamBase.members.map(member => {
        // Show live runtime (activity, elapsed, tokens) only while the member's
        // agent is still resident (working). Once it settles and is disposed,
        // the row drops back to its roster identity so a finished teammate does
        // not show a clock that keeps ticking.
        const entry = agents?.get(SessionId(member.id)) === undefined ? undefined : children.get(member.id)
        const activity = entry === undefined ? undefined : childActivity(entry.state)
        return {
          id: member.id,
          name: member.name,
          description: member.description,
          phase: member.phase,
          ...activity === undefined ? {} : { activity },
          ...entry === undefined ? {} : { startedAt: entry.startedAt, outputTokens: entry.state.turnTokens },
        }
      }),
      tasks: teamBase.tasks,
    }
  }

  /**
   * The standing goal strip's projection-derived data, plus the process-local
   * continuation switch the projection deliberately omits. `goalBase` is
   * cleared while no goal is current (never created, or cleared), so the strip
   * stays hidden until the first goal lands. `goalActivation` starts disarmed —
   * exactly the resume/fork default — and only the `goal/activation-changed`
   * bus flips it, so the driver never invents unattended continuation.
   */
  let goalBase: GoalPanelInfo | undefined
  let goalActivation: 'armed' | 'disarmed' = 'disarmed'
  function refreshGoal(): void {
    // Read the durable goal off the same projection the runtime owns (the
    // agentTeam pattern) rather than folding goal/change ourselves; the cell
    // carries a strict-replay failure we must not render past. The 0.2.2
    // registry's stateOf is untyped, so the cell's face is the adapter's
    // GoalProjectionState re-export.
    const cell = sessionProjections?.stateOf(agent.session, 'goal') as GoalProjectionState | null | undefined
    const current = cell == null || cell.failure !== null ? null : cell.current
    if (current === null) {
      goalBase = undefined
      return
    }
    const { goal, roundsStarted, createdAt } = current
    goalBase = {
      objective: goal.objective,
      phase: goal.phase as GoalPhase,
      roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      activation: goalActivation,
      ...goal.blockedReason === undefined ? {} : { blockedReason: goal.blockedReason },
      // The projection carries the create mutation's timestamp beside the
      // snapshot; the footer clocks the goal's run against it.
      ...createdAt === undefined ? {} : { createdAt },
    }
  }

  /**
   * Record the creating tool call a durable `job/registered` event names. The
   * registry's live projection drops `toolCall`, so this is the only place the
   * pairing between a job and the call that started it is visible; the
   * detach test above reads it back. Runs on the replay (a resumed session's
   * still-live jobs) and on the live bus alike.
   */
  function trackJobCall(event: SessionEvent): void {
    const data = event.data as { jobId?: unknown; toolCall?: { callId?: unknown } }
    const jobId = typeof data.jobId === 'string' ? data.jobId : undefined
    const callId = typeof data.toolCall?.callId === 'string' ? data.toolCall.callId : undefined
    if (jobId === undefined) return
    if (callId === undefined) jobCalls.delete(jobId)
    else jobCalls.set(jobId, callId)
  }

  /** Upsert one registry job view into the driver's own table. */
  function upsertJobRow(job: JobViewShape): void {
    jobsRows.set(job.id, {
      id: job.id,
      kind: job.kind,
      label: job.label,
      status: job.status,
      progress: job.progress,
      detail: job.detail,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    })
  }

  /** Merge the registry's owner-fenced list into the driver's table: live
   *  jobs survive as-is, settled jobs stay as the session's history (capped),
   *  and a live job the registry dropped without a settle (defensive; the
   *  `removed` event normally handles this) goes at once. */
  function refreshJobs(): void {
    if (jobs === undefined) return
    const listed = new Set<string>()
    for (const job of jobs.list(agent.session.id)) {
      listed.add(job.id)
      upsertJobRow(job)
    }
    let dropped = false
    for (const [id, row] of jobsRows) {
      const live = row.status === 'running' || row.status === 'stopping'
      if (!listed.has(id) && live && jobsOpen !== id) {
        jobsRows.delete(id)
        jobCalls.delete(id)
        dropped = true
      }
    }
    // The settled history caps at JOBS_HISTORY_MAX rows: the oldest settle
    // (first in registration order) drops off, never the open detail's row.
    const settled = [...jobsRows.entries()].filter(([, row]) => row.status !== 'running' && row.status !== 'stopping')
    for (let index = 0; index < settled.length - JOBS_HISTORY_MAX; index++) {
      const [id] = settled[index]!
      if (jobsOpen !== id) {
        jobsRows.delete(id)
        jobCalls.delete(id)
        dropped = true
      }
    }
    // The footer's segment tracks live jobs only: with none left and no list
    // open to show the history, the rung's focus goes too (the entry point
    // vanished — a stray cursor would trap Esc).
    if (liveJobsCount() === 0 && !jobsListOpen && jobsSelected !== undefined) {
      jobsSelected = undefined
      dropped = true
    }
    // The panel tick's idle guard can return before it repaints once the last
    // row goes, so a drop forces its own render.
    if (dropped) scheduleRender(true)
  }

  /** Append the opened job's new output bytes to its tail buffer. */
  function readOpenJob(): void {
    if (jobs === undefined || jobsOpen === undefined) return
    const read = jobs.readAt(jobsOpen, jobsOpenCursor, agent.session.id)
    if (read.lossy) jobsOpenLossy = true
    if (read.chunks.length > 0) {
      jobsOpenBuffer += read.chunks.map(chunk => chunk.text).join('')
      if (jobsOpenBuffer.length > JOB_OUTPUT_BUFFER_MAX) {
        jobsOpenBuffer = jobsOpenBuffer.slice(-JOB_OUTPUT_BUFFER_MAX)
        jobsOpenLossy = true
      }
    }
    jobsOpenCursor = read.next
  }

  /** Close the expanded output block and forget its cursor. */
  function closeJobOutput(): void {
    jobsOpen = undefined
    jobsOpenCursor = 0
    jobsOpenBuffer = ''
    jobsOpenLossy = false
    jobsKillArmedId = undefined
    jobsKillArmedAt = undefined
  }

  /** Whether one row is live (running or stopping). */
  function jobIsLive(row: JobDisplayState): boolean {
    return row.status === 'running' || row.status === 'stopping'
  }

  /**
   * Whether a live job is *detached*: the model has stopped waiting on it.
   *
   * Every shell call registers a job — a foreground one included, which the
   * bash tool starts and then waits on. Counting those in the footer would
   * flash `1 shell` for the duration of every `ls`. The registry's projection
   * omits the creating call, but the durable `job/registered` event carries
   * it, so `jobCalls` holds the pairing and the fold's pending set says
   * whether that call is still in flight: a call still pending is being
   * awaited (foreground, nothing to report); a call that already returned
   * left its job running behind it — `run_in_background`, or a foreground
   * call promoted on timeout. A job with no recorded call (registered before
   * the resumed log window) reads as detached.
   */
  function jobIsDetached(row: JobDisplayState): boolean {
    const callId = jobCalls.get(row.id)
    return callId === undefined || !state.pendingTools.has(callId)
  }

  /** The count of *detached* live jobs — what the footer's segment counts,
   *  what the ↓ ladder lands on, and what keeps the panel tick running. */
  function liveJobsCount(): number {
    let count = 0
    for (const row of jobsRows.values()) if (jobIsLive(row) && jobIsDetached(row)) count += 1
    return count
  }

  /** The Background list's display order: live rows first (newest
   *  registration leads), then the settled history (newest first). The
   *  jobsSelected cursor indexes this order. Live rows are the *detached*
   *  ones, the same set the footer counts: a call the model is still waiting
   *  on is not background work, and listing it here would contradict the
   *  segment that opened this list. */
  function jobsDisplayRows(): JobDisplayState[] {
    const rows = [...jobsRows.values()]
    const live = rows.filter(row => jobIsLive(row) && jobIsDetached(row)).reverse()
    const earlier = rows.filter(row => !jobIsLive(row)).reverse()
    return [...live, ...earlier]
  }

  /** Open (or switch to) one job's detail: reset the read cursor and seed
   *  the output tail from the ring. */
  function openJobRow(id: string): void {
    jobsOpen = id
    jobsOpenCursor = 0
    jobsOpenBuffer = ''
    jobsOpenLossy = false
    readOpenJob()
  }

  /** The registry's event bus: lifecycle events move the linger table, the
   *  `output` pulse advances the opened job's tail. */
  function onJobEvent(event: JobRegistryEvent): void {
    if (event.type === 'output') {
      // Only the opened job's bytes reach the panel; the tail read is cheap,
      // so repaint at once rather than waiting for the next panel tick.
      if (event.id === jobsOpen) {
        readOpenJob()
        scheduleRender(true)
      }
      return
    }
    if (event.type === 'removed') {
      jobsRows.delete(event.job.id)
      jobCalls.delete(event.job.id)
      if (jobsOpen === event.job.id) closeJobOutput()
      scheduleRender(true)
      return
    }
    upsertJobRow(event.job)
    scheduleRender(true)
  }

  /** The footer word for one job kind (the detail title's own vocabulary):
   *  bash/pwsh are shells, everything else keeps its producer name. */
  function jobKindWord(kind: string): string {
    if (kind === 'bash' || kind === 'pwsh') return 'shell'
    if (kind === 'subagent') return 'subagent'
    if (kind === 'workflow') return 'workflow'
    return 'job'
  }

  /** The footer's jobs summary: per-kind counts of LIVE jobs (settled rows
   *  live only in the Background list's history section), the segment turning
   *  blue while the rung holds the cursor. */
  function jobsFooter(): StatusJobsSummary | undefined {
    // The footer reports work the model handed off, not the call it is still
    // blocked on: a foreground shell already has its own live row in the
    // transcript, and counting it here would flash the segment on every `ls`.
    const live = [...jobsRows.values()].filter(row => jobIsLive(row) && jobIsDetached(row))
    if (live.length === 0) return undefined
    const counts = new Map<string, number>()
    for (const row of live) {
      const word = jobKindWord(row.kind)
      counts.set(word, (counts.get(word) ?? 0) + 1)
    }
    const segments = [...counts.entries()].map(([word, count]) => ({ word, count }))
    return { segments, ...(jobsSelected !== undefined ? { selected: true } : {}) }
  }

  /** The Background list slice, or undefined while it is closed. */
  function jobsList(): JobsListView | undefined {
    if (!jobsListOpen) return undefined
    const rows = jobsDisplayRows()
    const active = rows.filter(jobIsLive)
    const earlier = rows.filter(row => !jobIsLive(row))
    const selected = Math.min(jobsSelected ?? 1, Math.max(1, rows.length))
    const selectedRow = rows[selected - 1]
    // The header names the live kind when one kind runs, else counts jobs.
    const words = new Set(active.map(row => jobKindWord(row.kind)))
    const activeSummary = active.length === 0
      ? '0 active jobs'
      : words.size === 1
        ? `${active.length} active ${[...words][0]!}${active.length === 1 ? '' : 's'}`
        : `${active.length} active jobs`
    return {
      activeSummary,
      active: active.map(jobsListRow),
      earlier: earlier.map(jobsListRow),
      selected,
      killArmed: selectedRow !== undefined
        && jobsKillArmedAt !== undefined
        && Date.now() - jobsKillArmedAt < JOB_KILL_ARM_MS
        && jobsKillArmedId === selectedRow.id,
      selectedKillable: selectedRow !== undefined && jobIsLive(selectedRow),
    }
  }

  /** One row of the Background list's contract. */
  function jobsListRow(row: JobDisplayState): JobsListRow {
    return { id: row.id, label: row.label, status: row.status }
  }

  /** The kind-driven heading and label field name for one job's detail view.
   *  The shell wording matches the footer's summary segment (jobKindWord). */
  function jobDetailVocabulary(kind: string): { title: string; labelField: string } {
    if (kind === 'bash' || kind === 'pwsh') return { title: 'Shell details', labelField: 'Command' }
    if (kind === 'subagent') return { title: 'Subagent details', labelField: 'Task' }
    if (kind === 'workflow') return { title: 'Workflow details', labelField: 'Workflow' }
    return { title: 'Job details', labelField: 'Label' }
  }

  /** The opened job's full-screen detail slice, or undefined when none is open. */
  function jobDetail(): JobDetailView | undefined {
    if (jobsOpen === undefined) return undefined
    const row = jobsRows.get(jobsOpen)
    if (row === undefined) return undefined
    const { title, labelField } = jobDetailVocabulary(row.kind)
    const killArmed = jobsKillArmedAt !== undefined
      && Date.now() - jobsKillArmedAt < JOB_KILL_ARM_MS
      && jobsKillArmedId === row.id
    // Only a live job can be stopped; a settled row shows the outcome alone.
    const killable = row.status === 'running' || row.status === 'stopping'
    return {
      jobId: row.id,
      title,
      labelField,
      label: row.label,
      status: row.status,
      ...row.detail === undefined ? {} : { detail: row.detail },
      elapsedMs: (row.finishedAt ?? Date.now()) - row.startedAt,
      output: jobsOpenBuffer,
      lossy: jobsOpenLossy,
      killArmed,
      killable,
    }
  }

  /** Collision-free phase-group key preserving the absent-vs-empty identity
   *  (the web client's workflowPhaseKey). */
  function workflowPhaseKey(phase: string | undefined): string {
    return phase === undefined ? 'missing' : `value:${phase.length}:${phase}`
  }

  /**
   * Project the folded runs into the panel contract. The display order — runs
   * in insertion order, phases in first-appearance order, members in seq
   * order — is defined here alone: the renderer draws exactly this nesting and
   * the navigation handlers map indices onto the same flat order, so the two
   * can never drift.
   */
  function workflowPanel(): WorkflowPanelInfo | undefined {
    if (workflowRuns.size === 0) return undefined
    let memberCount = 0
    const runs: WorkflowRunRow[] = []
    for (const run of workflowRuns.values()) {
      const status: WorkflowRunStatus = run.stopReason !== undefined
        ? run.stopReason === 'completed' ? 'completed'
          : run.stopReason === 'cancelled' ? 'cancelled'
          : 'failed'
        : run.liveSeen ? 'running' : 'interrupted'
      const groups: { key: string; phase: string | undefined; members: WorkflowMemberRow[] }[] = []
      const groupIndex = new Map<string, number>()
      for (const member of run.members.values()) {
        const key = workflowPhaseKey(member.phase)
        let index = groupIndex.get(key)
        if (index === undefined) {
          index = groups.length
          groupIndex.set(key, index)
          groups.push({ key, phase: member.phase, members: [] })
        }
        // Live runtime (activity/elapsed/tokens) only while the member's agent
        // is resident — the teamPanel() rule, so settled rows show no clock.
        const entry = agents?.get(SessionId(member.childId)) === undefined ? undefined : children.get(member.childId)
        const activity = entry === undefined ? undefined : childActivity(entry.state)
        const memberStatus: WorkflowMemberStatus = member.outcome !== undefined
          ? member.outcome
          : status === 'interrupted' ? 'interrupted' : 'running'
        groups[index]!.members.push({
          seq: member.seq,
          // The engine truncates labels but a script may still pass an empty
          // one; fall back so the row is never blank.
          label: member.label === '' ? `agent #${member.seq}` : member.label,
          childId: member.childId,
          status: memberStatus,
          ...activity === undefined ? {} : { activity },
          ...entry === undefined ? {} : { startedAt: entry.startedAt, outputTokens: entry.state.turnTokens },
        })
        memberCount += 1
      }
      runs.push({
        id: run.id,
        name: run.name,
        status,
        phases: groups.map((group): WorkflowPhaseGroup => ({
          key: group.key,
          ...group.phase === undefined ? {} : { phase: group.phase },
          members: group.members,
        })),
      })
    }
    return { runs, memberCount }
  }

  // Read skill candidates from the cached catalog; registered commands are
  // still read synchronously on each render.
  const commandInfos = (): readonly CommandInfo[] => {
    const registry: CommandRuntime | undefined = ctx.get('commands')
    const descriptors: readonly CommandDescriptor[] = registry?.list?.(agent) ?? []
    const candidates = skillCatalogCwd === skillCwd() ? skillCandidates : []
    const skillNames = new Set(candidates.map(candidate => candidate.name))
    return [
      ...descriptors.filter(descriptor => !skillNames.has(descriptor.name)).map((descriptor): CommandInfo => ({
        name: descriptor.name,
        ...(descriptor.description === '' ? {} : { description: descriptor.description }),
        ...(descriptor.input?.hint === undefined ? {} : { hint: descriptor.input.hint }),
      })),
      ...candidates,
    ]
  }
  /** The base view plus the panel slice computed from the live roster. */
  function withPanel(base: RenderView): RenderView {
    const next: RenderView = { ...base }
    const infos = commandInfos()
    if (infos.length > 0) next.commands = infos
    if (goalBase !== undefined) next.goal = goalBase
    const rows = rosterRows()
    if (rows.length > 0) {
      next.subagents = rows
      if (panelSelected !== undefined) next.subagentSelected = Math.min(panelSelected, rows.length)
    }
    const team = teamPanel()
    if (team !== undefined) {
      next.team = team
      // Rows are [main, ...members]: the selection clamps to the member count.
      if (teamSelected !== undefined) next.teamSelected = Math.min(teamSelected, Math.max(0, team.members.length))
    }
    const workflow = workflowPanel()
    if (workflow !== undefined) {
      next.workflow = workflow
      // Members only (no main row): the 1-based selection clamps to the count.
      if (workflowSelected !== undefined) next.workflowSelected = Math.min(workflowSelected, workflow.memberCount)
    }
    // The jobs summary rides the status bar (the roster panel is gone): the
    // Background list and the open detail project here per render.
    const footer = jobsFooter()
    if (footer !== undefined && next.status !== undefined) {
      next.status = { ...next.status, jobs: footer }
    }
    const list = jobsList()
    if (list !== undefined) next.jobsList = list
    const openJobDetail = jobDetail()
    if (openJobDetail !== undefined) next.openJob = openJobDetail
    if (openChild !== undefined) {
      const opened = children.get(openChild)
      if (opened !== undefined) {
        const pending = childPending.get(openChild)
        // A teammate is identified by its roster name — unique within the
        // team and the same identity the panel row and send_message use —
        // instead of the model-worded spawn description; other children keep
        // their descriptor label.
        const member = teamBase?.members.find(candidate => candidate.id === openChild)
        next.openSubagent = {
          childId: openChild,
          label: member === undefined ? opened.label : member.name,
          state: opened.state,
          ...(opened.continuable ? { continuable: true } : {}),
          ...(pending === undefined || pending.length === 0 ? {} : { pending: [...pending] }),
        }
      }
    }
    if (pendingUser.length > 0) next.pendingUser = [...pendingUser]
    if (panelNav) next.panelNav = true
    return next
  }

  let streamRenderPending = false
  const scheduleRender = (immediate: boolean): void => {
    if (immediate) {
      renderer.render(state, withPanel(view))
      return
    }
    if (streamRenderPending) return
    streamRenderPending = true
    setTimeout(() => {
      streamRenderPending = false
      renderer.render(state, withPanel(view))
    }, STREAM_RENDER_INTERVAL_MS)
  }
  const commandAbort = new AbortController()
  const commandSignal = commandAbort.signal
  const skillLookup = (cwd: string) => ({ cwd, scope: agent, signal: commandSignal })
  let skillRefreshRevision = 0
  let skillRefreshRunning = false
  const refreshSkillCatalog = (): void => {
    if (skills === undefined || commandSignal.aborted) return
    skillRefreshRevision++
    if (skillRefreshRunning) return
    skillRefreshRunning = true
    void (async () => {
      try {
        let revision: number
        do {
          revision = skillRefreshRevision
          const cwd = skillCwd()
          const catalog = await skills.snapshot(skillLookup(cwd)).catch(() => undefined)
          if (commandSignal.aborted) return
          // If the catalog changed during the lookup, discard the stale result
          // and retry. Failed or incomplete lookups keep the last complete result.
          if (revision !== skillRefreshRevision || cwd !== skillCwd() || !catalog?.complete) continue
          skillCatalogCwd = cwd
          skillCandidates = catalog.skills.filter(skill => skill.invocation.userInvocable)
            .map(skill => ({ name: skill.name, description: skill.description, tag: 'skill' }))
          scheduleRender(true)
        } while (!commandSignal.aborted && revision !== skillRefreshRevision)
      } finally {
        skillRefreshRunning = false
      }
    })()
  }
  const adopt = (next: FrameState, immediate: boolean): void => {
    state = next
    scheduleRender(immediate)
  }
  // The picker popup, driven by whichever plugin command asked: a bare
  // /effort or /model dispatches `picker/request`, this answerer opens one
  // popup shaped by the request's `kind` (a walkable scale or a scrollable
  // list), and settles the request when the user confirms (the chosen value)
  // or cancels (Esc/abort). The plugin owns the command and applies its
  // durable effect; the terminal owns only this UI. The listener is
  // structural — plugin packages stay optional siblings.
  const pickerSlice = (): PickerPopupView | undefined => (
    pickerState === undefined
      ? undefined
      : {
        pickerId: pickerState.pickerId,
        kind: pickerState.kind,
        title: pickerState.title,
        options: pickerState.options,
        selected: pickerState.selected,
        ...(pickerState.currentIndex === undefined ? {} : { currentIndex: pickerState.currentIndex }),
        ...(pickerState.scaleEnds === undefined ? {} : { scaleEnds: pickerState.scaleEnds }),
      }
  )
  const publishPicker = (): void => {
    const { picker: _dropped, ...rest } = view
    const slice = pickerSlice()
    view = slice === undefined ? rest : { ...rest, picker: slice }
    scheduleRender(true)
  }
  ;(ctx as unknown as {
    on(name: string, listener: (
      request: PickerRequestShape,
      next: () => Promise<PickerAnswerShape | undefined>,
    ) => Promise<PickerAnswerShape | undefined>): void
  }).on('picker/request', (request, next) => {
    // The popup belongs to the agent this terminal drives; anything else (or
    // an exiting session) delegates down the waterfall.
    if (exiting) return next()
    // A superseded picker settles as cancelled BEFORE installing this one, so
    // the old close cannot clobber the new state.
    pickerSettle?.({ cancelled: true })
    pickerState = {
      ...request,
      selected: request.currentIndex === undefined
        ? 0
        : Math.max(0, Math.min(request.currentIndex, request.options.length - 1)),
    }
    publishPicker()
    return new Promise<PickerAnswerShape>((resolve) => {
      const settle = (answer: PickerAnswerShape): void => {
        // A newer picker replaced the slot, or confirm/cancel already settled.
        if (pickerSettle !== settle) return
        pickerSettle = undefined
        pickerState = undefined
        publishPicker()
        resolve(answer)
      }
      pickerSettle = settle
      // An aborted dispatch (a graceful exit mid-popup, or the command's
      // cancellation) closes the popup and answers cancelled — the plugin's
      // command/run never strands without its command/done.
      const signal = request.signal
      if (signal?.aborted === true) { settle({ cancelled: true }); return }
      signal?.addEventListener('abort', () => settle({ cancelled: true }), { once: true })
    })
  })
  const setOverlay = (overlay: Overlay | undefined): void => {
    const slice = pickerSlice()
    view = overlay === undefined
      ? {
        ...(view.status === undefined ? {} : { status: view.status }),
        ...(slice === undefined ? {} : { picker: slice }),
      }
      : { ...view, overlay }
    scheduleRender(true)
  }
  // ⇧Tab cycles the session's permission preset through the catalog order —
  // the Claude Code gesture — switching instantly; the knob events land
  // through the session bus and refresh the badge on their own.
  const cyclePermission = (): void => {
    if (permissionPresets === undefined) return
    const options = permissionPresets.catalog().options
    if (options.length === 0) return
    const current = permissionPresets.current(agent.session)
    // A derived `custom` value matches no option: the cycle starts over from
    // the first catalog entry.
    const index = options.findIndex(option => option.value === current)
    const next = options[(index + 1) % options.length]
    if (next === undefined) return
    try {
      permissionPresets.set(agent.session, next.value)
    } catch (error) {
      setOverlay({ kind: 'notice', text: `permission switch failed: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  // Fold one direct child's event into its own frame state for the panel and
  // the child transcript view.
  const foldChildEvent = (childId: string, event: SessionEvent): void => {
    let entry = children.get(childId)
    if (entry === undefined) {
      entry = {
        // The friendly label is captured from the child's seeded descriptor in
        // the session/event handler before this fold runs; fall back to a
        // shortened id when no descriptor label is available.
        label: childLabels.get(childId) ?? `subagent ${childId.slice(0, 8)}`,
        // Captured from the same descriptor; a missing or unknown mode keeps
        // the child read-only rather than offering a prompt it cannot take.
        continuable: childModes.get(childId) === 'continuable',
        startedAt: event.time,
        state: createFrameState(),
        fading: false,
        fadeAt: undefined,
      }
      children.set(childId, entry)
    }
    entry.state = foldEvent(entry.state, event, deps).state
    // Streaming rides the assistant-stream bus, not durable child events, so
    // every child session event here is low-frequency and renders immediately.
    scheduleRender(true)
  }
  // Capture one direct child's terminal turn outcome: an error turn stores its
  // structured failure so the child's settlement notice can surface the cause;
  // any other turn end clears a stale entry so a recovered child shows none.
  const trackChildError = (childId: string, event: SessionEvent): void => {
    if (event.type !== 'turn/end') return
    const reason = event.data.reason
    if (reason.kind === 'error') {
      childErrors.set(childId, { message: readableFailureMessage(reason.error.message), code: reason.error.code })
    } else {
      childErrors.delete(childId)
    }
  }
  // The footer's context ratio follows the latest step's token report.
  const trackUsage = (event: SessionEvent): void => {
    if (event.type !== 'assistant/message' || event.data.usage === undefined) return
    const used = event.data.usage.inputTokens + (event.data.usage.cacheReadTokens ?? 0)
    latestUsed = used
    if (contextWindow === undefined) return
    view = view.status === undefined
      ? view
      : { ...view, status: { ...view.status, context: { used, window: contextWindow } } }
  }
  // The footer's badge shows the session's permission preset selection: the
  // permission service folds the three knob events (permission/preset,
  // sandbox/mode, approval/policy) into one derived name — a preset key,
  // `auto`, or `custom` — so each of them re-reads it. Without a permission
  // service composed the badge falls back to the raw sandbox/mode payload,
  // the pre-preset behavior.
  const PERMISSION_KNOB_EVENTS: ReadonlySet<string> = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])
  /** The plan projection's movers: the logged mode switch and the /plan
   *  command lifecycle (a selection pends until its step is accepted). */
  const PLAN_BADGE_EVENTS: ReadonlySet<string> = new Set(['plan/mode', 'command/run', 'command/done'])
  const refreshPermissionBadge = (event?: SessionEvent): void => {
    if (view.status === undefined) return
    const current = permissionPresets?.current(agent.session)
    if (current !== undefined) {
      view = { ...view, status: { ...view.status, mode: current } }
      return
    }
    if (event !== undefined && (event.type as string) === 'sandbox/mode') {
      const mode = (event.data as { mode?: unknown }).mode
      if (typeof mode === 'string') view = { ...view, status: { ...view.status, mode } }
    }
  }
  // The plan badge follows the `plan` projection's `{ active, pending }`
  // view: pending marks a logged /plan selection targeting the opposite
  // state until the accepting step lands, and the badge shows that target
  // immediately, so /plan lights the row without waiting a step. Plan mode
  // rides the session log, so the initial seed restores it on resume/fork.
  // Structural read, the permissionPresets pattern — no upstream import.
  const refreshPlanBadge = (): void => {
    if (view.status === undefined) return
    const plan = sessionProjections?.stateOf(agent.session, 'plan') as
      | { active: boolean; pending: boolean }
      | null
      | undefined
    if (plan === null || plan === undefined) return
    const planMode = plan.pending ? !plan.active : plan.active
    if ((view.status.planMode ?? false) !== planMode) {
      view = { ...view, status: { ...view.status, planMode } }
    }
  }
  // The title label follows the `title` projection (the folded last-wins
  // `session/title` text, the shape every host's session list consumes). It
  // rides the log, so a resume restores the pin the same way the plan badge
  // and the goal strip do. Structural read, the same pattern — no upstream
  // import.
  const refreshTitleLabel = (): void => {
    if (view.status === undefined) return
    const title = sessionProjections?.stateOf(agent.session, 'title') as string | null | undefined
    const shown = typeof title === 'string' && title !== '' ? title : undefined
    if (view.status.title === shown) return
    if (shown === undefined) {
      const { title: _dropped, ...rest } = view.status
      view = { ...view, status: rest }
      return
    }
    view = { ...view, status: { ...view.status, title: shown } }
  }
  // The effort badge follows the agent-owned selection: `/effort` appends a
  // `model/selection` event whose payload IS the recorded selection, so the
  // live badge reads it off the event (the projection's fold order against
  // this listener is not guaranteed). Without an event it re-reads the
  // agent's current selection — the startup seed and the resume path — and
  // falls back to the adapter's disclosed default.
  const refreshEffortBadge = (event?: SessionEvent): void => {
    if (view.status === undefined) return
    const effort = event === undefined
      ? agent.model.current()?.reasoningEffort
      : (event.data as { reasoningEffort?: unknown }).reasoningEffort
    const shown = typeof effort === 'string' ? effort : resolvedDefaultEffort
    if (view.status.effort === shown) return
    if (shown === undefined) {
      const { effort: _dropped, ...rest } = view.status
      view = { ...view, status: rest }
      return
    }
    view = { ...view, status: { ...view.status, effort: shown } }
  }
  // A preset switch appends its identity event and each changed knob event in
  // one synchronous burst; re-reading the badge per event would paint an
  // in-between derivation — leaving `auto`, the knobs (full sandbox + ask)
  // match no configured preset for one frame, flashing `custom`. Coalesce the
  // burst into one read after set() returns; intermediate event renders keep
  // the previous badge, which is exactly the pre-switch value.
  let permissionBadgeQueued = false
  let lastPermissionKnobEvent: SessionEvent | undefined
  const queuePermissionBadge = (event: SessionEvent): void => {
    lastPermissionKnobEvent = event
    if (permissionBadgeQueued) return
    permissionBadgeQueued = true
    queueMicrotask(() => {
      permissionBadgeQueued = false
      refreshPermissionBadge(lastPermissionKnobEvent)
      scheduleRender(true)
    })
  }
  // The status bar's directory follows the service's committed value: a model
  // directory switch lands as a `working-directory/change` event, re-read here.
  const refreshWorkingDirectory = (): void => {
    if (view.status === undefined) return
    const current = workingDirectory?.get(agent.session)
    if (current !== undefined && current !== view.status.cwd) {
      view = { ...view, status: { ...view.status, cwd: current } }
    }
  }
  // Seed the team roster from the durable log before the replay: the fold
  // consults it to drop routine teammate settlement notices while replaying.
  refreshTeam()
  // Fold the replay without per-event renders: the intermediate states are
  // not interactable, painting each one wastes time on large logs, and an
  // early paint of the still-empty stream would flash the fresh-session
  // welcome splash over a resumed session. The single initial render below
  // publishes the fully replayed state at once.
  for (const event of agent.session.snapshotEvents()) {
    trackUsage(event)
    trackWorkflow(event, false)
    if ((event.type as string) === 'job/registered') trackJobCall(event)
    state = foldEvent(state, event, deps).state
  }
  // A replayed turn may lack an end event. Do not keep its last operation
  // looking live when the transcript first opens.
  if (state.episodeHandoff !== undefined) state = { ...state, episodeHandoff: undefined }

  // Seed the permission badge from the folded projection before the first
  // render: a resumed session's last /permission switch lives in the log.
  refreshPermissionBadge()
  // Seed the plan badge from the log projection the same way.
  refreshPlanBadge()
  // A resumed session's title was pinned (or generated) before this run;
  // the fold above replayed the event, so the label is ready for the first
  // frame.
  refreshTitleLabel()
  // Seed the effort badge from the agent-owned selection (a resume re-recorded
  // the durable effort; a fresh session falls back to the startup value).
  refreshEffortBadge()
  // Seed the goal strip from the durable log too: a resumed session with a
  // current goal shows its objective and round progress immediately, starting
  // disarmed until an activation event says otherwise.
  refreshGoal()
  // Seed the jobs panel from the registry, then follow its event bus. The
  // subscription is owner-fenced to this session; `subscribe` is itself
  // effect-scoped upstream, so wrapping it in ctx.effect disposes the listener
  // with the driver's fiber. A resumed session's still-running jobs show up on
  // the first list().
  refreshJobs()
  ctx.effect(() => {
    const dispose = jobs?.events.subscribe({ owner: agent.session.id }, onJobEvent)
    return () => { dispose?.() }
  }, 'tui:jobs-subscribe')
  ctx.on('session/event', (session, event: SessionEvent) => {
    if (session.header.id !== agent.session.id) {
      // Descriptors are seeded at session creation, not live-appended, so they
      // never fire on this bus; read the child's friendly label and its
      // continuation mode from its own event log the first time any of its
      // events reaches us.
      if (!childLabels.has(session.header.id)) {
        const descriptor = session.snapshotEvents().find((e) => (e as { type: string }).type === 'subagent/descriptor')
        const label = descriptor === undefined ? undefined : (descriptor.data as { label?: unknown }).label
        if (typeof label === 'string' && label !== '') childLabels.set(session.header.id, label)
        const mode = descriptor === undefined ? undefined : (descriptor.data as { mode?: unknown }).mode
        if (typeof mode === 'string') childModes.set(session.header.id, mode)
      }
      // Direct children feed the panel below the status bar; deeper
      // descendants stay in their own sessions. Error capture here runs for
      // every direct-child turn end, so the later settlement notice can show
      // the concrete cause.
      if (session.header.parentSession === agent.session.id) {
        // A continuation prompt's optimistic echo lands as the child's durable
        // user/message carrying our minted requestId as its source.rpcId; drop
        // the local copy so the message does not render twice.
        if (event.type === 'user/message') {
          const rpcId = (event.data.source as { rpcId?: unknown }).rpcId
          const pending = typeof rpcId === 'string' ? childPending.get(session.header.id) : undefined
          const echoed = pending?.findIndex(echo => echo.id === rpcId) ?? -1
          if (pending !== undefined && echoed !== -1) {
            pending.splice(echoed, 1)
            if (pending.length === 0) childPending.delete(session.header.id)
          }
        }
        trackChildError(session.header.id, event)
        foldChildEvent(session.header.id, event)
      }
      return
    }
    trackUsage(event)
    // The job↔call pairing only exists on this durable event; adopt() below
    // re-renders with it in place, so the footer's detach test sees it.
    if ((event.type as string) === 'job/registered') trackJobCall(event)
    if (PERMISSION_KNOB_EVENTS.has(event.type as string)) queuePermissionBadge(event)
    if (PLAN_BADGE_EVENTS.has(event.type as string)) refreshPlanBadge()
    if ((event.type as string) === 'model/selection') {
      refreshEffortBadge(event)
      refreshModelBadge()
    }
    // A team event moves the authoritative agentTeam projection, so re-read it
    // before the render below to keep the team panel current.
    if ((event.type as string).startsWith('team/')) refreshTeam()
    // A committed working-directory change moves the session's effective
    // directory, so the status bar re-reads it before the render below.
    if ((event.type as string) === 'working-directory/change') {
      refreshWorkingDirectory()
      if (skillCatalogCwd !== skillCwd()) {
        skillCatalogCwd = undefined
        skillCandidates = []
      }
      refreshSkillCatalog()
    }
    // A title lands from `/rename` (a pinned user title) or from the provider
    // after the first prompt; the rule picks it up before this render.
    if ((event.type as string) === 'session/title') refreshTitleLabel()
    // A goal event moves the goal projection's durable half (phase, objective,
    // the round budget), so re-read it before the render below. The round
    // counter itself advances on the goal-sourced user/message below, not here.
    if ((event.type as string).startsWith('goal/')) refreshGoal()
    // The four durable workflow-record events fold into the run map; the
    // adopt below renders the updated panel.
    if ((event.type as string).startsWith('tool-workflow/')) trackWorkflow(event, true)
    // A message committed while a step was in flight rendered a local steering
    // echo; now that its durable user/message frame folds in below, drop the
    // local copy so the message does not appear twice.
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const echoed = pendingUser.findIndex(pending => pending.id === (event.data.id as string))
      if (echoed !== -1) pendingUser.splice(echoed, 1)
    }
    // The goal projection advances its round counter on the admitted
    // goal-round user/message (source.kind 'goal'), not on goal/change — so
    // this is the trigger that keeps `round N/M` moving. The message itself
    // stays out of the transcript (frames.ts ignores non-user sources). The
    // `goal` MessageSourceMap merge lives in the package root (which drags
    // dsh-agent/dsh-llm into the bundle), so match the kind as a bare string —
    // the same reason the goal/ prefix match above is untyped.
    if (event.type === 'user/message' && (event.data.source.kind as string) === 'goal') refreshGoal()
    // Streaming no longer rides durable session events (the harness publishes it
    // on the agent-scoped assistant-stream bus instead), so every remaining
    // session event is low-frequency and renders immediately.
    adopt(foldEvent(state, event, deps).state, true)
  })
  // The goal's process-local continuation switch never becomes a session event;
  // the only signal is this cordis bus event. Track it for the owned session so
  // the strip's armed/disarmed badge follows the runtime's actual state.
  ctx.on('goal/activation-changed', (payload: { sessionId: string; goal?: { activation: 'armed' | 'disarmed' } }) => {
    if (payload.sessionId !== agent.session.id) return
    goalActivation = payload.goal?.activation ?? 'disarmed'
    refreshGoal()
    scheduleRender(true)
  })
  // Live assistant streaming arrives on the agent-scoped `agent/assistant-stream`
  // event as transient start/chunk/end frames. Chunk frames carry only the
  // attemptId, so the opening frame's turn/step are remembered per attempt and a
  // synthetic, never-colliding seq stands in for the durable session seq live
  // frames lack. The main agent folds into the primary stream; a direct child
  // folds into its panel entry when one already exists.
  const liveAttempts = new Map<string, { turn: number; step: number; seq: number }>()
  let liveSeq = 0
  ctx.on('agent/assistant-stream', ({ agent: subject, frame }: { agent: typeof agent; frame: AssistantStreamFrame }) => {
    if (frame.type === 'start') {
      liveSeq -= 1
      liveAttempts.set(frame.attemptId, { turn: frame.turn, step: frame.step, seq: liveSeq })
      return
    }
    if (frame.type === 'end') {
      liveAttempts.delete(frame.attemptId)
      return
    }
    const attempt = liveAttempts.get(frame.attemptId)
    if (attempt === undefined) return
    if (subject === agent) {
      adopt(foldAssistantStreamChunk(state, attempt.turn, attempt.step, frame.chunk, frame.time, attempt.seq).state, false)
      return
    }
    if (subject.session.header.parentSession !== agent.session.id) return
    const entry = children.get(subject.session.header.id)
    if (entry === undefined) return
    entry.state = foldAssistantStreamChunk(entry.state, attempt.turn, attempt.step, frame.chunk, frame.time, attempt.seq).state
    scheduleRender(false)
  })
  // The panel ticks once a second: elapsed rows refresh, a child whose agent
  // left the registry (its run settled) fades out after its delay, and the
  // thinking indicator's elapsed seconds advance.
  const panelTick = setInterval(() => {
    // React's development reconciler logs every committed component render as
    // a user-timing `performance.measure` entry, and Node's timeline never
    // evicts them: with teammates pinned the panel re-renders the whole tree
    // every second forever, which piled ~170 entries (~150KB) per render until
    // the heap died overnight (observed: 4GB, OOM crash). Clearing each tick
    // bounds the timeline to one tick's worth. Production React builds do not
    // instrument renders, so there this is a cheap no-op.
    performance.clearMarks()
    performance.clearMeasures()
    // Jobs tick for the open detail's live elapsed even with no child or
    // turn in flight; refreshJobs also merges the registry's current list.
    refreshJobs()
    if (children.size === 0 && state.turnStartedAt === undefined && liveJobsCount() === 0) return
    const now = Date.now()
    const teamMemberIds = new Set(teamBase?.members.map(member => member.id) ?? [])
    for (const [childId, entry] of children) {
      // Team members and workflow members keep their transcript for their
      // panel's Enter-to-open, so they are never reaped; other children fade
      // once their agent settles.
      if (teamMemberIds.has(childId) || workflowChildIds.has(childId)) continue
      if (!entry.fading && entry.state.frames.length > 0 && agents.get(SessionId(childId)) === undefined) {
        entry.fading = true
        entry.fadeAt = now + SUBAGENT_FADE_MS
      }
      if (entry.fading && entry.fadeAt !== undefined && now >= entry.fadeAt && openChild !== childId) {
        children.delete(childId)
      }
    }
    scheduleRender(true)
  }, SUBAGENT_PANEL_TICK_MS)

  // Approval questions from the agent's tools answer through y/n keys; a
  // request for another agent passes through the waterfall unanswered.
  let pendingApproval: ((outcome: ApprovalOutcome) => void) | undefined
  ctx.on('approval/request', (req, next) => {
    if (req.agent.session.id !== agent.session.id) return next()
    // The panel's detail line: the request references the exact tool call
    // instead of duplicating its arguments; the pending frame for that call
    // carries the invocation summary (a terminal card's title is the
    // command), folded to one line like every other invocation surface.
    const pending = req.callId === undefined ? undefined : state.frames.find(
      (frame): frame is Extract<Frame, { kind: 'tool' }> =>
        frame.kind === 'tool' && frame.callId === req.callId && frame.result === undefined,
    )
    const detail = pending === undefined ? '' : foldInvocationLine(pending.call.title)
    // Localized presentation (upstream #4793): displayReason carries per-locale
    // display copy while the audit reason stays whatever the asker logged. The
    // terminal's own copy is Chinese, so resolve zh first, then the English
    // fallback the type guarantees, then the plain audit reason.
    const reason = req.displayReason?.zh ?? req.displayReason?.en ?? req.reason
    setOverlay({
      kind: 'approval',
      toolName: req.toolName,
      ...reason === undefined ? {} : { reason },
      ...detail === '' ? {} : { detail },
      ...req.callId === undefined ? {} : { callId: req.callId },
    })
    return new Promise<ApprovalOutcome>((resolve) => {
      pendingApproval = resolve
      req.signal?.addEventListener('abort', () => { resolve('cancelled') })
    }).finally(() => {
      pendingApproval = undefined
      setOverlay(undefined)
    })
  })

  // ask_user_question (and plan-mode's exit_plan_mode review) reach the human
  // through the scoped `user-questions/request` waterfall: return an answer to
  // claim the request, or call next() to delegate. This listener sits on the
  // unscoped loader context, so it receives the main agent's requests; a
  // request that names a different live agent passes through. Without this
  // answerer the tool blocks forever (NO_PROVIDER) — and plan review fails.
  let pendingQuestion: ((answer: QuestionAnswer) => void) | undefined
  ctx.on('user-questions/request', (request, next) => {
    if (request.agent !== undefined && request.agent.session.id !== agent.session.id) return next()
    // Strip the upstream item to the terminal's structural mirror: the fields
    // the QuestionPanel renders. `intent` is kept (kind + approve) so the view
    // can narrow a plan-review request to its dedicated plan-review overlay;
    // every other intent kind renders through the generic option flow.
    const questions: QuestionItem[] = request.questions.map(question => ({
      id: question.id,
      question: question.question,
      ...question.detail === undefined ? {} : { detail: question.detail },
      ...question.header === undefined ? {} : { header: question.header },
      ...question.options === undefined
        ? {}
        : { options: question.options.map(option => ({
          label: option.label,
          ...option.description === undefined ? {} : { description: option.description },
        })) },
      ...question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect },
      ...question.intent === undefined
        ? {}
        : {
          intent: {
            kind: question.intent.kind,
            approve: question.intent.approve,
            // The logged plan call: the transcript renders the durable plan
            // document from that frame's arguments when it is on screen. The
            // 0.2.2 approval intent kind carries no callId, so probe for the
            // member that owns one.
            ...('callId' in question.intent && question.intent.callId !== undefined ? { callId: question.intent.callId } : {}),
          },
        },
    }))
    setOverlay({
      kind: 'question',
      questions,
      ...request.wait?.callId === undefined ? {} : { callId: request.wait.callId },
    })
    return new Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>((resolve) => {
      // The view's answer is readonly (the view-types contract); the waterfall
      // wants the upstream's mutable batch, so convert here at the boundary.
      pendingQuestion = (answer) => resolve({
        answers: answer.answers.map(item => ({
          id: item.id,
          selected: [...item.selected],
          ...item.custom === undefined ? {} : { custom: item.custom },
        })),
      })
      // A cancelled turn aborts the request: answer every question empty so
      // the waterfall resolves (never hangs) and the model sees "no answer".
      request.signal?.addEventListener('abort', () => {
        resolve({ answers: questions.map(question => ({ id: question.id, selected: [] })) })
      })
    }).finally(() => {
      pendingQuestion = undefined
      setOverlay(undefined)
    })
  })

  const stopSkillChanges = skills === undefined ? undefined : ctx.on('skills/change', refreshSkillCatalog)
  ctx.effect(() => () => { commandAbort.abort() }, 'tui:slash-cancel')
  /** Local seq source for transcript-injected notices: negative, so it never
   *  collides with a session seq (the live-stream frames' precedent). */
  let localNoticeSeq = 0
  /** Append one session-local notice frame to the transcript: UI feedback,
   *  never log material, so a resume does not replay it. New arrivals push it
   *  up the stream like any other frame. */
  const injectLocalNotice = (summary: string, tone?: 'warn'): void => {
    localNoticeSeq -= 1
    state = {
      ...state,
      frames: [...state.frames, {
        kind: 'notice' as const,
        seq: localNoticeSeq,
        summary,
        ...(tone === undefined ? {} : { tone }),
      }],
    }
    scheduleRender(true)
  }
  /** Submit one plain user message. A mid-turn submission is steered and its
   *  durable echo is delayed, so a local echo paints now; the session/event
   *  handler drops it once the real user/message frame lands. */
  const submitUserLine = (text: string): void => {
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
    if (state.turnStartedAt !== undefined) {
      pendingUser.push({ id: message.id as string, text })
      scheduleRender(true)
    }
    agent.steer(message)
  }
  /** Check the current catalog on submit rather than resolving name collisions from the menu cache. */
  const submitSlashLine = async (text: string): Promise<void> => {
    const skillName = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/.exec(text)?.[1]
    try {
      if (skills !== undefined && skillName !== undefined) {
        const cwd = skillCwd()
        const catalog = await skills.snapshot(skillLookup(cwd))
        if (commandSignal.aborted) return
        if (cwd !== skillCwd() || !catalog.complete) {
          injectLocalNotice(`Skill catalog not ready. Try again: ${text}`, 'warn')
          return
        }
        if (catalog.skills.some(skill => skill.name === skillName && skill.invocation.userInvocable)) {
          submitUserLine(text)
          return
        }
      }
      const commands: CommandRuntime | undefined = ctx.get('commands')
      const execution = await commands?.execute(agent, text, [], commandSignal)
      if (!commandSignal.aborted && execution === undefined) injectLocalNotice(`Unknown command: ${text}`, 'warn')
    } catch {
      if (!commandSignal.aborted) injectLocalNotice(`Could not submit: ${text}`, 'warn')
    }
  }
  // The exit is one-shot: rapid key chords (or keys landing while the tree
  // tears down after exit) must not start a second flush against a session
  // the teardown has already detached, and must not enqueue work on an agent
  // that is disposing.
  let exiting = false
  // The panel ladder top to bottom, as the view renders it: the status bar's
  // jobs rung sits above the panels (team > workflow > subagent), and each
  // rung is present only while it has rows to cursor. A hidden settled board
  // is not in the ladder.
  function rungAvailable(rung: PanelOpenTarget): boolean {
    switch (rung) {
      case 'jobs': return liveJobsCount() > 0
      case 'team': return teamBase !== undefined && teamBase.members.length > 0
      case 'workflow': {
        const workflow = workflowPanel()
        return workflow !== undefined && workflow.memberCount > 0
      }
      case 'subagent': return rosterRows().length > 0
    }
  }
  function panelLadder(): PanelOpenTarget[] {
    return (['jobs', 'team', 'workflow', 'subagent'] as const).filter(rungAvailable)
  }
  /** The rung `step` places away from `from` in the ladder, or undefined at
   *  an end (or when `from` is not in the ladder). */
  function adjacentRung(from: PanelOpenTarget, step: -1 | 1, ladder: readonly PanelOpenTarget[]): PanelOpenTarget | undefined {
    const index = ladder.indexOf(from)
    if (index === -1) return undefined
    const next = index + step
    return next >= 0 && next < ladder.length ? ladder[next] : undefined
  }
  /** Select one rung's first row, dropping every other cursor; returns false
   *  when the rung is unavailable. Keeps panelNav engaged so the arrows keep
   *  walking the ladder. */
  function openRung(rung: PanelOpenTarget): boolean {
    if (!rungAvailable(rung)) return false
    if (rung === 'jobs') {
      if (jobsSelected === undefined) jobsSelected = 1
      panelSelected = undefined
      teamSelected = undefined
      workflowSelected = undefined
    } else if (rung === 'team') {
      if (teamSelected === undefined) teamSelected = 0
      panelSelected = undefined
      workflowSelected = undefined
      jobsSelected = undefined
      jobsListOpen = false
    } else if (rung === 'workflow') {
      if (workflowSelected === undefined) workflowSelected = 1
      panelSelected = undefined
      teamSelected = undefined
      jobsSelected = undefined
      jobsListOpen = false
    } else {
      if (panelSelected === undefined) panelSelected = 0
      teamSelected = undefined
      workflowSelected = undefined
      jobsSelected = undefined
      jobsListOpen = false
    }
    panelNav = true
    scheduleRender(true)
    return true
  }
  // An empty (or fully replayed) session folds nothing, so publish the initial
  // state once: the footer and input bar show from the first frame.
  renderer.render(state, withPanel(view))
  refreshSkillCatalog()
  renderer.setHandlers({
    onCommit: (text) => {
      if (exiting || commandSignal.aborted) return
      setOverlay(undefined)
      if (text.startsWith('/')) void submitSlashLine(text)
      else submitUserLine(text)
    },
    onChildPrompt: (text) => {
      if (exiting || openChild === undefined) return
      const opened = children.get(openChild)
      if (opened === undefined || !opened.continuable) return
      setOverlay(undefined)
      if (subagents === undefined) {
        setOverlay({ kind: 'notice', text: 'no subagent service: the prompt was not sent' })
        return
      }
      const childId = openChild
      // The requestId is minted here and persisted as the landed message's
      // source.rpcId, so the session/event handler reconciles the optimistic
      // echo against it; the inbox admits the message before its execution.
      const requestId = randomUUID()
      const echoes = childPending.get(childId) ?? []
      echoes.push({ id: requestId, text })
      childPending.set(childId, echoes)
      scheduleRender(true)
      void subagents.prompt({
        requestId,
        parentSessionId: agent.session.id,
        childSessionId: childId,
        mode: 'continuable',
        // The terminal's single send gesture steers, matching the main input:
        // the message lands at the child's nearest step boundary.
        delivery: 'steer',
        content: [{ type: 'text', text }],
      }, childPromptSignal).catch((error: unknown) => {
        // Withdraw the optimistic echo and surface the cause; upstream rejects
        // with a stable `code` (discriminated by code, never by instanceof).
        const pending = childPending.get(childId)
        const echoed = pending?.findIndex(echo => echo.id === requestId) ?? -1
        if (pending !== undefined && echoed !== -1) {
          pending.splice(echoed, 1)
          if (pending.length === 0) childPending.delete(childId)
        }
        const code = (error as { code?: unknown }).code
        const message = (error as { message?: unknown }).message
        const reason = code === 'subagent/not-resumable' ? 'this subagent does not accept follow-ups (one-shot)'
          : code === 'subagent/parent-unavailable' ? 'parent session unavailable; not delivered'
          : code === 'subagent/unauthorized' ? 'this subagent does not belong to this session'
          : code === 'subagent/delivery-unavailable' ? 'subagent inbox unavailable'
          : typeof message === 'string' && message !== '' ? message
          : `unknown error (${String(code ?? 'unknown')})`
        setOverlay({ kind: 'notice', text: `send failed: ${reason}` })
        scheduleRender(true)
      })
    },
    onJobBack: () => {
      if (exiting || jobsOpen === undefined) return
      // ← steps back one layer: the detail closes onto the Background list it
      // was opened from, the cursor staying put for another Enter. Esc and
      // friends are the way to the input bar.
      closeJobOutput()
      panelNav = true
      scheduleRender(true)
    },
    onJobKill: () => {
      if (exiting) return
      // The kill target: the open detail's job, else the Background list's
      // selected row. Only a live row can be stopped.
      const target = jobsOpen !== undefined
        ? jobsRows.get(jobsOpen)
        : jobsListOpen && jobsSelected !== undefined
          ? jobsDisplayRows()[jobsSelected - 1]
          : undefined
      if (target === undefined || !jobIsLive(target)) return
      // Two-step confirm: the first x arms the gesture on its target, a
      // second within the window on the SAME row kills (the web button's same
      // re-arm cadence — the projections re-derive the arm, so a stale or
      // retargeted arm disarms through the render).
      const armed = jobsKillArmedId === target.id
        && jobsKillArmedAt !== undefined && Date.now() - jobsKillArmedAt < JOB_KILL_ARM_MS
      if (!armed) {
        jobsKillArmedId = target.id
        jobsKillArmedAt = Date.now()
        scheduleRender(true)
        return
      }
      jobsKillArmedId = undefined
      jobsKillArmedAt = undefined
      try {
        jobs?.kill(target.id, agent.session.id, 'stopped from the terminal')
      } catch {
        // A kill racing the job's own settlement can throw (unknown job or a
        // fence rejection); the settled event converges the view either way.
        setOverlay({ kind: 'notice', text: `stop failed: ${target.id} is no longer running` })
      }
      scheduleRender(true)
    },
    onInterrupt: () => {
      if (exiting) return
      agent.cancel({ kind: 'user' })
    },
    onApproval: (choice: ApprovalChoice) => {
      if (exiting) return
      pendingApproval?.(choice === 'allow' ? 'allowed-once' : choice === 'reject' ? 'rejected' : 'cancelled')
    },
    onQuestionAnswer: (answer: QuestionAnswer) => {
      if (exiting) return
      pendingQuestion?.(answer)
    },
    onCyclePermission: () => {
      if (exiting) return
      cyclePermission()
    },
    onPickerMove: (delta) => {
      if (exiting || pickerState === undefined) return
      const selected = Math.min(
        Math.max(0, pickerState.selected + delta),
        Math.max(0, pickerState.options.length - 1),
      )
      if (selected === pickerState.selected) return
      pickerState = { ...pickerState, selected }
      publishPicker()
    },
    onPickerConfirm: () => {
      if (exiting || pickerState === undefined) return
      const pick = pickerState.options[pickerState.selected]
      pickerState = undefined
      publishPicker()
      if (pick === undefined) return
      // The owning plugin applies its durable effect from this answer.
      pickerSettle?.({ value: pick.value })
      pickerSettle = undefined
    },
    onPickerCancel: () => {
      if (exiting || pickerState === undefined) return
      pickerState = undefined
      publishPicker()
      pickerSettle?.({ cancelled: true })
      pickerSettle = undefined
    },
    onPanelOpen: (targets?: readonly PanelOpenTarget[]) => {
      if (exiting) return
      // The view hands the visible ladder (top to bottom); a direct caller
      // without one uses the driver's own ladder. ↓ enters the topmost
      // available rung: the status bar's jobs segment comes first, then the
      // panels (team > workflow > subagent). The first row is selected when
      // the rung has no cursor yet, so dropping into navigation from an open
      // child starts on that child's own row.
      const ladder = targets === undefined ? panelLadder() : targets.filter(rungAvailable)
      const first = ladder[0]
      if (first !== undefined) openRung(first)
    },
    onPanelMove: (delta, targets) => {
      if (exiting) return
      // The ladder the view sees; a direct caller without one gets the
      // driver's default. Crossing a rung's edge moves to the adjacent rung
      // (jobs ↔ panels), and leaving the top rung hands the keys back to the
      // input.
      const ladder = targets === undefined ? panelLadder() : targets.filter(rungAvailable)
      // A read-only child view has no editor to hand the keys to, so ↑ past
      // the top row stays put there instead of exiting navigation onto a
      // surface that cannot take input; Esc is the way out.
      const exitUpBlocked = openChild !== undefined
        && children.get(openChild)?.continuable !== true
      const leaveUp = (): void => {
        if (exitUpBlocked) return
        panelSelected = undefined
        teamSelected = undefined
        workflowSelected = undefined
        jobsSelected = undefined
        jobsListOpen = false
        panelNav = false
        scheduleRender(true)
      }
      if (teamSelected !== undefined) {
        const count = teamBase?.members.length ?? 0
        if (count === 0) return
        // Rows are [main, ...members]: the selection spans 0..count.
        if (delta < 0 && teamSelected === 0) {
          const previous = adjacentRung('team', -1, ladder)
          if (previous === undefined) leaveUp()
          else openRung(previous)
          return
        }
        const next = teamSelected + delta
        if (next > count) {
          // ↓ past the last member moves to the next rung when one exists;
          // with none, the roster is a ring and wraps home to the lead row.
          const following = adjacentRung('team', 1, ladder)
          if (following === undefined) {
            teamSelected = 0
            scheduleRender(true)
          } else {
            openRung(following)
          }
          return
        }
        teamSelected = Math.max(0, next)
        scheduleRender(true)
        return
      }
      if (workflowSelected !== undefined) {
        const count = workflowPanel()?.memberCount ?? 0
        if (count === 0) return
        // Members only (no main row): the selection spans 1..count.
        if (delta < 0 && workflowSelected === 1) {
          const previous = adjacentRung('workflow', -1, ladder)
          if (previous === undefined) leaveUp()
          else openRung(previous)
          return
        }
        const next = workflowSelected + delta
        if (next > count) {
          const following = adjacentRung('workflow', 1, ladder)
          if (following !== undefined) openRung(following)
          return
        }
        workflowSelected = Math.max(1, next)
        scheduleRender(true)
        return
      }
      if (jobsSelected !== undefined) {
        // While the Background list is open, the arrows walk its rows
        // (clamped at both ends — Esc is the way out).
        if (jobsListOpen) {
          const rows = jobsDisplayRows()
          if (rows.length === 0) return
          jobsSelected = Math.min(rows.length, Math.max(1, jobsSelected + delta))
          scheduleRender(true)
          return
        }
        // The footer's rung is one row: ↑ leaves up the ladder (or to the
        // input at the top), ↓ moves to the next rung below.
        if (delta < 0) {
          const previous = adjacentRung('jobs', -1, ladder)
          if (previous === undefined) {
            jobsSelected = undefined
            closeJobOutput()
            panelNav = false
            scheduleRender(true)
          } else {
            closeJobOutput()
            openRung(previous)
          }
          return
        }
        const following = adjacentRung('jobs', 1, ladder)
        if (following !== undefined) {
          closeJobOutput()
          openRung(following)
        }
        return
      }
      if (panelSelected === undefined) return
      // ↑ at the main row moves up the ladder, or leaves navigation from the
      // top rung, mirroring the ↓ gesture that entered it.
      if (delta < 0 && panelSelected === 0) {
        const previous = adjacentRung('subagent', -1, ladder)
        if (previous === undefined) leaveUp()
        else openRung(previous)
        return
      }
      const count = rosterRows().length
      const next = panelSelected + delta
      if (next > count) {
        const following = adjacentRung('subagent', 1, ladder)
        if (following !== undefined) openRung(following)
        return
      }
      panelSelected = Math.max(0, next)
      scheduleRender(true)
    },
    onPanelEnter: () => {
      if (exiting) return
      if (teamSelected !== undefined) {
        if (teamSelected === 0) {
          // The lead row is the way home: close any open child and return to
          // the main view — but keep the cursor on the lead row until Esc
          // dismisses it, so the arrows can re-engage the panel at once.
          panelNav = false
          openChild = undefined
          scheduleRender(true)
          return
        }
        // Opening a member keeps navigation active: the panel keeps the keys,
        // so ↑↓ walks the roster and Enter switches transcripts without ever
        // leaving it; one Esc drops into the opened member's editor. Setting
        // the flag unconditionally also covers entering a member from the
        // retained-cursor state left by Enter on the lead row — without it the
        // ❯ would stay on the row while the caret jumped into the editor.
        const member = teamBase?.members[teamSelected - 1]
        if (member !== undefined) openChild = member.id
        panelNav = true
        scheduleRender(true)
        return
      }
      if (workflowSelected !== undefined) {
        // The member maps through the driver's projection order — the same
        // order the panel draws — so the index and the rows cannot drift.
        // Returning to the main view is Esc's job, not Enter's.
        const info = workflowPanel()
        const member = info === undefined
          ? undefined
          : info.runs.flatMap(run => run.phases.flatMap(phase => phase.members))[workflowSelected - 1]
        if (member !== undefined) openChild = member.childId
        panelNav = true
        scheduleRender(true)
        return
      }
      if (jobsSelected !== undefined) {
        // Enter on the footer's blue segment opens the Background list;
        // Enter inside the list opens the selected row's full-screen detail.
        // The detail owns the keys while set, so the list's cursor stays put
        // underneath. The index maps through the list's display order.
        const rows = jobsDisplayRows()
        if (!jobsListOpen) {
          jobsListOpen = true
          jobsSelected = Math.min(Math.max(1, jobsSelected), Math.max(1, rows.length))
        } else {
          const row = rows[jobsSelected - 1]
          if (row !== undefined) openJobRow(row.id)
        }
        panelNav = true
        scheduleRender(true)
        return
      }
      if (panelSelected === undefined) return
      if (panelSelected === 0) {
        // The main row is the way home: close any open child and return to
        // the main view — but keep the cursor on the main row until Esc
        // dismisses it, so the arrows can re-engage the panel at once.
        panelNav = false
        openChild = undefined
        scheduleRender(true)
        return
      }
      const row = rosterRows()[panelSelected - 1]
      // Keep the selection and the navigation: the same walk-the-roster
      // semantics as the team panel, re-engaged unconditionally so entering a
      // child from the retained-cursor state cannot split the ❯ and the caret.
      if (row !== undefined) openChild = row.childId
      panelNav = true
      scheduleRender(true)
    },
    onPanelBack: () => {
      if (exiting) return
      // The jobs surfaces close straight to the input bar: Esc/Enter/Space/←
      // from the detail (and Esc from the Background list) leave the whole
      // jobs navigation at once — no intermediate stop on the footer's
      // segment. Re-entry is a fresh ↓ from the editor.
      if (jobsOpen !== undefined || jobsListOpen) {
        closeJobOutput()
        jobsListOpen = false
        jobsSelected = undefined
        panelNav = false
        scheduleRender(true)
        return
      }
      const openedEntry = openChild === undefined ? undefined : children.get(openChild)
      if (openChild !== undefined && panelNav && openedEntry?.continuable === true) {
        // A continuable child keeps the two-step ladder: the first Esc drops
        // into its editor (the browsing session ends, the ❯ goes with it),
        // the second returns to the main input.
        panelNav = false
        panelSelected = undefined
        teamSelected = undefined
        workflowSelected = undefined
        jobsSelected = undefined
        jobsListOpen = false
        closeJobOutput()
      } else {
        // A read-only child (or panel navigation with no child) lands on the
        // main input in one press: the child closes and every cursor goes.
        openChild = undefined
        panelNav = false
        panelSelected = undefined
        teamSelected = undefined
        workflowSelected = undefined
        jobsSelected = undefined
        jobsListOpen = false
        closeJobOutput()
      }
      scheduleRender(true)
    },
    onExit: () => {
      if (exiting) return
      exiting = true
      clearInterval(panelTick)
      stopSkillChanges?.()
      // Abort in-flight command dispatches: an interactive command waiting on
      // its popup settles as Cancelled, so its command/done lands in the log
      // the flush below persists — no stranded command/run.
      commandAbort.abort()
      void (async () => {
        // Durability is best-effort at graceful exit: a persistence or
        // telemetry listener that never settles must not strand the process
        // (and the now-ignored input bar) forever.
        await flushWithTimeout(
          () => sessions.flush(agent.session),
          EXIT_FLUSH_TIMEOUT_MS,
          (message) => { io.stderr.write(message) },
        )
        io.exit(0)
      })().catch((error: unknown) => { fail(io, error) })
    },
  })
}

/**
 * Mount the interactive terminal UI driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated resume config.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('tui: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: TuiIo = { stderr: internals.stderr, exit }
  const renderer = createInkRenderer()
  // Unmount the ink view with the tree: its stdin listener would otherwise
  // keep the event loop alive and strand a process that has already exited.
  ctx.effect(() => () => { renderer.dispose() })
  void run(ctx, config, io, renderer).catch((error: unknown) => { fail(io, error) })
}
