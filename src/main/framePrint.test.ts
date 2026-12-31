import { EventEmitter } from 'node:events'
import { beforeEach, expect, test, vi } from 'vitest'

const fromId = vi.fn()
vi.mock('electron', () => ({ webFrameMain: { fromId: (...a: unknown[]) => fromId(...a) } }))

import { attachFramePrint, FRAME_PRINT_REQUEST, PRINT_OVERRIDE_SCRIPT, shouldHookFrame } from './framePrint'

/** Run the frame script against a tiny fake frame (no DOM in the shell's tests). */
function fakeFrame(href = 'https://multilevelrecord.com/results/view.html?p=record%2Fx.html') {
  const posted: unknown[] = []
  const events: string[] = []
  const removed: string[] = []
  const inserted: string[] = []
  const script = { parentNode: { removeChild: () => removed.push('script') } }
  const head = {
    querySelector: () => null,
    insertBefore: (b: { href?: string }) => inserted.push(String(b.href)),
    firstChild: null,
  }
  const clone = {
    querySelectorAll: (sel: string) => (sel === 'script' ? [script, script] : []),
    querySelector: (sel: string) => (sel === 'head' ? head : null),
    outerHTML: '<html><head></head><body>REPORT</body></html>',
  }
  const document = {
    documentElement: { cloneNode: () => clone },
    createElement: () => {
      const b: { href?: string; setAttribute: (k: string, v: string) => void } = { setAttribute: (_k, v) => { b.href = v } }
      return b
    },
  }
  const nativePrint = vi.fn()
  const win: Record<string, unknown> = {
    print: nativePrint,
    dispatchEvent: (e: { type: string }) => { events.push(e.type) },
    top: { postMessage: (m: unknown) => posted.push(m) },
  }
  class Ev { constructor(public type: string) {} }
  const run = () => new Function('window', 'document', 'location', 'Event', PRINT_OVERRIDE_SCRIPT)(win, document, { href }, Ev)
  return { win, run, posted, events, removed, inserted, nativePrint }
}

beforeEach(() => fromId.mockReset())

test('the frame script is valid JS and names the runner message', () => {
  expect(() => new Function(PRINT_OVERRIDE_SCRIPT)).not.toThrow()
  expect(PRINT_OVERRIDE_SCRIPT).toContain(`'${FRAME_PRINT_REQUEST}'`)
})

test("a framed page's print() posts its HTML to the top window, never the native print (Mac QA r6 #2e)", () => {
  const f = fakeFrame()
  f.run()
  ;(f.win.print as () => void)()
  expect(f.nativePrint).not.toHaveBeenCalled()
  expect(f.events).toEqual(['beforeprint', 'afterprint'])
  expect(f.removed.length).toBe(2) // scripts dropped from the snapshot
  expect(f.inserted).toEqual(['https://multilevelrecord.com/results/view.html?p=record%2Fx.html']) // <base> for styles
  expect(f.posted).toEqual([{ type: FRAME_PRINT_REQUEST, html: '<!doctype html><html><head></head><body>REPORT</body></html>' }])
})

test('the override survives the page assigning print again, and a second run is a no-op', () => {
  const f = fakeFrame('blob:https://multilevelrecord.com/abc')
  f.run()
  const ask = f.win.print
  f.win.print = () => 'native again'
  expect(f.win.print).toBe(ask)
  f.run()
  ;(f.win.print as () => void)()
  expect(f.posted.length).toBe(1)
  expect(f.inserted).toEqual([]) // no <base> for a blob: frame
})

test('only page frames are hooked', () => {
  expect(shouldHookFrame('https://multilevelrecord.com/results/view.html')).toBe(true)
  expect(shouldHookFrame('about:srcdoc')).toBe(true)
  expect(shouldHookFrame('blob:http://127.0.0.1:5199/x')).toBe(true)
  expect(shouldHookFrame('')).toBe(true)
  expect(shouldHookFrame('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html')).toBe(false)
  expect(shouldHookFrame('devtools://devtools/bundled/x.html')).toBe(false)
})

function fakeWin() {
  const wc = new EventEmitter()
  return { win: { webContents: wc } as unknown as Parameters<typeof attachFramePrint>[0], wc }
}
function frame(url: string, top?: unknown) {
  const f = Object.assign(new EventEmitter(), {
    url,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(() => Promise.resolve()),
    top: null as unknown,
  })
  f.top = top === undefined ? {} : top
  return f
}

test('sub-frames get the override after each load; the main frame never', () => {
  const { win, wc } = fakeWin()
  attachFramePrint(win)
  const sub = frame('https://multilevelrecord.com/results/view.html')
  fromId.mockReturnValue(sub)
  wc.emit('did-frame-finish-load', {}, false, 7, 9)
  expect(fromId).toHaveBeenCalledWith(7, 9)
  expect(sub.executeJavaScript).toHaveBeenCalledWith(PRINT_OVERRIDE_SCRIPT)
  fromId.mockClear()
  wc.emit('did-frame-finish-load', {}, true, 7, 1)
  expect(fromId).not.toHaveBeenCalled()
})

test('a new sub-frame is hooked at dom-ready; the top frame and browser frames are not', () => {
  const { win, wc } = fakeWin()
  attachFramePrint(win)
  const sub = frame('https://multilevelrecord.com/x')
  wc.emit('frame-created', {}, { frame: sub })
  sub.emit('dom-ready')
  expect(sub.executeJavaScript).toHaveBeenCalledTimes(1)
  const topFrame = frame('http://127.0.0.1:5199/report')
  topFrame.top = topFrame
  wc.emit('frame-created', {}, { frame: topFrame })
  topFrame.emit('dom-ready')
  expect(topFrame.executeJavaScript).not.toHaveBeenCalled()
  const pdfUi = frame('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html')
  fromId.mockReturnValue(pdfUi)
  wc.emit('did-frame-finish-load', {}, false, 3, 4)
  expect(pdfUi.executeJavaScript).not.toHaveBeenCalled()
})
