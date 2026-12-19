import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeMove, jevMove, jevRequest } from '../src/utils/jev.ts'

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

test('the question for Jev: one choice, every legal move an option, the position as its state', () => {
  const { body, legal } = jevRequest(START, [])
  assert.equal(legal.length, 20)
  const q = (body.questions as any).move
  assert.equal(q.type, 'choice')
  assert.match(q.instructions, /best move for white/)
  assert.deepEqual(Object.keys(q.criteria).sort(), [...legal].sort())
  assert.equal(q.criteria.Nf3, 'knight from g1 to f3')
  assert.equal(q.criteria.e4, 'pawn from e2 to e4')
  const state = body.state as any
  assert.equal(state.fen, START)
  assert.equal(state.side_to_move, 'white')
  assert.equal(state.white_pieces.length, 16)
  assert.ok(state.black_pieces.includes('king e8'))
  assert.equal(body.model, 'jev-latest')
})

test('the options come in a new order each time (Jev leans toward the first)', () => {
  const orders = new Set<string>()
  for (let i = 0; i < 8; i++) orders.add(Object.keys((jevRequest(START).body.questions as any).move.criteria).join(' '))
  assert.ok(orders.size > 1)
})

test('moves in words: captures, en passant, castling, promotion, check and mate', () => {
  const words = (fen: string) => Object.fromEntries(Object.entries((jevRequest(fen).body.questions as any).move.criteria))
  assert.equal(words('rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2').exd5, 'pawn from e4 takes pawn on d5')
  assert.equal(words('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3').exf6, 'pawn from e5 takes pawn on f6 en passant')
  const castle = words('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1')
  assert.equal(castle['O-O'], 'castles kingside')
  assert.equal(castle['O-O-O'], 'castles queenside')
  assert.equal(words('8/P6k/8/8/8/8/8/K7 w - - 0 1')['a8=Q'], 'pawn from a7 to a8, promotes to queen')
  assert.equal(words('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1')['Ra8#'], 'rook from a1 to a8, checkmate')
  assert.equal(describeMove({ san: 'Qh5+', from: 'd1', to: 'h5', piece: 'q' }), 'queen from d1 to h5, check')
})

test('Jev’s answer: its choice is the move; anything else is no move, said in words', async () => {
  const seen: { url: string; auth: string; body: any }[] = []
  const answering = (status: number, body: unknown): typeof fetch => async (url, init) => {
    seen.push({ url: String(url), auth: String((init?.headers as Record<string, string>).Authorization), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify(body), { status })
  }
  const ok = await jevMove(START, [], { key: 'k-test-123456', fetch: answering(200, { model: 'jev-1.14.0', answers: { move: { type: 'choice', choice: 'e4', confidence: 0.4, probabilities: { e4: 0.5, d4: 0.3 } } }, usage: { input_tokens: 300, output_tokens: 1 } }) })
  assert.deepEqual(ok, { move: 'e4', why: '', confidence: 0.4, probabilities: { e4: 0.5, d4: 0.3 } })
  assert.equal(seen[0].url, '/api/jev')
  assert.equal(seen[0].auth, 'Bearer k-test-123456')
  assert.equal(Object.keys(seen[0].body.questions.move.criteria).length, 20)
  assert.deepEqual(await jevMove(START, [], { key: 'k', fetch: answering(200, { answers: { move: { choice: 'Ke2' } } }) }), { move: null, why: 'named no legal move' })
  assert.deepEqual(await jevMove(START, [], { key: 'k', fetch: answering(403, { detail: {} }) }), { move: null, why: 'refused the key' })
  assert.deepEqual(await jevMove(START, [], { key: 'k', fetch: answering(500, {}) }), { move: null, why: 'answered with an error (500)' })
  assert.deepEqual(await jevMove(START, [], { key: 'k', fetch: async () => { throw new TypeError('offline') } }), { move: null, why: 'could not be reached' })
  assert.deepEqual(await jevMove(START, [], { key: '' }), { move: null, why: 'has no key in this browser' })
})

test('Jev is told the piece values, and nothing worked out about the moves', () => {
  const { body } = jevRequest('4k3/8/4p3/3n4/8/8/8/3RK3 w - - 0 1', [], () => 0.5)
  const q = (body.questions as { move: { instructions: string; criteria: Record<string, string> } }).move
  assert.equal((body.state as { piece_values: Record<string, number> }).piece_values.rook, 5)
  assert.match(q.instructions, /in this chess position\? Pieces are worth pawn 1, knight 3, bishop 3, rook 5, queen 9\.$/)
  assert.equal(q.criteria['Rxd5'], 'rook from d1 takes knight on d5')
  assert.ok(!('material' in (body.state as object)))
})
