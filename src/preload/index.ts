import { contextBridge, ipcRenderer } from 'electron'

// Mutable mirror of main's lockdown state, kept current by the `lockdown:state`
// IPC event so synchronous reads (window.desktop.lockdownActive) are cheap.
let lockdownActive = false
let focusLossCount = 0

ipcRenderer.on('lockdown:state', (_e, state: { active: boolean; focusLossCount: number }) => {
  lockdownActive = !!state?.active
  focusLossCount = state?.focusLossCount ?? focusLossCount
})

contextBridge.exposeInMainWorld('desktop', {
  // Lets the runner detect the packaged desktop shell so it can route the
  // Telegram bridge return through the allow-listed mockstream:// deep link
  // instead of the loopback origin (which the bridge rejects).
  isDesktop: true,
  appVersion: () => ipcRenderer.invoke('app:version'),
  platform: process.platform,

  /** Hardware-backed machine id (hashed in main). Used as the runner's device
   *  id so guest results history survives app-data clears / reinstalls.
   *  Resolves '' if the OS GUID can't be read (runner keeps its localStorage id). */
  machineId: (): Promise<string> => ipcRenderer.invoke('app:machineId'),

  /** Open an https link in the OS browser instead of a chromeless Electron
   *  window. Resolves false when the link was refused (not https, or an exam is
   *  active) so the caller can say so rather than look broken. */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('app:openExternal', url),
  /** Sign-out: wipe the localStorage of our centre websites framed in the app
   *  (Cambridge pages keep the last account's name, tests and timers). */
  clearSiteStorage: (): Promise<boolean> => ipcRenderer.invoke('app:clearSiteStorage'),

  // --- Native OS notifications -------------------------------------------
  /** Fire a native desktop notification. The main process shows an Electron
   *  Notification; clicking it focuses the window and (if `route` is given)
   *  navigates the runner to that path. Fire-and-forget. */
  notify(n: { title: string; body: string; route?: string }) {
    ipcRenderer.send('notify:show', n)
  },

  // --- Secure exam lockdown bridge ---------------------------------------
  /** True while an exam route is active (kiosk + escape-block engaged). Reads
   *  the locally-mirrored value updated by the `lockdown:state` event. */
  get lockdownActive() {
    return lockdownActive
  },
  /** Live flag (1.1.32): `lockdownActive` above is copied ONCE by contextBridge
   *  (always false in the page), so a screen mounting after main's state push
   *  — every exam/drill frame — reads the mirror through this function. */
  isLockdownActive: () => lockdownActive,
  /** Running focus-loss count for the current exam (mirrored locally). */
  getFocusLossCount: () => focusLossCount,
  // Results mounted → main releases the kiosk (see lockdown.ts).
  examFinished: () => ipcRenderer.send('lockdown:exam-finished'),
  // A part-practice drill opened from its chooser (same route) → main engages
  // the lockdown, as for a full exam (1.1.32; practice routes only).
  drillStarted: () => ipcRenderer.send('lockdown:drill-started'),

  /** One build, every centre. `centreApplied` runs on each launch (window +
   *  taskbar + Dock icon, title, tray); `centrePicked` runs the first launch
   *  after the student chose, and additionally writes the desktop shortcut
   *  that carries that centre's name and icon. */
  /** Clone apps only: download the shared app and install it over this one.
   *  Progress arrives on `migrate:progress`; the app quits when it installs. */
  startMigration: () => ipcRenderer.send('migrate:start'),
  onMigrationProgress(
    cb: (p: { phase: 'checking' | 'downloading' | 'installing' | 'error'; percent?: number; message?: string }) => void,
  ) {
    const handler = (
      _e: unknown,
      p: { phase: 'checking' | 'downloading' | 'installing' | 'error'; percent?: number; message?: string },
    ) => cb(p)
    ipcRenderer.on('migrate:progress', handler)
    return () => ipcRenderer.removeListener('migrate:progress', handler)
  },

  centreApplied: (centreId: string) => ipcRenderer.send('centre:applied', centreId),
  centrePicked: (centreId: string) => ipcRenderer.send('centre:picked', centreId),
  /** Subscribe to lockdown active/count changes. Returns an unsubscribe fn. */
  onLockdownState(cb: (state: { active: boolean; focusLossCount: number }) => void) {
    const handler = (_e: unknown, state: { active: boolean; focusLossCount: number }) => {
      lockdownActive = !!state?.active
      focusLossCount = state?.focusLossCount ?? focusLossCount
      cb(state)
    }
    ipcRenderer.on('lockdown:state', handler)
    return () => ipcRenderer.removeListener('lockdown:state', handler)
  },
  /** Subscribe to focus-loss events (student returned after leaving the window).
   *  The callback receives the running count. Returns an unsubscribe fn. */
  onFocusLoss(cb: (count: number) => void) {
    const handler = (_e: unknown, payload: { focusLossCount: number }) => {
      focusLossCount = payload?.focusLossCount ?? focusLossCount
      cb(focusLossCount)
    }
    ipcRenderer.on('lockdown:focus-loss', handler)
    return () => ipcRenderer.removeListener('lockdown:focus-loss', handler)
  },

  // --- CORS-free text fetch (main process) -------------------------------
  /** Fetch a text resource via the MAIN process (Node — no browser CORS). Used
   *  by the runner to load the scoring rubric (mock-stream.com/scoring-prompts.js),
   *  which sends no CORS header and is otherwise blocked from the 127.0.0.1
   *  origin. Main allow-lists the URL. Resolves null on any failure. */
  fetchText(url: string): Promise<string | null> {
    return ipcRenderer.invoke('net:fetchText', url)
  },

  // --- Support chat + 🚩 Muammo (main process, fixed allowlist) ---------
  /** One call to a named Supabase endpoint ('support-chat', 'muammo-report',
   *  'rpc:support_badge', 'rpc:my_muammo_list', 'rpc:muammo_admin_groups') with the user's own access
   *  token. Main refuses any other target. Resolves {status, json}; status 0 =
   *  network, 400 = refused. */
  msApi(req: { target: string; body: Record<string, unknown>; token: string; client?: string }): Promise<{ status: number; json: unknown }> {
    return ipcRenderer.invoke('ms:api', req)
  },
  /** PUT a JPEG data URL to the signed upload URL muammo-report returned. */
  msShotUpload(req: { url: string; dataUrl: string }): Promise<{ status: number; json: unknown }> {
    return ipcRenderer.invoke('ms:shotUpload', req)
  },
  /** PUT a 📎 picture (JPEG bytes ≤ 2 MB) to the student upload URL that
   *  support-chat {action:'upload_url'} returned. Main checks host + path. */
  msChatUpload(req: { url: string; bytes: Uint8Array }): Promise<{ status: number; json: unknown }> {
    return ipcRenderer.invoke('ms:chatUpload', req)
  },
  /** A JPEG picture of this window (≤ 1280 px, ≤ 600 KB) as a data URL, or null. */
  msCapture(): Promise<string | null> {
    return ipcRenderer.invoke('ms:capture')
  },

  // --- 📄 PDF without the Print dialog (main/pdf.ts) ----------------------
  /** This page as a PDF (print media), or null. */
  pdfFromPage(): Promise<Uint8Array | null> {
    return ipcRenderer.invoke('pdf:page')
  },
  /** A printable HTML sheet as a PDF (rendered with JavaScript off), or null. */
  pdfFromHtml(html: string): Promise<Uint8Array | null> {
    return ipcRenderer.invoke('pdf:html', html)
  },

  // --- Auto-update bridge ------------------------------------------------
  /** Subscribe to "a new version finished downloading and is ready to install".
   *  The runner shows an "Update ready — Restart to update" banner. Returns an
   *  unsubscribe fn. */
  onUpdateReady(cb: (info: { version: string }) => void) {
    const handler = (_e: unknown, info: { version: string }) => cb(info)
    ipcRenderer.on('update:downloaded', handler)
    return () => ipcRenderer.removeListener('update:downloaded', handler)
  },
  /** Apply the downloaded update now: the main process quits, installs it, and
   *  relaunches into the new version. Ignored by main while an exam is active. */
  restartToUpdate() {
    ipcRenderer.send('update:restart')
  },
  /** Subscribe to the startup update screen: `downloading` (with percent) while
   *  a version found just after launch comes down, `installing` right before the
   *  app restarts into it, `idle` when there is nothing to wait for. Returns an
   *  unsubscribe fn. */
  onUpdateProgress(cb: (p: { phase: 'downloading' | 'installing' | 'restarting' | 'idle'; version?: string; percent?: number; seconds?: number }) => void) {
    const handler = (_e: unknown, p: { phase: 'downloading' | 'installing' | 'restarting' | 'idle'; version?: string; percent?: number; seconds?: number }) => cb(p)
    ipcRenderer.on('update:progress', handler)
    return () => ipcRenderer.removeListener('update:progress', handler)
  },
  /** "Later" on that screen: no automatic restart; the update still installs on
   *  the next quit. */
  updateLater() {
    ipcRenderer.send('update:later')
  },
})
