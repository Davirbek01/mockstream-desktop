// ============================================================================
// lockdown — secure exam mode (detect-and-flag) for the desktop shell.
// ----------------------------------------------------------------------------
// v1 is browser/Electron-feasible only: it does NOT attempt OS-level kernel
// blocking (alt-tab can't be truly prevented and shouldn't be). Instead it:
//
//   1. Kiosk fullscreen   — win.setFullScreen(true) + win.setKiosk(true) while
//                           an exam is active; restored on release.
//   2. Focus-loss flag    — counts window `blur` events during an exam and, when
//                           focus returns, pushes a warning + the running count
//                           to the renderer (via IPC → preload bridge) so the
//                           runner can display it (and, future, record it).
//   3. Escape-route block — swallows devtools/reload/view-source key combos via
//                           before-input-event, nulls the menu, auto-closes
//                           devtools, and suppresses Electron's default
//                           context-menu (the runner ships its own highlighter
//                           menu, which is untouched).
//
// Exam-active is detected from the URL (see isExamPath): a skill segment
// (reading|listening|writing|speaking) followed by a non-empty id, or a part-
// practice drill (/practice/<skill>/<id>?part=…|task=…, desktop 1.1.32). A
// drill's own chooser and review render on the same route (state swaps), so the
// runner also signals them: `lockdown:exam-finished` on the review/chooser and
// `lockdown:drill-started` when a drill opens from its chooser.
// `attachLockdown` wires the BrowserWindow up and returns a small controller so
// the rest of main can stay slim and testable.
// ============================================================================
import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron'
import { osPromptActive } from './osPrompt'

const EXAM_SKILLS = ['reading', 'listening', 'writing', 'speaking'] as const

/** True when the URL path is an active-exam route — a skill segment followed by
 *  a non-empty id, e.g. `/reading/cefr-12`, `/speaking/supabase:abc`. The picker
 *  (`/reading`), home (`/`) and results (`/results`) are NOT exam routes. Pure
 *  and unit-tested so the exam-active gate has no Electron dependency. */
export function isExamPath(pathname: string): boolean {
  if (!pathname) return false
  const { segs, query } = splitUrl(pathname)
  if (isPracticeSegs(segs)) return hasDrillSelector(query)
  if (segs.length < 2) return false
  const [skill, id] = segs
  return (EXAM_SKILLS as readonly string[]).includes(skill) && id.trim().length > 0
}

/** True for any part-practice route `/practice/<skill>/<id>` (query ignored) —
 *  the drill itself OR its in-route chooser/review. Used to validate the
 *  runner's `lockdown:drill-started` signal: it may only lock a practice page. */
export function isPracticePath(url: string): boolean {
  if (!url) return false
  return isPracticeSegs(splitUrl(url).segs)
}

/** Path segments + query of a full URL or a bare path (origin/hash stripped). */
function splitUrl(raw: string): { segs: string[]; query: string } {
  let path = raw
  const schemeIdx = path.indexOf('://')
  if (schemeIdx !== -1) {
    const afterScheme = path.slice(schemeIdx + 3)
    const slash = afterScheme.indexOf('/')
    path = slash === -1 ? '/' : afterScheme.slice(slash)
  }
  path = path.split('#')[0]
  const q = path.indexOf('?')
  const query = q === -1 ? '' : path.slice(q + 1)
  path = q === -1 ? path : path.slice(0, q)
  return { segs: path.split('/').filter(Boolean), query }
}

function isPracticeSegs(segs: string[]): boolean {
  return segs.length >= 3 && segs[0] === 'practice' &&
    (EXAM_SKILLS as readonly string[]).includes(segs[1]) && segs[2].trim().length > 0
}

/** A practice URL names its drill with ?part=N|p11 (reading/listening/speaking)
 *  or ?task=t11 (writing). Without one it opens the part chooser — not locked
 *  until a part is chosen (the runner's drill-started signal). */
function hasDrillSelector(query: string): boolean {
  if (!query) return false
  try {
    const sp = new URLSearchParams(query)
    return !!(sp.get('part') || '').trim() || !!(sp.get('task') || '').trim()
  } catch {
    return false
  }
}

export interface LockdownController {
  /** True while an exam route is engaged (kiosk + escape-block on). */
  readonly active: boolean
  /** Running count of focus-losses observed during the CURRENT exam session.
   *  Resets to 0 each time a new exam is entered. */
  readonly focusLossCount: number
  /** Re-evaluate exam-active from a navigation to `url` and engage/release. */
  handleNavigation(url: string): void
}

interface AttachOptions {
  /** Override the engage action (tests). Defaults to kiosk fullscreen. */
  engageWindow?: (win: BrowserWindow) => void
  /** Override the release action (tests). Defaults to exit kiosk/fullscreen. */
  releaseWindow?: (win: BrowserWindow) => void
  /** Who may send lockdown:exam-finished / lockdown:drill-started. index.ts
   *  passes the msApi runner check (runner window, top frame, runner origin).
   *  Default: only this window's own webContents. */
  allowSender?: (e: IpcMainEvent) => boolean
  /** Reload after a renderer crash (tests). Defaults to webContents.reload(). */
  reloadWindow?: (win: BrowserWindow) => void
  /** Clock for the crash-reload loop guard (tests). */
  now?: () => number
}

/** At most this many crash reloads per CRASH_WINDOW_MS (no reload loop). */
const MAX_CRASH_RELOADS = 3
const CRASH_WINDOW_MS = 60_000

/** Wire secure-exam lockdown onto a BrowserWindow. Returns a controller; main
 *  calls handleNavigation() from did-navigate / did-navigate-in-page. */
export function attachLockdown(
  win: BrowserWindow,
  ipcMain: IpcMain,
  opts: AttachOptions = {},
): LockdownController {
  let active = false
  let focusLossCount = 0
  // Set true on `blur` while an exam is active; on the next `focus` we know the
  // student returned to the window and surface the warning.
  let leftDuringExam = false

  const wc = win.webContents

  const engage = opts.engageWindow ?? ((w) => {
    try { w.setKiosk(true) } catch { /* platform may not support kiosk */ }
    try { w.setFullScreen(true) } catch { /* ignore */ }
  })
  const release = opts.releaseWindow ?? ((w) => {
    try { w.setKiosk(false) } catch { /* ignore */ }
    try { w.setFullScreen(false) } catch { /* ignore */ }
  })
  const allowSender = opts.allowSender ?? ((e: IpcMainEvent) => e.sender === wc)
  const reload = opts.reloadWindow ?? ((w) => { try { w.webContents.reload() } catch { /* ignore */ } })
  const now = opts.now ?? (() => Date.now())
  let crashReloads: number[] = []

  function pushState(): void {
    if (win.isDestroyed()) return
    wc.send('lockdown:state', { active, focusLossCount })
  }

  function engageLockdown(): void {
    if (active) return
    active = true
    focusLossCount = 0
    leftDuringExam = false
    engage(win)
    pushState()
  }

  function releaseLockdown(): void {
    if (!active) return
    active = false
    leftDuringExam = false
    release(win)
    pushState()
  }

  // --- Exam-active detection from navigation -------------------------------
  function handleNavigation(url: string): void {
    if (isExamPath(url)) engageLockdown()
    else releaseLockdown()
  }

  // --- Focus-loss detection + flag -----------------------------------------
  win.on('blur', () => {
    if (!active) return
    // An OS permission prompt (macOS microphone) is not leaving the exam.
    if (osPromptActive()) return
    leftDuringExam = true
    focusLossCount += 1
    // Keep the renderer's count fresh even before focus returns.
    pushState()
  })
  win.on('focus', () => {
    if (!active || !leftDuringExam) return
    leftDuringExam = false
    // Tell the runner to surface the on-screen warning toast with the count.
    if (!win.isDestroyed()) {
      wc.send('lockdown:focus-loss', { focusLossCount })
    }
  })

  // --- Block escape routes (only meaningful while an exam is active) -------
  wc.on('before-input-event', (event, input) => {
    if (!active) return
    if (input.type !== 'keyDown') return
    const key = (input.key || '').toLowerCase()
    const ctrl = input.control || input.meta
    const shift = input.shift
    // F12 (devtools), Ctrl+Shift+I/J/C (devtools/inspect), Ctrl+R / Ctrl+Shift+R
    // (reload), Ctrl+U (view-source).
    const isDevtools = key === 'f12' || (ctrl && shift && (key === 'i' || key === 'j' || key === 'c'))
    const isReload = ctrl && key === 'r'
    const isViewSource = ctrl && key === 'u'
    if (isDevtools || isReload || isViewSource) {
      event.preventDefault()
    }
  })

  // Auto-close devtools if they ever open during an exam.
  wc.on('devtools-opened', () => {
    if (active) wc.closeDevTools()
  })

  // Suppress Electron's default context menu (reload/inspect). The runner's own
  // highlighter menu is a DOM element and is unaffected by this main-side block.
  wc.on('context-menu', (event) => {
    if (active) event.preventDefault()
  })

  // Renderer can pull the current count on mount (banner first paint).
  ipcMain.handle('lockdown:get-count', () => focusLossCount)
  ipcMain.handle('lockdown:get-active', () => active)

  // The results view renders on the SAME route as the exam (state swap, no
  // navigation), so the URL-based gate above cannot see the exam end. The
  // runner sends this the moment results mount — without it the student sits
  // in kiosk fullscreen staring at their score (reported 2026-08-12: "have to
  // close the whole app after finishing a mock").
  ipcMain.on('lockdown:exam-finished', (e) => {
    if (!allowSender(e)) return
    releaseLockdown()
  })

  // Part practice (1.1.32): a drill opened from its in-route chooser is a state
  // swap too, so the runner says when one starts. Honoured only on a practice
  // route, so the signal can never lock home, a picker or the results page.
  ipcMain.on('lockdown:drill-started', (e) => {
    if (!allowSender(e)) return
    if (win.isDestroyed()) return
    if (isPracticePath(wc.getURL())) engageLockdown()
  })

  // --- Renderer crash / hang (1.1.32 hardening) -----------------------------
  // A dead renderer must never leave a kiosk window nobody can leave: release
  // first, then reload (the reload's navigation re-locks an exam/drill URL as
  // usual). A crash loop stops reloading after MAX_CRASH_RELOADS a minute.
  wc.on('render-process-gone', (_e, details) => {
    releaseLockdown()
    if (win.isDestroyed()) return
    if (details?.reason === 'clean-exit') return
    const t = now()
    crashReloads = crashReloads.filter((x) => t - x < CRASH_WINDOW_MS)
    if (crashReloads.length >= MAX_CRASH_RELOADS) return
    crashReloads.push(t)
    reload(win)
  })
  // A hung page: out of kiosk so the student can still reach the OS. When it
  // answers again it is locked again ONLY if it was locked when it hung and is
  // still on an exam/drill route — results/review keep the exam URL but were
  // released, and must stay released. (A drill locked by the runner's signal
  // has no ?part in its URL, so any practice route counts here.)
  let lockedWhenHung = false
  win.on('unresponsive', () => {
    lockedWhenHung = active
    releaseLockdown()
  })
  win.on('responsive', () => {
    const relock = lockedWhenHung
    lockedWhenHung = false
    if (!relock || win.isDestroyed()) return
    const url = wc.getURL()
    if (isExamPath(url) || isPracticePath(url)) engageLockdown()
  })

  // A fresh page (reload, crash reload) starts with the preload's mirror at
  // false; tell it the real state so the badge matches the kiosk.
  wc.on('did-finish-load', () => pushState())

  return {
    get active() { return active },
    get focusLossCount() { return focusLossCount },
    handleNavigation,
  }
}
