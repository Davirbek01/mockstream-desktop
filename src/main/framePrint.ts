// ============================================================================
// framePrint — a page framed in the runner never opens the native Print dialog.
// ----------------------------------------------------------------------------
// Mac QA r6 #2e: a reopened result framed from the website (multilevelrecord.com
// /results/view → its report frame) called window.print() from «📄 PDF yuklab
// olish». In a sub-frame that is out of the runner's reach (cross-origin), so
// the runner's own print() → in-app PDF screen (pdf:page) did not apply and
// macOS drew the native «Print» sheet — which blocked Quit and even SIGTERM
// until the app was killed.
//
// Electron 42 has no print event to cancel ('print' / 'will-print' do not
// exist), so the shell replaces print() inside every sub-frame of the runner
// window, as early as it can (frame 'dom-ready') and again after each load
// ('did-frame-finish-load'). The replacement fires beforeprint (the view lays
// out its print copy), snapshots the frame's HTML (scripts dropped, a <base>
// so its styles / images still load), fires afterprint and posts
// { type: 'ms-print-request', html } to the top window. The runner
// (lib/pdfScreen installFramePrint) turns that HTML into its in-app PDF screen
// via pdf:html, or shows «PDF: natijani qayta oching». A runner without that
// listener (older bundle) just ignores the message: no dialog either way.
// ============================================================================
import { webFrameMain, type BrowserWindow, type WebFrameMain } from 'electron'

export const FRAME_PRINT_REQUEST = 'ms-print-request'

/** Frames worth hooking: page frames, not the browser's own (PDF viewer UI, devtools). */
export function shouldHookFrame(url: string | null | undefined): boolean {
  const u = String(url || '')
  if (!u) return true // a frame still on its initial empty document
  return !/^(chrome|chrome-extension|devtools|chrome-untrusted):/i.test(u)
}

/** Runs in the frame's own (main) world. Idempotent; never throws. */
export const PRINT_OVERRIDE_SCRIPT = `(function () {
  try {
    if (window.__msPrintHooked) return;
    window.__msPrintHooked = true;
    var snap = function () {
      try {
        var d = document, root = d.documentElement;
        if (!root) return '';
        var h = root.cloneNode(true);
        var ss = h.querySelectorAll('script');
        for (var i = 0; i < ss.length; i++) ss[i].parentNode.removeChild(ss[i]);
        var head = h.querySelector('head');
        if (head && !head.querySelector('base') && /^https?:/i.test(location.href)) {
          var b = d.createElement('base');
          b.setAttribute('href', location.href);
          head.insertBefore(b, head.firstChild);
        }
        return '<!doctype html>' + h.outerHTML;
      } catch (e) { return ''; }
    };
    var ask = function () {
      var html = '';
      try { window.dispatchEvent(new Event('beforeprint')); } catch (e) {}
      html = snap();
      try { window.dispatchEvent(new Event('afterprint')); } catch (e) {}
      try { window.top.postMessage({ type: '${FRAME_PRINT_REQUEST}', html: html }, '*'); } catch (e) {}
    };
    try {
      Object.defineProperty(window, 'print', { configurable: true, get: function () { return ask; }, set: function () {} });
    } catch (e) {
      try { window.print = ask; } catch (e2) {}
    }
  } catch (e) {}
})();`

function hook(frame: WebFrameMain | null | undefined): void {
  try {
    if (!frame || frame.isDestroyed?.() || frame === frame.top) return
    if (!shouldHookFrame(frame.url)) return
    frame.executeJavaScript(PRINT_OVERRIDE_SCRIPT).catch(() => {})
  } catch {
    /* frame gone */
  }
}

export function attachFramePrint(win: BrowserWindow): void {
  const wc = win.webContents
  // Early: as soon as a new sub-frame's document is parsed.
  wc.on('frame-created', (_e, details) => {
    const frame = details.frame
    if (!frame || frame === frame.top) return
    try { frame.on('dom-ready', () => hook(frame)) } catch { /* ignore */ }
  })
  // Every load (also a frame that navigated or swapped process).
  wc.on('did-frame-finish-load', (_e, isMainFrame, processId, routingId) => {
    if (isMainFrame) return
    try { hook(webFrameMain.fromId(processId, routingId)) } catch { /* ignore */ }
  })
}
