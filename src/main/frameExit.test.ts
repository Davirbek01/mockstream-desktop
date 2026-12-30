import { expect, test } from 'vitest'
import { APP_HOME_SCRIPT, isFramedSiteExit } from './frameExit'

const PLUS = 'https://mock-stream.com/speaking-realtime.html?app=1&center=main'

test('a framed site page leaving for the site home is an exit', () => {
  expect(isFramedSiteExit('https://mock-stream.com/landing-v3.html', PLUS)).toBe(true)
  expect(isFramedSiteExit('https://mock-stream.com/landing-v3.html#open-sidebar', PLUS)).toBe(true)
  expect(isFramedSiteExit('https://mock-stream.com/', PLUS)).toBe(true)
})

test('other pages, other sites and the home itself are not', () => {
  expect(isFramedSiteExit('https://mock-stream.com/speaking-realtime.html?x=1', PLUS)).toBe(false)
  expect(isFramedSiteExit('https://other.example/landing-v3.html', PLUS)).toBe(false)
  expect(isFramedSiteExit('https://mock-stream.com/landing-v3.html#a', 'https://mock-stream.com/landing-v3.html')).toBe(false)
  expect(isFramedSiteExit('mockstream://x', PLUS)).toBe(false)
  expect(isFramedSiteExit('https://mock-stream.com/landing-v3.html', '')).toBe(false)
  expect(isFramedSiteExit('https://mock-stream.com/landing-v3.html', 'about:blank')).toBe(false)
  expect(isFramedSiteExit('not a url', PLUS)).toBe(false)
})

test('the frame script is valid JS and posts ms-app-home', () => {
  expect(() => new Function(APP_HOME_SCRIPT)).not.toThrow()
  expect(APP_HOME_SCRIPT).toContain("'ms-app-home'")
})
