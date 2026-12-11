import { expect, test } from 'vitest'
import { EventEmitter } from 'node:events'
import { attachLockdown, isExamPath, isPracticePath } from './lockdown'

test('skill segment + non-empty id is an exam path', () => {
  expect(isExamPath('/reading/cefr-12')).toBe(true)
  expect(isExamPath('/listening/53')).toBe(true)
  expect(isExamPath('/writing/abc')).toBe(true)
  expect(isExamPath('/speaking/supabase:xyz')).toBe(true)
})

test('home, picker and results are NOT exam paths', () => {
  expect(isExamPath('/')).toBe(false)
  expect(isExamPath('/reading')).toBe(false)
  expect(isExamPath('/listening')).toBe(false)
  expect(isExamPath('/writing')).toBe(false)
  expect(isExamPath('/speaking')).toBe(false)
  expect(isExamPath('/results')).toBe(false)
})

test('a skill segment with an empty id is not an exam path', () => {
  expect(isExamPath('/reading/')).toBe(false)
  expect(isExamPath('/reading//')).toBe(false)
})

test('unknown skill segments are not exam paths', () => {
  expect(isExamPath('/profile/123')).toBe(false)
  expect(isExamPath('/admin/reading')).toBe(false)
})

test('ignores query string and hash', () => {
  expect(isExamPath('/reading/cefr-12?foo=bar')).toBe(true)
  expect(isExamPath('/reading/cefr-12#section')).toBe(true)
  expect(isExamPath('/reading?exam=cefr')).toBe(false)
})

test('tolerates a full http(s) URL or loopback origin', () => {
  expect(isExamPath('http://127.0.0.1:5123/reading/cefr-12')).toBe(true)
  expect(isExamPath('http://localhost:5173/speaking/9')).toBe(true)
  expect(isExamPath('http://127.0.0.1:5123/reading')).toBe(false)
  expect(isExamPath('http://127.0.0.1:5123/')).toBe(false)
})

test('empty / falsy input is not an exam path', () => {
  expect(isExamPath('')).toBe(false)
})

// --- Part practice (1.1.32) ------------------------------------------------

test('a part-practice drill (part/task named) is an exam path', () => {
  expect(isExamPath('/practice/reading/cefr-12?part=2')).toBe(true)
  expect(isExamPath('/practice/listening/53?part=1&from=parts&slot=1&mock=4')).toBe(true)
  expect(isExamPath('/practice/writing/abc?task=t11&from=parts&mock=7&free=1')).toBe(true)
  expect(isExamPath('/practice/speaking/supabase:xyz?part=p12&resume=1')).toBe(true)
  expect(isExamPath('http://127.0.0.1:5123/practice/speaking/9?part=3')).toBe(true)
})

test('practice chooser, parts panel, pickers and results are NOT exam paths', () => {
  // In-route chooser: no part chosen yet (the runner signals drill-started).
  expect(isExamPath('/practice/reading/cefr-12')).toBe(false)
  expect(isExamPath('/practice/writing/abc?task=')).toBe(false)
  expect(isExamPath('/practice/speaking/9?from=parts')).toBe(false)
  // Parts panel / pickers.
  expect(isExamPath('/reading?exam=cefr&parts=2')).toBe(false)
  expect(isExamPath('/speaking?exam=ielts&parts=1')).toBe(false)
  expect(isExamPath('/writing?exam=cefr')).toBe(false)
  // Results / review list.
  expect(isExamPath('/results')).toBe(false)
  expect(isExamPath('/results?part=2')).toBe(false)
  // Not a real practice route.
  expect(isExamPath('/practice?part=1')).toBe(false)
  expect(isExamPath('/practice/reading?part=1')).toBe(false)
  expect(isExamPath('/practice/maths/1?part=1')).toBe(false)
})

test('isPracticePath: any practice route (drill, chooser, review), nothing else', () => {
  expect(isPracticePath('/practice/reading/cefr-12')).toBe(true)
  expect(isPracticePath('http://127.0.0.1:5123/practice/writing/abc?task=t2')).toBe(true)
  expect(isPracticePath('/practice/reading')).toBe(false)
  expect(isPracticePath('/reading/cefr-12')).toBe(false)
  expect(isPracticePath('/')).toBe(false)
  expect(isPracticePath('/results')).toBe(false)
  expect(isPracticePath('')).toBe(false)
})

// --- attachLockdown: drill signals (1.1.32) ---------------------------------

function fakeWindow(url: { current: string }) {
  const win = new EventEmitter() as EventEmitter & Record<string, unknown>
  const wc = new EventEmitter() as EventEmitter & Record<string, unknown>
  wc.send = () => {}
  wc.getURL = () => url.current
  wc.closeDevTools = () => {}
  win.webContents = wc
  win.isDestroyed = () => false
  const ipc = new EventEmitter() as EventEmitter & Record<string, unknown>
  ipc.handle = () => {}
  return { win, ipc }
}

test('drill-started engages only on a practice route; exam-finished releases', () => {
  const url = { current: 'http://127.0.0.1:5123/practice/reading/7' }
  const { win, ipc } = fakeWindow(url)
  let engaged = 0
  let released = 0
  const c = attachLockdown(win as never, ipc as never, {
    engageWindow: () => { engaged++ },
    releaseWindow: () => { released++ },
  })
  // Chooser (no part): navigation alone does not lock.
  c.handleNavigation(url.current)
  expect(c.active).toBe(false)
  // A part chosen in-route → the runner's signal locks.
  ipc.emit('lockdown:drill-started')
  expect(c.active).toBe(true)
  expect(engaged).toBe(1)
  // Review mounted → released.
  ipc.emit('lockdown:exam-finished')
  expect(c.active).toBe(false)
  expect(released).toBe(1)
  // The signal is ignored anywhere but a practice route.
  url.current = 'http://127.0.0.1:5123/results'
  ipc.emit('lockdown:drill-started')
  expect(c.active).toBe(false)
  url.current = 'http://127.0.0.1:5123/'
  ipc.emit('lockdown:drill-started')
  expect(c.active).toBe(false)
})

test('a deep-linked drill locks on navigation and unlocks when leaving to the panel', () => {
  const url = { current: '' }
  const { win, ipc } = fakeWindow(url)
  const c = attachLockdown(win as never, ipc as never, { engageWindow: () => {}, releaseWindow: () => {} })
  c.handleNavigation('http://127.0.0.1:5123/practice/speaking/9?part=p12&from=parts&mock=4')
  expect(c.active).toBe(true)
  c.handleNavigation('http://127.0.0.1:5123/speaking?exam=cefr&parts=2')
  expect(c.active).toBe(false)
  // Full exams unchanged.
  c.handleNavigation('http://127.0.0.1:5123/speaking/9')
  expect(c.active).toBe(true)
  c.handleNavigation('http://127.0.0.1:5123/full-mock?exam=cefr')
  expect(c.active).toBe(false)
})
