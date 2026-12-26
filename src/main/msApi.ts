// ============================================================================
// main/msApi — the narrow proxy for "Admin bilan aloqa" (support chat) and the
// 🚩 Muammo button.
// ----------------------------------------------------------------------------
// The runner page lives on http://127.0.0.1:<port>, and the support-chat /
// muammo-report functions only answer CORS for the eight site domains. The
// main process (Node) sends no Origin, which both functions accept (API doc
// ms-chat-apps/docs/support-chat-app-api.md). So the renderer asks main.
//
// This is NOT a general fetch proxy:
//   • The renderer names a TARGET from a fixed table, never a URL. Each target
//     maps to one Supabase URL (two functions, three RPCs), always POST + JSON.
//     rpc:muammo_admin_groups is the owner (super) Muammolar tab; the server
//     checks super in SQL (403 for anyone else), like the admin actions of
//     support-chat / muammo-report.
//   • The one URL the renderer may pass is the screenshot upload URL the
//     muammo-report function itself returned; it must be https on the project
//     host under /storage/v1/object/upload/sign/muammo-shots-…, body = a JPEG
//     data URL ≤ 600 KB, method PUT. Anything else is refused.
//   • Support-chat pictures (📎, 2026-12-26): the student's image upload URL
//     that support-chat {action:'upload_url'} returned — https, exactly the
//     project host, /storage/v1/object/upload/sign/support-shots-u/<yyyy>/<mm>/
//     <uuid>/<uuid>.jpg, query = token only; body = JPEG bytes ≤ 2 MB (JPEG
//     magic checked), method PUT. Anything else is refused.
//   • The Authorization header is the user's own session access token, passed
//     by the renderer per call (it must look like a JWT). Main never stores it,
//     never logs it, and never falls back to the publishable key.
//   • Bodies are capped (64 KB) and must be plain JSON objects.
//   • Screenshots: event.sender.capturePage() — only the window that asked is
//     captured, resized to ≤ 1280 px, JPEG 70 (50 if > 600 KB, else none).
// ============================================================================
import type { IpcMain, IpcMainInvokeEvent } from 'electron'

export const SB_HOST = 'zknyukkbtbcqgvkgjktb.supabase.co'
const SB_URL = `https://${SB_HOST}`
/** The publishable key (RLS-enforced) — the same one every site page embeds. */
export const SB_PUBLISHABLE_KEY = 'sb_publishable_SRLvRtRHU52FliLxA6gYaQ_I-v5LCk2'

/** The ONLY places this proxy talks to. */
export const MS_API_TARGETS = {
  'support-chat': `${SB_URL}/functions/v1/support-chat`,
  'muammo-report': `${SB_URL}/functions/v1/muammo-report`,
  'rpc:support_badge': `${SB_URL}/rest/v1/rpc/support_badge`,
  'rpc:my_muammo_list': `${SB_URL}/rest/v1/rpc/my_muammo_list`,
  'rpc:muammo_admin_groups': `${SB_URL}/rest/v1/rpc/muammo_admin_groups`,
} as const
export type MsApiTarget = keyof typeof MS_API_TARGETS

export const MAX_BODY_BYTES = 64 * 1024
export const MAX_SHOT_BYTES = 600 * 1024
/** support-chat's cap for a student picture (support-shots-u). */
export const MAX_CHAT_IMG_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 20_000

export interface MsApiResult { status: number; json: unknown }

const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/
const CLIENT_RE = /^desktop\/[0-9A-Za-z.+-]{1,24}\/[a-z_]{1,20}$/
/** supabase-js signs uploads on the project host; newer storage builds may use
 *  the project's storage subdomain. Nothing else. */
const SHOT_HOSTS = [SB_HOST, 'zknyukkbtbcqgvkgjktb.storage.supabase.co']
const SHOT_PATH_RE = /^\/storage\/v1\/object\/upload\/sign\/muammo-shots-[a-z]{1,4}\/[A-Za-z0-9/_.-]{1,300}$/
/** support-chat's student bucket + its PATH rule (handler.ts), JPEG only. */
const CHAT_PATH_RE = /^\/storage\/v1\/object\/upload\/sign\/support-shots-u\/\d{4}\/\d{2}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/

export function isTarget(t: unknown): t is MsApiTarget {
  return typeof t === 'string' && Object.prototype.hasOwnProperty.call(MS_API_TARGETS, t)
}
export function isToken(t: unknown): t is string {
  return typeof t === 'string' && t.length < 8192 && JWT_RE.test(t) && !t.includes('sb_publishable')
}

export interface BuiltRequest { url: string; init: { method: 'POST' | 'PUT'; headers: Record<string, string>; body: string | Uint8Array } }

/** The request for a target, or a refusal code. Pure: unit-tested. */
export function buildApiRequest(args: unknown): BuiltRequest | { refuse: string } {
  if (!args || typeof args !== 'object') return { refuse: 'bad_args' }
  const a = args as { target?: unknown; body?: unknown; token?: unknown; client?: unknown }
  if (!isTarget(a.target)) return { refuse: 'bad_target' }
  if (!isToken(a.token)) return { refuse: 'not_signed_in' }
  if (!a.body || typeof a.body !== 'object' || Array.isArray(a.body)) return { refuse: 'bad_payload' }
  let body: string
  try { body = JSON.stringify(a.body) } catch { return { refuse: 'bad_payload' } }
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return { refuse: 'too_big' }
  const headers: Record<string, string> = {
    apikey: SB_PUBLISHABLE_KEY,
    Authorization: `Bearer ${a.token}`,
    'Content-Type': 'application/json',
  }
  if (typeof a.client === 'string' && CLIENT_RE.test(a.client)) headers['x-ms-client'] = a.client
  return { url: MS_API_TARGETS[a.target], init: { method: 'POST', headers, body } }
}

/** The screenshot PUT, only to the signed upload URL muammo-report handed out. */
export function buildShotUpload(args: unknown): BuiltRequest | { refuse: string } {
  if (!args || typeof args !== 'object') return { refuse: 'bad_args' }
  const a = args as { url?: unknown; dataUrl?: unknown }
  if (typeof a.url !== 'string' || a.url.length > 2048) return { refuse: 'bad_url' }
  let u: URL
  try { u = new URL(a.url) } catch { return { refuse: 'bad_url' } }
  if (u.protocol !== 'https:' || !SHOT_HOSTS.includes(u.hostname) || u.port !== '' || u.username || u.password || u.hash) return { refuse: 'bad_url' }
  if (!SHOT_PATH_RE.test(u.pathname) || u.pathname.includes('..')) return { refuse: 'bad_url' }
  for (const k of u.searchParams.keys()) if (k !== 'token') return { refuse: 'bad_url' }
  if (typeof a.dataUrl !== 'string' || !a.dataUrl.startsWith('data:image/jpeg;base64,')) return { refuse: 'bad_image' }
  const bytes = Buffer.from(a.dataUrl.slice('data:image/jpeg;base64,'.length), 'base64')
  if (!bytes.length || bytes.length > MAX_SHOT_BYTES) return { refuse: 'too_big' }
  // JPEG magic (FF D8 FF): never forward anything else as an image.
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return { refuse: 'bad_image' }
  return { url: u.href, init: { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'false' }, body: new Uint8Array(bytes) } }
}

/** The 📎 picture PUT, only to the student upload URL support-chat handed out. */
export function buildChatUpload(args: unknown): BuiltRequest | { refuse: string } {
  if (!args || typeof args !== 'object') return { refuse: 'bad_args' }
  const a = args as { url?: unknown; bytes?: unknown }
  if (typeof a.url !== 'string' || a.url.length > 2048) return { refuse: 'bad_url' }
  let u: URL
  try { u = new URL(a.url) } catch { return { refuse: 'bad_url' } }
  if (u.protocol !== 'https:' || u.hostname !== SB_HOST || u.port !== '' || u.username || u.password || u.hash) return { refuse: 'bad_url' }
  if (!CHAT_PATH_RE.test(u.pathname)) return { refuse: 'bad_url' }
  const keys = [...u.searchParams.keys()]
  if (keys.length !== 1 || keys[0] !== 'token') return { refuse: 'bad_url' }
  if (!(a.bytes instanceof Uint8Array)) return { refuse: 'bad_image' }
  const bytes = a.bytes
  if (!bytes.length || bytes.length > MAX_CHAT_IMG_BYTES) return { refuse: bytes.length ? 'too_big' : 'bad_image' }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return { refuse: 'bad_image' }
  return { url: u.href, init: { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'false' }, body: new Uint8Array(bytes) } }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string | Uint8Array; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>

export async function runRequest(req: BuiltRequest | { refuse: string }, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<MsApiResult> {
  if ('refuse' in req) return { status: 400, json: { ok: false, error: req.refuse } }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const r = await fetchImpl(req.url, { ...req.init, signal: ctrl.signal })
    let json: unknown = null
    try { const s = await r.text(); json = s ? JSON.parse(s) : null } catch { json = null }
    return { status: r.status, json }
  } catch {
    return { status: 0, json: { ok: false, error: 'network' } }
  } finally {
    clearTimeout(t)
  }
}

interface CapturableImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(o: { width: number; height: number; quality?: 'good' | 'better' | 'best' }): CapturableImage
  toJPEG(q: number): Buffer
}

/** The window that asked, as a JPEG data URL (≤ maxSide px, ≤ 600 KB) or null. */
export async function captureSender(sender: { capturePage(): Promise<unknown> }, maxSide = 1280): Promise<string | null> {
  try {
    let img = (await sender.capturePage()) as CapturableImage
    if (!img || img.isEmpty()) return null
    const { width, height } = img.getSize()
    const k = Math.min(1, maxSide / Math.max(width, height, 1))
    if (k < 1) img = img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'good' })
    let buf = img.toJPEG(70)
    if (buf.length > MAX_SHOT_BYTES) buf = img.toJPEG(50)
    if (buf.length > MAX_SHOT_BYTES) return null
    return 'data:image/jpeg;base64,' + buf.toString('base64')
  } catch {
    return null
  }
}

/** True only for the runner's own main frame: the app's main window (checked
 *  by `isOwnWindow`, set before the first loadURL so early calls pass), its
 *  top-level frame, on the same origin as the runner base URL the window was
 *  loaded with (127.0.0.1:<port> or the configured remote). */
export function isRunnerSender<S extends { getURL(): string }>(
  e: { sender: S; senderFrame?: { url: string; parent?: unknown } | null },
  base: string | null,
  isOwnWindow: (sender: S) => boolean,
): boolean {
  try {
    if (!base) return false
    if (!isOwnWindow(e.sender)) return false
    const f = e.senderFrame
    // a top-level frame has no parent (an iframe on any page is refused)
    if (!f || f.parent) return false
    const want = new URL(base)
    const got = new URL(f.url || e.sender.getURL())
    return (got.protocol === 'http:' || got.protocol === 'https:') && got.origin === want.origin
  } catch {
    return false
  }
}

/** Wire the four channels. `allowSender` keeps them to our own window. */
export function attachMsApi(ipcMain: IpcMain, allowSender: (e: IpcMainInvokeEvent) => boolean): void {
  ipcMain.handle('ms:api', async (e, args: unknown): Promise<MsApiResult> => {
    if (!allowSender(e)) return { status: 403, json: { ok: false, error: 'bad_sender' } }
    return runRequest(buildApiRequest(args))
  })
  ipcMain.handle('ms:shotUpload', async (e, args: unknown): Promise<MsApiResult> => {
    if (!allowSender(e)) return { status: 403, json: { ok: false, error: 'bad_sender' } }
    return runRequest(buildShotUpload(args))
  })
  ipcMain.handle('ms:chatUpload', async (e, args: unknown): Promise<MsApiResult> => {
    if (!allowSender(e)) return { status: 403, json: { ok: false, error: 'bad_sender' } }
    return runRequest(buildChatUpload(args))
  })
  ipcMain.handle('ms:capture', async (e): Promise<string | null> => {
    if (!allowSender(e)) return null
    return captureSender(e.sender)
  })
}
