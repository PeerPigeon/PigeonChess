/**
 * How a game that isn't under way yet ends (Dan's rule, Dec 19, 2026).
 *
 * A game only counts once both sides have moved, and it is never ended on a
 * timer — a side that wants out chooses to, by the Abort button or by leaving.
 * By how many half-moves (plies) have been played:
 *  - 0 moves: neither side has moved, so either side may abort it — the game is
 *    called off and not recorded.
 *  - 1 move: one side has moved and the other has not replied. It can no longer
 *    be aborted, so it ends as a draw (offered when a side wants out, and taken
 *    if the other side agrees or either side leaves).
 *  - 2+ moves: an ordinary game is under way; leaving resigns it (a loss).
 */
export type EarlyAction = 'abort' | 'draw' | 'resign'

/** What leaving (going home) or the stop button does, by moves played. */
export function earlyLeaveAction(plies: number): EarlyAction {
  if (plies <= 0) return 'abort'
  if (plies === 1) return 'draw'
  return 'resign'
}
