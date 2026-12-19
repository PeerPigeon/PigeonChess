/**
 * Jev (TypeSafe's decision model, docs.typesafe.ai) as the Computer, on /jev: asked once for every move.
 *
 * One Choice question per move: the state is the position (its FEN, each side's pieces by square, whose
 * move it is, the moves so far), and the options are every legal move, named in SAN and described in
 * words. The usual piece values are in the state and the instructions (Dan, Dec 19). Facts that can be read
 * straight off the board are given too (Dan, Dec 19: it took a protected pawn with a bishop): which pieces
 * attack and defend each piece, and, for each move, which pieces attack and defend the square it lands on.
 * Nothing is added up or judged for it (no material sums, no engine). Jev answers with one option and a probability for each; the option it picks is played. It is
 * given the options in a new random order each time, since it leans toward the first one it is given.
 *
 * TypeSafe's API refuses requests from web pages (it allows no page's origin), so the page asks this
 * site's own /api/jev (worker/index.ts), which passes the request on with the key the page sent and keeps
 * nothing. The key is the player's own, kept in this browser only (localStorage), and never shown.
 */
import { createChess } from './variant'

const KEY = 'pigeonchess:jev:key'
const MODE_KEY = 'pigeonchess:jev:mode'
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

/**
 * How Jev is asked (Dan, Dec 19): `choice`, one question per move ("which move is best?", Jev's pick is
 * played); or `steps`, TypeSafe's own advice (one small, well-scoped judgment per question, combined in
 * code): two yes/no questions about every legal move, and the page plays the move Jev rates best.
 */
export type JevMode = 'choice' | 'steps' | 'guarded'
export function jevMode(): JevMode {
  try { const m = localStorage.getItem(MODE_KEY); return m === 'steps' || m === 'guarded' ? m : 'choice' } catch { return 'choice' }
}
export function setJevMode(mode: JevMode): void {
  try { localStorage.setItem(MODE_KEY, mode) } catch { /* not remembered */ }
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

type Color = 'w' | 'b'
type Board = { get(square: string): { type: string; color: Color } | undefined | null; attackers(square: string, by?: Color): string[]; move(san: string): unknown; undo(): unknown; turn(): Color; moves(o: { verbose: true }): unknown[]; isCheckmate(): boolean }

/** The pieces of one side that attack a square, in words ("queen d1, knight c3"), or "nothing". */
function piecesOn(board: Board, squares: string[]): string {
  const named = squares.map((sq) => { const p = board.get(sq); return p ? `${PIECE[p.type]} ${sq}` : '' }).filter(Boolean)
  return named.length ? named.join(', ') : 'nothing'
}

/** A piece on the board with who attacks and defends it: "pawn c2 (attacked by bishop f5; defended by queen d1)". */
function pieceWithGuards(board: Board, square: string, type: string, color: Color): string {
  const them: Color = color === 'w' ? 'b' : 'w'
  const attacked = board.attackers(square, them)
  const defended = board.attackers(square, color)
  if (!attacked.length && !defended.length) return `${PIECE[type]} ${square}`
  return `${PIECE[type]} ${square} (attacked by ${piecesOn(board, attacked)}; defended by ${piecesOn(board, defended)})`
}

/** The move in words, then who attacks and defends the square it lands on once it is played. */
function describeWithGuards(board: Board, m: Legal): string {
  const text = describeMove(m)
  if (m.san.endsWith('#')) return text
  const mover = board.turn()
  const them: Color = mover === 'w' ? 'b' : 'w'
  board.move(m.san)
  const attacked = board.attackers(m.to, them)
  const defended = board.attackers(m.to, mover)
  board.undo()
  if (!attacked.length) return text
  return `${text}; on ${m.to} it is then attacked by ${piecesOn(board, attacked)} and defended by ${piecesOn(board, defended.filter((sq) => sq !== m.to))}`
}

const shuffled = <T,>(list: T[], random: () => number): T[] => {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]] }
  return out
}

/** The position as Jev is given it, the same in both modes. */
function positionState(fen: string, history: string[]) {
  const board = createChess(fen)
  const legal = board.moves({ verbose: true }) as Legal[]
  const side = board.turn() === 'w' ? 'white' : 'black'
  const pieces: Record<'white' | 'black', string[]> = { white: [], black: [] }
  for (const row of board.board() as ({ square: string; type: string; color: 'w' | 'b' } | null)[][]) {
    for (const p of row) if (p) pieces[p.color === 'w' ? 'white' : 'black'].push(pieceWithGuards(board, p.square, p.type, p.color))
  }
  const state = {
    game: 'chess', fen, side_to_move: side, white_pieces: pieces.white, black_pieces: pieces.black, moves_so_far: history,
    piece_values: { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9 },
  }
  return { board, legal, side, state }
}

/** The request for one move (TypeSafe's POST /v1/systemone), and the legal moves it offers. */
export function jevRequest(fen: string, history: string[] = [], random: () => number = Math.random): { body: Record<string, unknown>; legal: string[] } {
  const { board, legal, side, state } = positionState(fen, history)
  const criteria: Record<string, string> = {}
  for (const m of shuffled(legal, random)) criteria[m.san] = describeWithGuards(board, m)
  return {
    legal: legal.map((m) => m.san),
    body: {
      model: JEV_MODEL,
      state,
      questions: {
        move: {
          type: 'choice',
          instructions: `Which move is the best move for ${side} in this chess position? Pieces are worth pawn 1, knight 3, bishop 3, rook 5, queen 9.`,
          criteria,
        },
      },
    },
  }
}

/**
 * `steps`: for every legal move, two yes/no (Noul) questions, all in one request (TypeSafe evaluates them
 * in parallel): does it give away material that can't be won back, and is it a good move. Ids are m<i>_l
 * and m<i>_g, i the move's place in `legal`.
 */
export function jevStepRequest(fen: string, history: string[] = []): { body: Record<string, unknown>; legal: string[] } {
  const { board, legal, side, state } = positionState(fen, history)
  const other = side === 'white' ? 'black' : 'white'
  const questions: Record<string, unknown> = {}
  legal.forEach((m, i) => {
    const move = `${m.san} (${describeWithGuards(board, m)})`
    questions[`m${i}_l`] = {
      type: 'noul',
      instructions: `If ${side} plays ${move}, can ${other} then win material (pieces worth pawn 1, knight 3, bishop 3, rook 5, queen 9) that ${side} cannot win back?`,
      criteria: { true: `${other} wins material that ${side} cannot win back`, false: `${side} gives nothing away, or gets at least as much back` },
    }
    questions[`m${i}_g`] = {
      type: 'noul',
      instructions: `Is ${move} a good move for ${side} in this chess position?`,
      criteria: { true: 'a good move', false: 'not a good move' },
    }
  })
  return { legal: legal.map((m) => m.san), body: { model: JEV_MODEL, state, questions } }
}

/**
 * The page's rule for `steps`: each move's rating is Jev's "good" times its "gives nothing away"
 * (1 − the chance it gives material away); the highest is played. Ties: the first in `legal`.
 */
export function pickFromSteps(legal: string[], answers: Record<string, { noul?: unknown } | undefined>): { move: string; rating: number } | null {
  let best: { move: string; rating: number } | null = null
  legal.forEach((san, i) => {
    const loses = answers[`m${i}_l`]?.noul, good = answers[`m${i}_g`]?.noul
    if (typeof loses !== 'number' || typeof good !== 'number') return
    const rating = good * (1 - loses)
    if (!best || rating > best.rating) best = { move: san, rating }
  })
  return best
}

// ---------------------------------------------------------------- `guarded`: rules in code, judgment by Jev
//
// Dan, Dec 19: what Jev is good at plus reusable logic, no engine eval. The code does the rules and the
// arithmetic, one reply ahead and no further: it plays a mate in one, and leaves out the moves that give
// material away (by the exchanges on a square, counted with the usual piece values) or allow a mate in
// one. Jev judges the moves that are left, a quality at a time (TypeSafe's composite scoring), and the
// page plays the best average. Nothing judges who is better in a position; nothing looks two moves ahead.

/** The usual piece values, for counting exchanges (the king is never taken). */
export const PIECE_VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }

/**
 * What the side to move wins by the exchanges on `square`: the cheapest piece takes first, and each side
 * stops when going on would lose. Counting only; one square.
 */
function exchangeOn(board: Board, square: string, depth = 0): number {
  if (depth > 16) return 0
  const takes = (board.moves({ verbose: true }) as Legal[]).filter((m) => m.to === square && m.captured)
  if (!takes.length) return 0
  const least = takes.reduce((a, b) => (PIECE_VALUE[a.piece] <= PIECE_VALUE[b.piece] ? a : b))
  const won = PIECE_VALUE[least.captured!] + (least.promotion ? PIECE_VALUE[least.promotion] - 1 : 0)
  board.move(least.san)
  const back = exchangeOn(board, square, depth + 1)
  board.undo()
  return Math.max(0, won - back)
}

export interface MoveFacts {
  san: string
  /** Mates at once. */
  mates: boolean
  /** What the move takes (and a promotion adds). */
  took: number
  /** The most the other side can then win on any one square, and where; 0 when nothing. */
  gives: number
  givesOn: string | null
  /** The other side then has a mate in one. */
  allowsMate: boolean
  /** took − gives. */
  net: number
}

/** The facts the code works out about a move: one reply ahead, counting only. */
export function moveFacts(board: Board, m: Legal): MoveFacts {
  const took = (m.captured ? PIECE_VALUE[m.captured] : 0) + (m.promotion ? PIECE_VALUE[m.promotion] - 1 : 0)
  board.move(m.san)
  let mates = false, gives = 0, givesOn: string | null = null, allowsMate = false
  if (board.isCheckmate()) mates = true
  else {
    const seen = new Set<string>()
    for (const r of board.moves({ verbose: true }) as Legal[]) {
      board.move(r.san)
      const mated = board.isCheckmate()
      board.undo()
      if (mated) { allowsMate = true; break }
      if (!r.captured || seen.has(r.to)) continue
      seen.add(r.to)
      const g = exchangeOn(board, r.to)
      if (g > gives) { gives = g; givesOn = r.to }
    }
  }
  board.undo()
  return { san: m.san, mates, took, gives, givesOn, allowsMate, net: took - gives }
}

/**
 * The moves Jev is asked about: a mate in one alone if there is one; else the moves that give nothing
 * away and allow no mate; if there are none, the ones that lose least (no mate allowed, if any can).
 */
export function guardedCandidates(facts: MoveFacts[]): MoveFacts[] {
  const mate = facts.find((f) => f.mates)
  if (mate) return [mate]
  const noMate = facts.filter((f) => !f.allowsMate)
  const pool = noMate.length ? noMate : facts
  const safe = pool.filter((f) => f.net >= 0)
  if (safe.length) return safe
  const least = Math.max(...pool.map((f) => f.net))
  return pool.filter((f) => f.net === least)
}

/** What Jev is asked about each candidate: one quality per yes/no question. */
const QUALITIES: [string, (side: string, move: string) => string][] = [
  ['d', (side, move) => `Does ${move} develop a ${side} piece or make one more active?`],
  ['c', (side, move) => `Does ${move} help ${side} control the center?`],
  ['k', (side, move) => `Does ${move} keep the ${side} king safe?`],
  ['g', (side, move) => `Is ${move} a good move for ${side} in this chess position?`],
]

/** A move in words with what it does to the material, as the code counted it. */
function factsInWords(text: string, f: MoveFacts): string {
  if (f.net > 0) return `${text}; it wins material worth ${f.net}`
  if (f.net < 0) return `${text}; it gives away material worth ${-f.net}`
  if (f.took) return `${text}; an even trade`
  return text
}

/** `guarded`: the request (null when the code plays the move itself, a mate in one or the only candidate). */
export function jevGuardedRequest(fen: string, history: string[] = []): { body: Record<string, unknown> | null; legal: string[]; candidates: MoveFacts[] } {
  const { board, legal, side, state } = positionState(fen, history)
  const facts = legal.map((m) => moveFacts(board as Board, m))
  const candidates = guardedCandidates(facts)
  if (candidates.length <= 1) return { body: null, legal: legal.map((m) => m.san), candidates }
  const questions: Record<string, unknown> = {}
  candidates.forEach((f, i) => {
    const m = legal.find((l) => l.san === f.san)!
    const move = `${m.san} (${factsInWords(describeWithGuards(board, m), f)})`
    for (const [id, ask] of QUALITIES) questions[`m${i}_${id}`] = { type: 'noul', instructions: ask(side, move) }
  })
  return { body: { model: JEV_MODEL, state, questions }, legal: legal.map((m) => m.san), candidates }
}

/** The page's rule for `guarded`: the candidate with the highest average of Jev's yes for each quality. */
export function pickFromGuarded(candidates: MoveFacts[], answers: Record<string, { noul?: unknown } | undefined>): { move: string; rating: number } | null {
  let best: { move: string; rating: number } | null = null
  candidates.forEach((f, i) => {
    const ps = QUALITIES.map(([id]) => answers[`m${i}_${id}`]?.noul)
    if (!ps.every((p) => typeof p === 'number')) return
    const rating = (ps as number[]).reduce((a, b) => a + b, 0) / ps.length
    if (!best || rating > best.rating) best = { move: f.san, rating }
  })
  return best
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
export async function jevMove(fen: string, history: string[] = [], o: { key?: string; fetch?: typeof fetch; url?: string; random?: () => number; mode?: JevMode } = {}): Promise<JevAnswer> {
  const key = o.key ?? jevKey()
  if (!key) return { move: null, why: 'has no key in this browser' }
  const mode = o.mode ?? jevMode()
  let guarded: MoveFacts[] = []
  let body: Record<string, unknown>, legal: string[]
  if (mode === 'guarded') {
    const g = jevGuardedRequest(fen, history)
    if (!g.legal.length) return { move: null, why: 'had no move to make' }
    // A mate in one, or a single move that gives nothing away: the rules decide, Jev is not asked.
    if (!g.body) return { move: g.candidates[0].san, why: '', confidence: 1 }
    body = g.body; legal = g.legal; guarded = g.candidates
  } else ({ body, legal } = mode === 'steps' ? jevStepRequest(fen, history) : jevRequest(fen, history, o.random))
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
  let data: { answers?: Record<string, { choice?: unknown; confidence?: unknown; probabilities?: unknown; noul?: unknown } | undefined>; detail?: unknown; error?: unknown } | null = null
  try { data = await res.json() } catch { data = null }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { move: null, why: 'refused the key' }
    if (res.status === 429) return { move: null, why: 'is answering too many requests right now' }
    return { move: null, why: `answered with an error (${res.status})` }
  }
  if (mode === 'guarded') {
    const picked = pickFromGuarded(guarded, data?.answers ?? {})
    return picked ? { move: picked.move, why: '', confidence: picked.rating } : { move: null, why: 'rated no move' }
  }
  if (mode === 'steps') {
    const picked = pickFromSteps(legal, data?.answers ?? {})
    return picked ? { move: picked.move, why: '', confidence: picked.rating } : { move: null, why: 'rated no move' }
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
