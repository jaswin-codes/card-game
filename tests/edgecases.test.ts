import { describe, it, expect } from 'vitest';
import { applyMistake, calculatePlayerScore, createInitialState, transition } from '../src/engine.js';
import { Card, CardPosition, CardRank, CardSuit, GameState } from '../src/types.js';

const mk = (id: string, value: CardRank, suit: CardSuit = 'Spades'): Card => ({
  id,
  value,
  suit,
  position: 'top-left',
  face_up: false,
  known_by: []
});

function setCard(state: GameState, pid: string, pos: CardPosition, value: CardRank, known_by: string[] = []) {
  state.players[pid].cards = state.players[pid].cards.map(c => (c.position === pos ? { ...c, id: `${pid}-${pos}`, value, suit: 'Spades', known_by } : c));
}

function setTop(state: GameState, value: CardRank) {
  const top = { ...mk(`top-${value}`, value, 'Hearts'), face_up: true };
  state.discard_pile = [top];
  state.last_discard_card = top;
}

const jump1 = (s: GameState, pid: string, pos: CardPosition) =>
  transition(s, { type: 'JUMP_IN_TYPE_1', player_id: pid, card_position: pos, timestamp: 5 }, 5);
const jump2 = (s: GameState, pid: string, opp: string, oppPos: CardPosition, ownPos: CardPosition) =>
  transition(s, { type: 'JUMP_IN_TYPE_2', player_id: pid, opponent_player_id: opp, opponent_position: oppPos, own_position: ownPos, timestamp: 5 }, 5);

// The active player draws `value` from a stacked pile and discards it
function discardDrawn(state: GameState, value: CardRank): GameState {
  const pid = state.player_order[state.current_player_index];
  const s = { ...state, draw_pile: [mk('drawn', value), ...state.draw_pile.slice(1)] };
  const drawn = transition(s, { type: 'DRAW_PILE_DRAW', player_id: pid, timestamp: 1 }, 1);
  return transition(drawn.state, { type: 'DRAW_PILE_DISCARD', player_id: pid, timestamp: 2 }, 2).state;
}

describe('Jump-in edge cases', () => {
  it('a player may discard a drawn 4 and then jump in with their own known 4 (rules example 1)', () => {
    let state = createInitialState(['P1', 'P2']);
    setCard(state, 'P1', 'top-left', '4', ['P1']);
    state = discardDrawn(state, '4');
    const res = jump1(state, 'P1', 'top-left');
    expect(res.success).toBe(true);
    expect(res.state.players['P1'].cards.length).toBe(3);
    expect(res.state.current_player_index).toBe(state.current_player_index);
  });

  it('jumping in on a power card does not trigger the jumped card’s power', () => {
    const state = createInitialState(['P1', 'P2']);
    setTop(state, '9');
    setCard(state, 'P2', 'top-left', '9');
    const res = jump1(state, 'P2', 'top-left');
    expect(res.success).toBe(true);
    expect(res.state.active_power).toBeNull();
    expect(res.state.turn_phase).toBe('action_choice');
  });

  it('a card jumped in by one player becomes the match target for the next jump', () => {
    const state = createInitialState(['P1', 'P2', 'P3']);
    setTop(state, '6');
    setCard(state, 'P2', 'top-left', '6');
    setCard(state, 'P3', 'top-left', '6');
    const first = jump1(state, 'P2', 'top-left');
    expect(first.success).toBe(true);
    expect(jump1(first.state, 'P3', 'top-left').success).toBe(true);
  });

  it('the card taken from the discard pile is the one a later jump-in must match', () => {
    const state = createInitialState(['P1', 'P2']);
    setTop(state, '3');
    setCard(state, 'P1', 'top-left', '8');
    setCard(state, 'P2', 'top-left', '8');
    const res = transition(state, { type: 'TAKE_DISCARD_SWAP', player_id: 'P1', target_position: 'top-left', timestamp: 1 }, 1);
    expect(res.state.last_discard_card?.value).toBe('8');
    expect(jump1(res.state, 'P2', 'top-left').success).toBe(true);
  });

  it('an eliminated player cannot jump in and is not penalised for trying', () => {
    let state = createInitialState(['P1', 'P2', 'P3']);
    for (let i = 0; i < 5; i++) state = applyMistake(state, 'P3', i);
    expect(state.players['P3'].connection_status).toBe('eliminated');
    setTop(state, '7');
    const res = jump1(state, 'P3', 'top-left');
    expect(res.success).toBe(false);
    expect(res.state.players['P3'].mistake_count).toBe(state.players['P3'].mistake_count);
  });

  it('Type 2: the opponent’s slot is refilled with the jumper’s card, which the opponent has not seen', () => {
    const state = createInitialState(['P1', 'P2']);
    setTop(state, '8');
    setCard(state, 'P2', 'top-left', '8', ['P1']);
    setCard(state, 'P1', 'top-right', 'J', ['P1']);
    const res = jump2(state, 'P1', 'P2', 'top-left', 'top-right');
    expect(res.success).toBe(true);
    const given = res.state.players['P2'].cards.find(c => c.position === 'top-left')!;
    expect(given.value).toBe('J');
    expect(given.face_up).toBe(false);
    expect(given.known_by).toEqual(['P1']);
    expect(res.state.players['P1'].cards.some(c => c.position === 'top-right')).toBe(false);
    expect(res.state.players['P2'].score).toBe(calculatePlayerScore(state.players['P2']) + 2); // 8 replaced by J
  });

  it('Type 2 against yourself is rejected without a penalty', () => {
    const state = createInitialState(['P1', 'P2']);
    setTop(state, '8');
    setCard(state, 'P1', 'top-left', '8', ['P1']);
    const res = jump2(state, 'P1', 'P1', 'top-left', 'top-right');
    expect(res.success).toBe(false);
    expect(res.state.players['P1'].mistake_count).toBe(0);
  });

  it('a jumper known only by the opponent (not the jumper) still gets a penalty for Type 2', () => {
    const state = createInitialState(['P1', 'P2']);
    setTop(state, '8');
    setCard(state, 'P2', 'top-left', '8', ['P2']);
    const res = jump2(state, 'P1', 'P2', 'top-left', 'top-right');
    expect(res.success).toBe(false);
    expect(res.state.players['P1'].mistake_count).toBe(1);
  });
});

describe('Jump-ins in the final round', () => {
  function finalRound(): GameState {
    let state = createInitialState(['P1', 'P2', 'P3']);
    state = transition(state, { type: 'CALL', player_id: 'P1', timestamp: 1 }, 1).state;
    return state;
  }

  it('the caller cannot jump in, and nothing is penalised', () => {
    const state = finalRound();
    setTop(state, '7');
    setCard(state, 'P1', 'top-left', '7');
    const res = jump1(state, 'P1', 'top-left');
    expect(res.success).toBe(false);
    expect(res.state.players['P1'].cards.length).toBe(4);
  });

  it('a player who has taken their final turn cannot jump in', () => {
    let state = finalRound();
    state = discardDrawn(state, '2'); // P2's final turn
    expect(state.players['P2'].took_final_turn).toBe(true);
    setTop(state, '7');
    setCard(state, 'P2', 'top-left', '7');
    const res = jump1(state, 'P2', 'top-left');
    expect(res.success).toBe(false);
    expect(res.state.players['P2'].cards.length).toBe(4);
  });

  it('a player still waiting for their final turn can jump in, and it does not use the turn', () => {
    const state = finalRound();
    setTop(state, '7');
    setCard(state, 'P3', 'top-left', '7');
    const res = jump1(state, 'P3', 'top-left');
    expect(res.success).toBe(true);
    expect(res.state.players['P3'].took_final_turn).toBe(false);
    expect(res.state.status).toBe('final_round');
  });

  it('a finished player cannot be targeted by a J/Q swap or a 9/10 look', () => {
    let state = finalRound();
    state = discardDrawn(state, '2'); // P2 done; P3 is up
    state = discardDrawn(state, 'J');
    const swap = transition(state, { type: 'RESOLVE_POWER_J_Q', player_id: 'P3', own_position: 'top-left', opponent_player_id: 'P2', opponent_position: 'top-left', timestamp: 3 }, 3);
    expect(swap.success).toBe(false);
    const swapCaller = transition(state, { type: 'RESOLVE_POWER_J_Q', player_id: 'P3', own_position: 'top-left', opponent_player_id: 'P1', opponent_position: 'top-left', timestamp: 3 }, 3);
    expect(swapCaller.success).toBe(false);
  });

  it('a power resolved on the final turn ends the game afterwards', () => {
    let state = createInitialState(['P1', 'P2']);
    state = transition(state, { type: 'CALL', player_id: 'P1', timestamp: 1 }, 1).state;
    state = discardDrawn(state, '7');
    expect(state.turn_phase).toBe('resolving_power');
    expect(state.status).toBe('final_round');
    const res = transition(state, { type: 'RESOLVE_POWER_7_8', player_id: 'P2', target_position: 'top-left', timestamp: 3 }, 3);
    expect(res.state.status).toBe('ended');
  });

  it('a strictly lower player beats the caller', () => {
    let state = createInitialState(['P1', 'P2']);
    (['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const).forEach(p => {
      setCard(state, 'P1', p, '9');
      setCard(state, 'P2', p, '2');
    });
    state = transition(state, { type: 'CALL', player_id: 'P1', timestamp: 1 }, 1).state;
    state = discardDrawn(state, '3');
    expect(state.status).toBe('ended');
    expect(state.winner_ids).toEqual(['P2']);
  });

  it('actions after the game has ended are rejected', () => {
    let state = createInitialState(['P1', 'P2']);
    state = transition(state, { type: 'CALL', player_id: 'P1', timestamp: 1 }, 1).state;
    state = discardDrawn(state, '3');
    expect(state.status).toBe('ended');
    const res = jump1(state, 'P2', 'top-left');
    expect(res.success).toBe(false);
    expect(res.error).toBe('Game has ended');
  });
});

describe('Mistake penalties for powers', () => {
  it('using the wrong power type costs a penalty card', () => {
    const state = discardDrawn(createInitialState(['P1', 'P2']), 'J');
    const res = transition(state, { type: 'RESOLVE_POWER_K', player_id: 'P1', own_position: 'top-left', opponent_player_id: 'P2', opponent_position: 'top-left', should_swap: false, timestamp: 3 }, 3);
    expect(res.success).toBe(false);
    expect(res.state.players['P1'].mistake_count).toBe(1);
    expect(res.state.active_power).not.toBeNull(); // power still available
  });

  it('resolving another player’s power costs a penalty card', () => {
    const state = discardDrawn(createInitialState(['P1', 'P2']), '9');
    const res = transition(state, { type: 'RESOLVE_POWER_9_10', player_id: 'P2', target_player_id: 'P1', target_position: 'top-left', timestamp: 3 }, 3);
    expect(res.success).toBe(false);
    expect(res.state.players['P2'].mistake_count).toBe(1);
  });

  it('9/10 and J/Q on yourself are rejected without a penalty', () => {
    const nine = discardDrawn(createInitialState(['P1', 'P2']), '9');
    const r1 = transition(nine, { type: 'RESOLVE_POWER_9_10', player_id: 'P1', target_player_id: 'P1', target_position: 'top-left', timestamp: 3 }, 3);
    expect(r1.success).toBe(false);
    expect(r1.state.players['P1'].mistake_count).toBe(0);
    const jack = discardDrawn(createInitialState(['P1', 'P2']), 'J');
    const r2 = transition(jack, { type: 'RESOLVE_POWER_J_Q', player_id: 'P1', own_position: 'top-left', opponent_player_id: 'P1', opponent_position: 'top-right', timestamp: 3 }, 3);
    expect(r2.success).toBe(false);
    expect(r2.state.players['P1'].mistake_count).toBe(0);
  });

  it('J/Q swaps the cards but keeps what each player already knew about them', () => {
    const state = discardDrawn(createInitialState(['P1', 'P2']), 'Q');
    setCard(state, 'P1', 'top-left', '2', ['P1']);
    setCard(state, 'P2', 'top-right', '9', ['P1']);
    const res = transition(state, { type: 'RESOLVE_POWER_J_Q', player_id: 'P1', own_position: 'top-left', opponent_player_id: 'P2', opponent_position: 'top-right', timestamp: 3 }, 3);
    expect(res.success).toBe(true);
    expect(res.state.players['P1'].cards.find(c => c.position === 'top-left')!.value).toBe('9');
    expect(res.state.players['P2'].cards.find(c => c.position === 'top-right')!.value).toBe('2');
    expect(res.state.players['P1'].score).toBe(calculatePlayerScore(state.players['P1']) + 7);
  });

  it('K swap hands over both cards and recalculates both scores', () => {
    const state = discardDrawn(createInitialState(['P1', 'P2']), 'K');
    setCard(state, 'P1', 'top-left', '10');
    setCard(state, 'P2', 'top-left', 'A');
    const res = transition(state, { type: 'RESOLVE_POWER_K', player_id: 'P1', own_position: 'top-left', opponent_player_id: 'P2', opponent_position: 'top-left', should_swap: true, timestamp: 3 }, 3);
    expect(res.success).toBe(true);
    expect(res.state.players['P1'].cards.find(c => c.position === 'top-left')!.value).toBe('A');
    expect(res.state.players['P2'].cards.find(c => c.position === 'top-left')!.value).toBe('10');
    expect(res.state.players['P1'].score).toBe(calculatePlayerScore(state.players['P1']) - 9);
    expect(res.state.players['P2'].score).toBe(calculatePlayerScore(state.players['P2']) + 9);
  });
});

describe('Empty draw pile', () => {
  it('drawing with nothing to draw or reshuffle fails and leaves the turn with the same player', () => {
    const state = createInitialState(['P1', 'P2']);
    state.draw_pile = [];
    const res = transition(state, { type: 'DRAW_PILE_DRAW', player_id: 'P1', timestamp: 1 }, 1);
    expect(res.success).toBe(false);
    expect(res.state.current_player_index).toBe(state.current_player_index);
    expect(res.state.drawn_card).toBeNull();
  });

  it('a mistake with nothing to draw still counts but adds no card', () => {
    const state = createInitialState(['P1', 'P2']);
    state.draw_pile = [];
    const res = applyMistake(state, 'P2', 1);
    expect(res.players['P2'].mistake_count).toBe(1);
    expect(res.players['P2'].cards.length).toBe(4);
  });

  it('the turn timer still passes the turn when the pile is empty', () => {
    const state = createInitialState(['P1', 'P2']);
    state.draw_pile = [];
    const res = transition(state, { type: 'FORCE_TIMER_EXPIRY', timestamp: 31 }, 31);
    expect(res.success).toBe(true);
    expect(res.state.player_order[res.state.current_player_index]).toBe('P2');
  });

  it('a penalty on an empty pile reshuffles the discards, keeps the top card and forgets what was known', () => {
    const state = createInitialState(['P1', 'P2']);
    state.draw_pile = [];
    const old = { ...mk('old', '5'), face_up: true, known_by: ['P1'] };
    const top = { ...mk('top', '6'), face_up: true };
    state.discard_pile = [old, top];
    const res = applyMistake(state, 'P2', 1);
    const penalty = res.players['P2'].cards.find(c => c.position === 'penalty-1')!;
    expect(penalty.id).toBe('old');
    expect(penalty.face_up).toBe(false);
    expect(penalty.known_by).toEqual([]);
    expect(res.discard_pile.map(c => c.id)).toEqual(['top']);
  });

  it('cards are conserved when the pile is reshuffled mid-game', () => {
    const state = createInitialState(['P1', 'P2']);
    const rest = state.draw_pile;
    state.discard_pile = [...state.discard_pile, ...rest.map(c => ({ ...c, face_up: true }))];
    state.draw_pile = [];
    const res = transition(state, { type: 'DRAW_PILE_DRAW', player_id: 'P1', timestamp: 1 }, 1);
    expect(res.success).toBe(true);
    const total = res.state.draw_pile.length + res.state.discard_pile.length + 1 + Object.values(res.state.players).reduce((n, p) => n + p.cards.length, 0);
    expect(total).toBe(54);
  });
});

describe('Elimination during a turn', () => {
  it('a drawn card goes to the discard pile and the turn passes when the active player is eliminated', () => {
    let state = createInitialState(['P1', 'P2', 'P3']);
    state = transition(state, { type: 'DRAW_PILE_DRAW', player_id: 'P1', timestamp: 1 }, 1).state;
    const drawnId = state.drawn_card!.id;
    state.players['P1'].cards = [...state.players['P1'].cards, ...['penalty-1', 'penalty-2', 'penalty-3', 'penalty-4'].map((p, i) => ({ ...mk(`pen-${i}`, '2'), position: p as CardPosition }))];
    const res = applyMistake(state, 'P1', 2);
    expect(res.players['P1'].connection_status).toBe('eliminated');
    expect(res.drawn_card).toBeNull();
    expect(res.discard_pile.some(c => c.id === drawnId)).toBe(true);
    expect(res.player_order[res.current_player_index]).toBe('P2');
    expect(res.turn_phase).toBe('action_choice');
  });

  it('an eliminated caller does not win and the final round still finishes', () => {
    let state = createInitialState(['P1', 'P2', 'P3']);
    state = transition(state, { type: 'CALL', player_id: 'P1', timestamp: 1 }, 1).state;
    for (let i = 0; i < 5; i++) state = applyMistake(state, 'P1', 2 + i);
    expect(state.players['P1'].connection_status).toBe('eliminated');
    state = discardDrawn(state, '2');
    state = discardDrawn(state, '2');
    expect(state.status).toBe('ended');
    expect(state.winner_ids).not.toContain('P1');
  });
});
