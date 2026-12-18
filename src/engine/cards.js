/*
 * Component:    PokerMarshie engine
 * File:         src/engine/cards.js   (server: /opt/pokermarshie/src/engine/cards.js)
 * Purpose:      Card encoding, deck building and cryptographic shuffling.
 * Version:      1.0.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  A card is an integer 0..51: rank = card >> 2 (0 = deuce .. 12 = ace),
 *               suit = card & 3 (0 clubs, 1 diamonds, 2 hearts, 3 spades).
 *               Shuffling uses node:crypto randomInt (Fisher-Yates), never Math.random.
 * Dependencies: node:crypto (standard library only)
 * Change log:   1.0.0 2026-12-18 first version
 * Architecture: Lowest layer; used by evaluator.js, hand.js, bot.js.
 */
'use strict';

const { randomInt } = require('node:crypto');

const RANKS = '23456789TJQKA';
const SUITS = 'cdhs';

const rankOf = (c) => c >> 2;
const suitOf = (c) => c & 3;
const makeCard = (rank, suit) => (rank << 2) | suit;

function cardToString(c) {
  return RANKS[rankOf(c)] + SUITS[suitOf(c)];
}

function parseCard(s) {
  const r = RANKS.indexOf(s[0].toUpperCase());
  const su = SUITS.indexOf(s[1].toLowerCase());
  if (r < 0 || su < 0) throw new Error(`bad card ${s}`);
  return makeCard(r, su);
}

const parseCards = (str) => str.trim().split(/\s+/).filter(Boolean).map(parseCard);

function newDeck() {
  const d = [];
  for (let i = 0; i < 52; i++) d.push(i);
  return d;
}

/** Fisher-Yates with a cryptographic RNG. `rng(n)` returns 0..n-1 and may be injected by tests. */
function shuffle(deck, rng = randomInt) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rng(i + 1);
    const t = deck[i]; deck[i] = deck[j]; deck[j] = t;
  }
  return deck;
}

module.exports = { RANKS, SUITS, rankOf, suitOf, makeCard, cardToString, parseCard, parseCards, newDeck, shuffle };
