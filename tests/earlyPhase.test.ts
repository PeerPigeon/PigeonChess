import test from 'node:test'
import assert from 'node:assert/strict'
import { earlyLeaveAction } from '../src/utils/earlyPhase.ts'

test('no moves: either side aborts it (not counted)', () => {
  assert.equal(earlyLeaveAction(0), 'abort')
})

test('one move, the other side has not replied: a draw, not an abort or a loss', () => {
  assert.equal(earlyLeaveAction(1), 'draw')
})

test('the game is under way (2+ moves): leaving resigns', () => {
  assert.equal(earlyLeaveAction(2), 'resign')
  assert.equal(earlyLeaveAction(10), 'resign')
})
