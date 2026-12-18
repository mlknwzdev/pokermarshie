/*
 * Component:    PokerMarshie web client
 * File:         public/app.js   (server: /opt/pokermarshie/public/app.js)
 * Purpose:      Lobby, waiting room and live poker table in the browser.
 * Version:      1.3.0
 * Last updated: 2026-12-18
 * Author:       Claude (architect)
 * Description:  Plain JavaScript, no framework. Routes: #/ lobby, #/t/<id> a tournament
 *               (waiting room, then its table), #/t/<id>/<tableId> a specific table of
 *               an 18-player event. One Server-Sent Events stream feeds all live data.
 * Dependencies: browser APIs only
 * Change log:   1.3.0 2026-12-18 autopilot control and AI badge on autopilot seats (PKG-005b)
 *               1.2.0 2026-12-18 AI levels (Standard/Pro) and live AI labels when agents are on (PKG-005a)
 *               1.1.0 2026-12-18 restart notice banner, cancelled/failed games (PKG-002)
 *               1.0.1 2026-12-18 reconnect the live stream with back-off after it is refused or lost (review N1)
 *               1.0.0 2026-12-18 first version
 */
'use strict';

const S = {
  me: null, lobby: [], tournament: null, table: null, offset: 0,
  route: { view: 'lobby' }, es: null, actionKey: null, lastBoardLen: 0,
};
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const now = () => Date.now() + S.offset;
const FORMAT_ORDER = ['hu', 'six', 'nine', 'e18'];
const FORMAT_NOTE = {
  hu: 'One opponent. Winner takes the event.',
  six: 'Short-handed. Top 2 places paid.',
  nine: 'A full ring table. Top 3 places paid.',
  e18: 'Two 9-seat tables that merge into a final table. Top 4 paid.',
};

// ---------------- API ----------------
async function post(url, body = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 3200);
}

function ensureName() {
  if (S.me) return Promise.resolve(true);
  const dlg = $('#name-dialog');
  $('#name-error').textContent = '';
  dlg.showModal();
  $('#name-input').focus();
  return new Promise((resolve) => {
    const form = $('#name-form');
    const done = (v) => { form.onsubmit = null; $('#name-cancel').onclick = null; resolve(v); };
    $('#name-cancel').onclick = () => { dlg.close(); done(false); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await post('/api/session', { name: $('#name-input').value });
        S.me = r.user; dlg.close(); renderWho(); openStream(); done(true);
      } catch (err) { $('#name-error').textContent = err.message; }
    };
  });
}

// ---------------- live stream ----------------
function openStream() {
  if (S.es) S.es.close();
  const q = new URLSearchParams();
  if (S.route.tournamentId) q.set('tournament', S.route.tournamentId);
  if (S.route.tableId) q.set('table', S.route.tableId);
  const es = new EventSource(`/api/stream?${q}`);
  S.es = es;
  es.onopen = () => { S.retry = 0; };
  es.onerror = () => {
    // the browser retries a dropped stream itself; a refused one (e.g. 429) is closed for good, so retry here
    if (es.readyState !== EventSource.CLOSED || S.es !== es) return;
    S.retry = Math.min((S.retry || 0) + 1, 6);
    const wait = Math.min(30, 2 ** S.retry) * 1000;
    toast(`Connection lost. Reconnecting in ${wait / 1000} s…`);
    clearTimeout(S.retryTimer);
    S.retryTimer = setTimeout(() => { if (S.es === es) openStream(); }, wait);
  };
  es.addEventListener('lobby', (e) => {
    const d = JSON.parse(e.data);
    S.offset = d.serverNow - Date.now();
    S.lobby = d.tournaments;
    S.notice = d.notice || null;
    renderNotice();
    if (d.me) { S.me = { ...(S.me || {}), name: d.me.name, activeTournament: d.me.activeTournament }; }
    renderWho();
    if (S.route.view === 'lobby') renderLobby();
  });
  es.addEventListener('tournament', (e) => {
    S.tournament = JSON.parse(e.data);
    if (S.route.view === 'tournament') renderTournament();
  });
  es.addEventListener('table', (e) => {
    S.table = JSON.parse(e.data);
    if (S.route.view === 'tournament') renderTournament();
  });
}

// ---------------- routing ----------------
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 't' && parts[1]) return { view: 'tournament', tournamentId: parts[1], tableId: parts[2] || null };
  if (parts[0] === 'mine') return { view: 'mine' };
  return { view: 'lobby' };
}
function onRoute() {
  let r = parseRoute();
  if (r.view === 'mine') {
    const id = S.me && S.me.activeTournament;
    location.hash = id ? `#/t/${id}` : '#/';
    return;
  }
  const changed = r.tournamentId !== S.route.tournamentId || r.tableId !== S.route.tableId;
  S.route = r;
  if (changed || !S.es) { S.tournament = null; S.table = null; S.actionKey = null; openStream(); }
  document.querySelectorAll('.topnav a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === (r.view === 'lobby' ? '#/' : '#/mine')));
  if (r.view === 'lobby') renderLobby(); else renderTournament();
}

function renderNotice() {
  let el = $('#notice');
  if (!S.notice) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'notice'; el.className = 'notice'; el.setAttribute('role', 'status');
    document.querySelector('.topbar').after(el);
  }
  el.textContent = S.notice;
}

function renderWho() {
  const w = $('#who');
  w.innerHTML = S.me ? `Playing as <strong>${esc(S.me.name)}</strong>` : `<button class="btn small" id="pick-name">Pick a name</button>`;
  const b = $('#pick-name'); if (b) b.onclick = () => ensureName();
  $('#nav-mine').hidden = !(S.me && S.me.activeTournament);
}

// ---------------- mini tables (lobby) ----------------
function miniTable(seats, filled, x = 0) {
  const w = 150, h = 92, cx = x + w / 2, cy = h / 2;
  let dots = '';
  for (let i = 0; i < seats; i++) {
    const a = Math.PI / 2 + (i * 2 * Math.PI) / seats;
    const px = cx + Math.cos(a) * 64, py = cy + Math.sin(a) * 37;
    dots += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="7" fill="${i < filled ? '#C9A04E' : '#22344F'}" stroke="#A9B6CB" stroke-width="1.5"/>`;
  }
  return `<ellipse cx="${cx}" cy="${cy}" rx="56" ry="30" fill="#1E6A44" stroke="#4B2E1F" stroke-width="6"/>${dots}`;
}
function miniSvg(t) {
  if (t.format === 'e18') {
    const a = Math.min(9, t.registered), b = Math.max(0, t.registered - 9);
    return `<svg viewBox="0 0 300 92" role="img" aria-label="Two tables of 9 seats, ${t.registered} of 18 taken">${miniTable(9, a, 0)}${miniTable(9, b, 150)}</svg>`;
  }
  return `<svg viewBox="0 0 150 92" role="img" aria-label="${t.maxPlayers} seats, ${t.registered} taken">${miniTable(t.maxPlayers, t.registered)}</svg>`;
}
function clockText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function renderLobby() {
  const app = $('#app');
  // one card per open game: per format, or per format and AI level when Claude agents are on
  const open = FORMAT_ORDER.flatMap((f) => S.lobby.filter((t) => t.format === f && t.state === 'registering')
    .sort((a, b) => (a.aiLevel === 'pro') - (b.aiLevel === 'pro')));
  const agentsOn = open.some((t) => t.aiLevel);
  const live = S.lobby.filter((t) => t.state !== 'registering');
  const myId = S.me && S.me.activeTournament;
  app.innerHTML = `
  <section class="lobby">
    <h1>Texas Hold'em Sit &amp; Go</h1>
    <p class="lede">Every game starts when its clock runs out. Take a seat before then; any seat still empty is filled by an AI player, so the table is always full.</p>
    ${agentsOn ? '<p class="lede">Standard games use Claude Haiku and Pro games use Claude Sonnet for their AI players. To choose actions, the game state (cards, bets, seat numbers, never names) is sent to Anthropic.</p>' : ''}
    <div class="formats">
      ${open.map((t) => {
        const mine = t.you && t.you.registered;
        return `<article class="format${mine ? ' is-mine' : ''}">
          <h2>${esc(t.formatLabel)}${t.aiLevel ? (t.aiLevel === 'pro' ? ' Pro' : ' Standard') : ''}</h2>
          ${t.aiLabel ? `<p class="note">${t.aiAvailable === false ? 'Claude is paused for today: AI players use the built-in strategy' : esc(t.aiLabel.replace(/^AI/, 'AI players'))}</p>` : ''}
          <div class="mini">${miniSvg(t)}</div>
          <div class="countdown num" data-deadline="${t.startsAt}">${clockText(t.startsAt - now())}<small>until the deal</small></div>
          <dl>
            <dt>Seats taken</dt><dd class="num">${t.registered} / ${t.maxPlayers}</dd>
            <dt>Players</dt><dd>${t.humans.length ? esc(t.humans.join(', ')) : 'none yet'}</dd>
            <dt>Starting chips</dt><dd class="num">${fmt(t.startingStack)}</dd>
            <dt>Blinds</dt><dd class="num">from ${t.sb}/${t.bb}</dd>
            <dt>Level length</dt><dd class="num">${Math.round(t.levelMs / 60000)} min</dd>
          </dl>
          <p class="note">${FORMAT_NOTE[t.format]}</p>
          ${mine
            ? `<div class="row-btns"><a class="btn brass grow" href="#/t/${t.id}">Open waiting room</a><button class="btn" data-unreg="${t.id}">Leave</button></div>`
            : t.aiBusy ? `<button class="btn" disabled>All Pro tables are busy</button>`
            : `<button class="btn brass" data-reg="${t.id}" ${myId ? 'disabled title="You are already in a game"' : ''}>Take a seat</button>`}
        </article>`;
      }).join('')}
    </div>
    <h2 class="section-title">Games in play</h2>
    ${live.length ? `<table class="games">
      <thead><tr><th>Game</th><th>Status</th><th>Blinds</th><th>Players left</th><th></th></tr></thead>
      <tbody>${live.map((t) => `<tr>
        <td>${esc(t.name)}${t.humans.length ? `<div class="sub-line">${esc(t.humans.join(', '))}</div>` : ''}</td>
        <td><span class="status ${t.state}">${t.state === 'running' ? `Level ${t.level}` : t.state === 'finished' ? 'Finished' : 'Stopped'}</span></td>
        <td class="num">${t.state === 'running' ? `${fmt(t.sb)}/${fmt(t.bb)}${t.ante ? ` ante ${fmt(t.ante)}` : ''}` : ''}</td>
        <td class="num">${t.state === 'running' ? `${t.playersLeft} of ${t.maxPlayers}` : ''}</td>
        <td><a class="btn small" href="#/t/${t.id}">${t.you && t.you.registered && t.you.place == null ? 'Return to table' : t.state === 'running' ? 'Watch' : 'Results'}</a></td>
      </tr>`).join('')}</tbody></table>`
      : `<p class="empty">No games running yet. Take a seat above and the first one starts when its clock reaches zero.</p>`}
  </section>`;
  app.querySelectorAll('[data-reg]').forEach((b) => b.onclick = async () => {
    if (!(await ensureName())) return;
    try { await post(`/api/tournaments/${b.dataset.reg}/register`); location.hash = `#/t/${b.dataset.reg}`; } catch (e) { toast(e.message); }
  });
  app.querySelectorAll('[data-unreg]').forEach((b) => b.onclick = async () => {
    try { await post(`/api/tournaments/${b.dataset.unreg}/unregister`); toast('You left the game'); } catch (e) { toast(e.message); }
  });
}

// ---------------- table ----------------
const SUIT = { c: '♣', d: '♦', h: '♥', s: '♠' };
const SUIT_NAME = { c: 'clubs', d: 'diamonds', h: 'hearts', s: 'spades' };
function cardHtml(c, extra = '') {
  if (!c || c === '??') return `<span class="card back ${extra}" aria-label="Face-down card"></span>`;
  const r = c[0] === 'T' ? '10' : c[0], s = c[1];
  return `<span class="card ${s === 'h' || s === 'd' ? 'red' : ''} ${extra}" aria-label="${r} of ${SUIT_NAME[s]}"><span class="r">${r}</span><span class="s">${SUIT[s]}</span></span>`;
}

function seatPos(displayIdx, n, scale = 1) {
  const portrait = matchMedia('(max-width: 560px)').matches;
  const rx = (portrait ? 39 : 44.5) * scale, ry = (portrait ? 41 : 40) * scale;
  const a = Math.PI / 2 + (displayIdx * 2 * Math.PI) / n;
  return { x: 50 + Math.cos(a) * rx, y: 47 + Math.sin(a) * ry };
}

const ACT_LABEL = { fold: 'Fold', check: 'Check', call: 'Call', raise: 'Raise', allin: 'All-in' };

function tableHtml(tv) {
  const n = tv.maxSeats;
  const hero = tv.yourSeat;
  const rot = (seat) => (hero == null ? seat : (seat - hero + n) % n);
  const winners = new Set((tv.results || []).flatMap((p) => p.winners));
  let html = `<div class="felt"></div>`;
  const potShown = tv.pot;
  html += `<div class="center">
    <div class="pot num">${tv.handNo ? `Pot ${fmt(potShown)}` : 'Waiting for the next hand'}</div>
    <div class="board">${tv.board.map((c, i) => cardHtml(c, i >= S.lastBoardLen ? 'deal' : '')).join('')}</div>
  </div>`;
  for (const s of tv.seats) {
    const d = rot(s.seat);
    const p = seatPos(d, n);
    if (s.empty) { html += `<div class="empty-seat" data-pos="${p.x},${p.y}">Open</div>`; continue; }
    const acting = tv.toAct === s.seat;
    const cls = ['seat', s.isYou && 'you', acting && 'acting', s.folded && 'folded', !s.inHand && 'out', winners.has(s.seat) && 'winner'].filter(Boolean).join(' ');
    let timer = '';
    if (acting && tv.turnEndsAt) timer = `<div class="timer"><i data-turn-end="${tv.turnEndsAt}" data-turn-ms="${tv.turnMs}"></i></div>`;
    const actTag = s.lastAction ? `<span class="act">${ACT_LABEL[s.lastAction] || s.lastAction}</span>` : s.allIn ? `<span class="act">All-in</span>` : '';
    html += `<div class="${cls}" data-pos="${p.x},${p.y}">
      <div class="hole">${s.cards.map((c) => cardHtml(c)).join('')}</div>
      <div class="plate">${actTag}
        <div class="nm" title="${esc(s.name)}">${esc(s.name)}${s.isBot ? '<span class="bot-mark" title="' + esc(s.aiLabel || s.profile) + '">AI</span>' : ''}</div>
        <div class="st">${s.stack === 0 && s.allIn ? 'All-in' : fmt(s.stack)}</div>
        ${s.sittingOut ? '<div class="tag">Sitting out</div>' : ''}
        ${s.autopilot ? `<div class="tag"><span class="bot-mark">AI</span> Autopilot: ${esc(s.autopilot)}</div>` : ''}
        ${timer}
      </div>
      ${s.handName ? `<div class="hn">${esc(s.handName)}</div>` : ''}
      ${s.won ? `<div class="hn">Wins ${fmt(s.won)}</div>` : ''}
    </div>`;
    if (s.bet > 0) {
      const b = seatPos(d, n, 0.6);
      html += `<div class="bet" data-pos="${b.x},${b.y}"><span class="chip"></span>${fmt(s.bet)}</div>`;
    }
    if (s.isButton) {
      const b = seatPos(d + 0.28, n, 0.74);
      html += `<div class="dealer" data-pos="${b.x},${b.y}" title="Dealer button">D</div>`;
    }
  }
  return html;
}

function actionBar(tv, t) {
  const bar = $('#actions');
  if (!bar) return;
  const la = tv && tv.legal;
  const me = t && t.you;
  const key = la ? JSON.stringify([tv.handNo, tv.street, la]) : `none:${tv && tv.yourSeat}:${tv && tv.toAct != null}:${me && me.sittingOut}`;
  if (key === S.actionKey) return;
  S.actionKey = key;
  if (!la) {
    let msg = 'You are watching this table.';
    if (tv && tv.yourSeat != null) msg = tv.toAct != null ? 'Waiting for the other players.' : 'Waiting for the next hand.';
    bar.innerHTML = `<span class="msg">${msg}</span>${me && me.sittingOut ? '<button class="btn brass push-right" id="sit-in">I\'m back</button>' : ''}`;
    const si = $('#sit-in');
    if (si) si.onclick = async () => { try { await post(`/api/tournaments/${t.id}/sitin`); S.actionKey = null; } catch (e) { toast(e.message); } };
    return;
  }
  const potRaise = Math.min(la.maxRaiseTo ?? 0, la.currentBet + la.pot + la.toCall);
  const frac = (f) => Math.min(la.maxRaiseTo, Math.max(la.minRaiseTo, Math.round(la.currentBet + (la.pot + la.toCall) * f)));
  const verb = la.isBet ? 'Bet' : 'Raise to';
  bar.innerHTML = `
    <button class="btn big fold" data-a="fold">Fold</button>
    ${la.canCheck ? `<button class="btn big" data-a="check">Check</button>` : `<button class="btn big" data-a="call">Call ${fmt(la.toCall)}</button>`}
    ${la.canRaise ? `<div class="raise-box">
      <div class="presets">
        <button class="btn" data-p="${la.minRaiseTo}">Min</button>
        <button class="btn" data-p="${frac(0.5)}">½ pot</button>
        <button class="btn" data-p="${frac(0.75)}">¾ pot</button>
        <button class="btn" data-p="${Math.max(la.minRaiseTo, potRaise)}">Pot</button>
        <button class="btn" data-p="${la.maxRaiseTo}">All-in</button>
      </div>
      <div class="slider-row">
        <input type="range" id="amt-range" min="${la.minRaiseTo}" max="${la.maxRaiseTo}" step="1" value="${la.minRaiseTo}" aria-label="Amount">
        <input type="number" id="amt" min="${la.minRaiseTo}" max="${la.maxRaiseTo}" value="${la.minRaiseTo}" aria-label="Amount">
        <button class="btn brass big" data-a="raise" id="raise-btn">${verb} ${fmt(la.minRaiseTo)}</button>
      </div>
    </div>` : ''}`;
  const amt = $('#amt'), range = $('#amt-range'), rb = $('#raise-btn');
  const setAmt = (v) => {
    v = Math.max(la.minRaiseTo, Math.min(la.maxRaiseTo, Math.round(Number(v) || la.minRaiseTo)));
    amt.value = v; range.value = v;
    rb.textContent = v === la.maxRaiseTo ? `All-in ${fmt(v)}` : `${verb} ${fmt(v)}`;
  };
  if (amt) {
    range.oninput = () => setAmt(range.value);
    amt.onchange = () => setAmt(amt.value);
    bar.querySelectorAll('[data-p]').forEach((b) => b.onclick = () => setAmt(b.dataset.p));
  }
  bar.querySelectorAll('[data-a]').forEach((b) => b.onclick = async () => {
    const type = b.dataset.a;
    const body = { type };
    if (type === 'raise') {
      const v = Number(amt.value);
      if (v >= la.maxRaiseTo) body.type = 'allin'; else body.amount = v;
    }
    bar.querySelectorAll('button').forEach((x) => (x.disabled = true));
    try { await post(`/api/tables/${tv.tableId}/action`, body); } catch (e) { toast(e.message); S.actionKey = null; actionBar(S.table, S.tournament); }
  });
}

const AP_LABEL = { off: 'Off', haiku: 'Claude Haiku', sonnet: 'Claude Sonnet' };
function autopilotBar(t) {
  const el = $('#autopilot');
  if (!el) return;
  const you = t.you;
  const show = t.state === 'running' && you && you.place == null && Array.isArray(you.autopilotTiers);
  el.hidden = !show;
  if (!show) return;
  const key = JSON.stringify([you.autopilot, you.autopilotTiers, you.sittingOut]);
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  const opts = ['off', ...you.autopilotTiers];
  el.innerHTML = `<span class="msg">Autopilot${you.autopilot !== 'off' ? ' is playing your seat. Act yourself or switch it off to take over.' : ': let Claude play your seat while you watch. Everyone sees an AI badge.'}</span>
    <div class="row-btns">${opts.map((o) => `<button class="btn small ${you.autopilot === o ? 'on' : ''}" data-ap="${o}" ${you.autopilot === o ? 'aria-pressed="true"' : ''}>${AP_LABEL[o]}</button>`).join('')}</div>`;
  el.querySelectorAll('[data-ap]').forEach((b) => b.onclick = async () => {
    try { await post(`/api/tournaments/${t.id}/autopilot`, { model: b.dataset.ap }); } catch (e) { toast(e.message); }
  });
}

function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

function renderTournament() {
  const app = $('#app');
  const t = S.tournament;
  if (!t) { app.innerHTML = `<section class="lobby"><p class="empty">Loading the game…</p></section>`; return; }

  if (t.state === 'cancelled' || t.state === 'failed') {
    app.innerHTML = `<section class="lobby waiting">
      <h1>${esc(t.name)}</h1>
      <p class="lede centered">${esc(t.endReason || 'This game was stopped.')}</p>
      <p><a class="btn brass" href="#/">Back to the lobby</a></p>
    </section>`;
    return;
  }

  if (t.state === 'registering') {
    const mine = t.you && t.you.registered;
    app.innerHTML = `<section class="lobby waiting">
      <h1>${esc(t.name)}</h1>
      <div class="mini big-mini">${miniSvg(t)}</div>
      <div class="countdown" data-deadline="${t.startsAt}">${clockText(t.startsAt - now())}</div>
      <p class="lede centered">${t.registered} of ${t.maxPlayers} seats taken. When the clock reaches zero, AI players fill the ${t.maxPlayers - t.registered} open ${t.maxPlayers - t.registered === 1 ? 'seat' : 'seats'} and the cards are dealt.</p>
      ${mine ? `<button class="btn" id="leave">Leave this game</button>` : `<button class="btn brass" id="join">Take a seat</button>`}
      <p><a href="#/">Back to the lobby</a></p>
    </section>`;
    const j = $('#join'); if (j) j.onclick = async () => { if (!(await ensureName())) return; try { await post(`/api/tournaments/${t.id}/register`); } catch (e) { toast(e.message); } };
    const l = $('#leave'); if (l) l.onclick = async () => { try { await post(`/api/tournaments/${t.id}/unregister`); location.hash = '#/'; } catch (e) { toast(e.message); } };
    return;
  }

  const tv = S.table;
  const multi = t.maxPlayers > t.seatsPerTable;
  let shell = $('#play');
  if (!shell || shell.dataset.t !== t.id) {
    app.innerHTML = `<section class="play" id="play" data-t="${t.id}">
      <div class="play-main">
        <div class="play-head"><h1 id="t-name"></h1><span class="sub" id="t-sub"></span><div class="table-tabs" id="tabs"></div></div>
        <div class="table-wrap" id="table"></div>
        <div class="actions" id="actions"></div>
        <div class="autopilot" id="autopilot" hidden></div>
      </div>
      <aside class="side">
        <div class="box"><h2>Tournament</h2><dl class="facts" id="facts"></dl></div>
        <div class="box"><h2>Chip counts</h2><ol class="standings" id="standings"></ol></div>
        <div class="box"><h2>This hand</h2><ul class="log" id="log"></ul></div>
      </aside>
    </section>`;
    S.actionKey = null;
    shell = $('#play');
  }
  $('#t-name').textContent = t.name;
  const tbl = tv ? t.tables.find((x) => x.id === tv.tableId) : null;
  $('#t-sub').textContent = tv ? (tbl && tbl.isFinal ? 'Final table' : multi ? `Table ${tv.tableNo}` : '') : '';
  $('#tabs').innerHTML = multi && t.tables.length > 1
    ? t.tables.map((x) => `<a class="btn small ${tv && tv.tableId === x.id ? 'on' : ''}" href="#/t/${t.id}/${x.id}">Table ${x.no} (${x.players})</a>`).join('')
    : '';

  const yourPlace = t.you && t.you.place;
  $('#facts').innerHTML = `
    ${t.aiLabel ? `<dt>AI players</dt><dd>${esc(t.aiLabel)}</dd>` : ''}
    <dt>Level</dt><dd>${t.level}</dd>
    <dt>Blinds</dt><dd>${fmt(t.sb)}/${fmt(t.bb)}${t.ante ? ` ante ${fmt(t.ante)}` : ''}</dd>
    <dt>Next level</dt><dd data-deadline="${t.state === 'running' ? t.levelEndsAt : ''}">${t.state === 'running' ? clockText(t.levelEndsAt - now()) : 'Over'}</dd>
    <dt>Players left</dt><dd>${t.playersLeft} of ${t.maxPlayers}</dd>
    <dt>Average stack</dt><dd>${fmt(t.avgStack)}</dd>
    <dt>Prize share</dt><dd>${t.payouts.join(' / ')}%</dd>`;
  const busted = t.places.filter((p) => p.place > 1 || t.state === 'finished');
  $('#standings').innerHTML = t.leaderboard.filter(() => t.state === 'running').map((p, i) => `<li class="${p.isYou ? 'you' : ''}"><span class="p">${i + 1}</span><span class="n">${esc(p.name)}${p.isBot ? '<span class="bot-mark">AI</span>' : ''}${multi && p.tableNo ? `<span class="bot-mark">T${p.tableNo}</span>` : ''}</span><span class="v">${fmt(p.stack)}</span></li>`).join('')
    + busted.slice().sort((a, b) => a.place - b.place).map((p) => `<li class="${p.isYou ? 'you' : ''}"><span class="p">${ordinal(p.place)}</span><span class="n">${esc(p.name)}${p.isBot ? '<span class="bot-mark">AI</span>' : ''}</span><span class="v">${p.pct ? `${p.pct}%` : 'out'}</span></li>`).join('');

  const tableEl = $('#table');
  if (tv) {
    tableEl.innerHTML = tableHtml(tv);
    tableEl.querySelectorAll('[data-pos]').forEach((el) => {
      const [x, y] = el.dataset.pos.split(',');
      el.style.left = `${x}%`; el.style.top = `${y}%`;
    });
    S.lastBoardLen = tv.board.length;
    $('#log').innerHTML = tv.log.slice(-18).reverse().map((l) => `<li class="${l.startsWith('***') || l.startsWith('Hand #') ? 'street' : ''}">${esc(l)}</li>`).join('');
  }
  // finish / bust overlay
  const winner = t.places.find((p) => p.place === 1);
  if (t.state === 'finished' || yourPlace) {
    const title = t.state === 'finished' && !yourPlace ? `${esc(winner ? winner.name : '')} wins` : yourPlace === 1 ? 'You won the Sit & Go' : `You finished ${ordinal(yourPlace)}`;
    const pct = yourPlace ? t.payouts[yourPlace - 1] : 0;
    const body = yourPlace ? (pct ? `That is a paid place: ${pct}% of the prize share.` : `Out of ${t.maxPlayers} players. ${t.state === 'running' ? 'You can keep watching the rest of the game.' : ''}`) : 'The game is over.';
    tableEl.insertAdjacentHTML('beforeend', `<div class="overlay" id="ov"><div class="panel"><h2>${title}</h2><p>${body}</p>
      <div class="row-btns center-row"><a class="btn brass" href="#/">Back to the lobby</a>${t.state === 'running' ? '<button class="btn" id="keep">Keep watching</button>' : ''}</div></div></div>`);
    if (S.dismissed === t.id) $('#ov').remove();
    const k = $('#keep'); if (k) k.onclick = () => { S.dismissed = t.id; $('#ov').remove(); };
  }
  actionBar(tv, t);
  autopilotBar(t);
  tick();
}

// ---------------- clocks ----------------
function tick() {
  document.querySelectorAll('[data-deadline]').forEach((el) => {
    const d = Number(el.dataset.deadline); if (!d) return;
    if (el.firstChild && el.firstChild.nodeType === 3) el.firstChild.nodeValue = clockText(d - now());
  });
  document.querySelectorAll('[data-turn-end]').forEach((el) => {
    const left = Number(el.dataset.turnEnd) - now(), total = Number(el.dataset.turnMs) || 1;
    const f = Math.max(0, Math.min(1, left / total));
    el.style.width = `${f * 100}%`;
    el.classList.toggle('low', f < 0.3);
  });
}
setInterval(tick, 200);

// ---------------- boot ----------------
(async function boot() {
  try { const r = await fetch('/api/me', { credentials: 'same-origin' }).then((x) => x.json()); S.me = r.user; } catch { /* offline */ }
  renderWho();
  window.addEventListener('hashchange', onRoute);
  window.addEventListener('resize', () => { if (S.route.view === 'tournament') renderTournament(); });
  S.route = { view: 'init' };
  onRoute();
})();
