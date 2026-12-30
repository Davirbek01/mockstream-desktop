// ============================================================================
// main/centreIdentity — wear the picked centre's face.
// ----------------------------------------------------------------------------
// One build now serves every centre (the runner asks the student which one on
// first entry). The shell still has to LOOK like that centre, and on Windows
// that is four different things with four different rules:
//
//   • window title — win.setTitle, live.
//   • Dock icon on macOS — app.dock.setIcon, live, but only while running (the
//     .app bundle icon itself is fixed; that is as far as macOS lets us go).
//   • the Start-menu / desktop icon — baked into the .exe at build time and NOT
//     changeable. So we write SHORTCUTS of our own instead, named after the
//     centre and carrying its .ico. The installer's own "Mock Stream" shortcut
//     is left alone: it is the one the uninstaller knows about.
//   • the TASKBAR button icon — the one that first surprised us. Windows groups
//     taskbar buttons by AppUserModelID and takes the button's icon from the
//     Start-menu shortcut registered for that id, NOT from win.setIcon. So a
//     centre needs its own AppUserModelID *and* a matching Start-menu shortcut
//     carrying its icon. The id can only be set before the first window opens,
//     so a pick restarts the app — which is what the Settings copy promises.
//     That same shortcut is what Windows toast notifications resolve, so the
//     notification name and icon follow the centre for free.
//
// The centre id arrives from the renderer, so it is validated against this map
// and the brand NAME is taken from here, never from the message.
// ============================================================================
import { app, nativeImage, shell, type BrowserWindow, type IpcMain } from 'electron'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EOL } from 'node:os'
import { join } from 'node:path'

/** The eight centres, shell-side. Mirrors the runner's config/brand.ts. */
export const CENTRE_NAMES: Record<string, string> = {
  mock_stream: 'Mock Stream',
  bek: 'Bekzods Multilevel',
  record: 'Multilevel Record',
  niners: 'Niners Academy',
  global: 'Global Education LC',
  achievers: 'Achievers Academy',
  muzaffars: "Muzaffar's English",
  max: 'Multilevel Max',
}

interface Stored {
  /** The centre the shell is wearing — read before the first window opens,
   *  because the AppUserModelID has to be set by then. */
  centre?: string
  /** Full paths of the shortcuts WE wrote, so we can take them back later. */
  shortcut?: string
  startMenu?: string
}

let currentName = ''
let currentId = ''
let bootAumid = ''
const listeners = new Set<(centreId: string, name: string) => void>()

/** The brand the window should be wearing right now — the picked centre's name
 *  once one is known, else '' so the caller keeps its build-time brand. */
export function currentBrandName(): string {
  return currentName
}

/** The centre id the shell is wearing right now ('' = the build's own brand).
 *  The tray reads it when it is created: the runner's first `applied` message
 *  can arrive before the tray exists, so a listener alone would miss it. */
export function currentCentreId(): string {
  return currentId
}

/** Called whenever the worn centre changes (the tray rebuilds on it). */
export function onCentreChange(cb: (centreId: string, name: string) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

function iconDir(): string {
  // Packaged: extraResources drops the folder beside the asar. Dev: the main
  // bundle lives in out/main, two levels under the repo root.
  return app.isPackaged
    ? join(process.resourcesPath, 'centre-icons')
    : join(__dirname, '../../build/centre-icons')
}

function statePath(): string {
  return join(app.getPath('userData'), 'centre-identity.json')
}

function readState(): Stored {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8')) as Stored
  } catch {
    return {}
  }
}

function writeState(s: Stored): void {
  try {
    writeFileSync(statePath(), JSON.stringify(s), 'utf8')
    // The uninstaller has to remove these too, and NSIS can neither read JSON
    // nor know about shortcuts it never created — so it is handed one full
    // path per line (build/installer.nsh reads this file).
    const list = join(app.getPath('userData'), 'centre-shortcuts.txt')
    const paths = [s.shortcut, s.startMenu].filter(Boolean) as string[]
    if (paths.length) writeFileSync(list, paths.join(EOL) + EOL, 'utf8')
    else rmSync(list, { force: true })
  } catch {
    /* a read-only profile just loses the ability to clean up the old shortcut */
  }
}

/** Windows forbids these in a file name; an apostrophe (Muzaffar's) is fine. */
function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '').trim() || 'Mock Stream'
}

/** The Preview app installs beside production and is built with the SAME
 *  Mock Stream flavor (same __BRAND_APP_ID__), so it must not share a single
 *  AppUserModelID or shortcut file with it: both apps wrote
 *  «Multilevel Record.lnk» with different ids, the last writer won, and the
 *  other app's taskbar button fell back to the exe's mic icon. */
function isPreviewApp(): boolean {
  try {
    return /preview/i.test(app.getName())
  } catch {
    return false
  }
}

/** The installer's own app id: electron-builder.preview.yml gives the Preview
 *  app `<id>.preview`, and its Start-menu shortcut carries that id. */
function baseAumid(): string {
  return isPreviewApp() ? `${__BRAND_APP_ID__}.preview` : __BRAND_APP_ID__
}

/** The AppUserModelID a centre's window, shortcuts and toasts share.
 *  Mock Stream keeps the plain app id, so the installer's own shortcut, its
 *  taskbar pin and its toasts all carry on untouched. */
export function aumidFor(centreId: string): string {
  return centreId && centreId !== 'mock_stream' ? `${baseAumid()}.${centreId}` : baseAumid()
}

/** The shortcut file name: the centre's name, plus « Preview» in the Preview
 *  app so it never overwrites the production app's shortcut. */
export function shortcutFileFor(name: string): string {
  return `${safeFileName(name)}${isPreviewApp() ? ' Preview' : ''}.lnk`
}

/** The shared (every-centre) build — the Mock Stream flavor, Preview included. */
function isUnifiedBuild(): boolean {
  return __BRAND_APP_ID__ === 'app.mockstream.desktop'
}

/** A fresh install of the shared build opens in Multilevel Record (runner
 *  adoptDefaultCentre, owner 2026-12-29), so the shell wears it from the first
 *  frame instead of the mic and a restart. */
export const DEFAULT_CENTRE = 'record'

/** The centre's icon as an image. null when the file is missing, so the caller
 *  keeps the build's own icon rather than showing nothing. */
export function centreIconImage(centreId: string): Electron.NativeImage | null {
  try {
    const png = join(iconDir(), `${centreId}.png`)
    if (!existsSync(png)) return null
    const img = nativeImage.createFromPath(png)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

/** Called once before the first window is created: adopt the stored centre's
 *  AppUserModelID and name, so the taskbar button, the toasts and the window
 *  are that centre's from the very first frame. Returns its icon, if any. */
/** The installer's own shortcuts («Mock Stream Preview.lnk» on the desktop and
 *  in the Start menu) must keep the BASE AppUserModelID. Windows QA 1.1.58 found
 *  the Start-menu one carrying the Record id with the exe's own (Mock Stream)
 *  icon: two shortcuts then claimed `…preview.record` and Windows took the
 *  generic one, so the taskbar showed the Mock Stream logo for Record. Put the
 *  base id back on any installer shortcut of this exe that carries another. */
function repairInstallerShortcuts(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return
  const file = `${isPreviewApp() ? 'Mock Stream Preview' : 'Mock Stream'}.lnk`
  const paths = [
    join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', file),
    join(app.getPath('desktop'), file),
  ]
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue
      const link = shell.readShortcutLink(path)
      if (!samePath(link.target, process.execPath)) continue
      if (link.appUserModelId === baseAumid()) continue
      shell.writeShortcutLink(path, 'update', { appUserModelId: baseAumid() })
    } catch {
      /* a locked or redirected profile: the centre's own shortcut still works */
    }
  }
}

export function applyBootIdentity(): Electron.NativeImage | null {
  repairInstallerShortcuts()
  const centreId = readState().centre || (isUnifiedBuild() ? DEFAULT_CENTRE : '')
  const name = CENTRE_NAMES[centreId]
  bootAumid = aumidFor(name ? centreId : '')
  app.setAppUserModelId(bootAumid)
  if (!name) return null
  currentName = name
  currentId = centreId
  const img = centreIconImage(centreId)
  // macOS ignores BrowserWindow's `icon`; the Dock is where a running app's
  // icon lives, and it must be set on the way up or the app wears the shared
  // brand until the renderer gets around to announcing.
  if (img) {
    try {
      app.dock?.setIcon(img)
    } catch {
      /* ignore */
    }
  }
  return img
}

/** Put this centre's shortcuts on the desktop and in the Start menu, and take
 *  back the ones we wrote for the previous centre. Mock Stream gets none: the
 *  installer already made those, and duplicates would only puzzle the student.
 *
 *  The Start-menu one is not decoration — it is what Windows reads for the
 *  taskbar button icon and for toast notifications. */
function syncShortcuts(centreId: string, name: string): void {
  const state = readState()
  const ico = join(iconDir(), `${centreId}.ico`)
  const own = centreId !== 'mock_stream'
  const file = shortcutFileFor(name)
  const desktopLink = own ? join(app.getPath('desktop'), file) : ''
  const startLink = own
    ? join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', file)
    : ''

  for (const [old, next] of [
    [state.shortcut, desktopLink],
    [state.startMenu, startLink],
  ]) {
    if (old && old !== next && ownsShortcut(old)) {
      try {
        rmSync(old, { force: true })
      } catch {
        /* the student may have moved or deleted it themselves — fine either way */
      }
    }
  }

  if (!own) {
    writeState({ centre: centreId })
    return
  }

  const options = {
    target: process.execPath,
    icon: existsSync(ico) ? ico : process.execPath,
    iconIndex: 0,
    description: name,
    appUserModelId: aumidFor(centreId),
  }
  const written: Stored = { centre: centreId }
  for (const [path, key] of [
    [desktopLink, 'shortcut'],
    [startLink, 'startMenu'],
  ] as const) {
    try {
      // 'create' overwrites a file that is already there (an older build's, or
      // one the other app wrote under the same name before names were split).
      shell.writeShortcutLink(path, 'create', options)
      written[key] = path
    } catch {
      /* OneDrive-redirected desktops and locked-down profiles can refuse this;
         the window title and icons still carry the centre. */
    }
  }
  writeState(written)
}

/** Windows paths compare without regard to case. */
function samePath(a: string | undefined, b: string): boolean {
  return !!a && a.toLowerCase() === b.toLowerCase()
}

/** Only take back a shortcut that still launches THIS exe: before the Preview
 *  app had its own names, it and production wrote the same file, and removing
 *  it would strip the other app's taskbar icon. */
function ownsShortcut(path: string): boolean {
  try {
    if (!existsSync(path)) return false
    return samePath(shell.readShortcutLink(path).target, process.execPath)
  } catch {
    return false
  }
}

/** True when this centre's Start-menu shortcut exists and carries its id. */
function shortcutHealthy(centreId: string, name: string): boolean {
  if (centreId === 'mock_stream') return true // the installer's own shortcut
  const state = readState()
  const expected = join(
    app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', shortcutFileFor(name),
  )
  if (state.startMenu !== expected || !existsSync(expected)) return false
  try {
    const link = shell.readShortcutLink(expected)
    return link.appUserModelId === aumidFor(centreId) && samePath(link.target, process.execPath)
  } catch {
    return false
  }
}

/** Wear a centre: window title, window icon, Dock icon, and — only when the
 *  student has just PICKED it — the shortcuts. Returns true when the identity
 *  changed in a way only a restart can finish (the AppUserModelID). */
export function applyCentre(win: BrowserWindow | null, centreId: string, picked: boolean): boolean {
  const name = CENTRE_NAMES[centreId]
  if (!name) return false // unknown id: ignore rather than half-apply it
  currentName = name
  currentId = centreId

  try {
    if (win && !win.isDestroyed()) win.setTitle(name)
  } catch {
    /* ignore */
  }

  const img = centreIconImage(centreId)
  if (img) {
    try {
      if (win && !win.isDestroyed()) win.setIcon(img)
      app.dock?.setIcon(img)
    } catch {
      /* ignore */
    }
  }

  if (!picked && process.platform === 'win32' && app.isPackaged) {
    // Every launch: repair the Start-menu shortcut Windows reads for this
    // AppUserModelID's taskbar icon if it is missing or carries another id
    // (deleted by hand, overwritten by the other install, written by an older
    // build). Without it the taskbar shows the exe's mic.
    if (centreId === readState().centre && !shortcutHealthy(centreId, name)) {
      syncShortcuts(centreId, name)
    }
  }

  if (!picked && !readState().centre) {
    // Nothing stored yet (an upgrade from a build before centres, or the fresh
    // default): remember what the runner wears so the next boot adopts its id.
    if (process.platform === 'win32' && app.isPackaged) syncShortcuts(centreId, name)
    else writeState({ ...readState(), centre: centreId })
  }

  if (picked) {
    // Remember the centre on every platform — applyBootIdentity reads it before
    // the first window opens. The shortcuts themselves are Windows-only: macOS
    // has no equivalent (the .app bundle's icon and name are fixed), so there
    // the Dock icon and the window title are the whole of it.
    if (process.platform === 'win32' && app.isPackaged) syncShortcuts(centreId, name)
    else writeState({ ...readState(), centre: centreId })
  }

  for (const cb of listeners) {
    try {
      cb(centreId, name)
    } catch {
      /* one bad listener must not stop the others */
    }
  }

  return picked && aumidFor(centreId) !== bootAumid
}

/** Wire the two messages the runner sends: `applied` on every launch (title +
 *  icons) and `picked` the first launch after a choice (shortcuts too, then a
 *  restart if the AppUserModelID moved — the taskbar button cannot change
 *  without one). */
export function attachCentreIdentity(win: BrowserWindow, ipc: IpcMain): void {
  ipc.on('centre:applied', (_e, centreId: unknown) => {
    if (typeof centreId === 'string') applyCentre(win, centreId, false)
  })
  ipc.on('centre:picked', (_e, centreId: unknown) => {
    if (typeof centreId !== 'string') return
    if (!applyCentre(win, centreId, true)) return
    // Relaunch WITHOUT --hidden: the student is sitting in front of the app,
    // not starting it at login.
    app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--hidden') })
    app.exit(0)
  })
}
