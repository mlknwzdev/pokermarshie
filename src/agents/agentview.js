/*
 * Component:    PokerMarshie AI agents
 * File:         src/agents/agentview.js   (server: /opt/pokermarshie/src/agents/agentview.js)
 * Purpose:      Build what a model sees for one AI seat, and the fixed system prompts.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  A dedicated projection, never Table.view() or the hand log: those contain player
 *               names. Seats are numbers only. The only cards included are this seat's own hole
 *               cards and the board. Nothing a player typed can reach the prompt.
 * Dependencies: ../engine/cards.js
 * Change log:   1.0.0 2026-12-18 first version (PKG-005a; design v0.3.0 section 4)
 * Architecture: Used by agents/router.js.
 */
'use strict';

const { cardToString } = require('../engine/cards');

const STYLE = {
  haiku: 'Play solid, mostly tight-aggressive tournament poker. Be decisive.',
  sonnet: 'Play strong, thoughtful tournament poker: consider position, stack depth in big blinds, pot odds, ranges and ICM pressure near the money.',
};

function systemPrompt(tier) {
  return [
    'You are an AI player at an online No-Limit Texas Hold\'em Sit & Go tournament played with play chips.',
    STYLE[tier] || STYLE.haiku,
    'You will receive the game state as JSON. Seats are identified by number only.',
    'Respond only by calling the act tool. For a raise or bet, amount is the total you raise TO and must be within the legal range given.',
    'Choose "allin" to put all your chips in. Do not explain.',
  ].join(' ');
}

/**
 * @param {import('../engine/hand').Hand} hand
 * @param {number} seat
 * @param {{entrants:number, playersLeft:number, payouts:number[], level:number}} info
 */
function agentView(hand, seat, info) {
  const me = hand.bySeat.get(seat);
  const la = hand.legalActions(seat);
  return {
    you: { seat, hole: me.hole.map(cardToString), stack: me.stack, betThisStreet: me.bet },
    street: hand.street,
    board: hand.board.map(cardToString),
    pot: hand.potTotal(),
    blinds: { small: hand.sbAmount, big: hand.bbAmount, ante: hand.ante },
    button: hand.buttonSeat,
    legal: la && {
      canCheck: la.canCheck, toCall: la.toCall, canRaise: la.canRaise,
      minRaiseTo: la.minRaiseTo, maxRaiseTo: la.maxRaiseTo,
    },
    seats: hand.players.map((p) => ({
      seat: p.seat, stack: p.stack, bet: p.bet, folded: p.folded, allIn: p.allIn,
      ...(p.seat === hand.buttonSeat ? { button: true } : {}),
    })),
    actions: hand.actions.map((a) => ({ seat: a.seat, street: a.street, type: a.type, amount: a.amount })),
    tournament: { level: info.level, playersLeft: info.playersLeft, entrants: info.entrants, paidPlaces: info.payouts.length },
  };
}

module.exports = { agentView, systemPrompt };
