import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  GameState,
  Action,
  Card,
  Player,
  CardPosition
} from './types.js';
import {
  createInitialState,
  transition,
  calculatePlayerScore
} from './engine.js';
import { maskGameState } from './mask.js';

interface Session {
  playerId: string;
  name: string;
  token: string;
  roomId: string;
  isSpectator: boolean;
  ws: WebSocket | null;
  chatTimes: number[]; // send times inside the current rate-limit window
  lastAction: { type: string; ok: boolean; error?: string } | null; // checked by "Call Mistake"
}

interface Room {
  id: string;
  gameState: GameState | null;
  players: Session[];
  spectators: Session[];
  turnTimer: NodeJS.Timeout | null;
  powerTimer: NodeJS.Timeout | null;
  reconnectTimers: Record<string, NodeJS.Timeout>;
  cleanupTimer: NodeJS.Timeout | null;
}

// Actions a client may send; setup, timer and connection actions are server-only
const CLIENT_ACTION_TYPES = new Set<string>([
  'LOOK_BOTTOM_CARDS',
  'DRAW_PILE_DRAW',
  'DRAW_PILE_KEEP',
  'DRAW_PILE_DISCARD',
  'TAKE_DISCARD_SWAP',
  'RESOLVE_POWER_7_8',
  'RESOLVE_POWER_9_10',
  'RESOLVE_POWER_J_Q',
  'RESOLVE_POWER_K_LOOK',
  'RESOLVE_POWER_K',
  'SKIP_POWER',
  'JUMP_IN_TYPE_1',
  'JUMP_IN_TYPE_2',
  'CALL'
]);

const CHAT_MAX_LENGTH = 200;
const CHAT_WINDOW_MS = 10000;
const CHAT_MAX_PER_WINDOW = 5;
const REACTIONS = new Set(['👍', '😂', '😮', '😡', '🔥', '👏', '🤔', '😭']);

const ACTION_LABELS: Record<string, string> = {
  DRAW_PILE_DRAW: 'draw from the pile',
  DRAW_PILE_KEEP: 'keep the drawn card',
  DRAW_PILE_DISCARD: 'discard the drawn card',
  TAKE_DISCARD_SWAP: 'take the discard',
  RESOLVE_POWER_7_8: 'look at own card',
  RESOLVE_POWER_9_10: "look at an opponent's card",
  RESOLVE_POWER_J_Q: 'blind swap',
  RESOLVE_POWER_K_LOOK: 'King look',
  RESOLVE_POWER_K: 'King swap decision',
  SKIP_POWER: 'skip power',
  JUMP_IN_TYPE_1: 'jump in with own card',
  JUMP_IN_TYPE_2: "jump in with an opponent's card",
  CALL: 'call'
};

// Prototype-free maps, so ids like "__proto__" from clients can't hit Object.prototype
const rooms: Record<string, Room> = Object.create(null);
const sessions: Record<string, Session> = Object.create(null); // token -> Session

const NAME_MAX_LENGTH = 20;
const MAX_MESSAGE_BYTES = 16 * 1024;

function cleanName(name: unknown, fallback: string): string {
  const trimmed = typeof name === 'string' ? [...name.trim()].slice(0, NAME_MAX_LENGTH).join('') : '';
  return trimmed || fallback;
}

const PORT = Number(process.env.PORT) || 8080;
// Overridable so tests don't wait 30 s per timeout; production uses the rule defaults
const TURN_MS = Number(process.env.TURN_TIMER_MS) || 30000; // turn and power timers
const RECONNECT_MS = Number(process.env.RECONNECT_MS) || 300000;
// How long an empty lobby or finished game survives, so a page refresh doesn't lose the room
const EMPTY_ROOM_GRACE_MS = Number(process.env.EMPTY_ROOM_GRACE_MS) || 30000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIST = path.resolve(__dirname, '../../client/dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

// Serve the built client (client/dist) so `npm start` gives a playable game.
const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }
  try {
    let urlPath: string;
    try {
      urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    let filePath = path.normalize(path.join(CLIENT_DIST, urlPath));

    // Path traversal guard
    if (filePath !== CLIENT_DIST && !filePath.startsWith(CLIENT_DIST + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(CLIENT_DIST, 'index.html');
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Client build not found. Run: npm run build:client');
      return;
    }

    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[http] Error serving request:', err);
    res.writeHead(500).end('Internal server error');
  }
});
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

// The longest-seated player still connected, so a rematch never waits on a host who left
function currentHostId(room: Room): string | null {
  return room.players.find(p => p.ws)?.playerId ?? null;
}

// Broadcast game state to all clients in a room
function broadcastRoomState(room: Room) {
  const allClients = [...room.players, ...room.spectators];

  for (const client of allClients) {
    if (client.ws && client.ws.readyState === WebSocket.OPEN) {
      const masked = maskGameState(room.gameState, client.playerId, client.isSpectator);
      client.ws.send(
        JSON.stringify({
          type: 'GAME_STATE_UPDATE',
          gameState: masked,
          status: room.gameState?.status || 'setup',
          // Lobby info so everyone sees joins/leaves before the game starts
          players: room.players.map(p => ({ id: p.playerId, name: p.name })),
          hostId: currentHostId(room)
        })
      );
    }
  }
}

// Relay a chat line, reaction or server notice to everyone in the room
function broadcastChat(room: Room, from: Session | null, kind: 'chat' | 'emoji' | 'system', text: string) {
  const payload = JSON.stringify({
    type: 'CHAT',
    kind,
    from: from?.playerId ?? null,
    name: from?.name ?? 'Server',
    spectator: !!from?.isSpectator,
    text,
    ts: Date.now()
  });
  for (const client of [...room.players, ...room.spectators]) {
    if (client.ws && client.ws.readyState === WebSocket.OPEN) client.ws.send(payload);
  }
}

// Start timers for active player
function startTurnTimer(room: Room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.powerTimer) clearTimeout(room.powerTimer);

  room.turnTimer = setTimeout(() => {
    try {
      if (!room.gameState) return;
      console.log(`[Timer] Turn timer expired for player in room ${room.id}`);

      // Auto-forfeit action: trigger FORCE_TIMER_EXPIRY
      const result = transition(room.gameState, { type: 'FORCE_TIMER_EXPIRY', timestamp: Date.now() }, Date.now());
      room.gameState = result.state;
      broadcastRoomState(room);

      if (room.gameState.status !== 'ended') {
        startTurnTimer(room);
      }
    } catch (err) {
      console.error(`[Timer] Unhandled error in turn timer for room ${room.id}:`, err);
    }
  }, TURN_MS);
}

function startPowerTimer(room: Room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.powerTimer) clearTimeout(room.powerTimer);

  room.powerTimer = setTimeout(() => {
    try {
      if (!room.gameState) return;
      console.log(`[Timer] Power timer expired for player in room ${room.id}`);

      // Auto-forfeit power: trigger FORCE_TIMER_EXPIRY
      const result = transition(room.gameState, { type: 'FORCE_TIMER_EXPIRY', timestamp: Date.now() }, Date.now());
      room.gameState = result.state;
      broadcastRoomState(room);

      if (room.gameState.status !== 'ended') {
        startTurnTimer(room);
      }
    } catch (err) {
      console.error(`[Timer] Unhandled error in power timer for room ${room.id}:`, err);
    }
  }, TURN_MS);
}

// Handle client messages
function handleMessage(ws: WebSocket, data: string, clientSession: { session: Session | null }) {
  // ── Top-level guard: an exception from ANY message must never crash the server.
  // It is caught here, logged, and only the originating client receives an error.
  try {
    _handleMessage(ws, data, clientSession);
  } catch (err) {
    console.error('[handleMessage] Unhandled exception — isolating to client:', err);
    try {
      ws.send(JSON.stringify({ type: 'ERROR', error: 'Internal server error — your action could not be processed' }));
    } catch (_) { /* socket may already be closed */ }
  }
}

function _handleMessage(ws: WebSocket, data: string, clientSession: { session: Session | null }) {
  let message;
  try {
    message = JSON.parse(data);
  } catch (err) {
    ws.send(JSON.stringify({ type: 'ERROR', error: 'Invalid JSON format' }));
    return;
  }
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    ws.send(JSON.stringify({ type: 'ERROR', error: 'Invalid message' }));
    return;
  }

  const timestamp = Date.now();

  switch (message.type) {
    case 'CREATE_ROOM': {
      // One socket holds one seat; otherwise a single connection can create rooms and sessions without limit.
      if (clientSession.session) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Already in a room' }));
        return;
      }
      const roomId = crypto.randomBytes(3).toString('hex').toUpperCase(); // 6 character room code
      const playerId = crypto.randomUUID();
      const token = crypto.randomUUID();

      const session: Session = {
        playerId,
        name: cleanName(message.playerName, 'Player 1'),
        token,
        roomId,
        isSpectator: false,
        ws,
        chatTimes: [],
        lastAction: null
      };

      sessions[token] = session;
      clientSession.session = session;

      rooms[roomId] = {
        id: roomId,
        gameState: null,
        players: [session],
        spectators: [],
        turnTimer: null,
        powerTimer: null,
        reconnectTimers: {},
        cleanupTimer: null
      };

      ws.send(
        JSON.stringify({
          type: 'ROOM_CREATED',
          roomId,
          token,
          playerId,
          players: [{ id: playerId, name: session.name }]
        })
      );
      break;
    }

    case 'JOIN_ROOM': {
      // One socket holds one seat; otherwise a single connection can create rooms and sessions without limit.
      if (clientSession.session) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Already in a room' }));
        return;
      }
      const { playerName, isSpectator } = message;
      const roomId = typeof message.roomId === 'string' ? message.roomId.trim().toUpperCase() : '';
      const room = rooms[roomId];
      if (!room) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Room not found' }));
        return;
      }

      const playerId = crypto.randomUUID();
      const token = crypto.randomUUID();
      const joinAsSpectator = !!isSpectator || room.players.length >= 4 || room.gameState !== null;

      const session: Session = {
        playerId,
        name: cleanName(playerName, `Player ${room.players.length + 1}`),
        token,
        roomId,
        isSpectator: joinAsSpectator,
        ws,
        chatTimes: [],
        lastAction: null
      };

      sessions[token] = session;
      clientSession.session = session;

      if (joinAsSpectator) {
        room.spectators.push(session);
      } else {
        room.players.push(session);
      }

      ws.send(
        JSON.stringify({
          type: 'ROOM_JOINED',
          roomId,
          token,
          playerId,
          isSpectator: joinAsSpectator,
          players: room.players.map(p => ({ id: p.playerId, name: p.name }))
        })
      );

      // Broadcast updated lobby
      broadcastRoomState(room);
      break;
    }

    case 'START_GAME': {
      const session = clientSession.session;
      if (!session) return;
      const room = rooms[session.roomId];
      if (!room || currentHostId(room) !== session.playerId) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Only the host can start the game' }));
        return;
      }

      if (room.gameState && room.gameState.status !== 'ended') {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Game already in progress' }));
        return;
      }

      // Players who left after the last game would only stall the rematch
      const present = room.players.filter(p => p.ws);
      if (present.length < 2) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Need at least 2 players to start' }));
        return;
      }

      room.players = present;
      const playerIds = room.players.map(p => p.playerId);
      // Winner of the previous game goes first
      const previousWinner = room.gameState?.winner_ids[0];
      room.gameState = createInitialState(playerIds, previousWinner);
      room.gameState.turn_timer_start = timestamp;
      for (const p of room.players) {
        room.gameState.players[p.playerId].name = p.name;
        p.lastAction = null; // "Call Mistake" must not judge a move from the last game
      }

      ws.send(JSON.stringify({ type: 'GAME_STARTED', roomId: room.id }));
      broadcastRoomState(room);
      startTurnTimer(room);
      break;
    }

    case 'GAME_ACTION': {
      const session = clientSession.session;
      if (!session || session.isSpectator) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Spectators cannot execute game actions' }));
        return;
      }

      const room = rooms[session.roomId];
      if (!room || !room.gameState) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Game not in progress' }));
        return;
      }

      const raw = message.action;
      if (!raw || typeof raw !== 'object' || !CLIENT_ACTION_TYPES.has(raw.type)) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Invalid game action' }));
        return;
      }
      // Server-side validation: the acting player is always the session's player
      const action = { ...raw, player_id: session.playerId, timestamp } as Action;

      const prevState = room.gameState;
      const result = transition(prevState, action, timestamp);
      // Persist even on failure: a mistake penalty may have been applied
      room.gameState = result.state;

      if (!result.success) {
        ws.send(JSON.stringify({ type: 'ACTION_FAILED', error: result.error }));
      }
      session.lastAction = { type: action.type, ok: result.success, error: result.error };

      // Timers only restart when the turn or phase actually moves on, so
      // out-of-turn jump-ins don't reset the active player's clock.
      const turnMoved =
        room.gameState.current_player_index !== prevState.current_player_index ||
        room.gameState.turn_phase !== prevState.turn_phase;
      if (room.gameState.status === 'ended') {
        if (room.turnTimer) clearTimeout(room.turnTimer);
        if (room.powerTimer) clearTimeout(room.powerTimer);
      } else if (turnMoved) {
        room.gameState = { ...room.gameState, turn_timer_start: timestamp };
        if (room.gameState.turn_phase === 'resolving_power') {
          startPowerTimer(room);
        } else {
          startTurnTimer(room);
        }
      }

      broadcastRoomState(room);
      break;
    }

    case 'CHAT':
    case 'REACTION': {
      const session = clientSession.session;
      const room = session && rooms[session.roomId];
      if (!session || !room) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Join a room first' }));
        return;
      }

      const text = message.type === 'CHAT' ? (typeof message.text === 'string' ? message.text.trim() : '') : message.emoji;
      if (message.type === 'CHAT' && (!text || text.length > CHAT_MAX_LENGTH)) {
        ws.send(JSON.stringify({ type: 'ERROR', error: `Messages must be 1–${CHAT_MAX_LENGTH} characters` }));
        return;
      }
      if (message.type === 'REACTION' && !REACTIONS.has(text)) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Unknown reaction' }));
        return;
      }

      session.chatTimes = session.chatTimes.filter(t => timestamp - t < CHAT_WINDOW_MS);
      if (session.chatTimes.length >= CHAT_MAX_PER_WINDOW) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Slow down — too many messages' }));
        return;
      }
      session.chatTimes.push(timestamp);

      broadcastChat(room, session, message.type === 'CHAT' ? 'chat' : 'emoji', text);
      break;
    }

    case 'REPORT_MISTAKE': {
      // Every detectable violation is already penalised automatically, so a
      // manual call checks the accused player's last action against the
      // server's record and announces the verdict. No one is penalised by it.
      const session = clientSession.session;
      const room = session && rooms[session.roomId];
      if (!session || !room || !room.gameState || session.isSpectator) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Only players in a game can call a mistake' }));
        return;
      }
      const accused = room.players.find(p => p.playerId === message.accused_id);
      if (!accused || accused === session) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Pick another player' }));
        return;
      }
      session.chatTimes = session.chatTimes.filter(t => timestamp - t < CHAT_WINDOW_MS);
      if (session.chatTimes.length >= CHAT_MAX_PER_WINDOW) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Slow down — too many messages' }));
        return;
      }
      session.chatTimes.push(timestamp);

      const last = accused.lastAction;
      const label = last ? ACTION_LABELS[last.type] ?? last.type : '';
      const verdict = !last
        ? `${accused.name} hasn't made a move yet.`
        : last.ok
          ? `${accused.name}'s last move (${label}) was legal.`
          : `${accused.name}'s last move (${label}) was already rejected: ${last.error}.`;
      broadcastChat(room, null, 'system', `${session.name} called a mistake on ${accused.name}. Server check: ${verdict}`);
      break;
    }

    case 'RECONNECT': {
      const { roomId, playerId, token } = message;
      const room = rooms[roomId];
      const session = sessions[token];

      if (!room || !session || session.playerId !== playerId || session.roomId !== roomId) {
        ws.send(JSON.stringify({ type: 'RECONNECT_FAILED', error: 'Session expired — please join again' }));
        return;
      }

      // One socket holds one seat; switching would leave the old seat looking connected forever
      if (clientSession.session && clientSession.session !== session) {
        ws.send(JSON.stringify({ type: 'ERROR', error: 'Already in a room' }));
        return;
      }

      if (room.cleanupTimer) {
        clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
      }
      // The game started while this lobby player was away: they have no hand, so they watch
      if (room.gameState && !room.players.includes(session)) session.isSpectator = true;
      if (session.isSpectator && !room.spectators.includes(session)) {
        room.spectators.push(session);
      }

      // A lobby player who dropped (e.g. page refresh) gets their seat back
      if (!room.gameState && !session.isSpectator && !room.players.includes(session)) {
        if (room.players.length >= 4) {
          ws.send(JSON.stringify({ type: 'RECONNECT_FAILED', error: 'Lobby is full' }));
          return;
        }
        room.players.push(session);
      }

      // Clear reconnect timer
      if (room.reconnectTimers[playerId]) {
        clearTimeout(room.reconnectTimers[playerId]);
        delete room.reconnectTimers[playerId];
      }

      // Re-assign socket
      session.ws = ws;
      clientSession.session = session;

      if (room.gameState) {
        // Trigger engine RECONNECT action
        const result = transition(room.gameState, { type: 'RECONNECT', player_id: playerId, timestamp }, timestamp);
        room.gameState = result.state;
      }

      ws.send(
        JSON.stringify({
          type: 'RECONNECTED',
          roomId,
          playerId,
          isSpectator: session.isSpectator
        })
      );

      broadcastRoomState(room);
      break;
    }

    default:
      ws.send(JSON.stringify({ type: 'ERROR', error: 'Unknown message type' }));
  }
}

// Handle client disconnections
function handleDisconnect(clientSession: { session: Session | null }, ws: WebSocket) {
  const session = clientSession.session;
  // Ignore sockets the session has already moved off (reconnected elsewhere, or close after error)
  if (!session || session.ws !== ws) return;

  const room = rooms[session.roomId];
  if (!room) return;

  session.ws = null;

  if (session.isSpectator) {
    room.spectators = room.spectators.filter(s => s.playerId !== session.playerId);
    cleanupIfEmpty(room);
    return;
  }

  if (room.gameState) {
    // Fire DISCONNECT action to engine
    const result = transition(room.gameState, { type: 'DISCONNECT', player_id: session.playerId, timestamp: Date.now() }, Date.now());
    room.gameState = result.state;
    broadcastRoomState(room);

    // Start 5-minute reconnect timer
    console.log(`[Reconnect] Player ${session.playerId} disconnected. 5-min window started.`);
    room.reconnectTimers[session.playerId] = setTimeout(() => {
      try {
        console.log(`[Reconnect] Window expired for ${session.playerId}. Eliminating.`);

        // IMPORTANT: always read room.gameState at execution time, not from the closure.
        // The game state may have changed significantly since this timer was created.
        const gameState = room.gameState;
        if (!gameState) return;
        // A finished game keeps its final hands and winner
        if (gameState.status === 'ended') {
          delete room.reconnectTimers[session.playerId];
          return;
        }

        const player = gameState.players[session.playerId];
        // Guard: skip if already eliminated (e.g., lost via 9th-card rule while disconnected)
        if (!player || player.connection_status === 'eliminated') {
          delete room.reconnectTimers[session.playerId];
          return;
        }

        // Build updated player (immutable) — do NOT mutate the object in-place.
        const eliminatedPlayer: Player = {
          ...player,
          connection_status: 'eliminated',
          is_spectator: true,
          cards: [],
          score: 0
        };

        let nextGameState: GameState = {
          ...gameState,
          players: { ...gameState.players, [session.playerId]: eliminatedPlayer },
          // Move their cards face-up to the bottom of the discard pile (top card stays in play)
          discard_pile: [
            ...player.cards.map(c => ({ ...c, face_up: true })),
            ...gameState.discard_pile
          ]
        };

        // Pass turn if they were the active player (engine skips the penalty for eliminated players)
        if (nextGameState.player_order[nextGameState.current_player_index] === session.playerId) {
          const expiry = transition(
            { ...nextGameState, active_power: null },
            { type: 'FORCE_TIMER_EXPIRY', timestamp: Date.now() },
            Date.now()
          );
          nextGameState = expiry.state;
          startTurnTimer(room);
        }

        // Check if the game should end (only one active player remaining)
        const activePlayers = nextGameState.player_order.filter(id => {
          const p = nextGameState.players[id];
          return p && p.connection_status !== 'eliminated' && !p.is_spectator;
        });

        if (activePlayers.length <= 1) {
          nextGameState = { ...nextGameState, status: 'ended' };
          let minScore = Infinity;
          let winners: string[] = [];
          for (const id of nextGameState.player_order) {
            const p = nextGameState.players[id];
            if (p && p.connection_status !== 'eliminated' && !p.is_spectator) {
              const s = calculatePlayerScore(p);
              if (s < minScore) { minScore = s; winners = [id]; }
              else if (s === minScore) { winners.push(id); }
            }
          }
          nextGameState = { ...nextGameState, winner_ids: winners };
        }

        room.gameState = nextGameState;
        delete room.reconnectTimers[session.playerId];
        broadcastRoomState(room);
      } catch (err) {
        console.error(`[Reconnect] Error eliminating player ${session.playerId}:`, err);
        delete room.reconnectTimers[session.playerId];
      }
    }, RECONNECT_MS);
  } else {
    // If game has not started yet, simply remove player from lobby
    room.players = room.players.filter(p => p.playerId !== session.playerId);
    broadcastRoomState(room);
  }
  cleanupIfEmpty(room);
}

// Drop a room nobody is connected to after a grace period: short in the lobby
// or after a game, a little past the reconnect window mid-game
function cleanupIfEmpty(room: Room) {
  if (room.cleanupTimer || [...room.players, ...room.spectators].some(s => s.ws)) return;
  const inProgress = room.gameState && room.gameState.status !== 'ended';
  room.cleanupTimer = setTimeout(() => {
    room.cleanupTimer = null;
    if (![...room.players, ...room.spectators].some(s => s.ws)) deleteRoom(room);
  }, inProgress ? RECONNECT_MS + 60 * 1000 : EMPTY_ROOM_GRACE_MS);
}

function deleteRoom(room: Room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.powerTimer) clearTimeout(room.powerTimer);
  if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
  Object.values(room.reconnectTimers).forEach(clearTimeout);
  // Includes lobby players who left, whose sessions are no longer in room.players
  for (const [token, s] of Object.entries(sessions)) {
    if (s.roomId === room.id) delete sessions[token];
  }
  delete rooms[room.id];
  console.log(`[Room] ${room.id} closed (empty)`);
}

// Websocket setup
server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, ws => {
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', ws => {
  const clientSession: { session: Session | null } = { session: null };

  ws.on('message', data => {
    handleMessage(ws, data.toString(), clientSession);
  });

  ws.on('close', () => {
    handleDisconnect(clientSession, ws);
  });

  ws.on('error', err => {
    console.error(`Socket error:`, err);
    handleDisconnect(clientSession, ws);
  });
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — is another game server running? Stop it, or start with a different port: $env:PORT=8081; npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  console.log(`Multiplayer card game server running on http://localhost:${PORT}`);
  console.log(`WebSocket endpoint: ws://localhost:${PORT}`);
  if (!fs.existsSync(CLIENT_DIST)) {
    console.warn(`[warn] Client build not found at ${CLIENT_DIST} — run "npm run build:client" first.`);
  }
});
