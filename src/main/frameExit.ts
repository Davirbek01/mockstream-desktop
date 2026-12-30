// ============================================================================
// frameExit — a website page framed in the app that leaves for the site's home
// goes back into the app at once.
// ----------------------------------------------------------------------------
// The runner frames some of the centre site's own pages (Speaking Plus =
// /speaking-realtime.html …). Their exit / ✕ buttons end with
// `location.href = '/landing-v3.html'`, so the frame loaded the website's
// home (with its sign-in sidebar) INSIDE the app and the app noticed only on
// that page's load, ~4 s later (Mac QA round 3).
//
// The frame's URL is cross-origin to the runner, so only the shell can see
// the navigation start: a sub-frame on an http(s) site page that is about to
// load that same site's home is stopped, and the frame itself posts
// { type: 'ms-app-home' } to its parent — the message the app pages already
// answer (SpeakingPlus, SpeakingPartner, Cambridge, Library, ReadingBattle)
// by going back to their app screen. The message comes from the site's
// origin, which is what those pages check.
// ============================================================================
import type { BrowserWindow } from 'electron'

/** The site's home pages a framed page leaves for. */
const HOME_PATHS = new Set(['/landing-v3.html', '/landing.html', '/index.html', '/'])

/** True when a sub-frame now on `frameUrl` is leaving for its own site's home
 *  `url` (same origin, a home path). Pure, unit-tested. */
export function isFramedSiteExit(url: string, frameUrl: string | null | undefined): boolean {
  if (!url || !frameUrl) return false
  try {
    const to = new URL(url)
    const from = new URL(frameUrl)
    if (to.protocol !== 'http:' && to.protocol !== 'https:') return false
    if (to.origin !== from.origin) return false
    if (!HOME_PATHS.has(to.pathname)) return false
    // Not a page that is already the home (a reload / hash change there).
    return !HOME_PATHS.has(from.pathname)
  } catch {
    return false
  }
}

/** Run inside the stopped frame: tell the app page that framed it. */
export const APP_HOME_SCRIPT = "try { window.parent.postMessage({ type: 'ms-app-home' }, '*') } catch (e) {}"

export function attachFrameExit(win: BrowserWindow): void {
  win.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame || details.isSameDocument) return
    const frame = details.frame
    if (!frame || !isFramedSiteExit(details.url, frame.url)) return
    details.preventDefault()
    frame.executeJavaScript(APP_HOME_SCRIPT).catch(() => {})
  })
}
