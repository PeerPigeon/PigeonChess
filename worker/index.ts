/**
 * chess.peer.ooo: the static app (ASSETS), and one route, POST /api/push,
 * that sends a notification to a player who is away: "Your move" or "Your
 * game started". The opponent's page asks for it with the player's push
 * subscription (which only that opponent has, given over the game's
 * encrypted link). The text is fixed here, not sent by the page, so the
 * route cannot carry anything else; it sends only to the browsers' push
 * services, and at most once every few seconds per subscription.
 */
import { encryptPayload, isPushService, vapidHeader, type PushSubscriptionJson } from './push'

interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> }
  /** The VAPID private key (JWK, JSON), a secret. */
  VAPID_PRIVATE_JWK: string
  VAPID_PUBLIC_KEY: string
}

const SUBJECT = 'https://chess.peer.ooo'
const MIN_GAP_MS = 4000
const lastSent = new Map<string, number>()

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

async function push(request: Request, env: Env): Promise<Response> {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) return json({ ok: false, error: 'notifications are not set up here' }, 503)
  const text = await request.text()
  if (text.length > 4096) return json({ ok: false, error: 'too large' }, 413)
  let body: { sub?: PushSubscriptionJson; kind?: string; gameId?: string }
  try { body = JSON.parse(text) } catch { return json({ ok: false, error: 'bad JSON' }, 400) }
  const sub = body.sub
  const kind = body.kind === 'start' || body.kind === 'move' || body.kind === 'test' ? body.kind : null
  if (!kind || !sub || typeof sub.endpoint !== 'string' || !sub.keys || !isPushService(sub.endpoint)) return json({ ok: false, error: 'bad request' }, 400)
  const gameId = String(body.gameId ?? '').replace(/[^\w.-]/g, '').slice(0, 64)
  const now = Date.now()
  if (now - (lastSent.get(sub.endpoint) ?? 0) < MIN_GAP_MS) return json({ ok: false, error: 'too soon' }, 429)
  lastSent.set(sub.endpoint, now)
  if (lastSent.size > 10_000) lastSent.clear()
  let payload: Uint8Array
  try { payload = await encryptPayload(sub, new TextEncoder().encode(JSON.stringify({ kind, gameId }))) } catch { return json({ ok: false, error: 'bad subscription' }, 400) }
  const response = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, JSON.parse(env.VAPID_PRIVATE_JWK), env.VAPID_PUBLIC_KEY, SUBJECT, now),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
      // A newer "your move" for the same game replaces one not yet delivered.
      ...(gameId ? { Topic: gameId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'game' } : {}),
    },
    body: payload,
  })
  // 404/410: the subscription is gone (the player turned notifications off, or uninstalled).
  return json({ ok: response.ok, status: response.status, gone: response.status === 404 || response.status === 410 }, response.ok ? 200 : 502)
}

/**
 * POST /api/jev (the /jev page): TypeSafe's API allows no web page's origin, so the page's question for Jev
 * (one chess move) is passed on from here, with the key the page sent, and the answer passed back. Nothing
 * is kept or logged: no key, no question, no answer. Only this site's own pages ask, only JSON of modest
 * size, and only TypeSafe's one endpoint is reached.
 */
const JEV_URL = 'https://api.typesafe.ai/v1/systemone'
async function jev(request: Request): Promise<Response> {
  const auth = request.headers.get('Authorization') ?? ''
  if (!/^Bearer \S{8,512}$/.test(auth)) return json({ ok: false, error: 'no key' }, 401)
  const text = await request.text()
  // 256 KB: the step-by-step mode asks two questions about every legal move (about 30 KB in a middlegame).
  if (text.length > 256 * 1024) return json({ ok: false, error: 'too large' }, 413)
  try { JSON.parse(text) } catch { return json({ ok: false, error: 'bad JSON' }, 400) }
  let answer: Response
  try { answer = await fetch(JEV_URL, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: text }) } catch { return json({ ok: false, error: 'TypeSafe could not be reached' }, 502) }
  return new Response(await answer.text(), { status: answer.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
}

// The card a link to a shared game shows in chats and social apps (index.html has the standard one).
declare const HTMLRewriter: any
const SHARED_CARD: Record<string, string> = {
  'og:title': 'A shared game on PigeonChess',
  'og:description': 'Replay this game of chess move by move on PigeonChess.',
  'og:image': 'https://chess.peer.ooo/og-game.png?v=2',
  'og:image:alt': 'PigeonChess: a shared game. Replay it move by move.',
  'twitter:title': 'A shared game on PigeonChess',
  'twitter:description': 'Replay this game of chess move by move on PigeonChess.',
  'twitter:image': 'https://chess.peer.ooo/og-game.png?v=2',
}
function sharedGameCard(page: Response): Response {
  if (!(page.headers.get('Content-Type') ?? '').includes('text/html')) return page
  return new HTMLRewriter().on('meta', {
    element(el: any) {
      const name = el.getAttribute('property') ?? el.getAttribute('name')
      if (name && SHARED_CARD[name]) el.setAttribute('content', SHARED_CARD[name])
    },
  }).transform(page)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/push') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
      // Only the app's own pages ask.
      const origin = request.headers.get('Origin')
      if (origin && origin !== url.origin) return json({ ok: false, error: 'not from this app' }, 403)
      return push(request, env)
    }
    if (url.pathname === '/api/jev') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405)
      // Only the app's own pages ask (a browser always says where a POST comes from).
      if (request.headers.get('Origin') !== url.origin) return json({ ok: false, error: 'not from this app' }, 403)
      return jev(request)
    }
    if (url.pathname === '/api/push-key') return json({ key: env.VAPID_PUBLIC_KEY ?? null })
    // A link to a shared game (?game=…): the same page, with the social card for a shared game.
    if (url.searchParams.has('game') && request.method === 'GET') return sharedGameCard(await env.ASSETS.fetch(request))
    return env.ASSETS.fetch(request)
  },
}
