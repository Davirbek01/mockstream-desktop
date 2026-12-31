import { expect, test } from 'vitest'
import { MAX_SHEET_CHARS, sheetDataUrl } from './pdf'

test('a printable sheet becomes a data: URL; anything else is refused', () => {
  const u = sheetDataUrl('<p>Ünvon & 100%</p>')!
  expect(u.startsWith('data:text/html;charset=utf-8,')).toBe(true)
  expect(decodeURIComponent(u.slice(u.indexOf(',') + 1))).toBe('<p>Ünvon & 100%</p>')
  expect(sheetDataUrl('')).toBeNull()
  expect(sheetDataUrl(42)).toBeNull()
  expect(sheetDataUrl('x'.repeat(MAX_SHEET_CHARS + 1))).toBeNull()
})
