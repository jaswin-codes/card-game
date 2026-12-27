import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import { WebSocket } from 'ws';

// Same real-server setup as socket.test.ts, but with a reconnect window short enough to run out
const PORT = 40000 + Math.floor(Math.random() * 9000);
let server: ChildProcess;

beforeAll(async () => {
  server = spawn(process.execPath, ['dist/src/server.js'], {
    env: { ...process.env, PORT: String(PORT), TURN_TIMER_MS: '60000', RECONNECT_MS: '300' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  await new Promise<void>(resolve => server.stdout!.on('data', d => String(d).includes('running') && resolve()));
});

afterAll(() => {
  server?.kill();
});

async function join(first: object) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const c = { ws, id: '', roomId: '', state: null as any, send: (m: object) => ws.send(JSON.stringify(m)) };
  ws.on('message', raw => {
    const m = JSON.parse(String(raw));
    if (m.playerId) Object.assign(c, { id: m.playerId, roomId: m.roomId });
    if (m.gameState) c.state = m.gameState;
  });
  await new Promise(r => ws.once('open', r));
  c.send(first);
  await vi.waitFor(() => expect(c.id).not.toBe(''));
  return c;
}

async function startGame() {
  const host = await join({ type: 'CREATE_ROOM', playerName: 'Host' });
  const guest = await join({ type: 'JOIN_ROOM', roomId: host.roomId, playerName: 'Guest' });
  host.send({ type: 'START_GAME' });
  await vi.waitFor(() => expect(guest.state?.status).toBe('playing'));
  return [host, guest];
}

describe('Reconnect window running out', () => {
  it('leaves the result of a finished game alone', async () => {
    const [host, guest] = await startGame();
    // The host goes first: they call, then the guest takes the one final turn
    host.send({ type: 'GAME_ACTION', action: { type: 'CALL' } });
    await vi.waitFor(() => expect(guest.state.status).toBe('final_round'));
    for (const type of ['DRAW_PILE_DRAW', 'DRAW_PILE_DISCARD', 'SKIP_POWER']) guest.send({ type: 'GAME_ACTION', action: { type } });
    await vi.waitFor(() => expect(host.state.status).toBe('ended'));
    const { players, winner_ids } = host.state;

    guest.ws.close();
    await new Promise(r => setTimeout(r, 700));
    expect(host.state.players[guest.id].cards).toEqual(players[guest.id].cards);
    expect(host.state.winner_ids).toEqual(winner_ids);
    host.ws.close();
  });

  it('reveals the cards when only one player is left', async () => {
    const [host, guest] = await startGame();
    guest.ws.close();
    await vi.waitFor(() => expect(host.state.status).toBe('ended'));
    expect(host.state.winner_ids).toEqual([host.id]);
    expect(host.state.players[host.id].cards.every((c: any) => c.face_up)).toBe(true);
    host.ws.close();
  });
});
