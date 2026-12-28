/**
 * The chrome band's fixed components: the standing footer, the welcome splash,
 * the approval question, optimistic submission echoes, the todo plan, the goal
 * strip, and the step heartbeat. None of these take keyboard focus — they are
 * standing context rendered between the transcript window and the input bar.
 * @module dsh-terminal/src/chrome
 */

// Classic-JSX source launch needs the React namespace in scope.
import React, { useState } from 'react'
import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import type { FrameState } from '../fold/frames.ts'
import type { GoalPanelInfo, Overlay, PendingUserEcho, PlanReviewNarrowed, QuestionDraft, QuestionItem, StatusInfo, StatusJobsSummary } from './view-types.ts'
import { formatContext, formatElapsed, formatTokenCount, shortenCwd, toolLabel, truncateToWidth, wrapToWidth } from './text-helpers.ts'
import { useTerminalWidth } from './use-terminal.ts'

/** How long the task board lingers after its last task completes, before the
 *  whole section disappears at once — enough time to read the final state. */
export const COMPLETED_BOARD_LINGER_MS = 5_000

/** The permission indicator's per-preset color: restrictive gray, the
 *  working-mode blue, the reviewer-backed auto green, the never-ask full
 *  access red, and the derived custom yellow. An unknown mode stays default. */
const PERMISSION_MODE_COLORS: Record<string, string> = {
  'read-only': '#adb5bd',
  'workspace-write': '#a5d8ff',
  auto: '#51cf66',
  'danger-full-access': '#ff6b6b',
  custom: '#ffd43b',
}

/** The plan-mode segment's hue: OpenColor violet-3, unused by any preset, so
 *  the collaboration state reads apart from the permission cycle it trails. */
const PLAN_MODE_COLOR = '#b197fc'

/** One jobs-count word pluralized to its count (`1 shell`, `2 shells`). */
function jobsWord(word: string, count: number): string {
  return count === 1 ? word : `${word}s`
}

/** The footer's background-jobs segment. At rest it is one green clause —
 *  `· 1 shell · 1 subagent`, per-kind counts of live jobs, in the auto-mode
 *  green it shares the row with. While the jobs rung holds the cursor the
 *  same text inverts onto a green fill: Enter there opens the Background
 *  list. */
function JobsSegment({ summary }: { summary: StatusJobsSummary }): React.JSX.Element {
  const text = summary.segments.map(({ word, count }) => `${count} ${jobsWord(word, count)}`).join(' · ')
  // The pill's badge recipe: the fill wears the green, the text the deep
  // warm-charcoal that reads on it.
  return summary.selected === true
    ? <Text backgroundColor="#51cf66" color="#22262E" bold>{text}</Text>
    : <Text color="#51cf66">{text}</Text>
}

/** The fixed footer: model, session, working state, context usage, and scrollback hint. */
export function StatusBar({
  status,
  goal,
}: {
  status: StatusInfo | undefined
  /** The standing goal, shown at the session line's right edge. */
  goal?: GoalPanelInfo
}): React.JSX.Element {
  if (status === undefined) {
    // A session without a status report can still carry a goal; give it the
    // row it would have shared with the session facts.
    if (goal === undefined) return <></>
    return (
      <Box flexDirection="row" marginBottom={1} paddingLeft={2}>
        <Box flexGrow={1} />
        <GoalSegment goal={goal} />
      </Box>
    )
  }
  const jobs = status.jobs
  const width = useTerminalWidth()
  const facts = `${status.model}${status.effort !== undefined ? ` · ${status.effort}` : ''}`
    + ` · ${shortenCwd(status.cwd)}`
    + (status.context !== undefined ? ` · context: ${formatContext(status.context)}` : '')
  // The goal shares the session line only when both fit whole: a wrapped
  // context figure under a right-aligned clause reads as two unrelated
  // fragments. When it does not fit, the goal takes the row below, still
  // flush right.
  const shareRow = goal !== undefined && stringWidth(facts) + 2 + stringWidth(goalLineText(goal)) + 2 <= width
  return (
    // The two-column lead aligns the footer under the panels' header column
    // (the Workflow run header's indent). The standing facts read as one
    // left-aligned sentence — model, effort, directory, context — rather than
    // splitting the effort off to the right margin: the effort is a property
    // of the model in effect, so it belongs beside the model it describes.
    <Box flexDirection="column" marginBottom={1} paddingLeft={2}>
      <Box flexDirection="row">
        <Text dimColor>{facts}</Text>
        {/* The goal closes the session line: it is the session's own
            predicate, so it belongs with the facts describing this session. */}
        {!shareRow ? null : (
          <>
            <Box flexGrow={1} />
            <GoalSegment goal={goal} />
          </>
        )}
      </Box>
      {goal === undefined || shareRow ? null : (
        <Box flexDirection="row">
          <Box flexGrow={1} />
          <GoalSegment goal={goal} />
        </Box>
      )}
      {status.mode !== undefined || status.planMode === true || jobs !== undefined
        ? (
          // No dimColor on the row itself: ANSI dim would inherit into the
          // colored mode segment and mute its preset color. The mode wears
          // full brightness; the cycle affordance dims individually.
          <Text>
            {status.mode !== undefined
              ? (
                <>
                  <Text color={PERMISSION_MODE_COLORS[status.mode]}>⏵⏵ {status.mode} mode on</Text>
                  <Text dimColor> (shift+tab to cycle)</Text>
                </>
              )
              : null}
            {/* Plan mode trails the preset segment, separated like the panel
                hints: the two axes hold at once, both worth seeing. */}
            {status.planMode === true
              ? (
                <>
                  {status.mode !== undefined ? <Text dimColor> · </Text> : null}
                  <Text color={PLAN_MODE_COLOR}>plan mode</Text>
                </>
              )
              : null}
            {/* The jobs summary trails the collaboration axes: it is session
                state, not a mode, and its selected form is the top rung of
                the ↓ ladder (the panels follow below it). */}
            {jobs !== undefined && (status.mode !== undefined || status.planMode === true)
              ? <Text dimColor> · </Text>
              : null}
            {jobs === undefined ? null : <JobsSegment summary={jobs} />}
          </Text>
        )
        : null}
    </Box>
  )
}

/** The persistent welcome block: title, model, and cwd. */
export function WelcomeBlock({
  status,
}: {
  status: StatusInfo | undefined
}): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="#a5d8ff" paddingX={1} marginBottom={1}>
      <Text bold>DeepSeek Harness — Terminal</Text>
      <Text dimColor>model: {status?.model ?? '?'}</Text>
      <Text dimColor>cwd: {status === undefined ? '' : shortenCwd(status.cwd)}</Text>
    </Box>
  )
}

/**
 * The approval question as the screen-bottom panel: while it waits it replaces
 * the input box, the status bar, and the side panels (the bar stays mounted
 * but renders nothing — it owns the single stdin listener and routes the
 * question's keys). The leading rule and the `<Tool> command` title wear the
 * shared highlight tint; the invocation leads and the asker's reason follows,
 * hanging-indented to one column; the selected option sits behind a ❯ marker
 * in the same tint, every other row dim. No closing rule at the screen
 * bottom — a marginBottom row keeps the Esc hint off the last line.
 */
export function ApprovalPanel({
  overlay,
  selected,
  width,
}: {
  overlay: Extract<Overlay, { kind: 'approval' }>
  /** The arrow-selected option: 0 = Yes, 1 = No. */
  selected: number
  width: number
}): React.JSX.Element {
  const options = ['1. Yes', '2. No']
  // The invocation leads, the asker's reason follows — both hanging-indented
  // to the same column, wrapped by display width so CJK reasons stay aligned.
  const indent = '   '
  const budget = Math.max(0, width - stringWidth(indent))
  const detailLines = overlay.detail === undefined ? [] : wrapToWidth(overlay.detail, budget)
  const reasonLines = overlay.reason === undefined ? [] : wrapToWidth(overlay.reason, budget)
  // The bottom margin keeps the Esc hint off the very last screen row, the
  // same one-row gap the status bar's marginBottom provides when it is up.
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color="#a5d8ff">{'─'.repeat(width)}</Text>
      <Text color="#a5d8ff"> {toolLabel(overlay.toolName)} command</Text>
      {/* Breathing room between the title and the invocation block, matching
          the discovery-panel convention. */}
      <Text> </Text>
      {detailLines.map((line, index) => <Text key={`detail-${index}`}>{indent}{line}</Text>)}
      {reasonLines.map((line, index) => <Text key={`reason-${index}`} dimColor>{indent}{line}</Text>)}
      <Text> </Text>
      <Text> Do you want to proceed?</Text>
      {options.map((label, index) => index === selected
        ? <Text key={label} color="#a5d8ff"> ❯ {label}</Text>
        : <Text key={label} dimColor>   {label}</Text>)}
      <Text> </Text>
      <Text dimColor> Esc to cancel</Text>
    </Box>
  )
}

/**
 * One ask_user_question batch, rendered wizard-style over a step bar (the
 * Claude Code pattern): every question owns a step plus a terminal Submit
 * step, ←/→/Tab walks the bar, and the current step's question renders below
 * with numbered options (❯ cursor, ☑/☐ for multi-select) or a free-text
 * draft line. Confirmed steps wear ✔ on the bar, unconfirmed ☐. The driver
 * owns the batch; the TuiApp owns the step index and per-question drafts.
 * The panel owns the screen bottom exactly like the approval panel — the
 * input bar renders nothing beneath it.
 */
export function QuestionPanel({
  questions,
  index,
  drafts,
  submitSelected,
  width,
}: {
  questions: readonly QuestionItem[]
  /** The current step: a question index, or `questions.length` for Submit. */
  index: number
  /** Per-question wizard state, in batch order. */
  drafts: readonly QuestionDraft[]
  /** The Submit step's ↑↓ choice: 0 = submit, 1 = cancel. */
  submitSelected: number
  width: number
}): React.JSX.Element {
  const onSubmit = index >= questions.length
  const question = onSubmit ? undefined : questions[index]
  const draft = onSubmit ? undefined : drafts[index]
  const indent = '   '
  const budget = Math.max(0, width - stringWidth(indent))
  // The step bar: one cell per question (☒ confirmed, ☐ open; the current
  // step wears ❯ and the highlight) then the Submit step. Labels shorten to
  // the question's header when it has one, else the leading columns of the
  // question text, so a wide batch stays one physical row.
  const stepLabel = (q: QuestionItem): string =>
    truncateToWidth(q.header ?? q.question, 8)
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color="#a5d8ff">{'─'.repeat(width)}</Text>
      <Text>
        {questions.map((q, i) => {
          const confirmed = drafts[i]?.confirmed === true
          const isCurrent = i === index
          const mark = confirmed ? <Text color="green">☒</Text> : <Text dimColor>☐</Text>
          return (
            <Text key={q.id}>
              {isCurrent ? <Text color="#a5d8ff"> ❯ </Text> : <Text> </Text>}
              {mark}
              <Text {...(isCurrent ? { color: '#a5d8ff' } : {})}> {stepLabel(q)} </Text>
            </Text>
          )
        })}
        <Text> </Text>
        {onSubmit
          ? <Text color="#a5d8ff">❯ ✔ Submit</Text>
          : <Text>✔ Submit</Text>}
      </Text>
      {onSubmit
        ? <QuestionReview questions={questions} drafts={drafts} submitSelected={submitSelected} indent={indent} budget={budget} />
        : question !== undefined && (
          <QuestionStep question={question} draft={draft} indent={indent} budget={budget} width={width} />
        )}
    </Box>
  )
}

/** One question's drafted answer as review text: the option label(s) or the
 *  free-text draft; anything unconfirmed (or blank) reads as a skip. */
function questionReviewAnswer(question: QuestionItem, draft: QuestionDraft | undefined): string {
  if (draft === undefined || !draft.confirmed) return '(no answer — skipped)'
  const options = question.options ?? []
  if (options.length > 0) {
    if (question.multiSelect === true) {
      return draft.multiSelected.length === 0 ? '(nothing selected — skipped)' : draft.multiSelected.join(', ')
    }
    return options[draft.confirmedIndex ?? draft.optionSelected]?.label ?? '(no answer — skipped)'
  }
  const trimmed = draft.text.trim()
  return trimmed === '' ? '(no answer — skipped)' : trimmed
}

/** The Submit step's review: only the answered questions (each with its
 *  drafted answer in green), an ⚠ line when some questions are still
 *  unanswered, then the submit/cancel choice — the Claude Code confirmation
 *  pattern, so the batch is inspected as a whole before it resolves the
 *  model's tool call. */
function QuestionReview({
  questions,
  drafts,
  submitSelected,
  indent,
  budget,
}: {
  questions: readonly QuestionItem[]
  drafts: readonly QuestionDraft[]
  submitSelected: number
  indent: string
  budget: number
}): React.JSX.Element {
  // Only confirmed questions are listed; the rest are "skipped" and flagged by
  // the warning below rather than shown as empty rows.
  const answered = questions
    .map((question, i) => ({ question, draft: drafts[i] }))
    .filter((entry): entry is { question: QuestionItem; draft: QuestionDraft } => entry.draft?.confirmed === true)
  const unanswered = questions.length - answered.length
  return (
    <>
      <Text> </Text>
      <Text>{indent}Review your answers</Text>
      {unanswered > 0
        ? (
          <>
            <Text> </Text>
            <Text color="#ffd43b">{indent}⚠ You have not answered all questions</Text>
          </>
        )
        : null}
      <Text> </Text>
      {answered.map(({ question, draft }) => (
        <Box key={question.id} flexDirection="column">
          <Text>{indent}● {truncateToWidth(question.question, budget)}</Text>
          <Text color="#51cf66">{indent}  → {questionReviewAnswer(question, draft)}</Text>
        </Box>
      ))}
      <Text> </Text>
      <Text>{indent}Ready to submit your answers?</Text>
      <Text> </Text>
      {['Submit answers', 'Cancel'].map((label, i) => {
        // The number is always dim; the cursor row's ❯ and label turn light
        // blue, while an unselected label stays plain white (never dim — only
        // its number is).
        const isCursor = i === submitSelected
        return (
          <Text key={label}>
            {indent}{isCursor ? <Text color="#a5d8ff">❯</Text> : <Text> </Text>}
            <Text dimColor> {i + 1}.</Text>
            {isCursor ? <Text color="#a5d8ff"> {label}</Text> : <Text> {label}</Text>}
          </Text>
        )
      })}
      <Text> </Text>
      <Text dimColor>{indent}↑/↓ to select · Enter to confirm · ←/→ to review answers · Esc to cancel</Text>
    </>
  )
}

/** The current step's question body: header, question text, detail, then the
 *  numbered option menu or the free-text draft line, and the step's key hint. */
function QuestionStep({
  question,
  draft,
  indent,
  budget,
  width: _width,
}: {
  question: QuestionItem
  draft: QuestionDraft | undefined
  indent: string
  budget: number
  width: number
}): React.JSX.Element {
  const options = question.options ?? []
  const hasOptions = options.length > 0
  const selected = draft?.optionSelected ?? 0
  const multiSelected = draft?.multiSelected ?? []
  const textDraft = draft?.text ?? ''
  const questionLines = wrapToWidth(question.question, budget)
  const detailLines = question.detail === undefined ? [] : wrapToWidth(question.detail, budget)
  return (
    <>
      {/* The header is already shown as this step's cell on the step bar, so
          the body leads straight into the question text — no repeated eyebrow,
          just one breathing row under the bar. */}
      <Text> </Text>
      {questionLines.map((line, i) => <Text key={`q-${i}`}>{indent}{line}</Text>)}
      {detailLines.length === 0 ? null : (
        <>
          <Text> </Text>
          {detailLines.map((line, i) => <Text key={`d-${i}`} dimColor>{indent}{line}</Text>)}
        </>
      )}
      <Text> </Text>
      {hasOptions
        ? options.map((option, i) => {
          // One row = `❯ 1. [✔] label` for a multi-select question (the
          // bracket checkbox after the number is the at-a-glance "takes
          // several" signal, checked rows green) or `❯ 1. label ✔` for a
          // single-select one (the trailing ✔ marks the index locked in at
          // confirm time, never the live cursor). The number is always dim;
          // the label is light green once chosen, light blue while the cursor
          // sits on it, plain white otherwise; the description line is always
          // dim, indented to sit under the label in both layouts.
          const isCursor = i === selected
          const isMulti = question.multiSelect === true
          const checked = isMulti && multiSelected.includes(option.label)
          const chosen = isMulti ? checked : draft?.confirmedIndex === i
          const labelColor = chosen ? '#51cf66' : isCursor ? '#a5d8ff' : undefined
          // Multi rows carry the extra `[✔] ` checkbox (4 columns), so their
          // description indent grows to stay under the label.
          const descIndent = isMulti ? `${indent}         ` : `${indent}     `
          return (
            <Box key={option.label} flexDirection="column">
              <Text>
                {indent}
                {isCursor ? <Text color="#a5d8ff">❯</Text> : <Text> </Text>}
                <Text dimColor> {i + 1}.</Text>
                {isMulti
                  ? checked ? <Text color="green"> [✔]</Text> : <Text dimColor> [ ]</Text>
                  : null}
                <Text {...(labelColor === undefined ? {} : { color: labelColor })}> {option.label}</Text>
                {!isMulti && chosen ? <Text color="green"> ✔</Text> : null}
              </Text>
              {option.description === undefined ? null : (
                <Text dimColor>{descIndent}{option.description}</Text>
              )}
            </Box>
          )
        })
        : (
          <Box>
            <Text>{indent}❯ {textDraft}<Text>█</Text></Text>
          </Box>
        )}
      <Text> </Text>
      <Text dimColor>
        {indent}{hasOptions
          ? `${question.multiSelect === true ? '↑/↓ to select · space to check · ' : '↑/↓ to select · '}Enter to confirm · ←/→ to switch question · Esc to skip all`
          : 'Enter to submit · ←/→ to switch question · Esc to skip all'}
      </Text>
    </>
  )
}

/**
 * Narrow a question batch to a plan review, or undefined to leave it to the
 * generic question flow — the web client's planReviewOf. It accepts one
 * question carrying the plan markdown as its detail and a named approve option,
 * with at most one alternative and no multi-select; larger choices stay generic.
 * The narrowed view keeps the asker's own option labels (an answer must carry
 * one verbatim) and the logged plan-call id; the control bar's display copy is
 * the terminal's own fixed text, like the web client's localized buttons.
 */
export function planReviewOf(questions: readonly QuestionItem[]): PlanReviewNarrowed | undefined {
  if (questions.length !== 1) return undefined
  const question = questions[0]
  const intent = question.intent
  if (intent?.kind !== 'plan-review' || question.detail === undefined) return undefined
  if (question.multiSelect === true) return undefined
  const options = question.options ?? []
  if (options.length > 2) return undefined
  const approve = options.find(option => option.label === intent.approve)
  if (approve === undefined) return undefined
  const decline = options.find(option => option.label !== intent.approve)
  return {
    id: question.id,
    plan: question.detail,
    ...intent.callId === undefined ? {} : { callId: intent.callId },
    approveLabel: intent.approve,
    ...decline === undefined ? {} : { declineLabel: decline.label },
  }
}

/** The control bar's fixed display copy (the reference wording, DSH-branded);
 *  the submitted answer still carries the asker's own option labels. */
const PLAN_LEAD = 'DSH has written up a plan and is ready to execute. Would you like to proceed?'
const PLAN_APPROVE_ROW = 'Yes'
const PLAN_FEEDBACK_ROW = 'Tell DSH what to change'

/**
 * The plan-review control bar at the screen bottom, the reference layout: a
 * plain-white lead asks whether to proceed, `❯ 1. Yes` approves, and row 2 IS the
 * feedback input (the reference's input-row pattern, no open step): the row
 * reads dim like a placeholder at rest, the ❯ landing on it starts the caret
 * at the line head ahead of the placeholder text, and the first typed
 * character replaces the placeholder with the live draft. Enter there submits
 * the keep-planning answer with the draft as its custom text (an empty draft
 * refuses Enter), and Esc keeps planning without feedback from any row. The
 * plan document renders in the transcript window above, never down here.
 */
export function PlanReviewPanel({
  review,
  selected,
  feedback,
  width,
}: {
  review: PlanReviewNarrowed
  /** The arrow-selected decision: 0 = approve, 1 = the feedback input row. */
  selected: number
  /** The in-progress feedback text. */
  feedback: string
  width: number
}): React.JSX.Element {
  const hasDecline = review.declineLabel !== undefined
  const rows = hasDecline ? [PLAN_APPROVE_ROW, PLAN_FEEDBACK_ROW] : [PLAN_APPROVE_ROW]
  const leadLines = wrapToWidth(PLAN_LEAD, Math.max(0, width - 1))
  // The input row is live exactly while the ❯ sits on it — there is no
  // separate opened state; selection is the mode.
  const inputLive = hasDecline && selected === rows.length - 1
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color="#a5d8ff">{'─'.repeat(width)}</Text>
      <Text> </Text>
      {leadLines.map((line, i) => <Text key={`lead-${i}`}> {line}</Text>)}
      <Text> </Text>
      {rows.map((row, i) => {
        const isCursor = i === selected
        const isInput = hasDecline && i === rows.length - 1
        return (
          <Text key={row}>
            {isCursor ? <Text color="#a5d8ff"> ❯</Text> : <Text>  </Text>}
            <Text dimColor> {i + 1}.</Text>
            {isInput
              ? inputLive
                ? (
                  <>
                    {/* Live input: the caret leads at the line head while the
                        draft is empty (the dim placeholder still reads right
                        after it); the first typed character replaces the
                        placeholder and carries the caret from then on. */}
                    <Text> {feedback === '' ? '█' : `${feedback}█`}</Text>
                    {feedback === '' ? <Text dimColor>{PLAN_FEEDBACK_ROW}</Text> : null}
                  </>
                )
                : <Text dimColor> {PLAN_FEEDBACK_ROW}</Text>
              : <Text {...(isCursor ? { color: '#a5d8ff' } : {})}> {row}</Text>}
          </Text>
        )
      })}
      <Text> </Text>
      <Text dimColor>
        {inputLive
          ? ' type feedback · Enter to submit with feedback · Esc to keep planning'
          : ' ↑/↓ to select · Enter to confirm · Esc to keep planning'}
      </Text>
    </Box>
  )
}

/** Lines one queued echo shows before eliding the rest with a hint row. */
const ECHO_MAX_LINES = 3

/**
 * The optimistic echoes of messages submitted while a step was in flight.
 * Rendered dimmed and without the committed user background so a steered
 * message reads as pending; each is removed once its durable user/message
 * frame lands in the transcript above. Echoes cap at ECHO_MAX_LINES so a
 * pasted message cannot squeeze the transcript window.
 */
export function PendingUserEchoes({ items }: { items: readonly PendingUserEcho[] }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      {items.map(item => {
        const lines = item.text.split('\n')
        const hidden = Math.max(0, lines.length - ECHO_MAX_LINES)
        const visible = lines.slice(0, ECHO_MAX_LINES)
        return (
          <Box key={item.id} flexDirection="column" marginBottom={1}>
            {visible.map((line, index) => (
              <Text key={index} dimColor>{index === 0 ? '❯ ' : '  '}{line}</Text>
            ))}
            {hidden > 0 ? <Text dimColor>  … {hidden} more lines</Text> : null}
            <Text dimColor>  (steering — runs at the next step boundary)</Text>
          </Box>
        )
      })}
    </Box>
  )
}

/** Todos beyond this cap are elided with a hint row, keeping the chrome band
 *  bounded so the transcript window always keeps a usable height. */
const PLAN_MAX_TODOS = 10

/** The standing todo plan as a checklist panel above the stream; the tail
 *  (most recent) todos win when the list exceeds the cap.
 *
 *  Collapsed — the default — the panel shows only the work that is still
 *  open and closes with a dim `… N completed` count, so a long finished list
 *  never crowds the transcript. A click on the panel reveals every item in
 *  its original order; a second click folds it back. */
export function PlanPanel({
  todos,
  expanded,
  panelRef,
}: {
  todos: FrameState['plan'] & object
  /** The click opened the panel: every item shows, finished ones included. */
  expanded: boolean
  /** Registers the panel's element so the renderer can hit-test a click
   *  against its measured rows. */
  panelRef?: ((el: unknown) => void) | undefined
}): React.JSX.Element {
  const completed = todos.filter(todo => todo.status === 'completed').length
  // Collapsed, the finished items leave the list and the hint row counts
  // them. A plan with nothing finished has nothing to hide, so the list is
  // the same in either state (and the renderer makes it a no-op target).
  const shown = expanded || completed === 0
    ? todos
    : todos.filter(todo => todo.status !== 'completed')
  const hidden = Math.max(0, shown.length - PLAN_MAX_TODOS)
  const visible = shown.slice(-PLAN_MAX_TODOS)
  return (
    // The two-column lead puts the Todos header on the panels' shared header
    // column (Teammates / Tasks / Workflow / Goal).
    <Box ref={panelRef} flexDirection="column" marginBottom={1} paddingLeft={2}>
      {/* The header reads like its siblings' — `Agent Team · N members`,
          `Agent Team · N tasks` — with the label in the shared light blue and
          the count dim. It counts the plan's total in either state: a census,
          not a viewport of the list below it. */}
      <Text>
        <Text color="#a5d8ff">Todos</Text>
        <Text dimColor> · {todos.length} {todos.length === 1 ? 'item' : 'items'}</Text>
      </Text>
      {hidden > 0 ? <Text dimColor>⎿  … {hidden} earlier</Text> : null}
      {visible.map((todo, index) => {
        const mark = todo.status === 'completed'
          ? <Text color="green">✔</Text>
          : todo.status === 'in_progress'
            ? <Text color="#a5d8ff">◼</Text>
            : <Text dimColor>◻</Text>
        // The first line carries the `⎿` connector at column two —
        // absolutely aligned with the transcript's tool output connectors
        // (the panel's padding supplies the indent); continuations align
        // under its text (`⎿  ` is three display columns). The connector is
        // dim like every other connector in the project; dim is scoped to
        // its own Text so it does not mute the colored status markers. The
        // item's own text reads at the transcript body's foreground — the
        // list is content, not chrome, and a dim line of text is work to read.
        const prefix = index === 0 && hidden === 0 ? '⎿  ' : '   '
        return <Text key={index}><Text dimColor>{prefix}</Text>{mark} <Text>{todo.content}</Text></Text>
      })}
      {!expanded && completed > 0
        ? <Text dimColor>{`     … ${completed} completed`}</Text>
        : null}
    </Box>
  )
}

/** Whether a click on the plan panel would reveal anything: with no finished
 *  item the collapsed and expanded lists are identical. */
export function planPanelIsExpandable(todos: readonly { status: string }[] | undefined): boolean {
  return todos !== undefined && todos.some(todo => todo.status === 'completed')
}

/** The goal's state as a plain predicate — `goal is ongoing` — one clause for
 *  each phase. The words are the web client's English dictionary: an active
 *  goal reads `ongoing` while the continuation switch is armed, `inactive`
 *  once it is off (someone must resume it). The bare armed/disarmed jargon
 *  never reaches the screen. */
export function goalStateLabel(goal: GoalPanelInfo): string {
  if (goal.phase === 'active') return goal.activation === 'armed' ? 'ongoing' : 'inactive'
  if (goal.phase === 'paused') return 'paused'
  if (goal.phase === 'blocked') return 'blocked'
  return 'complete'
}

/** The goal's run time, parenthesized and rendered only where the run length
 *  means something: while it is going, and once it has finished. A paused,
 *  inactive, or blocked goal has no running clock to report. A goal that has
 *  just been created (or whose creation time the projection did not carry)
 *  shows nothing rather than a misleading `(0s)`. */
function goalDuration(goal: GoalPanelInfo, now: number): string | undefined {
  // A disarmed goal is not running, so its clock would be a lie: only an
  // armed goal and a finished one have a run to report.
  const running = goal.phase === 'active' && goal.activation === 'armed'
  if (!running && goal.phase !== 'complete') return undefined
  if (goal.createdAt === undefined) return undefined
  const ms = now - goal.createdAt
  if (ms < 1000) return undefined
  return `(${formatElapsed(ms)})`
}

/** The goal's trailing clauses as plain pieces, so the rendered segment and the
 *  width measurement share one source: the optional duration, then — while
 *  blocked — the reason's code. */
function goalTail(goal: GoalPanelInfo, now: number): { duration?: string; reason?: string } {
  const duration = goalDuration(goal, now)
  const reason = goal.phase === 'blocked' && goal.blockedReason !== undefined ? goal.blockedReason.code : undefined
  return {
    ...duration === undefined ? {} : { duration },
    ...reason === undefined ? {} : { reason },
  }
}

/** The goal as the last segment of the footer's session line: the state as a
 *  predicate (`goal is ongoing (2m 15s)`), and — while blocked — the reason's
 *  code. No glyph: the word already carries the state. The objective and the
 *  round count stay out too — one belongs to the goal itself, the other would
 *  tick every second and pull the eye away from the session facts. */
export function GoalSegment({ goal }: { goal: GoalPanelInfo }): React.JSX.Element {
  // The clock re-reads on every render: the footer already repaints with the
  // heartbeat's animation, so the duration ticks without a timer of its own.
  const { duration, reason } = goalTail(goal, Date.now())
  return (
    <Text color="#a5d8ff">
      goal is {goalStateLabel(goal)}
      {duration === undefined ? null : <Text> {duration}</Text>}
      {reason === undefined ? null : <><Text dimColor> · </Text><Text dimColor>{reason}</Text></>}
    </Text>
  )
}

/** The same segment as plain text, for measuring it before letting it share a
 *  row. */
export function goalLineText(goal: GoalPanelInfo, now = Date.now()): string {
  const { duration, reason } = goalTail(goal, now)
  return `goal is ${goalStateLabel(goal)}`
    + (duration === undefined ? '' : ` ${duration}`)
    + (reason === undefined ? '' : ` · ${reason}`)
}


/** How many transcript rows the pill floats above the window's bottom. */
export const PILL_BOTTOM_ROWS = 1

/** The pill's label; exported so the renderer's click hit-test measures the
 *  exact string (and its centered band) the component paints. */
export const BACK_TO_BOTTOM_LABEL = ' ↓ Back to bottom (Enter/End) '

/** The scroll-away pill: the transcript sits off the live bottom, and Enter
 *  (empty buffer) or End returns to it. Absolutely positioned inside the
 *  transcript window, it never costs the window a layout row — a chrome row
 *  would shrink the window, bend the page step, and leave a page-up/page-down
 *  round trip short of the bottom; a negative margin drags the whole chrome
 *  band up with it and leaks window content onto the input rows. */
export function BackToBottomPill(): React.JSX.Element {
  return (
    <Box position="absolute" bottom={PILL_BOTTOM_ROWS} left={0} right={0} justifyContent="center">
      {/* The dsh-TUI badge recipe, dark-theme leg: accent-blue fill over
          deep warm-charcoal bold text, one-cell breathing inside the fill
          and two cells of clear padding around it. (The light-theme leg is
          #3F6CC4 over #F6F3ED.) Truecolor-corrected hosts only — on a plain
          256-color terminal the fill lands on the nearest cube entry. */}
      <Box paddingX={2}>
        <Text backgroundColor="#5E88CC" color="#22262E" bold>{BACK_TO_BOTTOM_LABEL}</Text>
      </Box>
    </Box>
  )
}

/** Braille-dot spinner cycled to animate the working marker: the terminal
 *  world's canonical busy indicator, a clockwise dot sweep. */
const HEARTBEAT_FRAMES = ['⠋', '⠙', '⠉', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const HEARTBEAT_INTERVAL_MS = 80

/** The step heartbeat: one label for the whole step — the model call and its tool executions. */
export function HeartbeatLine({ startedAt, tokens }: { startedAt: number; tokens: number | undefined }): React.JSX.Element {
  // Self-driven animation: cycle the spinner frame on an interval so the heartbeat
  // pulses — and the elapsed clock ticks — even while no session event arrives.
  // The timer is unref'd so it never holds the event loop open (tests exit cleanly).
  const [tick, setTick] = useState(0)
  React.useEffect(() => {
    const timer = setInterval(() => setTick(current => current + 1), HEARTBEAT_INTERVAL_MS)
    timer.unref()
    return () => { clearInterval(timer) }
  }, [])
  const glyph = HEARTBEAT_FRAMES[tick % HEARTBEAT_FRAMES.length]
  // The token figure is this turn's generated output, summed across its steps
  // (dsh only reports usage at step end), so it steps up per completed step and
  // resets when the next turn starts. The `↓` matches the panel's token marker.
  const tokenNote = tokens !== undefined && tokens > 0 ? ` · ↓ ${formatTokenCount(tokens)} tokens` : ''
  // One blank row of breathing room between the heartbeat and the input bar.
  return (
    <Box marginBottom={1}>
      <Text>
        <Text color="#a5d8ff">{glyph} Working…</Text> <Text dimColor>({formatElapsed(Date.now() - startedAt)}{tokenNote})</Text>
      </Text>
    </Box>
  )
}
