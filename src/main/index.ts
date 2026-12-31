import { app, BrowserWindow, ipcMain, net, session, shell, Tray, Menu, nativeImage, systemPreferences, nativeTheme } from 'electron'
import { join, resolve as resolvePath } from 'node:path'
import { resolveRunnerTarget } from './runner-target'
import { loadRunnerConfig } from './config'
import { PREVIEW_RUNNER_PORT, RUNNER_PORT, startRunnerServer } from './runner-server'
import { extractTgAuthPayload, deepLinkArg } from './deeplink'
import { attachLockdown, isExamPath } from './lockdown'
import { duringOsPrompt } from './osPrompt'
import { attachOffsiteBack } from './offsiteBack'
import { attachFrameExit } from './frameExit'
import { attachNotifications, type NotificationsController } from './notifications'
import { attachAutoUpdater } from './updater'
import { attachMigration } from './migrate'
import { getMachineId } from './machineId'
import { attachMsApi, isRunnerSender } from './msApi'
import { attachPdf } from './pdf'
import { attachFramePrint } from './framePrint'
import {
  applyBootIdentity,
  attachCentreIdentity,
  centreIconImage,
  currentCentreId,
  currentBrandName,
  onCentreChange,
} from './centreIdentity'
import { TRAY_ICON_DATA_URL, BEK_TRAY_ICON_DATA_URL, RECORD_TRAY_ICON_DATA_URL, NINERS_TRAY_ICON_DATA_URL, GLOBAL_TRAY_ICON_DATA_URL, ACHIEVERS_TRAY_ICON_DATA_URL, MUZAFFARS_TRAY_ICON_DATA_URL, MAX_TRAY_ICON_DATA_URL } from './tray-icon'

const PROTOCOL = __BRAND_PROTOCOL__
const BRAND_NAME = __BRAND_NAME__

// Launched at OS login (Windows/macOS register the app with `--hidden`): start in
// the tray without showing a window so broadcasts/reminders arrive silently in
// the background until the user opens it from the tray.
const startHidden = process.argv.includes('--hidden')

let mainWindow: BrowserWindow | null = null
// The window that hosts the runner, set the moment it is created (before its
// first loadURL), unlike mainWindow, which is assigned only after
// createWindow() resolves. The support / Muammo IPC accepts only this window.
let runnerWindow: BrowserWindow | null = null
let tray: Tray | null = null
// True once the user really wants to quit (tray Quit / app.quit for update). Until
// then, closing the window only HIDES it to the tray so notifications keep coming.
let isQuitting = false
// The base URL the window is currently serving (local runner server or remote/
// env URL). Remembered so a Telegram deep link can re-navigate the SAME runner
// with the #tgAuthResult payload appended, triggering its mount-time completion.
let currentRunnerBaseUrl: string | null = null
let notifications: NotificationsController | null = null
// The active lockdown controller, hoisted so the auto-updater can ask whether an
// exam is in progress before applying a "Restart to update" request.
let lockdownController: ReturnType<typeof attachLockdown> | null = null

/** Build the URL to navigate the current runner to a route path (e.g.
 *  `/reading/123`). The runner uses BrowserRouter, so routes are real paths off
 *  the base URL's origin. Returns null when there's no served base URL (offline
 *  fallback file://) or the route is empty. */
function runnerRouteUrl(route: string | undefined): string | null {
  if (!route || !currentRunnerBaseUrl) return null
  try {
    const u = new URL(currentRunnerBaseUrl)
    u.hash = ''
    u.search = ''
    u.pathname = route.startsWith('/') ? route : `/${route}`
    return u.toString()
  } catch {
    return null
  }
}

/** The stored centre's icon, read once before the first window opens (see the
 *  AppUserModelID note in centreIdentity). */
let bootIcon: Electron.NativeImage | null = null

async function createWindow(): Promise<BrowserWindow> {
  const win = (runnerWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    // Native window chrome so users get the standard OS controls: minimize /
    // maximize (resize) / close on Windows & Linux, traffic lights on macOS.
    // (Exam lockdown still engages kiosk fullscreen, which hides the frame while
    // a test is active — see attachLockdown below.)
    frame: true,
    title: currentBrandName() || BRAND_NAME,
    ...(bootIcon ? { icon: bootIcon } : {}),
    // Start hidden when launched at login; otherwise reveal after we maximize so
    // the window never flashes at the default size first.
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep renderer timers (the notification poll) running while the window is
      // hidden/minimized to the tray, so broadcasts still surface in the bg.
      backgroundThrottling: false,
      // Chromium's PDF viewer for the runner's in-app PDF screen (an <iframe>
      // of the PDF) — without it the PDF only downloads (Windows QA r5 #2).
      plugins: true
    }
  }))

  // Fill the screen on launch (still resizable). F11 toggles true fullscreen;
  // Esc exits fullscreen.
  win.maximize()
  if (!startHidden) win.show()

  // Close-to-tray: the window keeps running in the background (so push broadcasts
  // + practice reminders still fire) until the user explicitly quits from the
  // tray. A real quit (tray Quit / auto-update relaunch) sets isQuitting first.
  win.on('close', (e) => {
    if (isQuitting) return
    e.preventDefault()
    win.hide()
  })
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen())
    } else if (input.key === 'Escape' && win.isFullScreen()) {
      win.setFullScreen(false)
    }
  })

  // No application menu — also strips the default reload/devtools accelerators.
  win.setMenu(null)

  // Keep the native title bar showing the brand — don't let the runner page's
  // <title> ("mockstream-runner") leak into the window chrome.
  win.on('page-title-updated', (e) => {
    e.preventDefault()
    win.setTitle(currentBrandName() || BRAND_NAME)
  })

  // One build serves every centre: the runner tells us which one the student
  // picked, and the window/taskbar icon, title, Dock icon and desktop shortcut
  // follow it. A clone build never sends these — it is pinned to its centre.
  attachCentreIdentity(win, ipcMain)

  // Secure exam lockdown: kiosk fullscreen + focus-loss flag + escape-route
  // blocking, engaged only while a real exam route is active (detect-and-flag).
  // Lockdown signals only from the runner itself (same check as msApi).
  const lockdown = attachLockdown(win, ipcMain, {
    allowSender: (e) => isRunnerSender(e, currentRunnerBaseUrl, (sender) => {
      const w = BrowserWindow.fromWebContents(sender)
      return !!w && !w.isDestroyed() && w === win
    }),
  })
  lockdownController = lockdown
  win.webContents.on('did-navigate', (_e, url) => lockdown.handleNavigation(url))
  win.webContents.on('did-navigate-in-page', (_e, url) => lockdown.handleNavigation(url))

  // Telegram sign-in return path when the bridge runs INSIDE this window:
  // startTelegramLogin navigates the window to <site>/tg-login.html, and the
  // bridge then bounces to mockstream://tg-auth#tgAuthResult=… via
  // location.replace / the "tap here" link. Chromium does NOT hand in-page
  // navigations to custom schemes over to the OS — without this listener the
  // navigation is silently swallowed and the user is stranded on the bridge
  // spinner. Intercept our own scheme and complete the login directly (no OS
  // round-trip, no second instance).
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(`${PROTOCOL}://`)) {
      e.preventDefault()
      handleDeepLink(url)
    }
  })
  // Same guard for target=_blank / window.open variants of the bounce.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`${PROTOCOL}://`)) {
      handleDeepLink(url)
      return { action: 'deny' }
    }
    // Telegram links (Help & support, the admin chat's Telegram line, a
    // centre's contact) belong in the Telegram app / the system browser, not
    // a chromeless Electron window showing t.me's web page. Never while an
    // exam is locked down.
    if (isTelegramLink(url)) {
      if (!lockdownController?.active) void shell.openExternal(url).catch(() => {})
      return { action: 'deny' }
    }
    return { action: 'allow' }
  })

  // Google / Telegram sign-in take the whole window off the runner, and there is
  // no toolbar: draw a "← Orqaga" button (plus Esc / Alt+←) on those pages.
  attachOffsiteBack(win, () => currentRunnerBaseUrl)

  // A framed site page (Speaking Plus …) leaving for the site's home goes back
  // into the app at once instead of drawing the website inside it.
  attachFrameExit(win)

  // A framed page's print() becomes a message to the runner (in-app PDF screen)
  // instead of the native Print dialog that blocked Quit on macOS (Mac QA r6 #2e).
  attachFramePrint(win)

  // Native notifications: new-published-mock toasts (renderer-driven) + a gentle
  // practice reminder. Reuses the lockdown controller's exam-active state to
  // suppress reminders during a test. Clicking a notification focuses the window
  // and (for a new-mock toast) navigates the runner to the mock's route.
  notifications?.dispose()
  notifications = attachNotifications(win, ipcMain, {
    isExamActive: () => lockdown.active,
    onActivate: (route) => {
      if (win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      // Never reload the page under a running exam: a toast shown on Home can be
      // clicked later (e.g. from the Action Center) after a test has started,
      // and the reload would end that test. Then the click only brings the
      // window to the front.
      let onExam = lockdown.active
      try { onExam = onExam || isExamPath(new URL(win.webContents.getURL()).pathname) } catch { /* keep */ }
      if (onExam) return
      const url = runnerRouteUrl(route)
      if (url) void win.loadURL(url)
    },
  })

  const config = loadRunnerConfig({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath
  })
  const target = resolveRunnerTarget({ online: net.isOnline(), config })

  // Safety net: if the main frame fails to load, drop to the offline fallback.
  const armFallback = (): void => {
    win.webContents.once('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame) win.loadFile(config.localFallback)
    })
  }

  if (target.type === 'bundled') {
    // Serve the bundled runner SPA from a local http server so BrowserRouter
    // (history routing) works — file:// would break deep links/refresh.
    try {
      const isPreviewApp = /preview/i.test(app.getName())
      const baseUrl = await startRunnerServer(target.target, isPreviewApp ? PREVIEW_RUNNER_PORT : RUNNER_PORT)
      currentRunnerBaseUrl = baseUrl
      armFallback()
      await win.loadURL(baseUrl)
    } catch {
      currentRunnerBaseUrl = null
      await win.loadFile(config.localFallback)
    }
  } else if (target.type === 'remote') {
    currentRunnerBaseUrl = target.target
    armFallback()
    await win.loadURL(target.target)
  } else {
    currentRunnerBaseUrl = null
    await win.loadFile(target.target)
  }

  return win
}

/** Handle an incoming `mockstream://` deep link. For the Telegram return we
 *  pull the tgAuthResult payload off the URL, focus the window, and re-navigate
 *  the SAME runner base URL with `#tgAuthResult=<payload>` appended. The runner
 *  completes the login on mount (AuthContext → completeTelegramLogin reads the
 *  payload off window.location.href), so the reload remounts and finishes it. */
function handleDeepLink(url: string | undefined | null): void {
  if (!url) return
  const payload = extractTgAuthPayload(url)
  if (!payload) return

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    if (currentRunnerBaseUrl) {
      // payload is already URL-encoded by the bridge; pass it through unchanged
      // so completeTelegramLogin sees the same base64url it would on web.
      const sep = currentRunnerBaseUrl.includes('#') ? '&' : '#'
      void mainWindow.loadURL(`${currentRunnerBaseUrl}${sep}tgAuthResult=${payload}`)
    }
  }
}

/** t.me / telegram.me (https) and tg: links — handed to the OS, never opened
 *  in an app window. */
function isTelegramLink(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol === 'tg:') return true
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase()
    return host === 't.me' || host === 'telegram.me' || host.endsWith('.t.me')
  } catch {
    return false
  }
}

/** Reveal + focus the main window from the tray / a notification click. */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  // Windows foreground-lock: a background process (tray click / re-launch) often
  // can't steal focus, so the window would appear BEHIND other windows or just
  // flash the taskbar. A brief alwaysOnTop toggle reliably pops it to the front.
  mainWindow.setAlwaysOnTop(true)
  mainWindow.focus()
  mainWindow.setAlwaysOnTop(false)
}

/** System-tray icon so the app keeps running (and receiving notifications) after
 *  the window is closed. Left-click opens the window; the menu offers Open/Quit. */
/** Tooltip + menu for whichever brand the app is currently wearing. */
function applyTrayBrand(name: string): void {
  if (!tray || tray.isDestroyed()) return
  tray.setToolTip(name)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Open ${name}`, click: () => showMainWindow() },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ]),
  )
}

function createTray(): void {
  if (tray) return
  const TRAY_BY_PROTOCOL: Record<string, string> = {
    mockstreambek: BEK_TRAY_ICON_DATA_URL,
    mockstreamrecord: RECORD_TRAY_ICON_DATA_URL,
    mockstreamniners: NINERS_TRAY_ICON_DATA_URL,
    mockstreamglobal: GLOBAL_TRAY_ICON_DATA_URL,
    mockstreamachievers: ACHIEVERS_TRAY_ICON_DATA_URL,
    mockstreammuzaffars: MUZAFFARS_TRAY_ICON_DATA_URL,
    mockstreammax: MAX_TRAY_ICON_DATA_URL,
  }
  const icon = nativeImage.createFromDataURL(
    TRAY_BY_PROTOCOL[__BRAND_PROTOCOL__] || TRAY_ICON_DATA_URL
  )
  // The shared build wears the picked centre from boot (applyBootIdentity), and
  // the runner's first `applied` message usually lands while createWindow is
  // still awaiting loadURL — before the listener below exists. Start from the
  // centre already worn so the tray is never stuck on the mic.
  const worn = currentCentreId() ? centreIconImage(currentCentreId()) : null
  tray = new Tray(worn ? worn.resize({ width: 16, height: 16 }) : icon)
  applyTrayBrand(currentBrandName() || BRAND_NAME)
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())

  // A student who picked Niners should find Niners in the tray as well, not the
  // shared build's name. Fires on every launch once a centre is stored.
  onCentreChange((centreId, name) => {
    applyTrayBrand(name)
    const img = centreIconImage(centreId)
    if (img && tray && !tray.isDestroyed()) {
      tray.setImage(img.resize({ width: 16, height: 16 }))
    }
  })
}

ipcMain.handle('app:version', () => app.getVersion())

// Hardware-backed machine id for the runner's device id (stable across app-data
// clears / reinstalls, unlike localStorage). Hashed in main; '' if unreadable.
ipcMain.handle('app:machineId', () => getMachineId())

// CORS-free text fetch for the runner's scoring rubric. The browser blocks
// reading mock-stream.com/scoring-prompts.js from the 127.0.0.1 origin (no CORS
// header), which broke AI grading on desktop. The main process (Node) has no
// CORS, so we fetch it here. Allow-listed to the scoring-prompts file only.
ipcMain.handle('net:fetchText', async (_e, url: unknown): Promise<string | null> => {
  if (typeof url !== 'string') return null
  let ok = false
  try {
    const u = new URL(url)
    ok = u.protocol === 'https:' && u.hostname === 'mock-stream.com' && u.pathname === '/scoring-prompts.js'
  } catch {
    return null
  }
  if (!ok) return null
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
})

// "Admin bilan aloqa" + 🚩 Muammo: a fixed table of four Supabase endpoints (no
// arbitrary URL), the signed screenshot upload, and a capture of the asking
// window. Only the runner itself may call them: the main frame of a page on the
// runner's own origin (not a sign-in page the window was sent to, not a
// window.open child, not an iframe). See main/msApi.ts.
attachMsApi(ipcMain, (e) => isRunnerSender(e, currentRunnerBaseUrl, (sender) => {
  const w = BrowserWindow.fromWebContents(sender)
  return !!w && !w.isDestroyed() && w === runnerWindow
}))

// 📄 PDF without the system Print dialog: the runner gets the bytes and shows
// them in its own PDF screen (main/pdf.ts). Same sender rule as above.
attachPdf(ipcMain, (e) => isRunnerSender(e, currentRunnerBaseUrl, (sender) => {
  const w = BrowserWindow.fromWebContents(sender)
  return !!w && !w.isDestroyed() && w === runnerWindow
}))

// Sign-out: the centre websites framed inside the app (Cambridge exam pages,
// Speaking Plus, battles) keep their own localStorage — the signed-in profile
// («Candidate: …»), unfinished tests and their timers. The runner cannot reach
// another origin's storage, so on sign-out it asks for it here and the next
// account starts clean. A fixed list of our own sites; 'origin-in-all-contexts'
// also reaches the copies Chromium keeps for those sites as embedded iframes.
const CENTRE_SITE_ORIGINS = [
  'https://mock-stream.com',
  'https://bekzodturgunovkx.com',
  'https://ninersacademy.com',
  'https://asrolingo.com',
  'https://muzaffarsenglish.com',
  'https://achieversmocks.com',
  'https://multilevelrecord.com',
  'https://multilevelmax.com',
].flatMap((o) => [o, o.replace('https://', 'https://www.')])

ipcMain.handle('app:clearSiteStorage', async (e): Promise<boolean> => {
  const ok = isRunnerSender(e, currentRunnerBaseUrl, (sender) => {
    const w = BrowserWindow.fromWebContents(sender)
    return !!w && !w.isDestroyed() && w === runnerWindow
  })
  if (!ok) return false
  try {
    await session.defaultSession.clearData({
      dataTypes: ['localStorage', 'indexedDB'],
      origins: CENTRE_SITE_ORIGINS,
      originMatchingMode: 'origin-in-all-contexts',
    })
    return true
  } catch {
    return false
  }
})

// Hand a link to the OS browser. setWindowOpenHandler allows window.open, which
// Electron answers with a bare BrowserWindow — no toolbar, no way back — so the
// runner's outbound links (the Telegram connect ticket, support, terms) used to
// strand the student inside a chromeless frame. Refused while an exam is
// active: a locked-down kiosk must not be able to pop a browser.
ipcMain.handle('app:openExternal', async (_e, url: unknown): Promise<boolean> => {
  if (typeof url !== 'string') return false
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return false
  } catch {
    return false
  }
  if (lockdownController?.active) return false
  try {
    await shell.openExternal(url)
    return true
  } catch {
    return false
  }
})

// Register the app as the handler for mockstream:// so Windows routes Telegram
// bridge returns (and the mobile-shared scheme) back to this app once installed.
// In dev (electron run via electron-vite) argv[1] is the entry script — pass the
// exec path + that arg so the scheme resolves to the running dev instance too.
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [resolvePath(process.argv[1])])
  }
} else {
  app.setAsDefaultProtocolClient(PROTOCOL)
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  // Windows delivers the deep link as a command-line arg to the second instance.
  app.on('second-instance', (_event, argv) => {
    // Re-launching (e.g. tapping the desktop icon) while the app is hidden to the
    // tray must SHOW the window — a hidden window can't be focused, so the old
    // restore()+focus() did nothing and the app looked like it wouldn't reopen.
    // showMainWindow() restores-if-minimized, shows, and focuses.
    showMainWindow()
    handleDeepLink(deepLinkArg(argv))
  })

  // macOS delivers the deep link via open-url (warm or cold start).
  app.on('open-url', (event, url) => {
    event.preventDefault()
    handleDeepLink(url)
  })

  app.whenReady().then(async () => {
    // Windows shows the AppUserModelId's app name/icon on notification toasts
    // AND on the taskbar button; it resolves both from the Start-menu shortcut
    // registered for that id. With no centre picked that is electron-builder's
    // appId and the installer's own shortcut; with one, it is that centre's id
    // and the shortcut the app wrote for it.
    bootIcon = applyBootIdentity()
    // The app opens LIGHT whatever the computer says (owner 2026-12-30); its own
    // dark mode is the runner's Settings switch (data-theme). Pinning Chromium's
    // prefers-color-scheme to light keeps every page — vendored web views
    // (writing prep), the exam lock card, the library — on the app's theme.
    nativeTheme.themeSource = 'light'
    // Grant the microphone to the bundled runner so the Speaking exam can record
    // (Electron denies media by default). The runner is our own bundled origin.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      const media = permission === 'media' || permission === 'audioCapture'
      if (!media) { cb(false); return }
      // macOS: the first request opens the system «Allow … microphone?» dialog,
      // which takes focus from the kiosk. Ask through systemPreferences inside
      // duringOsPrompt so lockdown does not record it as leaving the exam
      // (Mac QA 1.1.54: every new Mac user got a violation before Speaking).
      if (process.platform === 'darwin'
        && systemPreferences.getMediaAccessStatus('microphone') === 'not-determined') {
        duringOsPrompt(() => systemPreferences.askForMediaAccess('microphone'))
          .then(() => cb(true), () => cb(true))
        return
      }
      cb(true)
    })
    mainWindow = await createWindow()
    // Keep running in the system tray after the window is closed, and launch at
    // OS login (packaged only — never register the dev electron.exe). Combined,
    // broadcasts + reminders reach the user even with the window closed.
    createTray()
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] })
    }
    // Cold start via the link on Windows: the URL is in this instance's argv.
    handleDeepLink(deepLinkArg(process.argv))
    // Background auto-update (packaged Windows only; installs on next quit, or
    // immediately when the user clicks "Restart to update" outside an exam).
    attachAutoUpdater(() => mainWindow, () => !!lockdownController?.active)
    // A clone app's one-way trip onto the shared app (clone builds only ever
    // show the button; the channel is harmless everywhere else).
    attachMigration(() => mainWindow, () => !!lockdownController?.active)
  })

  // A real quit was requested (tray Quit, or the auto-updater relaunch) — let the
  // window 'close' handler through instead of hiding to tray.
  app.on('before-quit', () => {
    isQuitting = true
  })

  // macOS applies an update through Electron's native autoUpdater, which emits
  // 'before-quit-for-update' and NOT 'before-quit'. Without this line isQuitting
  // stayed false, the window's close handler hid the window instead of letting
  // it go, and the quit was cancelled: the app carried on running and the
  // download sat staged until the student quit by hand. Windows never showed it
  // — the NSIS path quits through app.quit(), which does emit 'before-quit'.
  app.on('before-quit-for-update', () => {
    isQuitting = true
  })

  app.on('window-all-closed', () => {
    // The window normally only hides (close-to-tray), so this fires only on a real
    // quit — honour it everywhere except macOS, where tray apps stay resident.
    if (process.platform !== 'darwin' && isQuitting) app.quit()
  })

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = await createWindow()
    } else {
      // Window exists but may be hidden in the tray — reveal it.
      showMainWindow()
    }
  })
}
