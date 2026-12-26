import { describe, expect, test, vi } from 'vitest'
import {
  MS_API_TARGETS, MAX_BODY_BYTES, SB_PUBLISHABLE_KEY, MAX_CHAT_IMG_BYTES, attachMsApi, buildApiRequest, buildChatUpload, buildShotUpload, captureSender, runRequest,
} from './msApi'

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXRlc3Q'
const JPEG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64')
const SHOT_URL = 'https://zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/muammo-shots-u/2026/12/aaaa-bbbb/cccc.jpg?token=abc.def'

describe('buildApiRequest: fixed target table, no URLs', () => {
  test('each allowed target maps to its one Supabase URL, POST + JSON + user token', () => {
    for (const [target, url] of Object.entries(MS_API_TARGETS)) {
      const r = buildApiRequest({ target, body: { action: 'state', platform: 'desktop' }, token: TOKEN, client: 'desktop/1.1.28/mock_stream' })
      expect('refuse' in r).toBe(false)
      if ('refuse' in r) continue
      expect(r.url).toBe(url)
      expect(r.init.method).toBe('POST')
      expect(r.init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(r.init.headers.apikey).toBe(SB_PUBLISHABLE_KEY)
      expect(r.init.headers['x-ms-client']).toBe('desktop/1.1.28/mock_stream')
    }
    expect(Object.keys(MS_API_TARGETS).sort()).toEqual(['muammo-report', 'rpc:muammo_admin_groups', 'rpc:my_muammo_list', 'rpc:support_badge', 'support-chat'])
  })

  test('any other target — a URL, another function, another RPC, a prototype key — is refused', () => {
    for (const target of [
      'https://evil.example/x', 'https://zknyukkbtbcqgvkgjktb.supabase.co/functions/v1/ai-proxy', 'ai-proxy',
      'rpc:muammo_admin_action', 'rpc:muammo_owner_reply', 'rpc:support_inbox', 'rpc:muammo_admin_groups ', 'rpc:MUAMMO_ADMIN_GROUPS',
      'rpc:support_badge ', 'toString', '__proto__', 'constructor', '', null, 42, undefined,
    ]) {
      expect(buildApiRequest({ target, body: {}, token: TOKEN })).toEqual({ refuse: 'bad_target' })
    }
  })

  test('owner view: rpc:muammo_admin_groups is allowed, to its one fixed RPC URL (no URL from the renderer)', () => {
    const r = buildApiRequest({ target: 'rpc:muammo_admin_groups', body: {}, token: TOKEN, url: 'https://evil.example/' })
    expect('refuse' in r ? '' : r.url).toBe('https://zknyukkbtbcqgvkgjktb.supabase.co/rest/v1/rpc/muammo_admin_groups')
    expect('refuse' in r ? '' : r.init.method).toBe('POST')
  })

  test('a URL smuggled in the args is ignored: the request still goes to the table URL', () => {
    const r = buildApiRequest({ target: 'support-chat', body: {}, token: TOKEN, url: 'https://evil.example/' })
    expect('refuse' in r ? '' : r.url).toBe(MS_API_TARGETS['support-chat'])
  })

  test('no token, the publishable key or junk as token → not_signed_in (never sent with the anon key)', () => {
    for (const token of [undefined, '', SB_PUBLISHABLE_KEY, 'Bearer x', 'abc.def.ghi', 'eyJ' + 'a'.repeat(9000)]) {
      expect(buildApiRequest({ target: 'support-chat', body: {}, token })).toEqual({ refuse: 'not_signed_in' })
    }
  })

  test('body must be a plain object under the cap; bad x-ms-client is dropped', () => {
    expect(buildApiRequest({ target: 'support-chat', body: [1], token: TOKEN })).toEqual({ refuse: 'bad_payload' })
    expect(buildApiRequest({ target: 'support-chat', body: 'x', token: TOKEN })).toEqual({ refuse: 'bad_payload' })
    expect(buildApiRequest({ target: 'support-chat', body: { t: 'x'.repeat(MAX_BODY_BYTES) }, token: TOKEN })).toEqual({ refuse: 'too_big' })
    const r = buildApiRequest({ target: 'support-chat', body: {}, token: TOKEN, client: 'evil\r\nX-Injected: 1' })
    expect('refuse' in r ? null : r.init.headers['x-ms-client']).toBeUndefined()
  })
})

describe('buildShotUpload: only the signed muammo-shots upload URL', () => {
  test('accepts the signed upload URL with a JPEG', () => {
    const r = buildShotUpload({ url: SHOT_URL, dataUrl: JPEG })
    expect('refuse' in r).toBe(false)
    if ('refuse' in r) return
    expect(r.init.method).toBe('PUT')
    expect(r.init.headers).toEqual({ 'Content-Type': 'image/jpeg', 'x-upsert': 'false' })
    expect(r.init.headers).not.toHaveProperty('Authorization')
  })

  test('refuses other hosts, paths, protocols, ports, extra params', () => {
    for (const url of [
      'https://evil.example/storage/v1/object/upload/sign/muammo-shots-u/x.jpg?token=a',
      'http://zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/muammo-shots-u/x.jpg?token=a',
      'https://zknyukkbtbcqgvkgjktb.supabase.co:444/storage/v1/object/upload/sign/muammo-shots-u/x.jpg?token=a',
      'https://zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/chat-attachments/x.jpg?token=a',
      'https://zknyukkbtbcqgvkgjktb.supabase.co/functions/v1/support-chat',
      'https://zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/muammo-shots-u/x.jpg?token=a&upsert=true',
      'https://user:pw@zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/muammo-shots-u/x.jpg?token=a',
      'https://zknyukkbtbcqgvkgjktb.supabase.co.evil.example/storage/v1/object/upload/sign/muammo-shots-u/x.jpg',
      'not a url',
    ]) {
      expect(buildShotUpload({ url, dataUrl: JPEG })).toEqual({ refuse: 'bad_url' })
    }
  })

  test('refuses non-JPEG and oversized bodies', () => {
    expect(buildShotUpload({ url: SHOT_URL, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).toEqual({ refuse: 'bad_image' })
    const fake = 'data:image/jpeg;base64,' + Buffer.from('<html>').toString('base64')
    expect(buildShotUpload({ url: SHOT_URL, dataUrl: fake })).toEqual({ refuse: 'bad_image' })
    const big = 'data:image/jpeg;base64,' + Buffer.alloc(700 * 1024, 0xff).toString('base64')
    expect(buildShotUpload({ url: SHOT_URL, dataUrl: big })).toEqual({ refuse: 'too_big' })
  })
})

describe('buildChatUpload: only the student support-chat picture URL (📎)', () => {
  const P = '2026/12/0b8f3a1e-1111-4222-8333-444455556666/9c0d1e2f-aaaa-4bbb-8ccc-ddddeeeeffff.jpg'
  const URL_OK = `https://zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign/support-shots-u/${P}?token=abc.def`
  const BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  test('accepts the signed URL with JPEG bytes: PUT, image/jpeg, no upsert, no token header', () => {
    const r = buildChatUpload({ url: URL_OK, bytes: BYTES })
    expect('refuse' in r).toBe(false)
    if ('refuse' in r) return
    expect(r.url).toBe(URL_OK)
    expect(r.init.method).toBe('PUT')
    expect(r.init.headers).toEqual({ 'Content-Type': 'image/jpeg', 'x-upsert': 'false' })
    expect(Array.from(r.init.body as Uint8Array)).toEqual(Array.from(BYTES))
  })
  test('refuses other hosts (storage subdomain too), buckets, paths, protocols, ports, params', () => {
    const base = 'zknyukkbtbcqgvkgjktb.supabase.co/storage/v1/object/upload/sign'
    for (const url of [
      `https://evil.example/storage/v1/object/upload/sign/support-shots-u/${P}?token=a`,
      `https://zknyukkbtbcqgvkgjktb.storage.supabase.co/storage/v1/object/upload/sign/support-shots-u/${P}?token=a`,
      `https://${base}.evil.example/support-shots-u/${P}?token=a`,
      `http://${base}/support-shots-u/${P}?token=a`,
      `https://zknyukkbtbcqgvkgjktb.supabase.co:444/storage/v1/object/upload/sign/support-shots-u/${P}?token=a`,
      `https://u:p@${base}/support-shots-u/${P}?token=a`,
      `https://${base}/support-shots-s/${P}?token=a`,
      `https://${base}/muammo-shots-u/${P}?token=a`,
      `https://${base}/support-shots-u/${P.replace('.jpg', '.png')}?token=a`,
      `https://${base}/support-shots-u/../x/${P}?token=a`,
      `https://${base}/support-shots-u/${P}`,
      `https://${base}/support-shots-u/${P}?token=a&upsert=true`,
      `https://${base}/support-shots-u/${P}?token=a#x`,
      'https://zknyukkbtbcqgvkgjktb.supabase.co/functions/v1/support-chat',
      'not a url', 42,
    ]) {
      expect(buildChatUpload({ url, bytes: BYTES }), String(url)).toEqual({ refuse: 'bad_url' })
    }
  })
  test('refuses non-JPEG, non-bytes, empty and > 2 MB bodies', () => {
    expect(buildChatUpload({ url: URL_OK, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) })).toEqual({ refuse: 'bad_image' })
    expect(buildChatUpload({ url: URL_OK, bytes: 'data:image/jpeg;base64,/9j/' })).toEqual({ refuse: 'bad_image' })
    expect(buildChatUpload({ url: URL_OK, bytes: [0xff, 0xd8, 0xff] })).toEqual({ refuse: 'bad_image' })
    expect(buildChatUpload({ url: URL_OK, bytes: new Uint8Array(0) })).toEqual({ refuse: 'bad_image' })
    const big = new Uint8Array(MAX_CHAT_IMG_BYTES + 1); big.set([0xff, 0xd8, 0xff])
    expect(buildChatUpload({ url: URL_OK, bytes: big })).toEqual({ refuse: 'too_big' })
    expect(buildChatUpload(null)).toEqual({ refuse: 'bad_args' })
  })
})

describe('runRequest', () => {
  test('a refusal never reaches the network', async () => {
    const f = vi.fn()
    expect(await runRequest({ refuse: 'bad_target' }, f)).toEqual({ status: 400, json: { ok: false, error: 'bad_target' } })
    expect(f).not.toHaveBeenCalled()
  })
  test('passes status + parsed JSON; network error = status 0', async () => {
    const ok = vi.fn(async (_url: string, _init: unknown) => ({ status: 200, text: async () => '{"ok":true,"on":false}' }))
    const req = buildApiRequest({ target: 'rpc:support_badge', body: {}, token: TOKEN })
    expect(await runRequest(req, ok)).toEqual({ status: 200, json: { ok: true, on: false } })
    expect(ok.mock.calls[0][0]).toBe(MS_API_TARGETS['rpc:support_badge'])
    const bad = vi.fn(async () => { throw new Error('offline') })
    expect(await runRequest(req, bad)).toEqual({ status: 0, json: { ok: false, error: 'network' } })
  })
})

describe('attachMsApi', () => {
  function fakeIpc() {
    const h: Record<string, (e: unknown, a?: unknown) => Promise<unknown>> = {}
    return { h, ipc: { handle: (c: string, fn: (e: unknown, a?: unknown) => Promise<unknown>) => { h[c] = fn } } }
  }
  test('only the four channels; a foreign sender is refused before anything runs', async () => {
    const { h, ipc } = fakeIpc()
    const own = { sender: { capturePage: vi.fn() } }
    attachMsApi(ipc as never, (e) => e === (own as never))
    expect(Object.keys(h).sort()).toEqual(['ms:api', 'ms:capture', 'ms:chatUpload', 'ms:shotUpload'])
    const other = { sender: { capturePage: vi.fn() } }
    expect(await h['ms:api'](other, { target: 'support-chat', body: {}, token: TOKEN })).toEqual({ status: 403, json: { ok: false, error: 'bad_sender' } })
    expect(await h['ms:shotUpload'](other, { url: SHOT_URL, dataUrl: JPEG })).toEqual({ status: 403, json: { ok: false, error: 'bad_sender' } })
    expect(await h['ms:chatUpload'](other, { url: SHOT_URL, bytes: new Uint8Array([0xff, 0xd8, 0xff]) })).toEqual({ status: 403, json: { ok: false, error: 'bad_sender' } })
    expect(await h['ms:capture'](other)).toBeNull()
    expect(other.sender.capturePage).not.toHaveBeenCalled()
    expect(await h['ms:api'](own, { target: 'https://evil.example', body: {}, token: TOKEN })).toEqual({ status: 400, json: { ok: false, error: 'bad_target' } })
  })
})

describe('captureSender', () => {
  function img(w: number, h: number, bytes: number[]) {
    let i = 0
    const o = {
      isEmpty: () => false, getSize: () => ({ width: w, height: h }),
      resize: vi.fn(() => o), toJPEG: vi.fn(() => Buffer.alloc(bytes[Math.min(i++, bytes.length - 1)], 1)),
    }
    return o
  }
  test('resizes to ≤ 1280 px and returns a JPEG data URL', async () => {
    const im = img(2560, 1440, [1000])
    const u = await captureSender({ capturePage: async () => im })
    expect(im.resize).toHaveBeenCalledWith({ width: 1280, height: 720, quality: 'good' })
    expect(u?.startsWith('data:image/jpeg;base64,')).toBe(true)
  })
  test('too big at 70 → 50; still too big → null; a throw → null', async () => {
    expect(await captureSender({ capturePage: async () => img(800, 600, [700 * 1024, 100]) })).toMatch(/^data:image\/jpeg/)
    expect(await captureSender({ capturePage: async () => img(800, 600, [700 * 1024, 700 * 1024]) })).toBeNull()
    expect(await captureSender({ capturePage: async () => { throw new Error('x') } })).toBeNull()
  })
})

describe('isRunnerSender (who may call the channels)', () => {
  const base = 'http://127.0.0.1:51234/'
  const main = { url: 'http://127.0.0.1:51234/reading/5', parent: null }
  const own = { getURL: () => base }
  const other = { getURL: () => base }
  const isOwn = (s: unknown) => s === own
  test('the main window, top frame, runner origin → allowed (also before mainWindow is assigned: the check is the window set at creation)', async () => {
    const { isRunnerSender } = await import('./msApi')
    expect(isRunnerSender({ sender: own, senderFrame: main }, base, isOwn)).toBe(true)
  })
  test('another window on the runner origin (window.open child) → refused', async () => {
    const { isRunnerSender } = await import('./msApi')
    expect(isRunnerSender({ sender: other, senderFrame: main }, base, isOwn)).toBe(false)
  })
  test('another origin (sign-in page, other port), an iframe, no base, no frame, file:// → refused', async () => {
    const { isRunnerSender } = await import('./msApi')
    const google = { url: 'https://accounts.google.com/o/oauth2', parent: null }
    expect(isRunnerSender({ sender: own, senderFrame: google }, base, isOwn)).toBe(false)
    expect(isRunnerSender({ sender: own, senderFrame: { url: 'http://127.0.0.1:9999/', parent: null } }, base, isOwn)).toBe(false)
    expect(isRunnerSender({ sender: own, senderFrame: { url: 'http://127.0.0.1:51234/x', parent: main } }, base, isOwn)).toBe(false)
    expect(isRunnerSender({ sender: own, senderFrame: main }, null, isOwn)).toBe(false)
    expect(isRunnerSender({ sender: own, senderFrame: null }, base, isOwn)).toBe(false)
    const file = { url: 'file:///C:/app/fallback.html', parent: null }
    expect(isRunnerSender({ sender: own, senderFrame: file }, 'file:///C:/app/fallback.html', isOwn)).toBe(false)
  })
  test('a throwing window check → refused, never a throw', async () => {
    const { isRunnerSender } = await import('./msApi')
    expect(isRunnerSender({ sender: own, senderFrame: main }, base, () => { throw new Error('x') })).toBe(false)
  })
})
