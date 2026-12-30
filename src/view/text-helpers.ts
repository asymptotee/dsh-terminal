/**
 * Pure string-formatting helpers shared by the view modules: display-width
 * padding/truncation/wrapping (CJK- and emoji-aware via string-width), the
 * elapsed-time and token-count formats, and small content transforms. No
 * React or ink here — these are plain functions of their inputs.
 * @module dsh-terminal/src/text-helpers
 */

import os from 'node:os'
import stringWidth from 'string-width'

/**
 * Pad content with spaces to exactly `width` display columns, so a background
 * color spans the whole row. Width is measured with string-width, so CJK and
 * emoji (double-width) pad to the true terminal column count; content already
 * at or past `width` is returned unchanged (never negative padding).
 * @param content - the text to pad.
 * @param width - the target display width in terminal columns.
 * @returns the content padded to `width` columns.
 */
export function padToWidth(content: string, width: number): string {
  return content + ' '.repeat(Math.max(0, width - stringWidth(content)))
}

/**
 * Truncate text to fit `maxWidth` display columns, appending `…` when cut.
 * Width is measured with string-width so CJK and emoji count correctly; text
 * already within budget is returned unchanged.
 * @param text - the text to truncate.
 * @param maxWidth - the maximum display width, including the ellipsis.
 * @returns the text, truncated to `maxWidth` columns with a trailing `…` if cut.
 */
export function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (stringWidth(text) <= maxWidth) return text
  let width = 0
  let out = ''
  for (const char of text) {
    const charWidth = stringWidth(char)
    if (width + charWidth > maxWidth - 1) break
    out += char
    width += charWidth
  }
  return out + '…'
}

/**
 * Wrap text into lines of at most `maxWidth` display columns, measured with
 * string-width so CJK and emoji wrap at their true width. Existing newlines
 * are honored; words are never hyphenated — a chunk longer than the budget
 * breaks at the budget like truncateToWidth's ellipsis point.
 * @param text - the text to wrap.
 * @param maxWidth - the column budget per line.
 * @returns the wrapped lines (at least one).
 */
export function wrapToWidth(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [text]
  const out: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    let width = 0
    for (const char of paragraph) {
      const charWidth = stringWidth(char)
      if (width + charWidth > maxWidth && line !== '') {
        out.push(line)
        line = ''
        width = 0
      }
      line += char
      width += charWidth
    }
    out.push(line)
  }
  return out
}

/**
 * Fold a possibly multiline invocation title into one physical line:
 * newlines become `; ` (shell one-liner reading), blank lines drop, ends
 * trim. Shared by the call line, the approval panel's detail row, and the
 * panel activity — raw newlines are zero-width to stringWidth and would
 * survive every width clamp, splitting one-row layouts.
 * @param title - the invocation title, possibly multiline.
 * @returns the one-line fold (possibly empty).
 */
export function foldInvocationLine(title: string): string {
  return title
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join('; ')
}

/**
 * The input box's top rule carrying the session title at its right end:
 * `──────  …  label ─`, exactly `width` display columns. The single trailing
 * `─` closes the rule after the label so the box still reads as framed
 * rather than as a rule that ran out. A label that would crowd the rule is
 * truncated with the shared ellipsis, and one with no room at all (a very
 * narrow terminal) leaves the plain rule — the rule never overflows the
 * width, because an overlong row wraps and breaks the frame.
 * @param width - the terminal width in columns.
 * @param label - the session title; empty yields the plain rule.
 * @param minDashes - the fewest leading rule columns kept before the label.
 * @returns the rule text, exactly `width` columns wide.
 */
export function titledRule(width: number, label: string, minDashes = 2): string {
  if (width <= 0) return ''
  const plain = '─'.repeat(width)
  if (label === '') return plain
  // ` label ─` costs the label plus one space on either side of it.
  const budget = width - minDashes - 3
  if (budget <= 0) return plain
  const shown = truncateToWidth(label, budget)
  const lead = width - stringWidth(shown) - 3
  return `${'─'.repeat(Math.max(0, lead))} ${shown} ─`
}

/** Split newline-terminated content without a phantom trailing empty line. */
export function splitLines(text: string): readonly string[] {
  if (text === '') return []
  const parts = text.split('\n')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** Strip a single trailing newline; other newlines are untouched. */
export function trimNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

/** One row of a hunk's interleaved line diff. A context row is the same line
 *  on both sides and carries both numbers; a removed row has only the old
 *  number, an added row only the new one. */
export interface DiffRow {
  readonly sign: ' ' | '+' | '-'
  /** 1-based line number in the old text; absent on an added row. */
  readonly oldLine?: number
  /** 1-based line number in the new text; absent on a removed row. */
  readonly newLine?: number
  readonly text: string
}

/** Above this many grid cells the LCS table is skipped — a hunk that large is
 *  a rewrite, not an edit, and the plain old-then-new listing reads the same
 *  while costing nothing. 400 × 500 lines is already far past any real edit. */
const DIFF_LCS_CELL_LIMIT = 400_000

/**
 * Interleave one hunk's old and new text as a real line diff.
 *
 * The upstream presentation hands the UI each hunk's old and new sides but
 * drops the original line offsets, so the numbers here are hunk-relative: a
 * hunk starting at the top of the file shows its true line numbers, one from
 * the middle counts from 1. Deriving the offsets would need the whole before/
 * and-after images, which never cross the adapter boundary.
 *
 * `edit`'s oldString/newString usually share most of their lines, so the LCS
 * keeps the unchanged ones as context — a two-line change in a twenty-line
 * block reads as two changed rows, not a twenty-row delete-then-add. Past
 * {@link DIFF_LCS_CELL_LIMIT} the table is skipped and the sides list in full.
 * @param oldText - the hunk's before text.
 * @param newText - the hunk's after text.
 * @returns the rows in reading order, sharing common lines.
 */
export function unifiedDiffRows(oldText: string, newText: string): readonly DiffRow[] {
  const before = splitLines(oldText)
  const after = splitLines(newText)
  // A hunk with an absent side (a pure add or a pure delete) has nothing to
  // align against; the one-sided listing is already the diff.
  if (before.length === 0 || after.length === 0) return sideListing(before, after)
  if (before.length * after.length > DIFF_LCS_CELL_LIMIT) return sideListing(before, after)
  // Suffix lengths: lcs[i][j] is the LCS of before[i..] and after[j..], built
  // one row at a time from the bottom so only two rows are ever resident.
  const width = after.length + 1
  const table = new Uint32Array((before.length + 1) * width)
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[i * width + j] = before[i] === after[j]
        ? table[(i + 1) * width + (j + 1)]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + (j + 1)]!)
    }
  }
  const rows: DiffRow[] = []
  let oldLine = 1
  let newLine = 1
  let i = 0
  let j = 0
  // Forward walk through the table: a match is context, otherwise drop the old
  // side or take the new side, whichever the table says loses less.
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      rows.push({ sign: ' ', oldLine, newLine, text: before[i]! })
      i++
      j++
      oldLine++
      newLine++
    } else if (table[(i + 1) * width + j]! >= table[i * width + (j + 1)]!) {
      rows.push({ sign: '-', oldLine, text: before[i]! })
      i++
      oldLine++
    } else {
      rows.push({ sign: '+', newLine, text: after[j]! })
      j++
      newLine++
    }
  }
  for (; i < before.length; i++, oldLine++) rows.push({ sign: '-', oldLine, text: before[i]! })
  for (; j < after.length; j++, newLine++) rows.push({ sign: '+', newLine, text: after[j]! })
  return rows
}

/** The unaligned listing: every old line removed, then every new line added. */
function sideListing(before: readonly string[], after: readonly string[]): readonly DiffRow[] {
  return [
    ...before.map((text, index) => ({ sign: '-' as const, oldLine: index + 1, text })),
    ...after.map((text, index) => ({ sign: '+' as const, newLine: index + 1, text })),
  ]
}

/** How many lines one hunk adds and removes, from its interleaved rows. */
export function diffRowCounts(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.sign === '+') added += 1
    else if (row.sign === '-') removed += 1
  }
  return { added, removed }
}

/** Shorten a home-directory path to `~`: `/home/x/repo` -> `~/repo`. */
export function shortenCwd(cwd: string): string {
  const home = os.homedir()
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd
}

/** Compact token count: 63_000 -> `63k`, 786_400 -> `786.4k`, 1_048_576 -> `1M`. */
export function compactTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n >= 1_000_000) return `${parseFloat((n / 1_000_000).toFixed(1))}M`
  const k = parseFloat((n / 1000).toFixed(1))
  // 999_950 rounds to 1000k; promote it to the M unit so the value never reads
  // as `1000k`.
  return k < 1000 ? `${k}k` : `${parseFloat((n / 1_000_000).toFixed(1))}M`
}

/** `63k/786.4k (8%)` — used over the model window, with the fraction. */
export function formatContext(context: { used: number; window: number }): string {
  const percent = Math.round((context.used / context.window) * 100)
  return `${compactTokens(context.used)}/${compactTokens(context.window)} (${percent}%)`
}

/** A wall-clock duration as `45s`, `1m 26s`, or `2h 5m`. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** A token count as `812` or `11.1k`. */
export function formatTokenCount(tokens: number): string {
  return tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`
}

/** A wall-clock time in the Claude Code completion-summary style: `5:45 PM`. */
export function formatClock(time: number): string {
  const at = new Date(time)
  const hours = at.getHours()
  return `${hours % 12 || 12}:${String(at.getMinutes()).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`
}

/** The tool's display label, capitalized like Claude Code's tool names. */
export function toolLabel(name: string): string {
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}`
}
