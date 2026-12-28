/**
 * The renderer's public type contracts: every shape the driver hands to the
 * ink view, plus the input callbacks and the renderer seam. Pure types — no
 * presentation code — so both the driver and the view modules import them
 * without pulling components.
 * @module dsh-terminal/src/view-types
 */

import type { FrameState } from '../fold/frames.ts'

/** The user's answer to a pending approval question. */
export type ApprovalChoice = 'allow' | 'reject' | 'cancel'

/** One panel in the `↓` ladder, as the view actually renders it. The order
 *  matches the screen top to bottom: the status bar's jobs rung sits above
 *  the workflow/subagent/team panels, and a settled team or workflow the view
 *  has hidden is not in the ladder at all. */
export type PanelOpenTarget = 'jobs' | 'team' | 'workflow' | 'subagent'

/** Callbacks the input bar hands to the driver. */
export interface InputHandlers {
  /** Submit one user line (Enter on a non-empty buffer). */
  onCommit(text: string): void
  /** Clear the buffer (Ctrl+C with content), or interrupt the turn when empty. */
  onInterrupt(): void
  /** Answer a pending approval request: y/Enter allow, n/Enter reject, Esc cancels. */
  onApproval(choice: ApprovalChoice): void
  /** Request a clean exit (Ctrl+D or a second Ctrl+C). */
  onExit(): void
  /** Move keyboard focus into the panel ladder (`↓`) — from the input bar,
   *  or from an opened child view to switch to another transcript. The view
   *  passes the visible ladder (top to bottom); omitted keeps the driver's
   *  own default ladder (for direct callers and tests). */
  onPanelOpen(targets?: readonly PanelOpenTarget[]): void
  /** Move the panel selection by `delta` rows. The view's current ladder
   *  lets a move cross between the jobs rung and the panels below it. */
  onPanelMove(delta: number, targets?: readonly PanelOpenTarget[]): void
  /** Enter the selected panel row's view (the main row returns to the input bar). */
  onPanelEnter(): void
  /** Step back: a continuable child's first Esc drops into its editor and
   *  the next one reaches the main input; a read-only child (or plain panel
   *  navigation) reaches the main input in one press. */
  onPanelBack(): void
  /** Send one human prompt to the opened continuable child; it steers into
   *  the child's nearest step boundary. */
  onChildPrompt(text: string): void
  /** The job detail's one-layer back gesture (`←`): close the detail onto
   *  the Background list it was opened from, keeping the cursor there. */
  onJobBack(): void
  /** The job detail's two-step stop gesture: the first `x` arms, a second
   *  within the window kills the opened job. */
  onJobKill(): void
  /** Answer the pending ask_user_question batch, resolving the answerer
   *  waterfall that the tool call blocks on. */
  onQuestionAnswer(answer: QuestionAnswer): void
  /** ⇧Tab: cycle the session's permission preset to the next catalog entry. */
  onCyclePermission(): void
  /** Move the picker's selection by `delta` steps (clamped at both ends). */
  onPickerMove(delta: number): void
  /** Apply the picker's selected choice and close it. */
  onPickerConfirm(): void
  /** Close the picker without applying anything. */
  onPickerCancel(): void
}

/** One question the agent asks the user (the terminal's structural mirror of
 *  the upstream AskUserQuestionItem, intent included). */
export interface QuestionItem {
  /** Stable caller-provided question id, echoed in the answer. */
  id: string
  /** The question text. */
  question: string
  /** Optional supporting detail rendered dim under the question. */
  detail?: string
  /** Optional short heading/group label. */
  header?: string
  /** Optional choices the UI renders as a menu; absent asks for free text. */
  options?: readonly { label: string; description?: string }[]
  /** Whether more than one option may be selected; defaults to single-select. */
  multiSelect?: boolean
  /** A caller-declared presentation intent; the terminal renders `plan-review`
   *  as its dedicated plan-review overlay and every other kind generically. */
  intent?: {
    kind: string
    approve: string
    /** The logged tool invocation whose arguments contain the reviewed plan;
     *  when its `exit_plan_mode` frame is on screen the transcript renders the
     *  durable plan document from there instead of the transient overlay copy. */
    callId?: string
  }
}

/** A question batch narrowed to a plan review: everything the plan-review
 *  surfaces answer with. Mirrors the web client's PlanReview — the labels are
 *  the asker's own options (an answer must carry one verbatim) while the
 *  rendered display copy is the terminal's own fixed text. */
export interface PlanReviewNarrowed {
  /** The reviewed question's id, echoed in the answer. */
  id: string
  /** The plan markdown under review. */
  plan: string
  /** The logged invocation carrying the reviewed plan; see QuestionItem.intent. */
  callId?: string
  /** The option label that approves the plan. */
  approveLabel: string
  /** The option label that keeps planning; absent when the asker offered none. */
  declineLabel?: string
}

/** The answer to one question: selected option labels, optionally custom text.
 *  A skipped question is an item with empty `selected` and no `custom`. */
export interface QuestionAnswerItem {
  id: string
  selected: readonly string[]
  custom?: string
}

/** One question's in-progress wizard state, keyed by question id so the step
 *  bar can navigate back and forth without losing a draft. `confirmed` is the
 *  ✔ on the step bar: the user pressed Enter on this question at least once. */
export interface QuestionDraft {
  /** The arrow-selected option index (single-select) or cursor (multi-select). */
  optionSelected: number
  /** The checked option labels for a multi-select question. */
  multiSelected: readonly string[]
  /** The free-text draft for a no-options question. */
  text: string
  /** Whether Enter has confirmed this question (the step bar's ✔). */
  confirmed: boolean
  /** The option index locked in at confirm time (single-select only). The
   *  trailing ✔ follows this saved choice, NOT the live cursor, so moving the
   *  cursor over a confirmed question does not move the checkmark. Undefined
   *  while the question is unconfirmed (or was reset). */
  confirmedIndex: number | undefined
}

/** The user's answer to one ask_user_question batch. */
export interface QuestionAnswer {
  answers: readonly QuestionAnswerItem[]
}

/** A transient surface message (above the input bar) or the bottom approval question. */
export type Overlay =
  | { kind: 'notice'; text: string }
  | {
    kind: 'approval'
    toolName: string
    reason?: string
    /** The invocation summary of the exact tool call being decided (the pending
     *  frame's card title — the command itself for terminal cards). */
    detail?: string
    /** The decided call's id, when the asker had one: the transcript dims that
     *  pending card's dot while the question waits. */
    callId?: string
  }
  | {
    kind: 'question'
    /** The question batch, asked one at a time in wizard order. */
    questions: readonly QuestionItem[]
    /** The asking tool call's id, when the asker had one: the transcript dims
     *  that pending card's dot while the question waits. */
    callId?: string
  }

/** The always-visible footer facts. */
export interface StatusInfo {
  /** The active model name. */
  model: string
  /** The session's folded title (a `/rename` pin, a generated one, or the
   *  deterministic fallback). Shown at the right end of the input box's top
   *  rule — the one row that reads as the session's own header. Absent before
   *  any title lands. */
  title?: string
  /** The working directory, shown home-shortened. */
  cwd: string
  /** The permission preset selection (`read-only`/`workspace-write`/`auto`/...), on its own row. */
  mode?: string
  /** Plan mode is logged: the plan segment trails the preset segment. It is
   *  a collaboration axis orthogonal to the presets (sandbox/approval never
   *  read it), so it accompanies the badge instead of joining the cycle. */
  planMode?: boolean
  /** Current context usage from the latest step's token report. */
  context?: { used: number; window: number }
  /** The reasoning effort, shown in the standing-facts sentence right after
   *  the model name — it is a property of the route in effect. */
  effort?: string
  /** The background jobs as the footer's summary segment (the roster panel is
   *  gone): per-kind counts of live jobs, the segment turning blue while the
   *  jobs rung holds the cursor. */
  jobs?: StatusJobsSummary
}

/** The footer's jobs segment: what the status bar's second row appends. */
export interface StatusJobsSummary {
  /** Per-kind pluralizable counts of live jobs, in first-registration order. */
  segments: readonly { word: string; count: number }[]
  /** The rung holds the cursor: the segment turns blue; Enter opens the
   *  Background list. */
  selected?: boolean
}

/** The standing goal's durable lifecycle phase (the goal domain's vocabulary). */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/** The current goal as a standing chrome strip: objective, phase, round
 *  progress, and the process-local continuation switch. */
export interface GoalPanelInfo {
  /** The human-requested completion objective, shown in full. */
  objective: string
  /** The durable lifecycle phase. */
  phase: GoalPhase
  /** Admitted goal rounds so far; the round-driver's continuation counter. */
  roundsStarted: number
  /** The total round cap for this goal. */
  maxGoalRounds: number
  /** Process-local continuation eligibility: `armed` runs the next round
   *  unattended, `disarmed` needs a human. Resume/fork always starts disarmed. */
  activation: 'armed' | 'disarmed'
  /** Present exactly while `phase` is `blocked`: the stable code plus a
   *  human/model-readable reason. */
  blockedReason?: { code: string; message: string }
  /** When the goal was created; the footer clocks its run against this. */
  createdAt?: number
}

/** One unfinished direct subagent as a panel row. */
export interface SubagentRow {
  /** The child session id; entering the row opens this session's transcript. */
  childId: string
  /** The child's display label (its delegation description, or a shortened id until the descriptor arrives). */
  label: string
  /** The child's latest visible activity; absent before its first frame. */
  activity?: string
  /** When the child's run began; the panel shows the elapsed time against the current clock. */
  startedAt: number
  /** The child's generated output in its current turn — the same figure the
   *  working heartbeat shows for the main agent, so the two read alike. */
  outputTokens: number
  /** True while the post-settlement fade countdown runs. */
  fading: boolean
}

/** One message submitted while the agent was busy: echoed at once, steered
 *  into the running turn's next step boundary. */
export interface PendingUserEcho {
  /** The message id, used to drop the echo when its durable user/message event lands. */
  id: string
  /** The submitted text. */
  text: string
}

/** The child transcript the driver opens from the panel. */
export interface OpenSubagent {
  /** The child session id. */
  childId: string
  /** The child's display label, shown in the view header. */
  label: string
  /** The child's folded frames, rebuilt through the same fold as the main stream. */
  state: FrameState
  /** The child accepts human continuation prompts; absent keeps the view read-only. */
  continuable?: boolean
  /** Prompts sent while the child's inbox has not claimed them yet; echoed as steering. */
  pending?: readonly PendingUserEcho[]
}

/** One Agent Teams member row for the team panel roster. */
export interface TeamMemberRow {
  /** The member's child session id; the ● marker follows the open transcript. */
  id?: string
  name: string
  description: string
  /** The durable membership phase: provisioning, active, or failed. */
  phase: string
  /** The member's latest visible activity, enriched from its live child fold; absent when not running. */
  activity?: string
  /** When the member's run began; absent when it is not a live child. */
  startedAt?: number
  /** The member's generated output in its current turn; absent when it is not
   *  a live child. */
  outputTokens?: number
}

/** One shared task row for the team panel task board. */
export interface TeamTaskRow {
  subject: string
  /** The task status: pending, in_progress, or completed. */
  status: string
  /** The claiming member's name; absent when unowned. */
  ownerName?: string
  /** Whether an incomplete blocker keeps the task from being claimable. */
  blocked: boolean
}

/** The team roster and task board, read from the authoritative agentTeam projection. */
export interface TeamPanelInfo {
  members: readonly TeamMemberRow[]
  tasks: readonly TeamTaskRow[]
}

/** The display status of one workflow run or member (the web client's vocabulary). */
export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
/** The display status of one workflow member row. */
export type WorkflowMemberStatus = WorkflowRunStatus

/** One workflow member row: one agent() call of the orchestration script. */
export interface WorkflowMemberRow {
  /** The agent()'s 1-based sequence within the run (a failed start can skip it). */
  seq: number
  label: string
  /** The member's child session id; Enter opens this transcript. */
  childId: string
  status: WorkflowMemberStatus
  /** The latest visible activity from the live child fold; absent while not resident. */
  activity?: string
  /** When the member's child run began; absent while it is not a live child. */
  startedAt?: number
  /** The member's generated output in its current turn; absent while it is
   *  not a live child. */
  outputTokens?: number
}

/** Members sharing one phase identity; an absent `phase` is the unphased group. */
export interface WorkflowPhaseGroup {
  /** Collision-free key (`missing` / `value:len:phase`). */
  key: string
  phase?: string
  members: readonly WorkflowMemberRow[]
}

/** One durable workflow run, folded from the four `tool-workflow/*` events. */
export interface WorkflowRunRow {
  id: string
  name: string
  status: WorkflowRunStatus
  phases: readonly WorkflowPhaseGroup[]
}

/** The workflow panel contract: runs in display order plus the navigation bound. */
export interface WorkflowPanelInfo {
  runs: readonly WorkflowRunRow[]
  /** Total member rows across every run; workflowSelected clamps to it (0 = main). */
  memberCount: number
}

/** The background-job lifecycle state (the jobs registry's vocabulary). */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** The full-screen detail of one opened job: kind-named heading, labelled
 *  fields, and the incrementally-read output tail. */
export interface JobDetailView {
  /** The job being inspected. */
  jobId: string
  /** The kind-driven heading (`Command details`, `Subagent details`, …). */
  title: string
  /** The kind-driven label field name (`Command:`, `Task:`, …). */
  labelField: string
  /** The producer's label (the command; the delegation description; the name). */
  label: string
  status: JobStatus
  /** The terminal reason once settled (`exit code: 0`); absent while live. */
  detail?: string
  /** Milliseconds since registration; frozen at settlement. */
  elapsedMs: number
  /** The retained output tail (the driver caps the buffer); empty shows a
   *  "No output available" placeholder (a subagent job has no output ring). */
  output: string
  /** The read cursor fell below the ring's retained window; head bytes are gone. */
  lossy: boolean
  /** The kill gesture is armed: a second `x` within the window stops the job. */
  killArmed: boolean
  /** Only a live job can be stopped; settled rows hide the kill hint. */
  killable: boolean
}

/** One row of the Background list: the job's identity and state. */
export interface JobsListRow {
  /** The registry-issued id, unique per row. */
  id: string
  /** The producer's one-line label (the command; the delegation description). */
  label: string
  status: JobStatus
}

/** The Background list opened from the footer's jobs segment: live jobs lead
 *  (newest first), the session's settled jobs follow under the earlier
 *  header, and the ❯ cursor walks the whole display order. */
export interface JobsListView {
  /** The header's live count (`2 active shells`; a mixed roster counts jobs). */
  activeSummary: string
  /** Live (running/stopping) rows, newest first. */
  active: readonly JobsListRow[]
  /** Settled rows kept as the session's history, newest first. */
  earlier: readonly JobsListRow[]
  /** The 1-based cursor over [active, ...earlier] in display order. */
  selected: number
  /** The kill gesture is armed on the selected row: a second `x` stops it. */
  killArmed: boolean
  /** Only a live row can be stopped; a settled cursor hides the stop hint. */
  selectedKillable: boolean
}

/** One registered command or user-invocable skill in the `/` menu. */
export interface CommandInfo {
  /** Name without the leading slash. */
  name: string
  /** Human-readable summary for the discovery menu. */
  description?: string
  /** Free-form input hint (e.g. `<preset>`), shown after the name. */
  hint?: string
  /** Skill label in its own column; regular commands leave the column blank. */
  tag?: 'skill'
}

/** One choice a picker popup offers. */
export interface PickerOptionView {
  /** Opaque value reported back on confirm; never shown. */
  readonly value: string
  /** The row's (or scale tick's) primary text. */
  readonly label: string
  /** An optional short right-column note. */
  readonly note?: string
  /** An optional longer explanation of the focused choice. */
  readonly description?: string
}

/**
 * The single picker popup's state. One surface serves every plugin command
 * that asks the user to choose: `scale` lays the options along a walkable
 * track (capability levels), `list` stacks them as scrollable rows (routes,
 * directories). The owning plugin decides the values; the terminal decides
 * only how they look and which keys move the selection.
 */
export interface PickerPopupView {
  /** Stable id of the dispatch this popup is answering. */
  readonly pickerId: string
  /** The layout: an ordered track or a scrollable list. */
  readonly kind: 'scale' | 'list'
  /** The popup's title line. */
  readonly title: string
  /** The choices, in the owning command's order. */
  readonly options: readonly PickerOptionView[]
  /** The ↑/↓ (list) or ←/→ (scale) selection index. */
  readonly selected: number
  /** The index of the choice in effect, when unknown. */
  readonly currentIndex?: number
  /** Names for the scale's two ends; ignored by `list`. */
  readonly scaleEnds?: { readonly low: string; readonly high: string }
}

export interface RenderView {
  overlay?: Overlay
  status?: StatusInfo
  /** Registered slash commands; drives the `/` completion menu. */
  commands?: readonly CommandInfo[]
  /** The picker popup; present while it is open above the input bar. */
  picker?: PickerPopupView
  /** The unfinished direct subagents; absent or empty hides the panel. */
  subagents?: readonly SubagentRow[]
  /** The panel's selected row (0 = the main agent row); absent means the input bar holds focus. */
  subagentSelected?: number
  /** The panels own the keys while a child transcript is open (`↓` dropped into navigation from the child view). */
  panelNav?: boolean
  /** The child transcript opened from the panel; replaces the input region while set. */
  openSubagent?: OpenSubagent
  /** The Agent Teams roster and task board; absent hides the team panel. */
  team?: TeamPanelInfo
  /** The selected team-member row; absent means the team panel is not focused. */
  teamSelected?: number
  /** The current goal; absent (no goal, or cleared) hides the goal strip. */
  goal?: GoalPanelInfo
  /** Durable workflow runs; absent hides the workflow panel. */
  workflow?: WorkflowPanelInfo
  /** The selected workflow row (0 = the main row); absent means the workflow panel is not focused. */
  workflowSelected?: number
  /** The Background list, present while it is open below the input bar. */
  jobsList?: JobsListView
  /** The opened job's full-screen detail; replaces the transcript window while
   *  set, exactly like openSubagent replaces it with a child transcript. */
  openJob?: JobDetailView
  /** Messages submitted while a step was in flight; shown immediately as steering until their durable echo lands. */
  pendingUser?: readonly PendingUserEcho[]
}

/** The presentation seam the driver drives; driver suites substitute a capture. */
export interface TuiRenderer {
  /** Adopt a new frame state (rebuilt or live) plus the transient view. */
  render(state: FrameState, view?: RenderView): void
  /** Bind the input callbacks the renderer's input bar invokes. */
  setHandlers(handlers: InputHandlers): void
  /** Tear the renderer down (unmount ink) so the process can exit naturally. */
  dispose(): void
}
