/**
 * Jev (TypeSafe's decision model, docs.typesafe.ai) as the Computer, on /jev: asked once for every move.
 *
 * One Choice question per move: the state is the position (its FEN, each side's pieces by square, whose
 * move it is, the moves so far), and the options are every legal move, named in SAN and described in
 * words. The usual piece values are in the state and the instructions (Dec 19, Dan: Jev gave a rook for a
 * knight with nothing to show for it). Nothing worked out here or by an engine is given to it (Dan,
 * Dec 19): only the position, and, once positions can be looked up, what the Lichess data holds. Jev answers with one option and a probability for each; the option it picks is played. It is
 * given the options in a new random order each time, since it leans toward the first one it is given.
 *
 * TypeSafe's API refuses requests from web pages (it allows no page's origin), so the page asks this
 * site's own /api/jev (worker/index.ts), which passes the request on with the key the page sent and keeps
 * nothing. The key is the player's own, kept in this browser only (localStorage), and never shown.
 */
import { createChess } from './variant'

const KEY = 'pigeonchess:jev:key'
export const JEV_MODEL = 'jev-latest'
const ASK_MS = 25_000

export function jevKey(): string {
  try { return localStorage.getItem(KEY) ?? '' } catch { return '' }
}
/** Keeps the key in this browser (an empty one forgets it); false when the browser keeps nothing. */
export function setJevKey(key: string): boolean {
  try {
    if (key.trim()) localStorage.setItem(KEY, key.trim())
    else localStorage.removeItem(KEY)
    return true
  } catch { return false }
}

type Legal = { san: string; from: string; to: string; piece: string; captured?: string; promotion?: string; flags?: string }
const PIECE: Record<string, string> = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }

/** A legal move in words: "knight from g1 to f3", "pawn from e4 takes pawn on d5", "castles kingside", … */
export function describeMove(m: Legal): string {
  const flags = m.flags ?? ''
  let text = flags.includes('k') ? 'castles kingside' : flags.includes('q') ? 'castles queenside'
    : m.captured ? `${PIECE[m.piece]} from ${m.from} takes ${PIECE[m.captured]} on ${flags.includes('e') ? `${m.to} en passant` : m.to}`
      : `${PIECE[m.piece]} from ${m.from} to ${m.to}`
  if (m.promotion) text += `, promotes to ${PIECE[m.promotion]}`
  if (m.san.endsWith('#')) text += ', checkmate'
  else if (m.san.endsWith('+')) text += ', check'
  return text
}

/** The usual piece values (the king is never traded). */
export const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }

const shuffled = <T,>(list: T[], random: () => number): T[] => {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]] }
  return out
}

/** The request for one move (TypeSafe's POST /v1/systemone), and the legal moves it offers. */
export function jevRequest(fen: string, history: string[] = [], random: () => number = Math.random): { body: Record<string, unknown>; legal: string[] } {
  const board = createChess(fen)
  const legal = board.moves({ verbose: true }) as Legal[]
  const side = board.turn() === 'w' ? 'white' : 'black'
  const pieces: Record<'white' | 'black', string[]> = { white: [], black: [] }
  for (const row of board.board() as ({ square: string; type: string; color: 'w' | 'b' } | null)[][]) {
    for (const p of row) if (p) pieces[p.color === 'w' ? 'white' : 'black'].push(`${PIECE[p.type]} ${p.square}`)
  }
  const criteria: Record<string, string> = {}
  for (const m of shuffled(legal, random)) criteria[m.san] = describeMove(m)
  return {
    legal: legal.map((m) => m.san),
    body: {
      model: JEV_MODEL,
      state: {
        game: 'chess', fen, side_to_move: side, white_pieces: pieces.white, black_pieces: pieces.black, moves_so_far: history,
        piece_values: { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9 },
      },
      questions: {
        move: {
          type: 'choice',
          instructions: `Which move is the best move for ${side} in this chess position? Pieces are worth pawn 1, knight 3, bishop 3, rook 5, queen 9. Giving up more than you win is a sacrifice: worth it only when it wins more later, such as a checkmate or a bigger piece.`,
          criteria,
        },
      },
    },
  }
}

export interface JevAnswer {
  /** The move Jev picked (SAN), or null with why not. */
  move: string | null
  why: string
  /** How sure it said it was (0 to 1), and its probability for each move, when it answered. */
  confidence?: number
  probabilities?: Record<string, number>
}

/** Jev's move in this position; null (with why, in words that follow "Jev ") when it gives none. */
export async function jevMove(fen: string, history: string[] = [], o: { key?: string; fetch?: typeof fetch; url?: string; random?: () => number } = {}): Promise<JevAnswer> {
  const key = o.key ?? jevKey()
  if (!key) return { move: null, why: 'has no key in this browser' }
  const { body, legal } = jevRequest(fen, history, o.random)
  if (!legal.length) return { move: null, why: 'had no move to make' }
  let res: Response
  try {
    res = await (o.fetch ?? fetch)(o.url ?? '/api/jev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ASK_MS),
    })
  } catch (e) {
    return { move: null, why: (e as Error)?.name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached' }
  }
  let data: { answers?: { move?: { choice?: unknown; confidence?: unknown; probabilities?: unknown } }; detail?: unknown; error?: unknown } | null = null
  try { data = await res.json() } catch { data = null }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { move: null, why: 'refused the key' }
    if (res.status === 429) return { move: null, why: 'is answering too many requests right now' }
    return { move: null, why: `answered with an error (${res.status})` }
  }
  const a = data?.answers?.move
  const choice = typeof a?.choice === 'string' ? a.choice : ''
  if (!legal.includes(choice)) return { move: null, why: 'named no legal move' }
  return {
    move: choice,
    why: '',
    ...(typeof a?.confidence === 'number' ? { confidence: a.confidence } : {}),
    ...(a?.probabilities && typeof a.probabilities === 'object' ? { probabilities: a.probabilities as Record<string, number> } : {}),
  }
}
