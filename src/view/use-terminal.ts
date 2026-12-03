/**
 * Terminal-size hooks shared by the view modules, with sane non-TTY fallbacks
 * so tests (ink-testing-library exposes `columns` but not `rows`) and piped
 * output degrade the same way ink's own viewport logic does.
 * @module dsh-terminal/src/use-terminal
 */

import { createContext, useContext } from 'react'
import { useStdout } from 'ink'

/**
 * The width a transcript subtree actually has. A column that shares the
 * screen with a side panel is narrower than the terminal, and every row inside
 * it — user echoes padded to full width, rules, wrapped prose — must measure
 * against the column it lives in, not the screen. Absent (the normal case),
 * consumers fall back to the terminal's own width.
 */
export const TerminalWidthContext = createContext<number | undefined>(undefined)

/** The width available where this hook runs: the enclosing column when one is
 *  scoped, else the terminal's, with a sane non-TTY fallback. */
export function useTerminalWidth(fallback = 80): number {
  const scoped = useContext(TerminalWidthContext)
  const { stdout } = useStdout()
  if (scoped !== undefined) return scoped
  return typeof stdout.columns === 'number' && stdout.columns > 0 ? stdout.columns : fallback
}

/**
 * The terminal size with sane non-TTY fallbacks. `rows` sizes the fullscreen
 * root layout; the fallback matches ink's own non-TTY default so tests and
 * piped output degrade the same way ink's viewport logic does.
 */
export function useTerminalSize(fallbackColumns = 80, fallbackRows = 24): { columns: number; rows: number } {
  const { stdout } = useStdout()
  const columns = typeof stdout.columns === 'number' && stdout.columns > 0 ? stdout.columns : fallbackColumns
  const rows = typeof stdout.rows === 'number' && stdout.rows > 0 ? stdout.rows : fallbackRows
  return { columns, rows }
}