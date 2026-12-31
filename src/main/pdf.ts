// ============================================================================
// main/pdf — make a PDF for the runner without the system Print dialog.
// ----------------------------------------------------------------------------
// The result pages' «📄 PDF yuklab olish» called window.print(): on Windows
// that is the system Print dialog («<app> - Print», no preview) and it blocks
// the whole app until closed (Windows QA r5 #2). The runner now asks here for
// the PDF bytes and shows them in its own PDF screen (Chromium's viewer, with
// a Save button):
//   pdf:page — the asking page itself, as print media (its @media print rules
//              decide what is on paper, exactly as window.print() did);
//   pdf:html — a printable HTML sheet (the writing workspace's A4 report),
//              rendered in a hidden window with JavaScript off.
// Only the runner's own window may ask (same check as msApi).
// ============================================================================
import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'

const PDF_OPTS = { printBackground: true, pageSize: 'A4' as const }
/** A sheet bigger than this is refused (a data: URL has to carry it). */
export const MAX_SHEET_CHARS = 8 * 1024 * 1024

export function sheetDataUrl(html: unknown): string | null {
  if (typeof html !== 'string' || !html || html.length > MAX_SHEET_CHARS) return null
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

export function attachPdf(ipcMain: IpcMain, allowSender: (e: IpcMainInvokeEvent) => boolean): void {
  ipcMain.handle('pdf:page', async (e): Promise<Uint8Array | null> => {
    if (!allowSender(e)) return null
    try {
      return new Uint8Array(await e.sender.printToPDF(PDF_OPTS))
    } catch {
      return null
    }
  })
  ipcMain.handle('pdf:html', async (e, html: unknown): Promise<Uint8Array | null> => {
    if (!allowSender(e)) return null
    const url = sheetDataUrl(html)
    if (!url) return null
    const w = new BrowserWindow({
      show: false,
      width: 794,
      height: 1123,
      webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    // The sheet is ours, but it must never open or navigate anything.
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (ev) => ev.preventDefault())
    try {
      await w.loadURL(url)
      return new Uint8Array(await w.webContents.printToPDF(PDF_OPTS))
    } catch {
      return null
    } finally {
      if (!w.isDestroyed()) w.destroy()
    }
  })
}
