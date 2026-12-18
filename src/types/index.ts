export interface GameState {
  id: string
  playerWhite: string | null
  playerBlack: string | null
  currentTurn: 'white' | 'black'
  status: 'waiting' | 'active' | 'finished'
  result?: 'white' | 'black' | 'draw'
  moves: string[]
  fen: string
  createdAt: number
  finishedAt?: number
}

export interface Player {
  id: string
  color: 'white' | 'black'
}

export interface Move {
  from: string
  to: string
  promotion?: 'q' | 'r' | 'b' | 'n'
}

export interface ChessMessage {
  type: 'move' | 'gameStart' | 'gameEnd' | 'resign' | 'offerDraw' | 'acceptDraw' | 'rejectDraw' | 'challengeRejected' | 'draw_offer' | 'draw_accept' | 'takeback_request' | 'takeback_accept' | 'matchmaking' | 'timer_sync' | 'abandon' | 'abort' | 'flag' | 'resign_ack' | 'player'
  gameId?: string
  data?: any
  searching?: boolean
  timeControl?: string | null
  // Optional timer sync payload
  timer?: {
    whiteTime: number
    blackTime: number
    currentTurn: 'white' | 'black'
    lastUpdated: number
  }
  // Vector clock for causal ordering of timer/move events
  vectorClock?: Record<string, number>
  // Abandonment reason
  reason?: 'initial_move_timeout' | 'peer_disconnect' | 'long_move'
  /** For 'abandon' and 'flag': the colour that lost. */
  loser?: 'white' | 'black'
}

export interface MatchmakingRequest {
  playerId: string
  timestamp: number
}

export interface GameHistoryEntry {
  gameId: string
  whitePlayer?: string  // Optional for backwards compatibility
  blackPlayer?: string  // Optional for backwards compatibility
  myPeerId?: string     // Optional for backwards compatibility
  opponent: string
  myColor: 'white' | 'black'
  result: 'win' | 'loss' | 'draw' | 'abandoned'
  moves: string[]
  date: number
  isAI?: boolean        // Optional - indicates if opponent was AI
  aiDifficulty?: number // Optional - AI difficulty level (0=Easy, 1=Medium, 2=Hard, 3=Very Hard)
  aiEngine?: 'standard' | 'pigeonai' | 'local' | 'jev' // Optional - which computer: Stockfish (standard), PigeonAI, Local AI, or Jev (/jev)
  myUsername?: string   // Optional - logged in username
  opponentUsername?: string // Optional - opponent's username (from DHT lookup)
  opening?: string      // Optional - detected opening name
}

export interface Settings {
  settingsVersion?: number
  signalingUrls: string[]
  mutedSignalingUrls?: string[]
  networkName: string
  boardTheme?: string
  customLightSquare?: string
  customDarkSquare?: string
  customWhitePieceColor?: string
  customBlackPieceColor?: string
  customWhitePieceOutline?: string
  customBlackPieceOutline?: string
  pieceTheme?: string
  soundEnabled?: boolean
  /** Notifications (your move, game started); unset: on when installed to the home screen. */
  notifications?: boolean
  /** The clock "Any" plays when both players picked Any (a time control id); 10+0 when unset. */
  anyTimeControl?: string
  whiteArrowColor?: string
  blackArrowColor?: string
  emptyArrowColor?: string
  /** PigeonAI's model on a network of your own (not global): a Hugging Face model or .gguf; unset: the network's. */
  pigeonAIModel?: string
  /** PigeonAI's room in its network (unset: global). */
  pigeonAIRoom?: string
  /** Keep PigeonAI's whole model on this device and serve it to the others (not on global). */
  pigeonAIServeWhole?: boolean
  /** Hold a share of PigeonAI's model on this device's GPU: replaced by pigeonAIShare (no longer read). */
  pigeonAIHold?: boolean
  /** How this device's player takes part in PigeonAI, by its network and room ("network/room"): lend a share of this device, or pay to play. Unset: not chosen, and PigeonAI doesn't run here. */
  pigeonAIShare?: Record<string, 'lend' | 'pay'>
  /** On a network of your own, set with its model: whether its players must lend a share to play (unset: optional). */
  pigeonAIShareRule?: 'required' | 'optional' | 'off'
  /** Local AI: where its model comes from, its name, and whether it is offered (and kept on PigeonFS). */
  pigeonAILocal?: { source: 'file' | 'hf' | 'mesh'; model?: string; name?: string; offer?: boolean; keepOnPigeonFS?: boolean }
  /** Use only what's on this device: no model downloads and no lending (a phone hotspot, a metered connection). */
  pigeonAIDeviceOnly?: boolean
}

export interface BoardTheme {
  id: string
  name: string
  light: string
  dark: string
  highlight: string
  selected: string
  moveDot: string
}

export interface PieceTheme {
  id: string
  name: string
  whiteFill: string
  whiteStroke: string
  blackFill: string
  blackStroke: string
}
