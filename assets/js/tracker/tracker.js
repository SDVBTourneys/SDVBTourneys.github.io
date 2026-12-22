/*
 * Tournament Hub (front end)
 *
 * Lives inside the #hub article of index.html. Talks to Supabase with plain
 * fetch (no libraries): reads through the REST API and writes scores through the
 * enter_score function. Standings, tiebreakers and brackets come from
 * TrackerLogic (logic.js).
 *
 * Navigation inside the hub is JavaScript state, never the URL hash, because the
 * template uses the hash to open its cards. Only "#hub" is linkable.
 */
(function () {
  'use strict';

  var L = window.TrackerLogic;
  var CFG = window.SDVB_CONFIG || {};
  var POLL_MS = 8000;
  var RETRY_MS = 10000;
  var ALL_POOLS = ['A', 'B', 'C', 'D'];
  var POOLS = ALL_POOLS; // the pools this tournament uses (set in render)
  var KEYS = { team: 'sdvb_team', player: 'sdvb_player', code: 'sdvb_code', queue: 'sdvb_queue', skip: 'sdvb_team_skip', sort: 'sdvb_results_sort' };

  var state = {
    open: false,
    loading: true,
    error: null,
    tournament: null,
    teams: [],
    players: [],
    matches: [],
    manual: { pool: {}, cross: {} },
    view: 'home',
    entry: null,
    picker: null,
    lastPool: null,
    dataVersion: null,
    anim: { view: 0, step: null, seg: null, chip: null },
    poolMenu: false,
    scoreSeen: null,
    bracketStart: {},
    showAllLeft: {},
    askTeam: false,
    notices: [],
    queue: [],
    updatedAt: null,
    myTeam: null,
    // Draw & Captains: you pick yourself (a player). myTeam is then your
    // doubles team and myFour your 4s team.
    myPlayer: null,
    myFour: null,
    // Your road: the tree is open, the open branch, a team picked from
    // Who needs what ({ pool, id }), and the last answer each line gave.
    roadOpen: {}, // per pool and team ("A|TA3", "A|list"): the tree is open
    roadPicks: {}, // per road ("A|TA3"): { 'teamA|teamB': picked winner }
    roadPoints: null, // { key, id }: the open points table, one at a time
    roadMore: {}, // per road: which nested branches are open
    roadTeam: null,
    roadSeen: null,
    sig: '',
    polls: 0,
    deferred: false
  };
  var root = null;
  var pollTimer = null;
  var retryTimer = null;
  var listening = false;
  var D = null;

  // ---------------------------------------------------------------- helpers

  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } }
  function lsDel(k) { try { window.localStorage.removeItem(k); } catch (e) { /* storage unavailable */ } }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function clockTime(d) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  }

  // "2:41 PM"
  function shortTime(d) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function hasScore(m) { return m.score_a !== null && m.score_a !== undefined; }

  function teamName(id) {
    var t = D && D.teamById[id];
    return t ? t.name : '';
  }

  var ROUND_TITLES = {
    winners: ['Round 1', 'Quarterfinals', 'Semifinals', 'Final'],
    losers: ['Quarterfinals', 'Semifinals', 'Final'],
    fours: ['Semifinals', 'Final']
  };

  // Your team (orange): in Draw & Captains, your doubles team or your 4s team.
  function isMe(id) { return !!id && (id === state.myTeam || id === state.myFour); }

  // "W-QF-2" -> "Quarterfinal 2", "W-R1-4" -> "Round 1, Game 4", "L-F" -> "Final"
  function gameTitle(id) {
    var p = id.split('-');
    if (p[0] === 'C') return p[1] === 'F' ? '4s final' : '4s semifinal ' + p[2];
    var kind = isCaptains() ? 'Doubles ' : p[0] === 'W' ? 'Winners ' : 'Losers ';
    if (p[1] === 'F') return kind + 'Final';
    if (p[1] === 'SF') return 'Semifinal ' + p[2];
    if (p[1] === 'QF') return 'Quarterfinal ' + p[2];
    if (p[1] === 'R1') return 'Round 1, Game ' + p[2];
    return id;
  }

  // "W-QF-2" -> "Quarterfinals". Used where only the round matters; spelled
  // like the bracket's round titles. 4s games say so: "4s semifinals".
  function roundName(id) {
    var r = id.split('-')[1];
    var name = { R1: 'Round 1', QF: 'Quarterfinals', SF: 'Semifinals', F: 'Final' }[r] || id;
    return id.charAt(0) === 'C' ? '4s ' + name.toLowerCase() : name;
  }

  // Which bracket a game id belongs to.
  function kindOf(id) { var c = id.charAt(0); return c === 'W' ? 'winners' : c === 'C' ? 'fours' : 'losers'; }

  function slotLabel(side) {
    return side.seed ? 'Seed ' + side.seed : 'Winner of ' + gameTitle(side.winnerOf);
  }

  // ---------------------------------------------------------------- network

  // Resolves with the answer. The 10s limit covers the whole answer, not just
  // its start: a reply that stops half way would otherwise never finish, and
  // the hub would stop checking for scores. err.status is set when the server
  // answered with an error; err.network when no usable answer came back.
  function api(path, opts) {
    opts = opts || {};
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 10000) : null;
    return fetch(CFG.supabaseUrl + path, {
      method: opts.method || 'GET',
      headers: { apikey: CFG.publishableKey, 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok) {
        var err = new Error('HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }).then(function (data) {
      clearTimeout(timer);
      return data;
    }, function (err) {
      clearTimeout(timer);
      if (!err.status) err.network = true;
      throw err;
    });
  }

  var MATCH_COLS = 'id,stage,pool,swiss_round,game_number,court,bracket_game,feeds_into,team_a,team_b,score_a,score_b,is_forfeit,edit_count';

  // Each check reads only the current tournament row. Its data_version goes up
  // whenever a team, match or tie decision changes, so the full data is
  // downloaded only when something actually changed. (If the database does
  // not have data_version yet, every check downloads everything, as before.)
  function loadAll() {
    // The first time, use the request the top of index.html already sent.
    var first = window.SDVB_FIRST_LOAD;
    window.SDVB_FIRST_LOAD = null;
    if (!first) return loadUsual();
    return first.then(function (rows) { return rows ? fromFirst(rows[0]) : loadUsual(); });
  }

  function manualFrom(rows) {
    var manual = { pool: {}, cross: {} };
    rows.forEach(function (x) { manual[x.scope][x.team_id] = x.order_no; });
    return manual;
  }

  // That request gets the tournament row with everything else nested in it.
  function fromFirst(row) {
    if (!row) return { tournament: null, teams: [], players: [], matches: [], manual: manualFrom([]) };
    var t = {};
    Object.keys(row).forEach(function (k) {
      if (['matches', 'manual_order', 'teams', 'players'].indexOf(k) < 0) t[k] = row[k];
    });
    return { tournament: t, matches: row.matches.map(pickCols), manual: manualFrom(row.manual_order), teams: row.teams, players: row.players, version: t.data_version };
  }

  function loadUsual() {
    return api('/rest/v1/tournaments?is_current=eq.true&select=*&limit=1')
      .then(function (rows) {
        var t = rows[0] || null;
        if (!t) {
          return { tournament: null, teams: [], players: [], matches: [], manual: manualFrom([]) };
        }
        var versioned = t.data_version !== undefined && t.data_version !== null;
        var same = versioned && state.tournament && state.tournament.id === t.id &&
          state.dataVersion === t.data_version && !state.error;
        if (same) {
          return { tournament: t, matches: state.matches, manual: state.manual, teams: state.teams, players: state.players, version: state.dataVersion };
        }
        var q = 'tournament_id=eq.' + t.id;
        var needTeams = versioned || !state.teams.length || state.polls % 12 === 0;
        var jobs = [
          api('/rest/v1/matches?' + q + '&select=*').then(function (rows) { return rows.map(pickCols); }),
          api('/rest/v1/manual_order?' + q + '&select=scope,team_id,order_no')
        ];
        var captains = t.format === 'captains';
        jobs.push(needTeams ? api('/rest/v1/teams?' + q + '&select=' + (captains ? 'id,name,players,pool,slot,fours' : 'id,name,players,pool,slot')) : null);
        // Players exist only in Draw & Captains tournaments.
        jobs.push(captains ? api('/rest/v1/players?' + q + '&select=id,name,team_id,four_team_id,captain_pick,draft_pick&order=name.asc') : []);
        return Promise.all(jobs).then(function (r) {
          return { tournament: t, matches: r[0], manual: manualFrom(r[1]), teams: needTeams ? r[2] : state.teams, players: r[3] || [], version: versioned ? t.data_version : null };
        });
      });
  }

  var PULSE_MS = 4000; // two 2s pulses
  // One check at a time: on a slow connection a check can take longer than
  // the 8s between polls, and an older answer arriving last would put old
  // scores back on the screen. A score saved from this phone while a check
  // is on its way also makes that check's answer out of date: it is
  // dropped, and the next check brings the new data.
  var inFlight = null;
  var saves = 0;
  function refresh() {
    if (inFlight) return inFlight;
    state.polls++;
    var savesAtStart = saves;
    inFlight = loadAll().then(function (data) {
      if (saves !== savesAtStart) return;
      if (state.error) announce('Connected again. Scores are up to date.');
      state.error = null;
      state.loading = false;
      state.updatedAt = new Date();
      var sig = JSON.stringify(data);
      var changed = sig !== state.sig;
      // The live dot pulses briefly when new data arrives (not on the first
      // load), then stays still.
      if (changed && state.sig) state.pulseUntil = Date.now() + PULSE_MS;
      state.sig = sig;
      state.tournament = data.tournament;
      state.teams = data.teams;
      state.players = data.players || [];
      state.matches = data.matches;
      state.manual = data.manual;
      state.dataVersion = data.version === undefined ? null : data.version;
      if (state.myTeam && !isCaptainsT() && !state.teams.some(function (t) { return t.id === state.myTeam; })) {
        state.myTeam = null;
      }
      syncMe();
      maybeAskTeam();
      afterData(changed);
    }, function () {
      state.loading = false;
      // Say it once when the connection drops, not on every failed check.
      if (!state.error) announce('Can\'t connect.' + (state.updatedAt ? ' Showing scores from ' + shortTime(state.updatedAt) + '.' : ''));
      state.error = 'Can\'t connect';
      afterData(true);
    }).then(function () { inFlight = null; }, function (err) { inFlight = null; throw err; });
    return inFlight;
  }

  function afterData(changed) {
    if (state.entry) {
      // Don't rebuild the page under someone who is typing a score or code.
      state.deferred = true;
      updateChip();
      return;
    }
    if (changed || state.error) render(); else updateChip();
  }

  // ------------------------------------------------------------ score queue

  function loadQueue() {
    try { state.queue = JSON.parse(lsGet(KEYS.queue) || '[]') || []; } catch (e) { state.queue = []; }
  }
  function saveQueue() { lsSet(KEYS.queue, JSON.stringify(state.queue)); }
  function removeFromQueue(matchId) {
    state.queue = state.queue.filter(function (it) { return it.matchId !== matchId; });
    saveQueue();
  }

  function notice(text, isError, kind) {
    state.notices.push({ text: text, error: !!isError, kind: kind || '', id: Date.now() + Math.random() });
    if (state.notices.length > 3) state.notices.shift();
    announce(text);
  }

  // Why a score is still waiting on this phone. One notice at a time, since
  // the reason can change while it waits.
  var WAITING_WHY = {
    network: 'no signal. The score is kept on this phone and sends by itself when you are back online.',
    server: 'the scores database isn\'t answering. The score is kept on this phone and sends by itself once it does.',
    too_many_attempts: 'too many wrong event codes were tried on this connection. The score is kept on this phone and sends by itself in a few minutes.',
    entry_closed: 'the host has closed score entry for now. The score is kept on this phone and sends by itself if entry opens again.',
    no_event_code: 'the host hasn\'t set an event code yet. The score is kept on this phone and sends by itself once there is one.'
  };
  var waitingWhy = null; // the reason last shown
  function waitingNotice(why) {
    dropWaitingNotice();
    waitingWhy = why;
    notice('Not sent yet: ' + WAITING_WHY[why] + ' Until then, only this phone counts it.', false, 'queued');
  }
  function dropWaitingNotice() {
    waitingWhy = null;
    state.notices = state.notices.filter(function (n) { return n.kind !== 'queued'; });
  }

  // ------------------------------------------------- saved line + live region
  //
  // After a score is saved (or a waiting one is sent), a short line rises
  // above the bottom of the screen for a few seconds. Like the pop-ups it
  // lives on <body>, so it shows wherever you are scrolled. Screen readers
  // hear it, and every notice, through one hidden live region.

  var liveEl = null;
  var toastEl = null;
  var toastTimer = null;
  var TOAST_MS = 4500;
  var TOAST_EDIT_MS = 7000; // longer when it offers Edit, to leave time to tap it
  var toastAction = null;

  function announce(text) {
    if (!liveEl) {
      liveEl = document.createElement('div');
      liveEl.className = 'hub-sr';
      liveEl.setAttribute('role', 'status');
      liveEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(liveEl);
    }
    // Clear first so the same words twice in a row are read again.
    liveEl.textContent = '';
    setTimeout(function () { liveEl.textContent = text; }, 60);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    toastAction = null;
    if (toastEl) toastEl.classList.remove('is-on');
  }

  // editId: a game the line offers to reopen, when it can still be edited.
  // unsent: the score is still on this phone, so no check mark.
  function toast(label, detail, editId, unsent) {
    if (editId) {
      var em = D && D.matchById[editId];
      var egv = em && gameView(em);
      if (!egv || entryBlock(egv)) editId = null;
    }
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'hub hub-toast';
      document.body.appendChild(toastEl);
      toastEl.addEventListener('click', function (ev) {
        ev.stopPropagation(); // the template closes the hub on outside clicks
        var run = toastAction;
        hideToast();
        if (run && ev.target.closest && ev.target.closest('.hub-toast-act')) run();
      });
    }
    toastAction = editId ? function () { openEntry(editId); } : null;
    toastEl.innerHTML = '<span class="fa ' + (unsent ? 'fa-clock' : 'fa-check') + '" aria-hidden="true"></span>' +
      '<span class="hub-toast-text"><b>' + esc(label) + '</b>' + (detail ? ' ' + esc(detail) : '') + '</span>' +
      (editId ? '<button type="button" class="hub-toast-act">Edit</button>' : '');
    // Sit just above the phone tab bar when it shows.
    var bottom = 16;
    if (tabbar && !tabbar.hidden) bottom = Math.max(bottom, window.innerHeight - tabbar.getBoundingClientRect().top + 10);
    toastEl.style.bottom = bottom + 'px';
    toastEl.classList.remove('is-on');
    void toastEl.offsetWidth;
    toastEl.classList.add('is-on');
    announce(label + (detail ? ' ' + detail : ''));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, editId ? TOAST_EDIT_MS : TOAST_MS);
  }

  // "Homer & Marge win 21–16" for a score, or '' if the game isn't known.
  function resultLine(matchId, a, b) {
    var m = D && D.matchById[matchId];
    var gv = m && gameView(m);
    if (!gv || !gv.teamA || !gv.teamB) return '';
    return teamName(a > b ? gv.teamA : gv.teamB) + ' win ' + Math.max(a, b) + '\u2013' + Math.min(a, b);
  }

  function mergeMatch(row) {
    saves++;
    state.matches = state.matches.map(function (m) { return m.id === row.id ? pickCols(row) : m; });
    state.sig = '';
  }
  function pickCols(row) {
    var out = {};
    MATCH_COLS.split(',').forEach(function (c) { out[c] = row[c]; });
    return out;
  }

  /**
   * Send one score. item.seen is the score the player saw before entering
   * theirs ([null, null] for none): the server refuses the new one if the
   * game's score has changed since. Resolves to 'ok', 'rejected' (the server
   * said no), 'network' (no answer) or 'server' (the server or database is
   * failing). The last two say nothing about the score itself, so the caller
   * keeps it on the phone and tries again.
   */
  function sendScore(item, interactive) {
    var seen = item.seen || [null, null];
    return api('/rest/v1/rpc/enter_score', {
      method: 'POST',
      body: {
        p_match_id: item.matchId,
        p_score_a: item.a,
        p_score_b: item.b,
        p_event_code: item.code,
        p_seen_a: seen[0],
        p_seen_b: seen[1]
      }
    }).then(function (r) {
      if (r && r.ok) {
        lsSet(KEYS.code, item.code);
        removeFromQueue(item.matchId);
        if (r.match) mergeMatch(r.match);
        // Editing this score while it was being sent: it is what's saved now.
        if (state.entry && state.entry.matchId === item.matchId) state.entry.seen = [item.a, item.b];
        return { status: 'ok' };
      }
      if (r && r.error === 'score_changed' && r.match) {
        mergeMatch(r.match);
        return { status: 'rejected', code: r.error, match: r.match, message: r.message };
      }
      var msg = (r && r.error === 'no_event_code') ? NO_CODE_MSG : ((r && r.message) || 'The score was not accepted.');
      if (r && r.error === 'bad_code') lsDel(KEYS.code);
      return { status: 'rejected', message: msg, code: r && r.error };
    }, function (err) {
      return { status: err.network ? 'network' : 'server' };
    });
  }

  // "Jim & Pam vs Jack & Rose", or '' if the game isn't known.
  function gameTeams(matchId) {
    var gv = D && D.matchById[matchId] && gameView(D.matchById[matchId]);
    return gv && gv.teamA && gv.teamB ? teamName(gv.teamA) + ' vs ' + teamName(gv.teamB) : '';
  }

  // "The score of Jim & Pam vs Jack & Rose is now 18-21."
  function changedText(row) {
    var game = gameTeams(row.id) || 'this game';
    return row.score_a === null ? 'The score of ' + game + ' has been cleared.'
      : 'The score of ' + game + ' is now ' + row.score_a + '\u2060\u2013\u2060' + row.score_b + '.'; // never splits at the end of a line
  }

  // A refusal that can pass, so a waiting score stays on the phone. Closed
  // entry is the unclear one: the host may open it again, unless the
  // tournament is over. Checks the latest settings; resolves to true to keep.
  function canPass(res, matchId) {
    if (res.code === 'too_many_attempts' || res.code === 'no_event_code') return Promise.resolve(true);
    if (res.code !== 'entry_closed') return Promise.resolve(false);
    return refresh().catch(function () { /* judge by what we have */ }).then(function () {
      var t = state.tournament;
      if (state.error || !t) return true;
      return !t.locked && t.status !== 'complete' && state.matches.some(function (m) { return m.id === matchId; });
    });
  }

  var flushing = null; // the send in progress, or null
  function flushQueue() {
    if (flushing) return flushing;
    // A score being saved from the pop-up may replace a waiting one.
    if (!state.queue.length || (state.entry && state.entry.busy)) return Promise.resolve();
    var items = state.queue.slice();
    var chain = Promise.resolve();
    var stop = false;
    var sent = [];
    items.forEach(function (it) {
      chain = chain.then(function () {
        if (stop) return null;
        return sendScore(it, false).then(function (res) {
          if (res.status === 'ok') {
            sent.push(it);
          } else if (res.status === 'rejected') {
            return canPass(res, it.matchId).then(function (keep) {
              if (keep) {
                stop = true; // the rest would be refused too
                if (res.code !== waitingWhy) waitingNotice(res.code); // not again on every retry
                return;
              }
              var game = gameTeams(it.matchId);
              removeFromQueue(it.matchId);
              notice(res.code === 'score_changed'
                ? 'Your waiting score ' + it.a + '\u2013' + it.b + ' was not sent, because someone changed the game after you entered it. ' + changedText(res.match) + ' If that\u2019s wrong, enter yours again or tell the host.'
                : 'Your waiting score ' + it.a + '\u2013' + it.b + (game ? ' for ' + game : '') + ' was not saved: ' + res.message, true);
            });
          } else {
            stop = true;
            if (res.status !== waitingWhy) waitingNotice(res.status);
          }
        });
      });
    });
    flushing = chain.then(function () {
      flushing = null;
      // Once nothing is waiting, the "Not sent yet" notice is out of date.
      if (!state.queue.length) dropWaitingNotice();
      if (!state.entry) render(); else updateChip();
      if (sent.length === 1) toast('Sent.', resultLine(sent[0].matchId, sent[0].a, sent[0].b) || 'Your waiting score is saved.', sent[0].matchId);
      else if (sent.length > 1) toast('Sent.', sent.length + ' waiting scores are saved.');
    });
    return flushing;
  }

  // ------------------------------------------------------------- derivation

  function derive() {
    var pending = {};
    state.queue.forEach(function (it) { pending[it.matchId] = it; });
    var matches = state.matches.map(function (m) {
      var c = Object.assign({}, m);
      var it = pending[m.id];
      if (it) { c.score_a = it.a; c.score_b = it.b; c.is_forfeit = false; c.pending = true; }
      return c;
    });
    return L.deriveTournament({
      teams: state.teams,
      matches: matches,
      manual: state.manual,
      poolsFinalized: !!(state.tournament && state.tournament.pools_finalized),
      format: state.tournament && state.tournament.format,
      players: state.players
    });
  }

  function isSwiss() { return !!D && D.format === 'swiss'; }
  function isCaptains() { return !!D && D.format === 'captains'; }
  function isCaptainsT() { return !!state.tournament && state.tournament.format === 'captains'; }
  // Draw & Captains, part 2 has begun: the tabs become Home, 4s, 2s, My team.
  function draftStarted() { return isCaptains() && !!D.fours && D.fours.started; }
  function playerById(id) { return state.players.filter(function (p) { return p.id === id; })[0] || null; }
  // Pools tournaments put the top 3 of each pool in the winners bracket; in
  // Draw & Captains everyone plays the one bracket, so there is no cut line.
  function hasCut() { return !isCaptains(); }

  // In Draw & Captains your teams follow from the player you picked.
  function syncMe() {
    if (!isCaptainsT()) { state.myFour = null; return; }
    var me = state.myPlayer ? playerById(state.myPlayer) : null;
    if (state.myPlayer && !me && state.players.length) { state.myPlayer = null; lsDel(KEYS.player); }
    state.myTeam = me ? me.team_id : null;
    state.myFour = me ? me.four_team_id : null;
  }

  // A pool game, or a resolved bracket game, as one uniform shape for display.
  function gameView(m) {
    if (m.stage === 'pool' || m.stage === 'swiss') {
      return { id: m.id, title: 'Game ' + m.game_number, teamA: m.team_a, teamB: m.team_b,
        labelA: '', labelB: '', scoreA: m.score_a, scoreB: m.score_b, row: m, status: hasScore(m) ? 'final' : 'ready' };
    }
    var g = null;
    (D.bracketGames[m.stage] || []).forEach(function (x) { if (x.id === m.bracket_game) g = x; });
    if (!g) return null;
    var tpl = D.templates[m.stage].filter(function (x) { return x.id === g.id; })[0];
    return { id: m.id, title: gameTitle(g.id), teamA: g.teamA, teamB: g.teamB, labelA: slotLabel(tpl.a), labelB: slotLabel(tpl.b),
      scoreA: g.scoreA, scoreB: g.scoreB, row: m, status: g.status, bracketId: g.id, kind: m.stage };
  }

  function entryBlock(gv) {
    var t = state.tournament;
    // Complete closes score entry for players, like Final (enter_score checks it too).
    if (t.locked || t.status === 'complete') return 'Score entry is closed.';
    if (!t.entry_open) return 'Score entry is closed. Tell the host your score.';
    if (gv.row.stage === 'pool') return t.pools_finalized ? 'Pool play is finalized.' : null;
    if (gv.row.stage === 'swiss') {
      if (t.pools_finalized) return 'The Swiss rounds are finalized.';
      return gv.row.swiss_round < D.swiss.currentRound ? 'Round closed. Ask the host to change it.' : null;
    }
    if (gv.status === 'waiting') return 'Waiting on earlier games.';
    // The captains and the 4s semifinals come from the doubles final.
    if (gv.bracketId === 'W-F' && draftStarted()) return 'Locked: the 4s draft has started.';
    if (L.isGameLocked(D.brackets[gv.kind], D.bracketGames[gv.kind], gv.bracketId)) {
      return 'Locked: the next game has a score.';
    }
    return null;
  }

  // ------------------------------------------------------------------ views

  // How ties were broken: one note per tied group under the table, with the
  // numbers. Once the pool is done there is a note for every tie. During
  // pool play the order is provisional, so a tie gets a note ("for now")
  // only when the rules put it in a different order than DIFF, which is
  // when the table would otherwise look wrong.
  function tieName(id) {
    return '<span class="hub-tie-name' + (isMe(id) ? ' is-me' : '') + '">' + esc(teamName(id)) + '</span>';
  }
  function listNames(ids) {
    var n = ids.map(tieName);
    return n.length < 3 ? n.join(' and ') : n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
  }
  function gameBetween(x, y, games) {
    for (var i = 0; i < games.length; i++) {
      var m = games[i];
      if (hasScore(m) && ((m.team_a === x && m.team_b === y) || (m.team_a === y && m.team_b === x))) return m;
    }
    return null;
  }
  // How a group the earlier numbers left level was ordered. live: the pool
  // is still being played, so a tie the rules can't split yet isn't the
  // host's to decide yet.
  function settledBy(rows, games, live) {
    var ids = rows.map(function (r) { return r.teamId; });
    var how = rows[0].tiebreak;
    if (how === 'head-to-head' && ids.length === 2) {
      var m = gameBetween(ids[0], ids[1], games);
      var hi = m ? Math.max(m.score_a, m.score_b) : '', lo = m ? Math.min(m.score_a, m.score_b) : '';
      return tieName(ids[0]) + ' beat <span class="hub-nw">' + tieName(ids[1]) + (m ? ' ' + hi + '\u2013' + lo : '') + '.</span>';
    }
    if (how === 'manual') return 'Host decided: ' + ids.map(tieName).join(', then ') + '.';
    if (how === 'unresolved') {
      return live ? listNames(ids) + ' still level, so point diff orders them for now.' : listNames(ids) + ' still tied. Host decides.';
    }
    return listNames(ids) + ': point diff in their games.';
  }
  function runs(rows, key) {
    var out = [];
    rows.forEach(function (r) {
      var last = out[out.length - 1];
      if (last && key(last[0]) === key(r)) last.push(r); else out.push([r]);
    });
    return out;
  }

  function poolTieNotes(p) {
    var st = D.standings[p];
    if (!poolStarted(p)) return '';
    var live = !st.complete;
    var games = D.poolMatches[p];
    var html = '', level = false;
    runs(st.rows, function (r) { return r.w + '-' + r.l; }).forEach(function (grp) {
      if (grp.length < 2) return;
      if (live && grp.every(function (r) { return r.tiebreak === 'unresolved'; })) { level = true; return; }
      var text = live ? 'Tied at ' + record(grp[0]) + ' for now. ' : 'Tie at ' + record(grp[0]) + '. ';
      if (grp.length === 2 || grp[0].tiePoints === null) {
        text += settledBy(grp, games, live);
      } else {
        text += 'Point diff in their games: ' +
          grp.map(function (r) { return tieName(r.teamId) + ' ' + signed(r.tiePoints); }).join(', ') + '.';
        runs(grp, function (r) { return r.tiePoints; }).forEach(function (sub) {
          if (sub.length < 2) return;
          text += ' ' + settledBy(sub, games, live);
        });
      }
      html += '<p class="hub-legend hub-tie">' + text + '</p>';
    });
    if (level) html += '<p class="hub-legend hub-tie">Teams level on W-L that haven\u2019t played each other yet are listed by point diff for now.</p>';
    return html;
  }

  function swissTieNotes() {
    var st = D.swiss.standings;
    if (!st.complete) return '';
    var games = [];
    D.swiss.rounds.forEach(function (r) { games = games.concat(r.games); });
    var html = '';
    runs(st.rows.filter(function (r) { return r.tiebreak; }), function (r) { return [r.w, r.l, r.buchholz, r.diff].join(); }).forEach(function (grp) {
      if (grp.length < 2) return;
      html += '<p class="hub-legend hub-tie">Tie at ' + record(grp[0]) + ', Buchholz Diff ' + signed(grp[0].buchholz) + ', ' + signed(grp[0].diff) +
        '. ' + settledBy(grp, games) + '</p>';
    });
    return html;
  }

  // Typographic dash and minus sign for records and point differences.
  function record(r) { return r.w + '\u2013' + r.l; }
  function signed(n) { return n > 0 ? '+' + n : n < 0 ? '\u2212' + (-n) : '0'; }

  // One dropdown under the table: the pool's tie notes (pool page), the tie
  // rules and how seeding works. The summary says how many ties there are,
  // so a tie is never hidden without a hint. p: the pool (pool page), or
  // none (Home All pools, rules only). Its open state survives a refresh.
  var TIE_RULES = '<p>Two teams: Head-to-Head<br>Three or more teams: Ranked by point differential among tied teams<br>' +
    'Host settles any ties that the tie rules can\u2019t</p>';
  function poolTieCount(p) {
    if (!poolStarted(p)) return 0;
    return runs(D.standings[p].rows, function (r) { return r.w + '-' + r.l; }).filter(function (g) { return g.length > 1; }).length;
  }
  function howTies(p) {
    var seeds = howSeedsBody();
    var notes = p ? poolTieNotes(p) : '';
    var n = p ? poolTieCount(p) : 0;
    var live = p && !D.standings[p].complete;
    var count = n ? (n === 1 ? '1 tie' : n + ' ties') + (live ? ' for now' : '') : '';
    var html = '<details class="hub-how hub-how-all" data-how="ties"' + (state.howOpen ? ' open' : '') + '><summary>' +
      '<span class="hub-how-l">' + (seeds ? 'Ties and seeding' : 'How ties are broken') + '</span>' +
      (count ? '<span class="hub-how-n">' + count + '</span>' : '') + '</summary>';
    if (notes) html += '<p class="hub-how-h">Ties</p>' + notes;
    html += (notes || seeds ? '<p class="hub-how-h">How ties are broken</p>' : '') + TIE_RULES;
    if (seeds) html += '<p class="hub-how-h">How seeding works</p>' + seeds;
    return html + '</details>';
  }

  // How teams from different pools are put in seed order. Point diff shows
  // only where it decides a seed: teams on the same place and the same wins.
  function howSeedsBody() {
    if (isSwiss() || isCaptains()) return '';
    var html = '<p>Pool winners are seeds 1\u20134 and get a bye, runners-up 5\u20138, third place 9\u201312. ' +
      'Teams on the same place are ordered by wins, then point diff in all their pool games, then fewest points allowed.</p>';
    var done = POOLS.every(function (p) { return D.standings[p] && D.standings[p].complete; });
    if (!done) return html + '<p>The seeds are shown here once every pool is finished.</p>';
    var names = ['Pool winners', 'Runners-up', 'Third place'];
    for (var place = 1; place <= 3; place++) {
      var entries = POOLS.map(function (p) {
        var r = D.standings[p].rows[place - 1];
        return { teamId: r.teamId, pool: p, w: r.w, diff: r.diff, pa: r.pa };
      });
      var ranked = L.crossPoolRank(entries).ranked;
      html += '<p><span class="hub-seed-h">' + names[place - 1] + '</span><br>' + ranked.map(function (e, i) {
        var tied = ranked.some(function (o) { return o !== e && o.w === e.w; });
        return 'Seed ' + ((place - 1) * 4 + i + 1) + ' ' + tieName(e.teamId) + ' ' + e.w + ' wins' + (tied ? ', ' + signed(e.diff) : '');
      }).join('<br>') + '</p>';
    }
    return html;
  }

  // A link that switches page. scrollTo: a selector for an element to bring
  // to the middle of the screen once the page is drawn.
  function viewLink(view, html, aria, scrollTo) {
    return '<button type="button" class="hub-link" data-act="tab" data-view="' + view + '"' +
      (scrollTo ? ' data-scroll="' + scrollTo + '"' : '') + (aria ? ' aria-label="' + esc(aria) + '"' : '') + '>' + html + '</button>';
  }
  // A heading that opens a page: the heading text with a blue arrow.
  function headLink(view, html, aria) {
    return '<button type="button" class="hub-h-link" data-act="tab" data-view="' + view + '"' +
      (aria ? ' aria-label="' + esc(aria) + '"' : '') + '>' + html + '</button>';
  }

  // "Pool A · Court 1" with how far along it is on the right. link: the
  // name opens the pool's page (Home).
  function poolHeading(p, link) {
    var ms = D.poolMatches[p];
    var court = (ms[0] && ms[0].court) || POOLS.indexOf(p) + 1;
    var played = ms.filter(hasScore).length;
    var right = !ms.length ? '' : played === ms.length ? (state.tournament.pools_finalized ? 'Final' : 'All played') : played + ' of ' + ms.length + ' played';
    var name = 'Pool ' + p + ' · Court ' + court;
    return '<h3 class="hub-h3-count hub-pool-h3">' + (link ? headLink(p, name, 'Open Pool ' + p) : name) +
      (right ? ' <span>' + right + '</span>' : '') + '</h3>';
  }

  // A score waiting to send counts on this phone only. Say so under any
  // table it changes, so nobody reads it as settled.
  function pendingNote(stage, pool) {
    var n = state.queue.filter(function (it) {
      var m = D.matchById[it.matchId];
      return m && m.stage === stage && (!pool || m.pool === pool);
    }).length;
    if (!n) return '';
    return '<div class="hub-legend hub-pending">' + (n === 1 ? 'Includes a score not sent yet.' : 'Includes ' + n + ' scores not sent yet.') +
      ' Other phones see ' + (n === 1 ? 'it' : 'them') + ' once ' + (n === 1 ? 'it sends' : 'they send') + '.</div>';
  }

  // Before the pool's first score the order is only the seeding, so it gets
  // no ranks and no bracket line.
  function poolStarted(p) {
    return (D.poolMatches[p] || []).some(hasScore);
  }

  // A pool page's table, with the "Ties and seeding" dropdown and Your road
  // under it.
  function standingsTable(p) {
    var st = D.standings[p];
    if (!st.rows.length) return '<p class="hub-muted">Teams for this pool have not been set up yet.</p>';
    var started = poolStarted(p);
    var html = '<table class="hub-table"><thead><tr><th>#</th><th>Team</th><th class="num">W-L</th></tr></thead><tbody>';
    st.rows.forEach(function (r, i) {
      var next = st.rows[i + 1];
      var cut = started && hasCut();
      var cls = (!cut ? '' : r.rank <= 3 ? 'hub-adv-w' : 'hub-adv-l') + (isMe(r.teamId) ? ' is-mine' : '') +
        (cut && next && next.rank === 4 ? ' hub-pre-cut' : '');
      // The dashed line says what it means: top 3 to the winners bracket.
      if (cut && r.rank === 4) {
        html += '<tr class="hub-cut-row"><td colspan="3">' + cutLabel(!st.complete) + '</td></tr>';
      }
      html += '<tr class="' + cls + '"><td>' + (started ? r.rank : '\u2013') + '</td><td class="hub-team">' + markHtml(p, r.teamId) + esc(teamName(r.teamId)) + markSr(p, r.teamId) + '</td><td class="num">' + record(r) + '</td></tr>';
    });
    html += '</tbody></table>' + marksKey([p]) + pendingNote('pool', p);
    // The tie and seeding notes explain the table, so they stay right under
    // it; what your team needs comes after them.
    return html + howTies(p) + roadBlock(p);
  }

  // ------------------------------------------------------------ standings marks
  //
  // Sports-table marks in front of a team once its place is settled while games
  // are still left: x clinched the winners bracket, e out of it, z for
  // a clinched 1st place (pool winners get a first-round bye). Shown when
  // the road is (4 or fewer games left), with a key listing only the marks
  // in the table. logic.js poolMarks works them out.

  var MARKS = [
    { key: 'bye', sym: 'z', text: 'Clinched a first-round bye' },
    { key: 'in', sym: 'x', text: 'Clinched the winners bracket' },
    { key: 'out', sym: 'e', text: 'Out of the winners bracket' }
  ];
  var marksCache = {};

  function poolMarksFor(p) {
    if (!roadShown(p)) return {};
    var ms = D.poolMatches[p];
    var key = ms.map(function (m) { return m.team_a + m.team_b + m.score_a + '-' + m.score_b; }).join();
    if (marksCache[p] && marksCache[p].key === key) return marksCache[p].marks;
    var marks = L.poolMarks(D.byPool[p].map(function (t) { return t.id; }), ms.map(function (m) {
      return { teamA: m.team_a, teamB: m.team_b, scoreA: m.score_a, scoreB: m.score_b, gameNumber: m.game_number };
    }));
    marksCache[p] = { key: key, marks: marks };
    return marks;
  }

  // Newspaper style, before the name: "x-Jack & Rose". Screen readers hear
  // the meaning after the name instead (markSr).
  function markOf(p, teamId) {
    var k = poolMarksFor(p)[teamId];
    return k && MARKS.filter(function (x) { return x.key === k; })[0];
  }
  function markHtml(p, teamId) {
    var m = markOf(p, teamId);
    return m ? '<span class="hub-mark" aria-hidden="true">' + m.sym + '-</span>' : '';
  }
  function markSr(p, teamId) {
    var m = markOf(p, teamId);
    return m ? '<span class="hub-sr">, ' + m.text.toLowerCase() + '</span>' : '';
  }

  // The key under a table: one line per mark that the table shows.
  function marksKey(pools) {
    var used = {};
    pools.forEach(function (p) {
      var marks = poolMarksFor(p);
      Object.keys(marks).forEach(function (id) { used[marks[id]] = true; });
    });
    var lines = MARKS.filter(function (m) { return used[m.key]; });
    if (!lines.length) return '';
    return '<p class="hub-legend hub-marks-key" aria-hidden="true">' + lines.map(function (m) {
      return '<span class="hub-mark-line"><span class="hub-mark-sym">' + m.sym + '</span>' + m.text + '</span>';
    }).join('') + '</p>';
  }

  // ------------------------------------------------------------ your road
  //
  // "What does my team need to make the winners bracket?" Under a pool's
  // standings once 4 or fewer of its games are left: one line that is the
  // answer, and behind "Every way in" a Win / Lose pick for each of the
  // team's games, with what that leaves below: one row per way the other
  // games can go, and a small points table where margins decide it. Pools
  // format only (Draw & Captains has no cut, Swiss shows its own 3-wins
  // rule). logic.js poolRoad does the work.

  var ROAD_MAX_LEFT = 4;
  var roadCache = {};

  function roadShown(p) {
    if (!D || isSwiss() || isCaptains() || !state.tournament || state.tournament.pools_finalized) return false;
    var ms = D.poolMatches[p] || [];
    var left = ms.filter(function (m) { return !hasScore(m); }).length;
    return ms.length > 0 && left > 0 && left <= ROAD_MAX_LEFT && (D.byPool[p] || []).length >= 4;
  }

  function roadFor(p, teamId) {
    var ms = D.poolMatches[p];
    // One saved road per team, kept until its pool's scores change, so
    // "Who needs what" (every team in the pool) is worked out once, not on
    // every rebuild.
    var key = ms.map(function (m) { return m.team_a + m.team_b + m.score_a + '-' + m.score_b; }).join();
    var hit = roadCache[p + '|' + teamId];
    if (hit && hit.key === key) return hit.road;
    var ids = D.byPool[p].map(function (t) { return t.id; });
    // gameNumber rides along so Your road's game headings can show it ("#8 · A vs B").
    var road = L.poolRoad(ids, ms.map(function (m) {
      return { teamA: m.team_a, teamB: m.team_b, scoreA: m.score_a, scoreB: m.score_b, gameNumber: m.game_number };
    }), teamId);
    roadCache[p + '|' + teamId] = { key: key, road: road };
    return road;
  }

  function roadOwn(road, g) { return g.teamA === road.teamId || g.teamB === road.teamId; }
  function roadOpp(road, g) { return g.teamA === road.teamId ? g.teamB : g.teamA; }
  function roadName(id) { return '<span class="hub-tie-name' + (isMe(id) ? ' is-me' : '') + '">' + esc(teamName(id)) + '</span>'; }
  // "you" for your own team, "they" for a team you're looking at.
  function roadYou(road) { return road.teamId === state.myTeam; }
  function youThey(road, you, they) { return roadYou(road) ? you : they; }
  // "win vs Jack & Rose", "win both (vs Jack & Rose, vs Shrek & Fiona)":
  // team names hold "&", so a list of them can't be joined with "and".
  function winText(road, own) {
    var vs = own.map(function (g) { return 'vs ' + roadName(roadOpp(road, g)); });
    if (vs.length === 1) return 'win ' + vs[0];
    return 'win ' + ({ 2: 'both', 3: 'all three' }[vs.length] || 'all ' + vs.length) + ' (' + vs.join(', ') + ')';
  }
  // When fewer wins than all of the team's games are enough whatever else
  // happens: "win vs Jack & Rose", "win one more game". Else null.
  function sureWinsText(road, own) {
    var sets = L.roadSureWins(road);
    if (!sets.length || sets[0].length >= own.length) return null;
    var k = sets[0].length;
    var combos = function (n, r) { return r === 0 ? 1 : combos(n - 1, r - 1) * n / r; };
    if (sets.length === combos(own.length, k)) return k === 1 && own.length === 2 ? 'win either game' : 'win ' + (['', 'one', 'two', 'three'][k] || k) + ' more game' + (k > 1 ? 's' : '');
    if (k === 1) return 'win ' + sets.map(function (set) { return 'vs ' + roadName(roadOpp(road, road.games[set[0]])); }).join(' or ');
    return winText(road, sets[0].map(function (i) { return road.games[i]; }));
  }
  function gameName(g) { return roadName(g.teamA) + ' vs ' + roadName(g.teamB); }

  // "by 6 or fewer", "by 10 or more", "by 3–5", "by 4"
  function byText(r) {
    if (r.from === r.to) return 'by ' + r.from;
    if (r.to >= L.WIN_SCORE) return 'by ' + r.from + ' or more';
    if (r.from <= 2) return 'by ' + r.to + ' or fewer';
    return 'by ' + r.from + '\u2013' + r.to;
  }

  // Who has to win for the team to be in, when the rest is out of its hands:
  // { w: team, l: its opponent, by: margin range or null }, or null when it is more mixed.
  function roadHelp(road, node) {
    var isIn = function (n) { return n.type === 'result' && n.result === 'in'; };
    var oneRange = function (n) {
      var ins = n.ranges.filter(function (r) { return r.result === 'in'; });
      return ins.length === 1 && ins[0].to >= L.WIN_SCORE ? ins[0] : null;
    };
    // Name the opponent too: the team may have two games left, and often
    // only one of them helps.
    var help = function (winner, by) {
      var g = road.games[node.game];
      return { w: winner, l: winner === g.teamA ? g.teamB : g.teamA, by: by };
    };
    if (node.type === 'split' && !roadOwn(road, road.games[node.game])) {
      var a = node.branches[0], b = node.branches[1];
      if (isIn(a.node) && !isIn(b.node)) return help(a.winner, null);
      var bOut = b.node.type === 'result' && b.node.result === 'out';
      if (a.node.type === 'margin' && a.node.game === node.game && bOut && oneRange(a.node)) return help(a.winner, oneRange(a.node));
    }
    if (node.type === 'margin' && !roadOwn(road, road.games[node.game]) && oneRange(node)) return help(node.winner, oneRange(node));
    return null;
  }
  function helpText(road, h) {
    return h.by ? youThey(road, 'you', 'they') + ' need ' + roadName(h.w) + ' to beat ' + roadName(h.l) + ' ' + byText(h.by) : 'root for ' + roadName(h.w) + ' vs ' + roadName(h.l);
  }

  // The one-line answer. complete: the line says everything, so there is
  // nothing to open. short: for Home ("Win and you're in the winners bracket").
  function roadLine(road, short) {
    var name = roadName(road.teamId);
    if (road.status === 'clinched') return { text: name + ' clinched the winners bracket.', complete: true };
    if (road.status === 'out') return { text: name + ' can\u2019t reach the top 3 now.', complete: true };
    var they = youThey(road, 'you', 'they');
    var inText = short ? 'you\u2019re in the winners bracket' : they + '\u2019re in';
    var own = road.games.filter(function (g) { return roadOwn(road, g); });
    var lead = short ? '' : name + ': ';
    var cap = function (s) { return short ? s.charAt(0).toUpperCase() + s.slice(1) : s; };
    var up = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };
    if (!own.length) {
      var h = roadHelp(road, road.tree);
      var ht = up(h ? helpText(road, h) : they + ' need help') + '.';
      // Home says "Your pool games are done." itself.
      return { text: short ? ht : lead + they + '\u2019re done playing. ' + ht, complete: false };
    }
    // The fewest wins that are enough on their own, when that is fewer
    // than all of them: "win vs Jack & Rose and you're in".
    var fewer = sureWinsText(road, own);
    if (fewer) return { text: lead + cap(fewer + ' and ' + inText + '.'), complete: false };
    // Follow the "win every game" branch.
    var n = road.tree;
    while (n.type === 'split' && roadOwn(road, road.games[n.game])) n = n.branches[0].node;
    var win = winText(road, own);
    if (short && own.length === 1) win = 'win';
    if (n.type === 'result' && n.result === 'in') {
      var t = road.tree;
      // One game left and losing by a little is still enough.
      if (own.length === 1 && t.type === 'split' && t.branches[1].node.type === 'margin' && t.branches[1].node.game === t.game) {
        var rs = t.branches[1].node.ranges;
        if (rs.length === 2 && rs[0].result === 'in' && rs[0].from === 2 && rs[1].result === 'out') {
          return { text: lead + cap(win + ', or lose ' + byText(rs[0]) + ', and ' + inText + '.'), complete: true };
        }
      }
      var allElseOut = own.length === 1 && t.type === 'split' && t.branches[1].node.type === 'result' && t.branches[1].node.result === 'out';
      return { text: lead + cap(win + ' and ' + inText + '.'), complete: allElseOut };
    }
    if (n.type === 'result' && n.result === 'early') {
      return { text: lead + cap(win + ', then it\u2019s too close to call until ' + gameName(road.games[n.until]) + ' is played.'), complete: false };
    }
    var help = roadHelp(road, n);
    return { text: lead + cap(win + (help ? ' and ' + helpText(road, help) + '.' : ', then ' + they + ' need help.')), complete: false };
  }

  // A short answer for the "Who needs what" list.
  function roadShort(road) {
    if (road.status === 'clinched') return 'Clinched';
    if (road.status === 'out') return 'Out';
    var own = road.games.filter(function (g) { return roadOwn(road, g); });
    if (!own.length) {
      var h = roadHelp(road, road.tree);
      return h ? 'In if ' + roadName(h.w) + ' beat ' + roadName(h.l) + (h.by ? ' by ' + h.by.from + '+' : '') : 'Needs help';
    }
    var n = road.tree;
    while (n.type === 'split' && roadOwn(road, road.games[n.game])) n = n.branches[0].node;
    var sets = L.roadSureWins(road);
    if (sets.length && sets[0].length < own.length) {
      return sets[0].length === 1 && sets.length === 1 ? 'In if they beat ' + roadName(roadOpp(road, road.games[sets[0][0]]))
        : 'In with ' + sets[0].length + ' more win' + (sets[0].length > 1 ? 's' : '');
    }
    if (n.type === 'result' && n.result === 'in') {
      var t = road.tree;
      if (own.length === 1 && t.type === 'split' && t.branches[1].node.type === 'margin' && t.branches[1].node.game === t.game) {
        var rs = t.branches[1].node.ranges;
        if (rs.length === 2 && rs[0].result === 'in' && rs[0].from === 2) return 'In unless they lose by ' + rs[1].from + '+';
      }
      return own.length === 1 ? 'In if they win' : own.length === 2 ? 'In if they win both' : 'In if they win out';
    }
    return 'Needs help';
  }

  var RESULT_TEXT = { 'in': 'In', out: 'Out', host: 'Host decides' };

  // The pick for one of the team's games: its winner. It starts on a win,
  // which is what the line above says; picks are kept per road and game.
  function gameKey(g) { return g.teamA + '|' + g.teamB; }
  function roadPick(road, key, g) {
    var w = (state.roadPicks[key] || {})[gameKey(g)];
    return w === g.teamA || w === g.teamB ? w : road.teamId;
  }

  // "≤6", "10+", "3–5", "4"
  function byShort(r) {
    if (r.from === r.to) return String(r.from);
    if (r.to >= L.WIN_SCORE) return r.from + '+';
    if (r.from <= 2) return '\u2264' + r.to;
    return r.from + '\u2013' + r.to;
  }

  // Where the picks lead, then every way the other games can go from
  // there, as flat rows: { conds: [{ game, winner, by }], kind, ... }.
  function roadAnswer(road, key) {
    var n = road.tree;
    while (n.type === 'split' && roadOwn(road, road.games[n.game])) {
      var w = roadPick(road, key, road.games[n.game]);
      n = n.branches.filter(function (b) { return b.winner === w; })[0].node;
    }
    var rows = [];
    (function walk(node, conds) {
      if (node.type === 'result') { rows.push({ conds: conds, kind: 'result', result: node.result, until: node.until }); return; }
      if (node.type === 'table') { rows.push({ conds: conds, kind: 'table', node: node }); return; }
      if (node.type === 'margin') {
        if (roadOwn(road, road.games[node.game])) { rows.push({ conds: conds, kind: 'own', node: node }); return; }
        // The winner stays where the tree split on that game, so rows side by
        // side are always the ways one game can go; the margin comes last,
        // once everything it depends on is named. "Shrek & Fiona win by 7+ ·
        // In" first, then "by ≤6 · Out".
        node.ranges.filter(function (r) { return r.result === 'in'; }).concat(node.ranges.filter(function (r) { return r.result !== 'in'; })).forEach(function (r) {
          rows.push({ conds: conds.concat([{ game: node.game, winner: node.winner, by: r }]), kind: 'result', result: r.result });
        });
        return;
      }
      var own = roadOwn(road, road.games[node.game]);
      node.branches.forEach(function (b) {
        if (own && b.winner !== roadPick(road, key, road.games[node.game])) return;
        walk(b.node, own ? conds : conds.concat([{ game: node.game, winner: b.winner }]));
      });
    })(n, []);
    return { node: n, rows: rows };
  }

  function roadAnswerHtml(road, key, p) {
    var name = roadName;
    var they = function (you, other) { return youThey(road, you, other); };
    var ans = roadAnswer(road, key);
    // Too close to call: name the game that settles it.
    var clearer = function (until) {
      var g = road.games[until];
      if (!g) return 'Too close to call';
      if (roadOwn(road, g)) return 'Clearer after ' + youThey(road, 'you', 'they') + ' play ' + name(roadOpp(road, g));
      return 'Clearer after ' + name(g.teamA) + ' vs ' + name(g.teamB);
    };
    // When the game that settles it is already named above (or picked),
    // its winner is known and only the scores are left to tell.
    var early = function (until, conds) {
      var g = road.games[until];
      var known = g && (roadOwn(road, g) || (conds || []).some(function (c) { return c.game === until; }));
      return known ? 'Depends on the scores' : clearer(until);
    };
    var res = function (result, cls, until, conds) {
      return '<span class="hub-road-res is-' + (result === 'out' ? 'out' : result === 'in' ? 'in' : 'open') + (cls || '') + '">' +
        (result === 'early' ? early(until, conds) : RESULT_TEXT[result]) + '</span>';
    };
    var row = function (label, right, out) {
      return '<div class="hub-road-row' + (out ? ' is-out' : '') + '"><span class="hub-road-label">' + label + '</span>' + right + '</div>';
    };
    var condText = function (c, more) {
      var g = road.games[c.game];
      var loser = c.winner === g.teamA ? g.teamB : g.teamA;
      // One unit, so a long row wraps at the dot, not inside a name. The dot
      // ends the unit before it, so it never sits on a line of its own.
      return '<span class="hub-road-cond">' + name(c.winner) + ' beat ' + name(loser) + (c.by ? ' by ' + byShort(c.by) : '') + (more ? ' \u00b7' : '') + '</span>';
    };
    var condsText = function (cs) { return cs.map(function (c, j) { return condText(c, j < cs.length - 1); }).join(' '); };
    var ownVerb = function (node) { return node.winner === road.teamId ? 'Win' : 'Lose'; };
    // The picks settle it.
    if (ans.node.type === 'result') {
      var r = ans.node.result;
      var label = r === 'in' ? they('You\u2019re in', 'They\u2019re in') + ', whatever else happens'
        : r === 'out' ? they('You\u2019re out', 'They\u2019re out') + ' with these results'
        : r === 'early' ? early(ans.node.until)
        : 'The host decides the tie';
      return '<div class="hub-road-ans">' + row(label, r === 'in' ? res(r, ' is-settled') : r === 'out' ? res(r) : '', r === 'out') + '</div>';
    }
    // Only the margin of the team's own game matters.
    if (ans.node.type === 'margin' && roadOwn(road, road.games[ans.node.game])) {
      return '<div class="hub-road-ans">' + ans.node.ranges.map(function (rg) {
        return row(ownVerb(ans.node) + ' by ' + byShort(rg).replace('\u2264', '') + (rg.from <= 2 && rg.to < L.WIN_SCORE && rg.from !== rg.to ? ' or fewer' : rg.to >= L.WIN_SCORE && rg.from !== rg.to ? ' or more' : ''),
          res(rg.result), rg.result === 'out');
      }).join('') + '</div>';
    }
    var open = state.roadPoints && state.roadPoints.key === key ? state.roadPoints.id : '';
    var sig = road.games.filter(function (g) { return roadOwn(road, g); }).map(function (g) { return roadPick(road, key, g); }).join(',');
    var html = '<div class="hub-road-ans"><div class="hub-road-head">What needs to happen</div><div class="hub-road-ways">';
    // Ways in first, then the ones that depend on more, then ways out.
    var rank = function (w) { return w.kind === 'result' ? (w.result === 'in' ? 0 : w.result === 'out' ? 2 : 1) : w.kind === 'own' && !w.node.ranges.some(function (rg) { return rg.result === 'in'; }) ? 2 : 1; };
    var condKey = function (c) { return c.game + '|' + c.winner + '|' + (c.by ? c.by.from + '-' + c.by.to : ''); };
    var one = function (o, d) {
      var w = o.w, i = o.i;
      // A margin later on the row joins its game where it first comes up
      // ("Shrek & Fiona win by 7+ · Jim & Pam beat Jack & Rose").
      var rest = w.conds.slice(d);
      var shown = rest.map(function (c, j) {
        var m = c.by ? null : rest.slice(j + 1).filter(function (x) { return x.game === c.game && x.by; })[0];
        return m ? Object.assign({}, c, { by: m.by }) : c;
      }).filter(function (c, j) {
        return !(rest[j].by && rest.slice(0, j).some(function (x) { return x.game === c.game && !x.by; }));
      });
      var label = w.conds.length ? condsText(shown) : 'Otherwise';
      if (w.kind === 'result') return row(label, res(w.result, '', w.until, w.conds), w.result === 'out');
      if (w.kind === 'own') {
        // The team's own margin is one more condition, named like the others
        // ("Ross & Rachel beat Jack & Rose by 10+"), so it's clear whose game it is.
        var ins = w.node.ranges.filter(function (rg) { return rg.result === 'in'; });
        if (!ins.length) return row(label, res('out'), true);
        var by = ins.map(function (rg) { return { game: w.node.game, winner: w.node.winner, by: rg }; });
        var mine = condText(by[0]).replace(/<\/span>$/, '') + by.slice(1).map(function (c) { return ' or ' + byShort(c.by); }).join('') + '</span>';
        return row(shown.length ? condsText(shown).replace(/<\/span>$/, ' \u00b7</span>') + ' ' + mine : mine, res('in'));
      }
      var id = sig + '#' + i;
      var isOpen = open === id;
      return '<button type="button" class="hub-road-row is-tap" data-act="road-points" data-id="' + esc(id) + '" aria-expanded="' + isOpen + '">' +
        '<span class="hub-road-label">' + label + '</span><span class="hub-road-res is-more">Points</span></button>' +
        (isOpen ? pointsTable(road, w.node, !!(sig || w.conds.length)) : '');
    };
    // Rows that start with the same game share one line for it ("Jim & Pam
    // vs Jack & Rose"), with each way it can go under it ("Jim & Pam wins")
    // and what follows from that nested further. Ways in first, then the
    // ones that depend on more, then ways out.
    var byRank = function (a, b) { return a.rank - b.rank || a.i - b.i; };
    // Rows that end (a result or Points) come before branches that go on.
    var bundle = function (items, keyOf, ends) {
      var groups = [], byKey = {};
      items.forEach(function (o) {
        var k = keyOf(o);
        if (k !== null && byKey[k]) { byKey[k].items.push(o); return; }
        var g = { items: [o] };
        if (k !== null) byKey[k] = g;
        groups.push(g);
      });
      groups.forEach(function (g) {
        g.rank = Math.min.apply(null, g.items.map(function (o) { return rank(o.w); }));
        g.i = g.items[0].i;
        g.end = ends(g) ? 0 : 1;
      });
      return groups.sort(function (a, b) { return a.end - b.end || byRank(a, b); });
    };
    var head = function (label) { return '<div class="hub-road-row is-group"><span class="hub-road-label">' + label + '</span></div>'; };
    var nest = function (inner) { return '<div class="hub-road-ways is-nested">' + inner + '</div>'; };
    var wins = function (c) { return name(c.winner) + ' win' + (c.by ? ' by ' + byShort(c.by) : ''); };
    // A branch with more under it stays closed until tapped, like Points.
    // Its label is the answer when one result of the next game is the only
    // way in ("In if Ross & Rachel wins"), else "Depends".
    var moreOpen = state.roadMore[key] || {};
    var summary = function (items, d) {
      var g = items[0].w.conds[d] && items[0].w.conds[d].game;
      if (g === undefined || !items.every(function (o) { return o.w.conds[d] && o.w.conds[d].game === g; })) return 'Depends';
      var ins = items.filter(function (o) { return o.w.kind === 'result' && o.w.result === 'in' && o.w.conds.length === d + 1; });
      var winners = {};
      items.forEach(function (o) { winners[condKey(o.w.conds[d])] = true; });
      // Only when it's the one way in: every other result is out.
      var rest = items.filter(function (o) { return o !== ins[0]; });
      var allOut = rest.every(function (o) { return o.w.kind === 'result' && o.w.result === 'out'; });
      if (ins.length === 1 && Object.keys(winners).length === 2 && allOut) return 'In if ' + wins(ins[0].w.conds[d]);
      return 'Depends';
    };
    var branch = function (c, items, d, label) {
      var id = sig + '@' + items[0].w.conds.slice(0, d + 1).map(condKey).join('/');
      var isOpen = !!moreOpen[id];
      return '<button type="button" class="hub-road-row is-tap" data-act="road-more" data-id="' + esc(id) + '" aria-expanded="' + isOpen + '">' +
        '<span class="hub-road-label"><span class="hub-road-cond">' + label + '</span></span><span class="hub-road-res is-more">' + summary(items, d + 1) + '</span></button>' +
        (isOpen ? nest(list(items, d + 1)) : '');
    };
    var byRankI = function (a, b) { return rank(a.w) - rank(b.w) || a.i - b.i; };
    // A row that starts with how game d went, worded "Homer & Marge win"
    // under that game's heading.
    var outcomeRow = function (o, d) {
      var c = o.w.conds[d];
      return one(o, d).replace(condText(c).slice(0, -7), '<span class="hub-road-cond">' + wins(c));
    };
    // Two levels at most. Inside a branch (d >= 1) rows that start with the
    // same game still sit under its grey heading, like the top level, but
    // nothing opens further: what's left is on the row, joined by a dot.
    var list = function (items, d) {
      return bundle(items, function (o) { return o.w.conds[d] ? String(o.w.conds[d].game) : null; },
        function (g) { return g.items.length === 1; }).map(function (g) {
        if (g.items.length === 1) return one(g.items[0], d);
        var outs = bundle(g.items, function (o) { return condKey(o.w.conds[d]); },
          function (og) { return og.items.length === 1 && og.items[0].w.conds.length === d + 1; });
        var first = g.items[0].w.conds[d];
        if (outs.length === 1) {
          // One way it goes for all of them: "Jim & Pam beat Jack & Rose", then the rest.
          if (d >= 1) return g.items.slice().sort(byRankI).map(function (o) { return one(o, d); }).join('');
          return branch(first, g.items, d, condText(first).replace(/^<span class="hub-road-cond">|<\/span>$/g, ''));
        }
        var gm = road.games[first.game];
        return head((gm.gameNumber ? '#' + gm.gameNumber + ' \u00b7 ' : '') + name(gm.teamA) + ' vs ' + name(gm.teamB)) + nest(outs.map(function (og) {
          var c = og.items[0].w.conds[d];
          // The last condition, or no deeper level: the result on the same line.
          if (d >= 1 || (og.items.length === 1 && og.items[0].w.conds.length === d + 1)) {
            return og.items.slice().sort(byRankI).map(function (o) { return outcomeRow(o, d); }).join('');
          }
          return branch(c, og.items, d, wins(c));
        }).join(''));
      }).join('');
    };
    html += list(ans.rows.map(function (w, i) { return { w: w, i: i }; }), 0);
    return html + '</div></div>';
  }

  // Where margins decide it: the team ends level on wins with two or more
  // others, ranked by point difference in games between them. The tie
  // first, so a player can work out the rest (the games still to play
  // between them are the ones named above it), then shortcuts:
  //   3-way tie on wins: the top 2 go through, by point difference in games between them.
  //     Shrek & Fiona   +4
  //     Jim & Pam        0
  //     Jack & Rose     −4
  //   If the results above happen:
  //   Beat Homer & Marge by 8 or more and you're in.
  // above: whether results (picks or a row's conditions) are listed above it.
  function pointsTable(road, n, above) {
    var rg = road.games[n.rows.game];
    var T = function (you, they) { return youThey(road, you, they); };
    var other = function (g, w) { return w === g.teamA ? g.teamB : g.teamA; };
    var rw = n.rows.winner;
    var range = function (a, b) {
      if (a === b) return String(a);
      if (b >= L.WIN_SCORE) return a + ' or more';
      if (a <= 2) return b + ' or less';
      return a + ' to ' + b;
    };
    var rowFull = function (r) {
      var by = ' by <b>' + r + '</b>';
      if (!roadOwn(road, rg)) return roadName(rw) + ' beat ' + roadName(other(rg, rw)) + by;
      return (rw === road.teamId ? 'Beat ' : 'Lose to ') + roadName(roadOpp(road, rg)) + by;
    };
    var p = function (text, cls) { return '<p class="hub-road-rule' + (cls || '') + '">' + text + '</p>'; };
    var html = '<div class="hub-road-points">';
    // The tie first, then shortcuts that settle it on their own.
    var tied = (n.tied || []).slice().sort(function (a, b) { return n.diff[b] - n.diff[a]; });
    if (tied.length) {
      var spots = n.spots === 1 ? 'only the top team goes through' : 'the top ' + n.spots + ' go through';
      var sign = function (d) { return d > 0 ? '+' + d : d < 0 ? '\u2212' + -d : '0'; };
      html += p('<b>' + tied.length + '-way tie</b> on wins: ' + spots + ', by point difference in games between them. So far:', ' is-tie') +
        '<div class="hub-road-tie">' + tied.map(function (id) {
          return '<div class="hub-road-tie-row"><span>' + roadName(id) + '</span><span class="hub-road-tie-n">' + sign(n.diff[id]) + '</span></div>';
        }).join('') + '</div>';
    }
    // Bands of the first game's margin that settle it on their own.
    var bands = [];
    n.lines.forEach(function (l) {
      var k = l.cell.kind === 'any' || l.cell.kind === 'none' ? l.cell.kind : 'open';
      var b = bands[bands.length - 1];
      if (b && b.k === k) b.to = l.to; else bands.push({ k: k, from: l.from, to: l.to });
    });
    // The results above are part of the answer, so say so.
    if (above && bands.some(function (b) { return b.k !== 'open'; })) html += p('If the results above happen:');
    bands.filter(function (b) { return b.k === 'any'; }).forEach(function (b) {
      html += p(rowFull(range(b.from, b.to)) + ' and ' + T('you\u2019re in', 'they\u2019re in') + '.');
    });
    bands.filter(function (b) { return b.k === 'none'; }).forEach(function (b) {
      html += p(rowFull(range(b.from, b.to)) + ' and ' + T('you\u2019re out', 'they\u2019re out') + '.');
    });
    return html + '</div>';
  }

  // Win / Lose for each of the team's games still to play.
  function roadPicker(road, key) {
    var own = road.games.filter(function (g) { return roadOwn(road, g); });
    if (!own.length) return '';
    // A quiet cue over the Win / Lose column that the picks can be changed.
    return '<div class="hub-road-pick is-cue" aria-hidden="true"><span class="hub-road-cue">Tap a result</span></div>' + own.map(function (g) {
      var opp = roadOpp(road, g), w = roadPick(road, key, g);
      var opt = function (winner, text) {
        return '<button type="button" class="hub-road-opt" data-act="road-pick" data-game="' + esc(gameKey(g)) + '" data-w="' + esc(winner) + '" aria-pressed="' + (w === winner) + '">' + text + '</button>';
      };
      return '<div class="hub-road-pick"><span class="hub-road-vs">vs ' + roadName(opp) + '</span>' +
        '<span class="hub-road-seg" role="group" aria-label="' + esc('Result vs ' + teamName(opp)) + '">' + opt(road.teamId, 'Win') + opt(opp, 'Lose') + '</span></div>';
    }).join('');
  }

  // The road block under a pool's standings.
  function roadBlock(p) {
    if (!roadShown(p)) return '';
    var team = state.myTeam && D.teamById[state.myTeam] && D.teamById[state.myTeam].pool === p ? state.myTeam : null;
    var picked = state.roadTeam && state.roadTeam.pool === p ? state.roadTeam.id : null;
    var who = picked || team;
    if (!who) return roadList(p);
    var road = roadFor(p, who);
    var line = roadLine(road, false);
    var html = '<div class="hub-road" data-road="' + esc(p + '|' + who) + '">';
    if (picked && picked !== team) {
      html += '<button type="button" class="hub-link hub-road-back" data-act="road-team" data-id="">\u2039 Who needs what</button>';
    }
    var key = p + '|' + who;
    var isOpen = !!state.roadOpen[key];
    html += '<p class="hub-road-line' + (roadYou(road) ? '' : ' is-other') + '" data-road-line="' + esc('pool|' + key) + '">' + line.text +
      (line.complete ? '' : ' <button type="button" class="hub-link hub-road-toggle" data-act="road-toggle" aria-expanded="' + isOpen + '">Every way in</button>') + '</p>';
    if (!line.complete && isOpen) html += '<div class="hub-road-tree">' + roadPicker(road, key) + roadAnswerHtml(road, key, p) + '</div>';
    return html + '</div>';
  }

  // No team picked (or yours is in another pool): one short row per team.
  function roadList(p) {
    var isOpen = !!state.roadOpen[p + '|list'];
    var html = '<div class="hub-road" data-road="' + esc(p + '|list') + '"><p class="hub-road-line is-list"><button type="button" class="hub-link hub-road-toggle" data-act="road-toggle" aria-expanded="' + isOpen + '">Who needs what</button></p>';
    if (isOpen) {
      html += '<div class="hub-road-tree">' + D.standings[p].rows.map(function (r) {
        var road = roadFor(p, r.teamId);
        var cells = '<span class="hub-road-label">' + roadName(r.teamId) + '</span><span class="hub-road-res is-' + (road.status === 'out' ? 'out' : road.status === 'clinched' ? 'in is-settled' : 'in') + '">' + roadShort(road) + '</span>';
        // Clinched or out: the row says it all, so there is nothing to open.
        if (road.status !== 'open') return '<div class="hub-road-row is-team">' + cells + '</div>';
        return '<button type="button" class="hub-road-row is-tap is-team" data-act="road-team" data-id="' + esc(r.teamId) + '" data-pool="' + esc(p) + '">' + cells + '</button>';
      }).join('') + '</div>';
    }
    return html + '</div>';
  }

  // Home: the same answer inside Your next game, for a pool game.
  function roadHomeLine(gv) {
    if (!gv || gv.row.stage !== 'pool' || !state.myTeam || !roadShown(gv.row.pool)) return '';
    return roadHomeP(gv.row.pool, '');
  }
  function roadHomeP(p, extra) {
    var road = roadFor(p, state.myTeam);
    var line = roadLine(road, true);
    // Its own key: the pool page words the same answer differently.
    return '<p class="hub-road-line is-home' + extra + '" data-road-line="' + esc('home|' + p + '|' + state.myTeam) + '">' + line.text +
      (line.complete ? '' : ' ' + viewLink(p, 'Every way in', 'Every way in: open Pool ' + p, '.hub-road').replace('data-act="tab"', 'data-act="tab" data-road-open="' + esc(p + '|' + state.myTeam) + '"')) + '</p>';
  }
  // Home, when your pool games are done but the pool isn't: where that leaves you.
  function roadDoneLine(teamId) {
    var t = D.teamById[teamId];
    if (!t || teamId !== state.myTeam || !roadShown(t.pool)) return '';
    return roadHomeP(t.pool, ' is-done');
  }

  // Every way in, tapped on Home or My team: the pool page opens with your
  // road scrolled to near the top, and the road flashes orange once so the
  // eye lands on it.
  function arriveRoad(key) {
    var el = null;
    Array.prototype.forEach.call(root.querySelectorAll('[data-road]'), function (r) { if (r.getAttribute('data-road') === key) el = r; });
    if (!el) return false;
    el.scrollIntoView({ block: 'start', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
    el.classList.remove('is-arrived');
    void el.offsetWidth; // restart the flash if it is already running
    el.classList.add('is-arrived');
    el.addEventListener('animationend', function done(e) {
      if (e.target !== el) return;
      el.classList.remove('is-arrived');
      el.removeEventListener('animationend', done);
    });
    return true;
  }

  // When a score changes your answer, the line glows once.
  function flashRoad() {
    var seen = {};
    Array.prototype.forEach.call(root.querySelectorAll('[data-road-line]'), function (el) {
      var k = el.getAttribute('data-road-line');
      var text = el.textContent.replace(/Every way in$/, '').trim();
      seen[k] = text;
      // Glow only when the answer itself changed since this line was last drawn.
      if (state.roadSeen && state.roadSeen[k] !== undefined && state.roadSeen[k] !== text && !reduceMotion.matches) el.classList.add('is-fresh');
    });
    state.roadSeen = Object.assign(state.roadSeen || {}, seen);
  }

  function banner() {
    var t = state.tournament;
    var label = { setup: 'Setting up', pool_play: isSwiss() ? 'Swiss rounds' : 'Pool play', playoffs: 'Playoffs', complete: 'Final results' }[t.status] || t.status;
    if (draftStarted() && t.status === 'playoffs') label = D.fours.complete ? '4s' : '4s draft';
    if (t.locked) label = 'Final results';
    return '<div class="hub-banner">' + esc(t.name) + ' · ' + label + '</div>';
  }

  function champions() {
    var out = '';
    var list = isCaptains()
      ? [['fours', '4s champions', 'is-w', 'C-F'], ['winners', 'Doubles champions', 'is-w', 'W-F']]
      : [['winners', 'Winners bracket champion', 'is-w', 'W-F'], ['losers', 'Losers bracket champion', 'is-l', 'L-F']];
    list.forEach(function (k) {
      (D.bracketGames[k[0]] || []).forEach(function (g) {
        if (g.id === k[3] && g.winner) {
          var roster = k[0] === 'fours' ? fourRoster(g.winner) : '';
          // Who they beat in the final, with the score: "def. Jim & Pam 21–16".
          var aWon = g.winner === g.teamA;
          var opp = aWon ? g.teamB : g.teamA;
          var won = aWon ? g.scoreA : g.scoreB;
          var lost = aWon ? g.scoreB : g.scoreA;
          var def = opp ? 'def. ' + teamName(opp) + (won !== null && lost !== null ? ' ' + won + '\u2013' + lost : '') : '';
          out += '<div class="hub-champ ' + k[2] + '"><span class="hub-champ-label"><span class="fa fa-trophy" aria-hidden="true"></span>' +
            k[1] + '</span><span class="hub-champ-name"><span' + (isMe(g.winner) ? ' class="is-me"' : '') + '>' + esc(teamName(g.winner)) + '</span>' +
            (roster ? ' <span class="hub-champ-roster">' + esc(roster) + '</span>' : '') + '</span>' +
            (def ? '<span class="hub-champ-def">' + esc(def) + '</span>' : '') + '</div>';
        }
      });
    });
    return out;
  }

  // Nothing left to play: the host closed the tournament out, or every final
  // has a winner. In Draw & Captains the 4s final is the last game.
  function tournamentOver() {
    var t = state.tournament;
    if (t.locked || t.status === 'complete') return true;
    var finals = isCaptains() ? [['fours', 'C-F']] : [['winners', 'W-F'], ['losers', 'L-F']];
    return finals.every(function (f) {
      return (D.bracketGames[f[0]] || []).some(function (g) { return g.id === f[1] && g.winner; });
    });
  }

  // Home's prompt when you haven't said who you are. The site keeps showing a
  // finished tournament for days, so the "over" wording doesn't say "today".
  function pickHint(action) {
    var over = tournamentOver();
    return '<p class="hub-muted hub-pick-hint">' + (over ? 'Did you play?' : 'Playing today?') +
      ' <button type="button" class="hub-link" data-act="picker-open">' + action + '</button> to see ' +
      (over ? 'how you finished.' : 'your next game.') + '</p>';
  }

  // The next unplayed game for a team: pool first, then bracket.
  function nextGameFor(teamId) {
    var i;
    var t = D.teamById[teamId];
    if (!t) return null;
    var ms = isSwiss() ? D.swiss.games : (D.poolMatches[t.pool] || []);
    for (i = 0; i < ms.length; i++) {
      if (!hasScore(ms[i]) && (ms[i].team_a === teamId || ms[i].team_b === teamId)) return gameView(ms[i]);
    }
    var found = null;
    ['winners', 'losers', 'fours'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if (!found && g.status === 'ready' && (g.teamA === teamId || g.teamB === teamId)) {
          found = gameView(D.bracketRow[g.id]);
        }
      });
    });
    return found;
  }

  // A bracket game's court: the one the host set, or its default
  // (L.playoffSchedule).
  function playoffCourt(id) {
    var p = D.playoffs && D.playoffs.byGame[id];
    return p ? p.court : null;
  }
  function playoffQueue(id) {
    var c = playoffCourt(id);
    var pc = D.playoffs ? D.playoffs.courts.filter(function (x) { return x.court === c; })[0] : null;
    return pc ? pc.queue : [];
  }
  // Spelled out for Home and the next-game card: "Quarterfinal 1", "Final",
  // or "Losers semifinal 2" where a court mixes both brackets. The bracket
  // cards keep the short codes (QF1).
  function bracketCode(id, withKind) {
    var p = id.split('-');
    var name = { R1: 'Round 1 game ' + p[2], QF: 'Quarterfinal ' + p[2], SF: 'Semifinal ' + p[2], F: 'Final' }[p[1]] || id;
    if (p[0] === 'C') return '4s ' + name.charAt(0).toLowerCase() + name.slice(1);
    if (!withKind) return name;
    return (isCaptains() ? 'Doubles ' : p[0] === 'W' ? 'Winners ' : 'Losers ') + name.charAt(0).toLowerCase() + name.slice(1);
  }

  // Pool games: "Game 1 · Pool A · Court 3". Playoffs: the round and court.
  function nextGameLabel(gv) {
    if (gv.row.stage === 'swiss') return 'Round ' + gv.row.swiss_round + ' · Game ' + gv.row.game_number + (gv.row.court ? ' · Court ' + gv.row.court : '');
    if (gv.row.stage !== 'pool') {
      var court = playoffCourt(gv.bracketId);
      return roundName(gv.bracketId) + (court ? ' · Court ' + court : '');
    }
    return 'Game ' + gv.row.game_number + ' · Pool ' + gv.row.pool + (gv.row.court ? ' · Court ' + gv.row.court : '');
  }

  // Where your next game is in line, for the "Your next game" panel:
  // { text, label }. text is the line that answers "am I on?"; label is the
  // game line under it. Courts play in schedule order, so the first unscored
  // game on a court is on now (the same rule as the Now / Next lines).
  function queueLine(gv) {
    var m = gv.row;
    var at = function (list) { for (var j = 0; j < list.length; j++) if (list[j].id === m.id) return j; return -1; };
    var ordinal = function (open) {
      var i = at(open);
      if (i === 0) return 'On court now';
      if (i === 1) return 'Next up, after ' + teamName(open[0].team_a) + ' vs ' + teamName(open[0].team_b);
      return i + ' games before yours';
    };
    if (m.stage === 'pool') {
      return { text: ordinal((D.poolMatches[m.pool] || []).filter(function (x) { return !hasScore(x); })), label: nextGameLabel(gv) };
    }
    if (m.stage === 'swiss') {
      var sw = D.swiss;
      var cur = sw.rounds[sw.rounds.length - 1];
      if (!cur || at(cur.games) < 0) return { text: '', label: nextGameLabel(gv) };
      var sameCourt = cur.games.filter(function (x) { return x.court === m.court && !hasScore(x); });
      if (at(sameCourt) === 0) return { text: 'On court now', label: nextGameLabel(gv) };
      // Games after the first on each court start on whichever court frees up.
      var now = {};
      for (var c = 1; c <= L.SWISS.courts; c++) {
        var first = cur.games.filter(function (x) { return x.court === c && !hasScore(x); })[0];
        if (first) now[first.id] = true;
      }
      var waiting = cur.games.filter(function (x) { return !hasScore(x) && !now[x.id]; });
      var k = at(waiting);
      var label = 'Round ' + m.swiss_round + ' · Game ' + m.game_number;
      var nth = k + 1;
      var suffix = (nth % 100 >= 11 && nth % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[nth % 10] || 'th');
      return { text: k <= 0 ? 'Next up, on the first free court' : nth + suffix + ' in line for a free court', label: label };
    }
    // Bracket games: each court plays its ready games in order.
    var queue = playoffQueue(gv.bracketId);
    var i = queue.indexOf(gv.bracketId);
    var text = '';
    if (i === 0) text = 'On court now';
    else if (i === 1) text = 'Next up, after ' + bracketCode(queue[0], queue[0].charAt(0) !== gv.bracketId.charAt(0));
    else if (i > 1) text = i + ' games before yours';
    return { text: text, label: nextGameLabel(gv) };
  }

  // When your team has no game to play right now: why, and what comes next.
  function noNextGameText(teamId) {
    var t = state.tournament;
    if (!t.pools_finalized) {
      if (isCaptains()) {
        return (poolFinish(teamId) || 'Your pool games are done.') + ' The bracket is set once ' +
          (POOLS.every(function (p) { return D.standings[p].complete; }) ? 'the host finalizes the pools.' : 'both pools finish.');
      }
      if (!isSwiss()) {
        var allDone = POOLS.every(function (p) { return D.standings[p].complete; });
        return (poolFinish(teamId) || 'Your pool games are done.') + ' The brackets are set once ' +
          (allDone ? 'the host finalizes the pools.' : 'every pool finishes.');
      }
      var row = null;
      D.swiss.standings.rows.forEach(function (r) { if (r.teamId === teamId) row = r; });
      var then = 'The brackets are set once ' + (D.swiss.finished ? 'the host finalizes the Swiss rounds.' : 'the Swiss rounds finish.');
      if (row && row.status === 'winners') return 'You reached 3 wins: you play in the winners bracket. ' + then;
      if (row && row.status === 'losers') return 'You reached 3 losses: you play in the losers bracket. ' + then;
      return 'Your next game is set when the host draws the next round.';
    }
    if (!D.seeds || !D.seeds.ready) return 'The brackets are set once the host settles a tie.';
    var waiting = false;
    ['winners', 'losers', 'fours'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if (g.status === 'waiting' && (g.teamA === teamId || g.teamB === teamId)) waiting = true;
      });
    });
    if (waiting) return 'Your next bracket game is set once the game before it finishes.';
    return bracketOutcome(teamId) || 'Your team has no more games.';
  }

  // Where a team finished once its whole pool is done: "You finished 1st in
  // Pool A: winners bracket." Top 3 go to the winners bracket (Draw &
  // Captains: everyone plays one bracket, seeded by pool and place). A place
  // still in a tie only the host can settle isn't given yet.
  var PLACES = ['1st', '2nd', '3rd', '4th', '5th', '6th'];
  function poolFinish(teamId) {
    var t = D.teamById[teamId];
    var st = t && D.standings[t.pool];
    if (!st || !st.complete) return '';
    var row = st.rows.filter(function (r) { return r.teamId === teamId; })[0];
    if (!row) return '';
    if (row.tiebreak === 'unresolved') return 'Your pool is done. The host settles a tie for your place.';
    var where = isCaptains() ? 'seed ' + t.pool + row.rank + ' in the doubles bracket' : (row.rank <= 3 ? 'winners bracket' : 'losers bracket');
    return 'You finished ' + (PLACES[row.rank - 1] || '#' + row.rank) + ' in Pool ' + t.pool + ': ' + where + '.';
  }

  // How a team's bracket run ended, once it has no games left: "Out in the
  // losers quarterfinal: lost 16-21 to X." or "Winners bracket champions."
  function bracketOutcome(teamId) {
    var last = null;
    ['winners', 'losers', 'fours'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if (g.winner && (g.teamA === teamId || g.teamB === teamId)) last = { g: g, kind: kind };
      });
    });
    if (!last) return '';
    var g = last.g;
    var bracket = last.kind === 'fours' ? '4s' : isCaptains() ? 'Doubles' : last.kind === 'winners' ? 'Winners bracket' : 'Losers bracket';
    if (g.winner === teamId) return bracket + ' champions.';
    var opp = g.teamA === teamId ? g.teamB : g.teamA;
    var mine = g.teamA === teamId ? g.scoreA : g.scoreB;
    var theirs = g.teamA === teamId ? g.scoreB : g.scoreA;
    var score = mine !== null && theirs !== null ? ' ' + mine + '\u2013' + theirs : '';
    var r = g.id.split('-')[1];
    if (r === 'F') return bracket + ' runners-up: lost the final' + score + ' to ' + teamName(opp) + '.';
    var round = { R1: 'first round', QF: 'quarterfinal', SF: 'semifinal' }[r] || 'bracket';
    var which = last.kind === 'fours' ? '4s' : bracket.toLowerCase().replace(' bracket', '');
    return 'Out in the ' + which + ' ' + round + ': lost' + score + ' to ' + teamName(opp) + '.';
  }

  // On Home the event code box comes after your next game: the code is only
  // needed to enter a score, and the score pop-up asks for it too.
  function nextGameCard() {
    return nextGameCore();
  }

  function nextGameCore() {
    if (isCaptains()) {
      if (!state.myPlayer) {
        return state.view === 'home' && state.players.length
          ? pickHint('Pick your name')
          : '';
      }
      if (!state.myTeam) {
        return '<div class="hub-panel hub-next"><h3>Your next game</h3><p>Partners haven\u2019t been drawn yet. Your games show here once they are.</p></div>';
      }
      if (draftStarted()) return fourNextGame();
    }
    if (!state.myTeam) {
      // No teams yet: nothing to choose, so no prompt.
      return state.view === 'home' && state.teams.length
        ? pickHint('Choose your team')
        : '';
    }
    return nextGamePanel(state.myTeam);
  }

  // Draw & Captains once the draft has started: your 4s team's next game, or
  // where the draft stands for you.
  function fourNextGame() {
    var f = D.fours;
    if (!f.complete) {
      var t = state.myFour && D.teamById[state.myFour];
      return '<div class="hub-panel hub-next"><h3>Your next game</h3><p>' + (t
        ? 'You\u2019re on <span class="is-me">' + esc(t.name) + '</span>. The 4s bracket starts once the draft is done.'
        : 'The 4s draft is on. You haven\u2019t been picked yet.') + '</p></div>';
    }
    if (!state.myFour) return '';
    return nextGamePanel(state.myFour);
  }

  function nextGamePanel(teamId) {
    var gv = nextGameFor(teamId);
    if (!gv) {
      // Out of games: once the bracket run is over, say how it ended.
      var done = state.tournament.pools_finalized && D.seeds && D.seeds.ready && bracketOutcome(teamId);
      var roadDone = done ? '' : roadDoneLine(teamId);
      return '<div class="hub-panel hub-next"><h3>' + (done ? 'Your result' : 'Your next game') + '</h3>' +
        (roadDone ? '<p>Your pool games are done.</p>' + roadDone : '<p>' + esc(noNextGameText(teamId)) + '</p>') + '</div>';
    }
    var html = '<div class="hub-panel hub-next"><h3>Your next game</h3>';
    var opp = isMe(gv.teamA) ? gv.teamB : gv.teamA;
    var why = gv.teamA && gv.teamB ? entryBlock(gv) : 'Waiting on earlier games.';
    var q = queueLine(gv);
    var label = esc(q.label);
    if (gv.row.stage === 'pool') {
      label = label.replace('Pool ' + esc(gv.row.pool), viewLink(gv.row.pool, 'Pool ' + esc(gv.row.pool), 'Open Pool ' + gv.row.pool));
    } else if (gv.row.stage !== 'swiss') {
      var round = esc(roundName(gv.bracketId));
      label = label.replace(round, gv.kind === 'fours' ? viewLink('fours', round, 'Open the 4s') : viewLink('brackets', round, 'Open brackets'));
    }
    html += '<div class="hub-next-row"><div><div class="hub-next-opp">vs ' + esc(teamName(opp)) + '</div>' +
      (q.text ? '<div class="hub-next-when">' + esc(q.text) + '</div>' : '') +
      '<div class="hub-muted hub-next-label">' + label + '</div></div>' +
      (why ? '' : '<button type="button" class="hub-btn hub-btn-score" data-act="open" data-id="' + esc(gv.id) + '" aria-label="Enter score: vs ' + esc(teamName(opp)) + '">Score</button>') +
      '</div>' + roadHomeLine(gv) + '</div>';
    return html;
  }

  // ------------------------------------------------------------ your team
  //
  // The team is chosen in a pop-up: on the first QR scan, or from Home
  // or My team. It is only changed from My team.

  // A first-time QR visitor (no team yet, not skipped for this tournament).
  function maybeAskTeam() {
    var captains = isCaptainsT();
    if (!state.askTeam || !state.tournament || !(captains ? state.players.length : state.teams.length)) return;
    state.askTeam = false;
    if ((captains ? state.myPlayer : state.myTeam) || lsGet(KEYS.skip) === state.tournament.id || state.entry) return;
    openPicker(true);
  }

  function openPicker(firstVisit) {
    state.picker = { firstVisit: !!firstVisit };
    renderModal();
  }

  function closePicker() {
    // Closing the first-visit pop-up without choosing means "just watching":
    // don't ask again on later scans. My team can still set a team.
    if (state.picker && state.picker.firstVisit && state.tournament) lsSet(KEYS.skip, state.tournament.id);
    state.picker = null;
    var wasDeferred = state.deferred;
    state.deferred = false;
    renderModal();
    if (wasDeferred) render();
  }

  function chooseTeam(id) {
    state.myTeam = id;
    lsSet(KEYS.team, id);
    state.picker = null;
    state.deferred = false;
    renderModal();
    render();
  }

  function choosePlayer(id) {
    state.myPlayer = id;
    lsSet(KEYS.player, id);
    syncMe();
    state.picker = null;
    state.deferred = false;
    renderModal();
    render();
  }

  function pickerHtml() {
    var p = state.picker;
    // On a first visit the picker can open before the tournament is derived
    // (D), so ask the tournament row, not D, which format this is.
    if (isCaptainsT()) return playerPickerHtml(p);
    var html = '<div class="hub-modal-card hub-picker">' +
      '<button type="button" class="hub-modal-close" data-act="picker-close" aria-label="Close"><span class="fa fa-times" aria-hidden="true"></span></button>' +
      '<h3 id="hub-modal-title">Which team are you?</h3>' +
      '<p class="hub-muted hub-modal-sub">' + (p.firstVisit
        ? 'Welcome! Pick your team to see your next game and spot your games at a glance. ' +
          '<button type="button" class="hub-link hub-picker-skip" data-act="picker-close">Just watching? Skip this</button>'
        : 'Tap your team below.') + '</p>';
    if (state.tournament && state.tournament.format === 'swiss') {
      html += '<div class="hub-picker-teams">';
      state.teams.slice().sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (t) {
        html += '<button type="button" class="hub-picker-team' + (isMe(t.id) ? ' is-current" aria-current="true' : '') +
          '" data-act="pick-team" data-id="' + esc(t.id) + '">' + esc(t.name) + '</button>';
      });
      return html + '</div></div>';
    }
    POOLS.forEach(function (pool) {
      var ts = state.teams.filter(function (t) { return t.pool === pool; })
        .sort(function (a, b) { return a.name.localeCompare(b.name); });
      if (!ts.length) return;
      html += '<div class="hub-picker-pool"><h4>Pool ' + pool + '</h4><div class="hub-picker-teams">';
      ts.forEach(function (t) {
        html += '<button type="button" class="hub-picker-team' + (isMe(t.id) ? ' is-current" aria-current="true' : '') +
          '" data-act="pick-team" data-id="' + esc(t.id) + '">' + esc(t.name) + '</button>';
      });
      html += '</div></div>';
    });
    return html + '</div>';
  }

  // Draw & Captains: you pick your own name, since teams are drawn on the day.
  function playerPickerHtml(p) {
    var html = '<div class="hub-modal-card hub-picker">' +
      '<button type="button" class="hub-modal-close" data-act="picker-close" aria-label="Close"><span class="fa fa-times" aria-hidden="true"></span></button>' +
      '<h3 id="hub-modal-title">Who are you?</h3>' +
      '<p class="hub-muted hub-modal-sub">' + (p.firstVisit
        ? 'Welcome! Pick your name: the hub follows your doubles team, then your 4s team after the draft. ' +
          '<button type="button" class="hub-link hub-picker-skip" data-act="picker-close">Just watching? Skip this</button>'
        : 'Pick your name. The hub follows your doubles team, then your 4s team after the draft.') + '</p>' +
      '<div class="hub-picker-teams hub-picker-players">';
    state.players.forEach(function (pl) {
      html += '<button type="button" class="hub-picker-team' + (pl.id === state.myPlayer ? ' is-current" aria-current="true' : '') +
        '" data-act="pick-player" data-id="' + esc(pl.id) + '">' + esc(pl.name) + '</button>';
    });
    return html + '</div></div>';
  }

  // "Jim & Pam vs Jack & Rose" for a Now / Next line. Only your own team's
  // name is orange, never the opponent's.
  function courtTeams(m) {
    var name = function (id) {
      return '<span class="hub-court-name' + (state.myTeam && isMe(id) ? ' is-me' : '') + '">' + esc(teamName(id)) + '</span>';
    };
    return name(m.team_a) + ' <span class="hub-muted">vs</span> ' + name(m.team_b);
  }

  // Home during pool play: every pool in one table, a column per pool and a
  // row per place, so anyone can compare the pools at a glance. Each pool's
  // name opens its page.
  // Once the brackets are set, Home leads with the bracket games instead.
  function renderHome() {
    if (isSwiss()) return renderSwissHome();
    if (draftStarted()) return renderFoursHome();
    if (state.tournament.pools_finalized && D.seeds && D.seeds.ready) return renderPlayoffsHome();
    var html = champions() + nextGameCard();
    // Before the host adds teams: one line instead of four empty pools.
    if (isCaptains() && !D.byPool.A.length) {
      return html + '<p class="hub-muted hub-setup-line">' + (state.players.length
        ? state.players.length + ' players are in. Partners are drawn at random once all 16 are, then the pools show here.'
        : 'The host is still adding players. Partners and pools will show here once they\'re drawn.') + '</p>';
    }
    if (!state.teams.length) {
      return html + '<p class="hub-muted hub-setup-line">The host is still setting up the pools. Teams and games will show here once they\'re in.</p>';
    }
    return html + allPools();
  }

  // "Homer" over "& Marge"; a name without "&" stays as it is.
  // pre: html to put before the name (a standings mark).
  function stackedName(id, pre) {
    var name = teamName(id), at = name.indexOf(' & ');
    pre = pre || '';
    if (at < 0) return pre + esc(name);
    return '<span class="hub-ap-line">' + pre + esc(name.slice(0, at)) + '</span>' +
      '<span class="hub-ap-line"><span class="hub-ap-amp">&amp;</span>&nbsp;' + esc(name.slice(at + 3)) + '</span>';
  }

  // A long name ("Maximiliano") gets smaller type, down to 12px, so it fits
  // its column in All pools instead of breaking mid-word.
  function fitNames() {
    var table = root && root.querySelector('.hub-ap');
    if (!table) return;
    var lines = Array.prototype.slice.call(table.querySelectorAll('.hub-ap-line'));
    lines.forEach(function (el) { el.style.fontSize = ''; });
    table.classList.add('is-fitting'); // no breaks inside a word while measuring
    var sizes = lines.map(function (el) {
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return 0;
      return Math.max(12, Math.floor(parseFloat(getComputedStyle(el).fontSize) * el.clientWidth / el.scrollWidth * 10) / 10);
    });
    table.classList.remove('is-fitting');
    lines.forEach(function (el, i) { if (sizes[i]) el.style.fontSize = sizes[i] + 'px'; });
  }

  // The dashed rule under 3rd place (top 3 go to the winners bracket), as
  // its own row so each run of columns gets one unbroken line. on: one flag
  // per column, the place column first.
  function apCutRow(on) {
    var html = '<tr class="hub-ap-cutrow" aria-hidden="true">';
    for (var k = 0; k < on.length;) {
      var n = 1;
      while (k + n < on.length && on[k + n] === on[k]) n++;
      html += '<td colspan="' + n + '"' + (on[k] ? ' class="hub-cut-line"' : '') + '></td>';
      k += n;
    }
    html += '</tr>';
    if (!on[0]) return html;
    var playing = POOLS.some(function (p) { return poolStarted(p) && !D.standings[p].complete; });
    return html + '<tr class="hub-ap-cutlabel"><td colspan="' + on.length + '">' + cutLabel(playing) + '</td></tr>';
  }

  // The label under the dashed cut line. While games are still to play it's a
  // projection, so it says so: "If pools ended now", then short labels.
  function cutLabel(projected) {
    if (projected) return '<span class="hub-cut-in"><span class="hub-cut-if">If pools ended now</span>' +
      '<span>\u2191 Winners \u00b7 Losers \u2193</span></span>';
    return '<span class="hub-cut-in"><span>\u2191 Winners bracket</span><span>Losers bracket \u2193</span></span>';
  }

  function allPools() {
    var depth = 0, started = {}, anyStarted = false;
    POOLS.forEach(function (p) {
      depth = Math.max(depth, D.standings[p].rows.length);
      started[p] = poolStarted(p);
      anyStarted = anyStarted || started[p];
    });
    var html = '<h4 class="hub-other-label hub-ap-label">All pools</h4>' +
      '<table class="hub-ap"><thead><tr><th scope="col"><span class="hub-sr">Place</span></th>';
    POOLS.forEach(function (p) {
      var ms = D.poolMatches[p] || [];
      var court = (ms[0] && ms[0].court) || POOLS.indexOf(p) + 1;
      var played = ms.filter(hasScore).length;
      var progress = !ms.length ? '' : !played ? 'No games yet' : played < ms.length ? played + '/' + ms.length + ' played' :
        state.tournament.pools_finalized ? 'Final' : 'All played';
      html += '<th scope="col"><button type="button" class="hub-ap-pool" data-act="tab" data-view="' + p + '"' +
        ' aria-label="Open Pool ' + p + '"><span class="hub-ap-name">Pool ' + p + '</span></button>' +
        '<span class="hub-ap-sub">Court ' + court + '</span>' +
        (progress ? '<span class="hub-ap-sub hub-ap-progress">' + progress + '</span>' : '') + '</th>';
    });
    html += '</tr></thead><tbody>';
    // A pool with no games yet lists its teams A-Z: it has no places yet.
    var byName = {};
    POOLS.forEach(function (p) {
      byName[p] = D.standings[p].rows.slice().sort(function (a, b) { return teamName(a.teamId).localeCompare(teamName(b.teamId)); });
    });
    for (var i = 0; i < depth; i++) {
      // A pool with no scores yet has no places: no record, no cut line.
      var cut = i === 2 && hasCut() ? ' class="hub-pre-cut"' : '';
      html += '<tr><th scope="row"' + (anyStarted ? cut : '') + '>' + (anyStarted ? i + 1 : '\u2013') + '</th>';
      POOLS.forEach(function (p) {
        var r = (started[p] ? D.standings[p].rows : byName[p])[i];
        var c = started[p] ? cut : '';
        if (!r) { html += '<td' + c + '></td>'; return; }
        var me = state.myTeam && isMe(r.teamId);
        html += '<td' + c + '><span class="hub-ap-team' + (me ? ' is-me' : '') + '">' + (POOLS.length > 2 ? stackedName(r.teamId, markHtml(p, r.teamId)) : markHtml(p, r.teamId) + esc(teamName(r.teamId))) +
          markSr(p, r.teamId) + '</span>' +
          (started[p] ? '<span class="hub-ap-rec">' + record(r) + '</span>' : '') + '</td>';
      });
      html += '</tr>';
      if (i === 2 && hasCut()) html += apCutRow([anyStarted].concat(POOLS.map(function (p) { return started[p]; })));
    }
    return html + '</tbody></table>' + marksKey(POOLS) + (anyStarted ? howTies() : '');
  }

  // One bracket game that can be played now, as a pool-style scoreline.
  // when: 'Now' or 'Next' on Home's per-court list.
  function bracketLine(g, when, withKind) {
    var row = D.bracketRow[g.id];
    var gv = row && gameView(row);
    if (!gv) return '';
    var can = !entryBlock(gv);
    var mine = !!state.myTeam && (isMe(g.teamA) || isMe(g.teamB));
    var side = function (id) {
      return '<span class="hub-sl-team' + (state.myTeam && isMe(id) ? ' is-me' : '') + '">' + esc(teamName(id)) + '</span>';
    };
    var mid = can ? '<span class="hub-sl-score' + (mine ? ' is-mine' : '') + '">Score</span>' : '<span class="hub-sl-vs">vs</span>';
    var label = 'Enter score: ' + gameTitle(g.id) + ', ' + teamName(g.teamA) + ' vs ' + teamName(g.teamB);
    var attrs = can ? ' data-act="open" data-id="' + esc(row.id) + '" role="button" tabindex="0" aria-label="' + esc(label) + '"' : '';
    return '<div class="hub-sl' + (can ? ' is-open' : '') + '" data-mid="' + esc(row.id) + '"' + attrs + '>' +
      '<div class="hub-sl-no">' + (when ? '<span class="hub-sl-when' + (when === 'Now' ? ' is-now' : '') + '">' + when + '</span> · ' : '') +
        esc(bracketCode(g.id, withKind)) + '</div>' +
      '<div class="hub-sl-line">' + side(g.teamA) + '<span class="hub-sl-mid">' + mid + '</span>' + side(g.teamB) + '</div></div>';
  }

  function renderPlayoffsHome() {
    var html = bracketHomeTop();
    html += draftNextLine();
    return html + poolResultLines(isCaptains() ? 'Doubles pool results' : 'Pool results');
  }

  // Draw & Captains, after the doubles final and before the draft: who
  // the captains are and that the 4s draft comes next.
  function draftNextLine() {
    if (!isCaptains() || draftStarted() || !D.fours || !D.fours.finalists) return '';
    var fin = (D.bracketGames.winners || []).filter(function (g) { return g.id === 'W-F' && g.winner; })[0];
    if (!fin) return '';
    var names = D.fours.finalists.map(function (p) { return p.id === state.myPlayer ? '<span class="hub-me-text">' + esc(p.name) + '</span>' : esc(p.name); });
    return '<p class="hub-setup-line">Next: the 4s draft. The captains are ' +
      names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] + '.</p>';
  }

  // Each pool on one line: its top three, linking to the full table.
  function poolResultLines(head) {
    var html = '<h4 class="hub-other-label">' + head + '</h4><div class="hub-pool-lines">';
    POOLS.forEach(function (p) {
      var st = D.standings[p];
      html += topThreeLine(p, 'Pool ' + p + (st.complete ? ' · final' : ''), st.rows.slice(0, 3));
    });
    return html + '</div>';
  }

  // Draw & Captains, part 2: the draft while it runs, then the 4s games;
  // the doubles results stay one tap away.
  function renderFoursHome() {
    var f = D.fours;
    var html;
    if (!f.complete) {
      html = champions() + nextGameCard() + draftClock() +
        '<div class="hub-panel hub-to-brackets"><button type="button" class="hub-btn" data-act="tab" data-view="fours">See the draft</button></div>';
    } else {
      html = bracketHomeTop();
    }
    var fin = (D.bracketGames.winners || []).filter(function (g) { return g.id === 'W-F'; })[0];
    html += '<h4 class="hub-other-label">Doubles</h4><div class="hub-pool-lines">';
    if (fin && fin.winner) {
      var loser = fin.winner === fin.teamA ? fin.teamB : fin.teamA;
      html += '<button type="button" class="hub-pool-line" data-act="tab" data-view="brackets">' +
        '<span class="hub-pool-line-head"><span>Final</span><span class="hub-pool-line-go">Bracket</span></span>' +
        '<span class="hub-pool-line-top"><span class="hub-pool-line-team is-first' + (isMe(fin.winner) ? ' is-me' : '') + '">' + esc(teamName(fin.winner)) + '</span>' +
        ' <span class="hub-muted">beat</span> <span class="hub-pool-line-team' + (isMe(loser) ? ' is-me' : '') + '">' + esc(teamName(loser)) + '</span> ' +
        '<span class="hub-muted">' + Math.max(fin.scoreA, fin.scoreB) + '\u2013' + Math.min(fin.scoreA, fin.scoreB) + '</span></span></button>';
    }
    POOLS.forEach(function (p) {
      var st = D.standings[p];
      html += topThreeLine(p, 'Pool ' + p + ' · final', st.rows.slice(0, 3));
    });
    return html + '</div>';
  }

  // One results line: a heading, the top three, and a link to the table.
  function topThreeLine(view, head, rows) {
    var top = rows.map(function (r) {
      var me = state.myTeam && isMe(r.teamId);
      return '<span class="hub-pool-line-team' + (r.rank === 1 ? ' is-first' : '') + (me ? ' is-me' : '') + '">' + r.rank + ' ' + esc(teamName(r.teamId)) + '</span>';
    }).join(' <span class="hub-muted">·</span> ');
    return '<button type="button" class="hub-pool-line" data-act="tab" data-view="' + view + '">' +
      '<span class="hub-pool-line-head"><span>' + head + '</span><span class="hub-pool-line-go">Table</span></span>' +
      '<span class="hub-pool-line-top">' + top + '</span></button>';
  }

  // Home once the brackets are set (pools or Swiss): champions, your next
  // game, the bracket games ready to play, and a link to the brackets.
  function bracketHomeTop() {
    var html = champions() + nextGameCard();
    var byId = {};
    ['winners', 'losers', 'fours'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) { byId[g.id] = g; });
    });
    var courts = (D.playoffs ? D.playoffs.courts : []).filter(function (c) { return c.queue.length; });
    var count = courts.reduce(function (n, c) { return n + c.queue.length; }, 0);
    if (count) {
      html += '<h3 class="hub-h3-count">Bracket games to play <span>' + count + ' ready</span></h3>';
      // One group per court, games in the order they play: the first is on
      // now, the second is next.
      courts.forEach(function (c) {
        var kinds = c.queue.map(function (id) { return id.charAt(0); });
        var mixed = kinds.some(function (k) { return k !== kinds[0]; });
        var kindName = kinds[0] === 'C' ? ' · 4s' : isCaptains() ? ' · Doubles bracket' : kinds[0] === 'W' ? ' · Winners bracket' : ' · Losers bracket';
        html += '<div class="hub-sub-label">Court ' + c.court + (mixed ? '' : kindName) + '</div>';
        c.queue.forEach(function (id, i) { html += bracketLine(byId[id], i === 0 ? 'Now' : i === 1 ? 'Next' : '', mixed); });
      });
    }
    if (draftStarted()) return html + '<div class="hub-panel hub-to-brackets"><button type="button" class="hub-btn" data-act="tab" data-view="fours">4s teams and bracket</button></div>';
    return html + '<div class="hub-panel hub-to-brackets"><button type="button" class="hub-btn" data-act="tab" data-view="brackets">' +
      (isCaptains() ? 'Full bracket' : 'Full brackets') + '</button></div>';
  }

  // One game as a compact card: number, both teams with scores, one action.
  function gameRow(m, label) {
    var gv = gameView(m);
    if (!gv) return '';
    var winA = gv.scoreA !== null && gv.scoreA > gv.scoreB;
    var winB = gv.scoreB !== null && gv.scoreB > gv.scoreA;
    var mine = state.myTeam && (isMe(gv.teamA) || isMe(gv.teamB));
    var nameA = gv.teamA ? esc(teamName(gv.teamA)) : '<span class="hub-slot">' + esc(gv.labelA) + '</span>';
    var nameB = gv.teamB ? esc(teamName(gv.teamB)) : '<span class="hub-slot">' + esc(gv.labelB) + '</span>';
    var scored = gv.scoreA !== null;
    var tags = '';
    if (mine) tags += '<span class="hub-tag is-mine">Your game</span>';
    if (m.pending) tags += '<span class="hub-tag is-warn">Waiting to send</span>';
    if (m.edit_count > 0) tags += '<span class="hub-tag">Score changed</span>';
    var act = '';
    var why = gv.teamA && gv.teamB ? entryBlock(gv) : 'Waiting on earlier games.';
    if (!why) {
      act = scored
        ? '<button type="button" class="hub-btn hub-btn-edit" data-act="open" data-id="' + esc(m.id) + '" aria-label="Edit score" title="Edit score">' +
            '<span class="fa fa-pen" aria-hidden="true"></span></button>'
        : '<button type="button" class="hub-btn hub-btn-score" data-act="open" data-id="' + esc(m.id) + '">Score</button>';
    } else if (!scored) {
      act = '<span class="hub-why">' + esc(why) + '</span>';
    }
    var no = label !== undefined ? label : (m.stage === 'pool' || m.stage === 'swiss' ? '#' + m.game_number : '');
    return '<div class="hub-game' + (mine ? ' is-mine' : '') + (scored ? ' is-final' : '') + (!why ? ' is-open' : '') + '" data-mid="' + esc(m.id) + '">' +
      '<div class="hub-game-no">' + esc(no) + '</div>' +
      '<div class="hub-game-teams">' +
        '<div class="' + (winA ? 'is-win' : '') + '"><span class="hub-name' + (gv.teamA && isMe(gv.teamA) ? ' is-me' : '') + '">' + nameA + '</span><span class="hub-score">' + (scored ? gv.scoreA : '') + '</span></div>' +
        '<div class="' + (winB ? 'is-win' : '') + '"><span class="hub-name' + (gv.teamB && isMe(gv.teamB) ? ' is-me' : '') + '">' + nameB + '</span><span class="hub-score">' + (scored ? gv.scoreB : '') + '</span></div>' +
        (tags ? '<div class="hub-game-tags">' + tags + '</div>' : '') +
      '</div><div class="hub-game-act">' + act + '</div></div>';
  }

  // One pool game as a scoreline: team, score, team on one line, so the
  // score sits between the names instead of in a column on the right.
  // Your team's name is orange. A game that can be scored opens the score
  // pop-up when tapped anywhere on the row.
  function poolLine(m, tag, why) {
    var scored = hasScore(m);
    var winA = scored && m.score_a > m.score_b;
    var winB = scored && m.score_b > m.score_a;
    var can = !why;
    var mine = !!state.myTeam && (isMe(m.team_a) || isMe(m.team_b));
    var side = function (id, win) {
      var cls = 'hub-sl-team' + (scored ? (win ? ' is-win' : ' is-lose') : '') + (state.myTeam && isMe(id) ? ' is-me' : '');
      return '<span class="' + cls + '">' + esc(teamName(id)) + '</span>';
    };
    var mid;
    if (scored) {
      mid = '<span class="' + (winA ? 'is-win' : 'is-lose') + '">' + m.score_a + '</span><span class="hub-sl-dash">–</span>' +
        '<span class="' + (winB ? 'is-win' : 'is-lose') + '">' + m.score_b + '</span>';
    } else if (can && (tag === 'Now' || mine)) {
      // One Score mark across the hub: orange on your game, blue on others.
      mid = '<span class="hub-sl-score' + (mine ? ' is-mine' : '') + '">Score</span>';
    } else {
      mid = '<span class="hub-sl-vs">vs</span>';
    }
    var head = '#' + m.game_number + (tag ? ' · <span class="hub-sl-tag">' + tag + '</span>' : '');
    if (m.pending) head += ' <span class="hub-tag is-warn">Waiting to send</span>';
    if (m.edit_count > 0) head += ' <span class="hub-tag">Score changed</span>';
    var label = (scored ? 'Edit score: ' : 'Enter score: ') + 'Game ' + m.game_number + ', ' + teamName(m.team_a) + ' vs ' + teamName(m.team_b);
    var attrs = can ? ' data-act="open" data-id="' + esc(m.id) + '" role="button" tabindex="0" aria-label="' + esc(label) + '"' : '';
    return '<div class="hub-sl' + (scored ? ' is-final' : '') + (can ? ' is-open' : '') + (m.pending ? ' is-pending' : '') + '" data-mid="' + esc(m.id) + '"' + attrs + '>' +
      '<div class="hub-sl-no">' + head + '</div>' +
      '<div class="hub-sl-line">' + side(m.team_a, winA) + '<span class="hub-sl-mid">' + mid + '</span>' + side(m.team_b, winB) + '</div></div>';
  }

  // Which games left to play show before "Show more": the first three, plus
  // the next game of any team not in those yet, so every team can find its
  // name without a tap. (In schedule order any three games in a row hold all
  // five teams; the extra check covers games scored out of order.) If that
  // would hide just one game, show them all.
  function leftToShow(open) {
    var shown = open.slice(0, 3);
    var seen = {};
    shown.forEach(function (m) { seen[m.team_a] = true; seen[m.team_b] = true; });
    open.slice(3).forEach(function (m) {
      if (!seen[m.team_a] || !seen[m.team_b]) { shown.push(m); seen[m.team_a] = true; seen[m.team_b] = true; }
    });
    return open.length - shown.length <= 1 ? open.slice() : shown;
  }

  function renderPool(p) {
    var ms = D.poolMatches[p];
    var html = doublesNav() + poolHeading(p) + standingsTable(p);
    var st = D.standings[p];
    if (st.needsManual) {
      html += '<div class="hub-notice"><span>This pool has a tie the rules cannot break. The host will decide.</span></div>';
    }
    if (!ms.length) return html + '<h3>Games</h3><p class="hub-muted">The schedule has not been set up yet.</p>';

    // Games left to play, in schedule order (the court plays them in order,
    // so the first is on court now), then results in game order.
    var open = ms.filter(function (m) { return !hasScore(m); });
    var done = ms.filter(function (m) { return hasScore(m); });
    var why = entryBlock(gameView(ms[0]));
    if (open.length) {
      html += '<h3 class="hub-h3-count">Still to play <span>' + open.length + ' left</span></h3>';
      if (why) html += '<p class="hub-muted hub-sl-why">' + esc(why) + '</p>';
      var shown = leftToShow(open);
      var all = !!state.showAllLeft[p];
      var hidden = open.length - shown.length;
      html += '<div class="hub-sls">';
      open.forEach(function (m, i) {
        if (all || shown.indexOf(m) !== -1) html += poolLine(m, i === 0 ? 'Now' : i === 1 ? 'Next' : '', why);
      });
      html += '</div>';
      if (hidden > 0) {
        html += '<button type="button" class="hub-more-btn" data-act="left-toggle" data-pool="' + p + '" aria-expanded="' + (all ? 'true' : 'false') + '">' +
          (all ? 'Show fewer' : 'Show ' + hidden + ' more game' + (hidden === 1 ? '' : 's')) + '</button>';
      }
    }
    var byTeam = resultsSort() === 'team';
    if (done.length) {
      html += '<h3 class="hub-h3-count">Results <span>' + done.length + ' played</span></h3>';
      html += '<div class="hub-sort" role="group" aria-label="Sort results">' +
        sortBtn('order', 'By order', !byTeam) + sortBtn('team', 'By team', byTeam) + '</div>';
      if (why && !open.length) html += '<p class="hub-muted hub-sl-why">' + esc(why) + '</p>';
      if (byTeam) {
        html += resultsByTeam(p, done, why);
      } else {
        html += '<div class="hub-sls">';
        done.forEach(function (m) { html += poolLine(m, '', why); });
        html += '</div>';
      }
    }
    var foot = !done.length ? '' : byTeam ? 'Teams in standings order, each with its score first.' : 'Results in game order.';
    if (!why) foot += (foot ? ' ' : '') + (done.length ? 'Tap a game to enter or fix its score.' : 'Tap a game to enter its score.');
    return html + (foot ? '<p class="hub-muted hub-sl-foot">' + foot + '</p>' : '');
  }

  // Results are shown in game order or grouped by team. The choice is kept
  // on this phone.
  function resultsSort() { return lsGet(KEYS.sort) === 'team' ? 'team' : 'order'; }

  function sortBtn(val, label, on) {
    return '<button type="button" class="hub-sort-btn' + (on ? ' is-active' : '') + '" data-act="results-sort" data-sort="' + val + '"' +
      ' aria-pressed="' + (on ? 'true' : 'false') + '">' + label + '</button>';
  }

  // One block per team, in standings order: the team's name and record once
  // on the left, its played games beside it as its score first, then the
  // opponent. Each game shows up under both of its teams.
  function resultsByTeam(p, done, why) {
    var html = '<div class="hub-tb">';
    D.standings[p].rows.forEach(function (r) {
      var id = r.teamId;
      var ms = done.filter(function (m) { return m.team_a === id || m.team_b === id; })
        .sort(function (a, b) { return a.game_number - b.game_number; });
      var me = state.myTeam && isMe(id);
      html += '<div class="hub-tb-team"><div class="hub-tb-name' + (me ? ' is-me' : '') + '">' + esc(teamName(id)) +
        '<span class="hub-tb-rec">' + record(r) + '</span></div><div class="hub-tb-games">';
      if (!ms.length) html += '<div class="hub-tb-game is-none">No games played yet.</div>';
      ms.forEach(function (m) {
        var flip = m.team_b === id;
        var mine = flip ? m.score_b : m.score_a;
        var theirs = flip ? m.score_a : m.score_b;
        var opp = flip ? m.team_a : m.team_b;
        var won = mine > theirs;
        var oppCls = 'hub-tb-opp' + (won ? ' is-lose' : ' is-win') + (state.myTeam && isMe(opp) ? ' is-me' : '');
        var tags = (m.pending ? ' <span class="hub-tag is-warn">Waiting to send</span>' : '') + (m.edit_count > 0 ? ' <span class="hub-tag">Score changed</span>' : '');
        var attrs = why ? '' : ' data-act="open" data-id="' + esc(m.id) + '" role="button" tabindex="0" aria-label="' +
          esc('Edit score: Game ' + m.game_number + ', ' + teamName(m.team_a) + ' vs ' + teamName(m.team_b)) + '"';
        html += '<div class="hub-tb-game' + (why ? '' : ' is-open') + (m.pending ? ' is-pending' : '') + '" data-mid="' + esc(m.id) + '"' + attrs + '>' +
          '<span class="hub-tb-score"><span class="' + (won ? 'is-win' : 'is-lose') + '">' + mine + '</span><span class="hub-sl-dash">–</span>' +
          '<span class="' + (won ? 'is-lose' : 'is-win') + '">' + theirs + '</span></span>' +
          '<span class="' + oppCls + '">' + esc(teamName(opp)) + tags + '</span></div>';
      });
      html += '</div></div>';
    });
    return html + '</div>';
  }

  // ------------------------------------------------------------------ Swiss

  // ---------------------------------------------------------- Swiss bracket
  //
  // The Swiss rounds drawn as a bracket: a column per round, a box per
  // record (1-0, 0-1, ...). Winning moves a team up and right, losing down
  // and right; 3 wins ends in Qualified, 3 losses in Eliminated. Lines are
  // drawn after layout (drawSwissLines), since the boxes differ in height.

  var SWISS_COLS = [
    { title: 'Round 1', groups: [[0, 0, 8]] },
    { title: 'Round 2', groups: [[1, 0, 4], [0, 1, 4]] },
    { title: 'Round 3', groups: [[2, 0, 2], [1, 1, 4], [0, 2, 2]] },
    { title: 'Round 4', groups: [[3, 0, 2], [2, 1, 3], [1, 2, 3], [0, 3, 2]] },
    { title: 'Round 5', groups: [[3, 1, 3], [2, 2, 3], [1, 3, 3]] },
    { title: 'Results', groups: [[3, 2, 3], [2, 3, 3]] }
  ];

  // Each Swiss game under the record both teams had going into it.
  function swissGamesByRecord() {
    var rec = {};
    var out = {};
    var get = function (id) { return rec[id] || (rec[id] = { w: 0, l: 0 }); };
    D.swiss.rounds.forEach(function (r) {
      r.games.forEach(function (m) {
        var a = get(m.team_a);
        var key = a.w + '-' + a.l;
        (out[key] = out[key] || []).push(m);
      });
      r.games.forEach(function (m) {
        if (!hasScore(m)) return;
        var a = get(m.team_a), b = get(m.team_b);
        if (m.score_a > m.score_b) { a.w++; b.l++; } else { b.w++; a.l++; }
      });
    });
    return out;
  }

  function swissCard(m) {
    if (!m) {
      return '<div class="hub-tree-card is-empty"><div class="hub-tree-head"><span>&nbsp;</span></div>' +
        '<div class="hub-tree-team"><span class="hub-name"><span class="hub-slot">TBD</span></span></div>' +
        '<div class="hub-tree-team"><span class="hub-name"><span class="hub-slot">TBD</span></span></div></div>';
    }
    var scored = hasScore(m);
    var mine = state.myTeam && (isMe(m.team_a) || isMe(m.team_b));
    var can = !entryBlock(gameView(m));
    var mark = '';
    if (can) mark = scored ? '<span class="hub-tree-mark fa fa-pen" aria-hidden="true"></span>' : '<span class="hub-tree-mark is-score">Score</span>';
    var attrs = can
      ? ' data-act="open" data-id="' + esc(m.id) + '" role="button" tabindex="0" aria-label="' + (scored ? 'Edit score: ' : 'Enter score: ') + 'Game ' + m.game_number + '"'
      : '';
    var side = function (team, score, won) {
      return '<div class="hub-tree-team' + (won ? ' is-win' : '') + (isMe(team) ? ' is-me' : '') + '"><span class="hub-name">' + esc(teamName(team)) + '</span>' +
        '<span class="hub-score">' + (scored ? score : '') + '</span></div>';
    };
    return '<div class="hub-tree-card' + (mine ? ' is-mine' : '') + (scored ? '' : ' is-unplayed') + (can ? ' is-open' : '') + (m.pending ? ' is-pending' : '') + '" data-mid="' + esc(m.id) + '"' + attrs + '>' +
      '<div class="hub-tree-head"><span>#' + m.game_number + (m.court ? ' · <span class="hub-nowrap">Court ' + m.court + '</span>' : '') + '</span>' + mark + '</div>' +
      side(m.team_a, m.score_a, scored && m.score_a > m.score_b) +
      side(m.team_b, m.score_b, scored && m.score_b > m.score_a) + '</div>';
  }

  // Teams that finished on this record (3-0 ... 2-3).
  function swissResultTeams(w, l) {
    return D.swiss.standings.rows.filter(function (r) { return r.w === w && r.l === l && r.status !== 'alive'; });
  }

  function swissStart() {
    var max = SWISS_COLS.length - 2;
    if (state.bracketStart.swiss !== undefined) return Math.min(state.bracketStart.swiss, max);
    var sw = D.swiss;
    if (sw.finished) return max;
    return Math.max(0, Math.min(max, sw.currentRound - 1));
  }

  function swissBracket() {
    var byRec = swissGamesByRecord();
    var start = swissStart();
    var last = SWISS_COLS.length - 2;
    var step = state.anim.step && state.anim.step.kind === 'swiss' ? (state.anim.step.dir > 0 ? ' is-step-next' : ' is-step-prev') : '';
    var html = '<section class="hub-bracket hub-sw' + step + '"><h3 class="hub-bracket-title">Swiss rounds</h3>' +
      '<div class="hub-tree-nav">' +
      '<button type="button" class="hub-tree-step" data-act="bracket-step" data-kind="swiss" data-dir="-1"' + (start <= 0 ? ' disabled' : '') + ' aria-label="Earlier rounds">‹</button>' +
      '<span class="hub-tree-nav-title">' + esc(SWISS_COLS[start].title) + ' · ' + esc(SWISS_COLS[start + 1].title) + '</span>' +
      '<button type="button" class="hub-tree-step" data-act="bracket-step" data-kind="swiss" data-dir="1"' + (start >= last ? ' disabled' : '') + ' aria-label="Later rounds">›</button>' +
      '</div><div class="hub-tree hub-sw-tree"><svg class="hub-sw-lines" aria-hidden="true"></svg>';
    SWISS_COLS.forEach(function (col, c) {
      var shown = c === start || c === start + 1;
      html += '<div class="hub-tree-col' + (shown ? ' is-shown' : '') + (c === start ? ' is-first' : '') + (c === start + 1 ? ' is-second' : '') +
        '" data-col="' + c + '"><div class="hub-tree-title">' + esc(col.title) + '</div><div class="hub-sw-groups">';
      col.groups.forEach(function (g) {
        var w = g[0], l = g[1], size = g[2];
        var rec = w + '–' + l;
        if (w === 3 || l === 3) {
          var q = w === 3;
          var teams = swissResultTeams(w, l);
          html += '<div class="hub-sw-group is-result ' + (q ? 'is-q' : 'is-x') + '" data-rec="' + w + '-' + l + '">' +
            '<div class="hub-sw-title">' + (q ? 'Qualified' : 'Eliminated') + ' <span>' + rec + '</span></div><div class="hub-sw-teams">';
          for (var i = 0; i < size; i++) {
            var t = teams[i];
            html += '<div class="hub-sw-team' + (t && isMe(t.teamId) ? ' is-me' : '') + '">' +
              (t ? esc(teamName(t.teamId)) : '<span class="hub-slot">&nbsp;</span>') + '</div>';
          }
          html += '</div></div>';
        } else {
          var games = byRec[w + '-' + l] || [];
          html += '<div class="hub-sw-group" data-rec="' + w + '-' + l + '"><div class="hub-sw-title"><span>' + rec + '</span></div><div class="hub-sw-games">';
          // A round not drawn yet: one line per record, not a box per game.
          if (!games.length) html += futureCard('', c > 0 ? 'Drawn after ' + SWISS_COLS[c - 1].title.toLowerCase() : 'Not drawn yet');
          else for (var k = 0; k < Math.max(size, games.length); k++) html += swissCard(games[k]);
          html += '</div></div>';
        }
      });
      html += '</div></div>';
    });
    return html + '</div></section>';
  }

  // Elbow lines from each record box to the two boxes it feeds: the win
  // (one more win) and the loss (one more loss). Only between columns that
  // are on screen.
  function drawSwissLines() {
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll('.hub-sw-tree'), function (tree) {
      var svg = tree.querySelector('.hub-sw-lines');
      var box = tree.getBoundingClientRect();
      svg.setAttribute('width', tree.scrollWidth);
      svg.setAttribute('height', box.height);
      var cols = Array.prototype.filter.call(tree.querySelectorAll('.hub-tree-col'), function (c) { return c.offsetParent !== null; });
      var out = '';
      // Layout positions (offsetLeft/Top), not on-screen ones: while the
      // columns slide in after a step they are moved by a transform, and the
      // lines must be drawn where the boxes end up. The lines slide in with
      // the same animation (see hub-theme.css).
      var at = function (el) {
        var x = 0, y = 0, n = el;
        while (n && n !== tree) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; }
        if (n !== tree) { x -= tree.offsetLeft; y -= tree.offsetTop; }
        return { l: x, r: x + el.offsetWidth, y: y + el.offsetHeight / 2 };
      };
      for (var i = 0; i + 1 < cols.length; i++) {
        if (+cols[i + 1].getAttribute('data-col') !== +cols[i].getAttribute('data-col') + 1) continue;
        Array.prototype.forEach.call(cols[i].querySelectorAll('.hub-sw-group:not(.is-result)'), function (src) {
          var p = src.getAttribute('data-rec').split('-').map(Number);
          [[p[0] + 1, p[1]], [p[0], p[1] + 1]].forEach(function (t) {
            var dst = cols[i + 1].querySelector('[data-rec="' + t[0] + '-' + t[1] + '"]');
            if (!dst) return;
            var a = at(src), b = at(dst);
            var mid = (a.r + b.l) / 2;
            var cls = dst.classList.contains('is-x') ? 'is-x' : dst.classList.contains('is-q') ? 'is-q' : '';
            out += '<path class="' + cls + '" d="M' + a.r + ' ' + a.y + 'H' + mid + 'V' + b.y + 'H' + b.l + '"/>';
          });
        });
      }
      svg.innerHTML = out;
    });
  }

  // Both depend on the width (and fitNames on the site font being loaded).
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { drawSwissLines(); fitNames(); }, 120);
  });
  // The page never waits for the site font, so it can arrive at any time.
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', function () { drawSwissLines(); fitNames(); });
  }


  // A word players won't know, with a small ? beside it. Tapping the ?
  // opens a short definition just under it; tapping again, tapping
  // elsewhere or Escape closes it. Kept for rare terms only (Buch.).
  var termSeq = 0;
  function termHelp(label, name, text) {
    var id = 'hub-def-' + (++termSeq);
    return '<span class="hub-term">' + label +
      '<button type="button" class="hub-q" data-act="define" aria-expanded="false" aria-controls="' + id + '" aria-label="What is ' + esc(name) + '?">?</button>' +
      '<span class="hub-def" id="' + id + '" role="note" hidden><b>' + esc(name) + '</b> ' + esc(text) + '</span></span>';
  }
  function buchTerm() {
    return termHelp('Buch.', 'Buchholz Diff', 'adds up the wins minus losses of every team you have played, so a higher number means tougher opponents.');
  }
  function closeTerms(except) {
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll('.hub-q[aria-expanded="true"]'), function (q) {
      if (q === except) return;
      q.setAttribute('aria-expanded', 'false');
      var d = document.getElementById(q.getAttribute('aria-controls'));
      if (d) d.hidden = true;
    });
  }

  // Swiss standings (Home and the Swiss tab): one list split by record
  // ("3–0", "2–1", ...), best record first. Each row: rank, team, then
  // Buchholz Diff and point difference in grey, in columns titled in the
  // group heading.
  function swissGroups() {
    var st = D.swiss.standings;
    if (!st.rows.length) return '<p class="hub-muted">The teams have not been set up yet.</p>';
    var groups = [];
    var byKey = {};
    st.rows.forEach(function (r) {
      var key = r.w + '\u2013' + r.l;
      if (!byKey[key]) {
        byKey[key] = { key: key, w: r.w, l: r.l, rows: [] };
        groups.push(byKey[key]);
      }
      byKey[key].rows.push(r);
    });
    groups.sort(function (a, b) { return (b.w - a.w) || (a.l - b.l); });
    // Buchholz Diff only matters once it can split teams on the same record;
    // until then (after round 1 it's the same for everyone in a group) it's hidden.
    var buch = groups.some(function (g) {
      return g.rows.some(function (r) { return r.buchholz !== g.rows[0].buchholz; });
    });
    var html = '<div class="hub-sg' + (buch ? '' : ' no-buch') + '">';
    groups.forEach(function (g, gi) {
      html += '<h4 class="hub-sg-head"><span>' + g.key + '</span><span class="hub-sg-cols">' +
        (buch ? '<span class="hub-sg-c">' + (gi === 0 ? buchTerm() : 'Buch.') + '</span>' : '') +
        '<span class="hub-sg-c is-diff">Diff</span></span></h4><ol class="hub-sg-list">';
      g.rows.forEach(function (r) {
        var me = state.myTeam && isMe(r.teamId);
        html += '<li class="hub-sg-row"><span class="hub-sg-rank">' + r.rank + '</span>' +
          '<span class="hub-sg-team' + (me ? ' is-me' : '') + '">' + esc(teamName(r.teamId)) + '</span>' +
          '<span class="hub-sg-nums">' + (buch ? '<span class="hub-sg-c">' + signed(r.buchholz) + '</span>' : '') + '<span class="hub-sg-c is-diff">' + signed(r.diff) + '</span></span></li>';
      });
      html += '</ol>';
    });
    return html + '</div>' + swissTieNotes();
  }

  // How Swiss ranking works, folded like "How ties are broken".
  function swissHow() {
    return '<details class="hub-how" data-how="swiss"' + (state.howOpen ? ' open' : '') + '><summary>How Swiss ranking works</summary>' +
      '<p>Ranked by wins, then Buchholz Differential (Buch.), then point differential.<br>' +
      'Buchholz Diff adds up the wins minus losses of every team you have played, so a higher number means tougher opponents.<br>' +
      'Getting to 3 wins before 3 losses advances you to the winners bracket. 3 losses before 3 wins lands you in the losers bracket.</p></details>';
  }

  // The round being played, court by court.
  function swissNow() {
    var sw = D.swiss;
    if (!sw.currentRound) return '<p class="hub-muted">Round 1 has not been drawn yet.</p>';
    var cur = sw.rounds[sw.rounds.length - 1];
    if (sw.finished) {
      // Your team's card above already says what comes next.
      return '<p class="hub-muted">All ' + sw.games.length + ' games played</p>' +
        (state.myTeam ? '' : '<div class="hub-court is-done">The brackets are set once the host finalizes the Swiss rounds.</div>');
    }
    var played = cur.games.filter(hasScore).length;
    var html = '<p class="hub-muted">' + played + ' of ' + cur.games.length + ' games played</p>';
    if (sw.currentDone) return html + '<div class="hub-court is-done">Round ' + sw.currentRound + ' is done. The host draws round ' + sw.nextRound + ' next.</div>';
    // On now: the first unscored game on each court. Every line is a game in
    // progress, so they all get the "now" look (is-all-now).
    var line = function (label, m) {
      var mine = state.myTeam && (isMe(m.team_a) || isMe(m.team_b));
      return '<div class="hub-court-row' + (mine ? ' is-mine' : '') + '"><span class="hub-court-label">' + label + '</span>' +
        '<span class="hub-court-no">#' + m.game_number + '</span>' +
        '<span class="hub-court-teams">' + courtTeams(m) + '</span></div>';
    };
    var now = {};
    html += '<div class="hub-court is-all-now">';
    for (var c = 1; c <= L.SWISS.courts; c++) {
      var open = cur.games.filter(function (m) { return m.court === c && !hasScore(m); });
      if (!open.length) continue;
      now[open[0].id] = true;
      html += line('Court ' + c, open[0]);
    }
    html += '</div>';
    // Up next: the rest of the round, in order, no courts: each starts on
    // whichever court frees up first.
    var next = cur.games.filter(function (m) { return !hasScore(m) && !now[m.id]; });
    if (next.length) {
      html += '<div class="hub-court hub-up-next"><div class="hub-up-next-title">Up next</div>';
      next.forEach(function (m) { html += line('', m); });
      html += '</div>';
    }
    return html;
  }

  function renderSwissHome() {
    var sw = D.swiss;
    if (state.tournament.pools_finalized && D.seeds && D.seeds.ready) {
      // Brackets are set: lead with the live games, Swiss on one line.
      return bracketHomeTop() + '<h4 class="hub-other-label">Swiss results</h4><div class="hub-pool-lines">' +
        topThreeLine('swiss', 'Swiss rounds · final', sw.standings.rows.slice(0, 3)) + '</div>';
    }
    var html = champions() + nextGameCard();
    if (sw.currentRound && !state.tournament.pools_finalized) {
      var title = sw.finished ? 'Swiss rounds · Done' : 'Round ' + sw.currentRound + (sw.currentDone ? ' · Done' : ' · On court now');
      html += '<div class="hub-panel"><h3>' + title + '</h3>' + swissNow() + '</div>';
    }
    html += '<div class="hub-panel"><h3>Standings</h3>' + swissGroups() +
      pendingNote('swiss') + swissHow() +
      '<button type="button" class="hub-btn" data-act="tab" data-view="swiss">Swiss bracket</button></div>';
    return html;
  }

  function renderSwiss() {
    var sw = D.swiss;
    var html = swissBracket();
    if (!sw.rounds.length) html += '<p class="hub-muted">Round 1 has not been drawn yet.</p>';
    html += '<h3>Standings</h3>' + swissGroups() + pendingNote('swiss') + swissHow();
    if (sw.standings.needsManual) {
      html += '<div class="hub-notice"><span>Some teams are tied on every number. The host will decide their seeds.</span></div>';
    }
    return html;
  }

  function renderBrackets() {
    var t = state.tournament;
    var html = doublesNav();
    if (!t.pools_finalized && isCaptains()) {
      return html + '<div class="hub-panel"><p>The bracket is set once pool play is finished and the host finalizes the pools. ' +
        'All 8 teams play one bracket: A1 v B4, B2 v A3, B1 v A4, A2 v B3. The 4 players in the final become the 4s captains.</p></div>';
    }
    if (!t.pools_finalized) {
      html += '<div class="hub-panel"><p>' + (isSwiss()
        ? 'The brackets are set once the Swiss rounds are finished and the host finalizes them. ' +
          'The 8 teams that reach 3 wins play in the winners bracket; the 8 that reach 3 losses play in the losers bracket.'
        : 'The brackets are set once pool play is finished and the host finalizes the pools. ' +
          'The top 3 teams in each pool play in the winners bracket (pool winners get a bye); the other two play in the losers bracket.') +
        '</p></div>';
      return html;
    }
    if (!D.seeds || !D.seeds.ready) {
      html += '<div class="hub-panel"><p>Waiting for the host to settle a tie before the brackets can be set.</p></div>';
      return html;
    }
    if (isCaptains()) return html + (draftStarted() ? '' : champions()) + bracketTree('winners');
    html += champions();
    ['winners', 'losers'].forEach(function (kind) {
      html += bracketTree(kind);
    });
    return html;
  }

  // Draw & Captains once the draft has started: the 2s tab holds the
  // doubles bracket and both pools, with this row to move between them.
  function doublesNav() {
    if (!draftStarted()) return '';
    var items = [['brackets', 'Bracket']].concat(POOLS.map(function (p) { return [p, 'Pool ' + p]; }));
    var html = '<div class="hub-dnav" role="group" aria-label="Doubles">';
    items.forEach(function (it) {
      var on = state.view === it[0];
      html += '<button type="button" class="hub-dnav-item' + (on ? ' is-active' : '') + '" data-act="tab" data-view="' + it[0] + '"' +
        (on ? ' aria-current="page"' : '') + '>' + it[1] + '</button>';
    });
    return html + '</div>';
  }

  // ---------------------------------------------------------------- 4s
  //
  // Draw & Captains, part 2. The captains pick in a snake order the host
  // records on the host page; the board fills in live. Then the 4s bracket.

  function fourRoster(teamId) {
    var t = D.fours && D.fours.teams.filter(function (x) { return x.id === teamId; })[0];
    return t ? t.players.map(function (p) { return p.name; }).join(', ') : '';
  }

  function playerName(p) {
    return '<span class="hub-dp' + (p.id === state.myPlayer ? ' is-me' : '') + '">' + esc(p.name) + '</span>';
  }

  // Who is on the clock, and who picks after.
  function draftClock() {
    var f = D.fours;
    if (!f.onClock) return '';
    return '<div class="hub-panel hub-next hub-clock"><h3>On the clock · pick ' + f.nextPick + ' of 12</h3>' +
      '<div class="hub-next-opp">' + esc(f.onClock.name) + '</div>' +
      (f.after.length ? '<div class="hub-muted hub-next-label">Then ' + f.after.map(function (c) { return esc(c.name); }).join(', then ') + '</div>' : '') +
      '</div>';
  }

  // One column per captain (in pick order), their picks below.
  function draftBoard() {
    var f = D.fours;
    var html = '<div class="hub-board">';
    f.teams.forEach(function (t) {
      var mine = isMe(t.id);
      html += '<div class="hub-board-col"><div class="hub-board-hd"><span class="hub-board-cap' + (mine ? ' is-me' : '') + '">' + esc(t.captain.name) + '</span>' +
        '<span class="hub-board-pick">pick ' + t.pick + '</span></div>';
      for (var i = 1; i < 4; i++) {
        var p = t.players[i];
        var next = !p && f.onClock && f.onClock.captain_pick === t.pick && i === t.players.length;
        html += '<div class="hub-board-c' + (next ? ' is-next' : '') + '">' +
          (p ? '<span class="hub-board-n">' + p.draft_pick + '</span>' + playerName(p) : next ? '<span class="hub-board-n">' + f.nextPick + '</span>next' : '') + '</div>';
      }
      html += '</div>';
    });
    return html + '</div>';
  }

  function renderFours() {
    var f = D.fours;
    if (!f || !f.started) {
      return '<div class="hub-panel"><p>The 4s draft starts after the doubles final. The 4 players in the final become captains and pick the other 12 in a snake draft.</p></div>';
    }
    var html = champions();
    if (!f.complete) {
      html += draftClock();
      html += '<h3 class="hub-h3-count">Draft <span>' + f.picks.length + ' of 12 picked</span></h3>' + draftBoard();
      html += '<h3 class="hub-h3-count">Still available <span>' + f.available.length + '</span></h3><div class="hub-avail">';
      f.available.forEach(function (p) { html += '<div class="hub-avail-p">' + playerName(p) + '</div>'; });
      html += '</div><p class="hub-muted hub-sl-foot">Snake order: 1-2-3-4, then 4-3-2-1, then 1-2-3-4.</p>';
      return html;
    }
    if (D.bracketGames.fours) {
      html += bracketTree('fours') + '<p class="hub-legend">Semifinal 1: the teams of the two doubles champions. Semifinal 2: the teams of the two runners-up.</p>';
    }
    html += '<h3>Teams</h3><div class="hub-fteams">';
    f.teams.forEach(function (t) {
      html += '<div class="hub-fteam"><div class="hub-fteam-name' + (isMe(t.id) ? ' is-me' : '') + '">' + esc(teamName(t.id)) + '</div>' +
        '<div class="hub-fteam-players">' + t.players.map(playerName).join('<span class="hub-muted"> · </span>') + '</div></div>';
    });
    return html + '</div>';
  }

  // ------------------------------------------------------------ bracket tree
  //
  // Each bracket is drawn as columns of rounds, joined by lines. Games are
  // ordered by walking back from the final, so every game sits beside the
  // game its winner moves on to. On a computer every round shows; on a phone
  // two rounds show at a time, with arrows to step through them.

  // Columns of template games, in tree order, each game grouped with the
  // sibling that feeds the same next game.
  function treeColumns(kind) {
    var tpl = D.templates[kind];
    var byId = {};
    var rounds = 0;
    tpl.forEach(function (g) { byId[g.id] = g; rounds = Math.max(rounds, g.round); });
    var cols = [];
    for (var r = 0; r < rounds; r++) cols.push([]);
    var visit = function (g, parent) {
      [g.a, g.b].forEach(function (side) { if (side.winnerOf) visit(byId[side.winnerOf], g.id); });
      cols[g.round - 1].push({ game: g, parent: parent });
    };
    tpl.filter(function (g) { return g.round === rounds; }).forEach(function (g) { visit(g, null); });
    // Group consecutive games that feed the same next game.
    return cols.map(function (col) {
      var groups = [];
      col.forEach(function (x) {
        var last = groups[groups.length - 1];
        if (last && x.parent && last.parent === x.parent) last.games.push(x.game);
        else groups.push({ parent: x.parent, games: [x.game] });
      });
      return groups.map(function (gr) { return gr.games; });
    });
  }

  // Phone view: the first of the two rounds shown. Starts on the earliest
  // round that still has games to play.
  function bracketStart(kind, cols) {
    var max = Math.max(0, cols.length - 2);
    if (state.bracketStart[kind] !== undefined) return Math.min(state.bracketStart[kind], max);
    var games = D.bracketGames[kind] || [];
    for (var r = 0; r < cols.length; r++) {
      var open = games.some(function (g) { return g.round === r + 1 && g.status !== 'final'; });
      if (open) return Math.min(r, max);
    }
    return max;
  }

  function treeSide(team, side, score, won) {
    var name;
    if (team) name = esc(teamName(team));
    else if (side.seed) name = '<span class="hub-slot">Seed ' + side.seed + '</span>';
    else if (side.winnerOf) name = '<span class="hub-slot">Winner of ' + esc(gameShort(side.winnerOf)) + '</span>';
    else name = '<span class="hub-slot">TBD</span>';
    return '<div class="hub-tree-team' + (won ? ' is-win' : '') + (team && isMe(team) ? ' is-me' : '') + '"><span class="hub-name">' + name + '</span>' +
      '<span class="hub-score">' + (score === null || score === undefined ? '' : score) + '</span></div>';
  }

  // A game whose teams aren't known yet: one dashed line saying where they
  // come from, in place of two TBD rows.
  function futureCard(head, feed) {
    return '<div class="hub-tree-card is-future">' + (head ? '<div class="hub-tree-head"><span>' + esc(head) + '</span></div>' : '') +
      '<div class="hub-tree-feed">' + esc(feed) + '</div></div>';
  }

  // head: the label at the top of the card (default: the game's short name).
  function treeCard(tplGame, head) {
    var g = null;
    (D.bracketGames[kindOf(tplGame.id)] || []).forEach(function (x) { if (x.id === tplGame.id) g = x; });
    var row = D.bracketRow[tplGame.id];
    if (!g) return '<div class="hub-tree-card"></div>';
    if (!g.teamA && !g.teamB && tplGame.a.winnerOf && tplGame.b.winnerOf) {
      return futureCard(gameShort(g.id), 'Winners of ' + gameShort(tplGame.a.winnerOf) + ' and ' + gameShort(tplGame.b.winnerOf));
    }
    var scored = g.scoreA !== null && g.scoreA !== undefined;
    var mine = state.myTeam && (isMe(g.teamA) || isMe(g.teamB));
    var gv = row && gameView(row);
    var can = gv && g.teamA && g.teamB && !entryBlock(gv);
    var mark = '';
    if (can) mark = scored ? '<span class="hub-tree-mark fa fa-pen" aria-hidden="true"></span>' : '<span class="hub-tree-mark is-score">Score</span>';
    var attrs = can
      ? ' data-act="open" data-id="' + esc(row.id) + '" role="button" tabindex="0" aria-label="' + (scored ? 'Edit score: ' : 'Enter score: ') + esc(gameTitle(g.id)) + '"'
      : '';
    return '<div class="hub-tree-card' + (mine ? ' is-mine' : '') + (scored ? '' : ' is-unplayed') + (can ? ' is-open' : '') + (row && row.pending ? ' is-pending' : '') + '"' + (row ? ' data-mid="' + esc(row.id) + '"' : '') + attrs + '>' +
      '<div class="hub-tree-head"><span>' + esc(head || gameShort(g.id)) + '</span>' + mark + '</div>' +
      treeSide(g.teamA, tplGame.a, g.scoreA, scored && g.scoreA > g.scoreB) +
      treeSide(g.teamB, tplGame.b, g.scoreB, scored && g.scoreB > g.scoreA) +
      // Where it's played, until it has a score.
      (!scored && playoffCourt(g.id) ? '<div class="hub-tree-court">Court ' + playoffCourt(g.id) + '</div>' : '') +
      '</div>';
  }

  function bracketTree(kind) {
    var w = kind !== 'losers';
    var cols = treeColumns(kind);
    var titles = ROUND_TITLES[kind].slice(-cols.length);
    var start = bracketStart(kind, cols);
    var last = Math.max(0, cols.length - 2);
    var step = state.anim.step && state.anim.step.kind === kind ? (state.anim.step.dir > 0 ? ' is-step-next' : ' is-step-prev') : '';
    var html = '<section class="hub-bracket ' + (w ? 'is-w' : 'is-l') + step + '"><h3 class="hub-bracket-title">' +
      (kind === 'fours' ? '4s bracket' : isCaptains() ? 'Doubles bracket' : w ? 'Winners bracket' : 'Losers bracket') + '</h3>';
    // Phone-only stepper
    html += '<div class="hub-tree-nav">' +
      '<button type="button" class="hub-tree-step" data-act="bracket-step" data-kind="' + kind + '" data-dir="-1"' + (start <= 0 ? ' disabled' : '') + ' aria-label="Earlier rounds">‹</button>' +
      '<span class="hub-tree-nav-title">' + esc(titles[start]) + (cols[start + 1] ? ' · ' + esc(titles[start + 1]) : '') + '</span>' +
      '<button type="button" class="hub-tree-step" data-act="bracket-step" data-kind="' + kind + '" data-dir="1"' + (start >= last ? ' disabled' : '') + ' aria-label="Later rounds">›</button>' +
      '</div>';
    html += '<div class="hub-tree">';
    cols.forEach(function (col, c) {
      var shown = c === start || c === start + 1;
      // is-first / is-second: the two rounds shown on a phone. is-end: the final.
      html += '<div class="hub-tree-col' + (shown ? ' is-shown' : '') + (c === start ? ' is-first' : '') + (c === start + 1 ? ' is-second' : '') +
        (c === cols.length - 1 ? ' is-end' : '') +
        '"><div class="hub-tree-title">' + esc(titles[c]) + '</div><div class="hub-tree-games">';
      col.forEach(function (group) {
        html += '<div class="hub-tree-group' + (group.length > 1 ? ' is-pair' : '') + '">';
        group.forEach(function (g) { html += '<div class="hub-tree-slot">' + treeCard(g) + '</div>'; });
        html += '</div>';
      });
      html += '</div></div>';
    });
    html += '</div>';
    return html + '</section>';
  }

  function gameShort(id) {
    var p = id.split('-');
    if (p[1] === 'F') return 'Final';
    return (p[1] === 'R1' ? 'G' : p[1]) + p[p.length - 1];
  }

  function renderTeam() {
    if (isCaptains()) return renderMeCaptains();
    var html = '';
    var team = state.myTeam && D.teamById[state.myTeam];
    if (!team) {
      if (!state.teams.length) return '<div class="hub-panel"><h3>My team</h3><p class="hub-muted">Teams aren\'t in yet. Once the host adds them, pick yours here.</p></div>';
      return '<div class="hub-panel"><h3>My team</h3><p class="hub-muted">Pick your team to see your next game and all your results in one place.</p>' +
        '<button type="button" class="hub-btn hub-btn-score" data-act="picker-open">Choose your team</button></div>';
    }
    var row = null;
    var rows = isSwiss() ? D.swiss.standings.rows : (D.standings[team.pool] ? D.standings[team.pool].rows : []);
    rows.forEach(function (r) { if (r.teamId === team.id) row = r; });
    // The team's own header: the biggest thing on the tab.
    html += '<div class="hub-panel hub-me">' +
      '<div class="hub-me-label">My team</div>' +
      '<h2 class="hub-me-name">' + esc(team.name) + '</h2>' +
      '<dl class="hub-me-stats">' +
        (isSwiss() ? '' : '<div><dt>Pool</dt><dd>' + viewLink(team.pool, esc(team.pool), 'Pool ' + team.pool + ': open the pool') + '</dd></div>') +
        (row ? '<div><dt>Place</dt><dd>' + (isSwiss()
          ? viewLink('swiss', '#' + row.rank, 'Place ' + row.rank + ': open the standings', '.hub-sg-team.is-me')
          : viewLink(team.pool, '#' + row.rank, 'Place ' + row.rank + ': open Pool ' + team.pool)) + '</dd></div>' +
          '<div><dt>Record</dt><dd>' + record(row) + '</dd></div>' +
          (isSwiss() ? '<div><dt>' + buchTerm() + '</dt><dd>' + signed(row.buchholz) + '</dd></div>' : '') +
          '' : '') +
      '</dl>' +
      '<p class="hub-change-team">Not you? <button type="button" class="hub-link" data-act="picker-open">Change team</button></p></div>';
    html += nextGameCard();
    if (isSwiss()) {
      html += '<h3>Swiss games</h3><div class="hub-games">';
      D.swiss.games.forEach(function (m) {
        if (m.team_a === team.id || m.team_b === team.id) html += gameRow(m, 'R' + m.swiss_round);
      });
    } else {
      html += '<h3>' + headLink(team.pool, 'Pool games', 'Pool games: open Pool ' + team.pool) + '</h3><div class="hub-games">';
      (D.poolMatches[team.pool] || []).forEach(function (m) {
        if (m.team_a === team.id || m.team_b === team.id) html += gameRow(m);
      });
    }
    html += '</div>';
    var any = false;
    ['winners', 'losers'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if ((g.teamA === team.id || g.teamB === team.id) && D.bracketRow[g.id]) {
          if (!any) { html += '<h3>' + headLink('brackets', 'Playoffs', 'Playoffs: open brackets') + '</h3><div class="hub-games">'; any = true; }
          html += gameRow(D.bracketRow[g.id], gameShort(g.id));
        }
      });
    });
    return html + (any ? '</div>' : '');
  }

  // Draw & Captains: My team follows you (a player): your 4s team once
  // drafted, then your doubles team, its pool games and bracket games.
  function renderMeCaptains() {
    var me = state.myPlayer && playerById(state.myPlayer);
    if (!me) {
      if (!state.players.length) return '<div class="hub-panel"><h3>My team</h3><p class="hub-muted">Players aren\'t in yet. Once the host adds them, pick your name here.</p></div>';
      return '<div class="hub-panel"><h3>My team</h3><p class="hub-muted">Pick your name to see your next game and all your results in one place.</p>' +
        '<button type="button" class="hub-btn hub-btn-score" data-act="picker-open">Pick your name</button></div>';
    }
    var team = me.team_id && D.teamById[me.team_id];
    var four = me.four_team_id && D.teamById[me.four_team_id];
    var row = null;
    if (team) (D.standings[team.pool] ? D.standings[team.pool].rows : []).forEach(function (r) { if (r.teamId === team.id) row = r; });
    var partner = team ? state.players.filter(function (p) { return p.team_id === team.id && p.id !== me.id; })[0] : null;
    // Once you're on a 4s team it's what you play now, so it leads; your
    // doubles run becomes one muted line under it.
    if (four && D.fours) return meFours(me, four, team, partner, row);
    var html = '<div class="hub-panel hub-me"><div class="hub-me-label">My team</div>' +
      '<h2 class="hub-me-name">' + esc(me.name) + '</h2>' +
      (partner ? '<p class="hub-me-four"><span class="hub-muted">Partner</span> ' + esc(partner.name) + '</p>' : '') +
      (!team ? '' : '<dl class="hub-me-stats">' +
        '<div><dt>Pool</dt><dd>' + viewLink(team.pool, esc(team.pool), 'Pool ' + team.pool + ': open the pool') + '</dd></div>' +
        (row ? '<div><dt>Place</dt><dd>' + viewLink(team.pool, '#' + row.rank, 'Place ' + row.rank + ': open Pool ' + team.pool) + '</dd></div>' +
          '<div><dt>Record</dt><dd>' + record(row) + '</dd></div>' : '') +
      '</dl>') +
      '<p class="hub-change-team">Not you? <button type="button" class="hub-link" data-act="picker-open">Change</button></p></div>';
    html += nextGameCard();
    return html + doublesGames(team);
  }

  // Your doubles team's pool games and bracket games, for My team.
  function doublesGames(team) {
    if (!team) return '';
    var html = '<h3>' + headLink(team.pool, 'Doubles: ' + esc(team.name), 'Open Pool ' + team.pool) + '</h3><div class="hub-games">';
    (D.poolMatches[team.pool] || []).forEach(function (m) {
      if (m.team_a === team.id || m.team_b === team.id) html += gameRow(m);
    });
    html += '</div>';
    var bg = (D.bracketGames.winners || []).filter(function (g) { return (g.teamA === team.id || g.teamB === team.id) && D.bracketRow[g.id]; });
    if (bg.length) {
      html += '<h3>' + headLink('brackets', 'Doubles bracket', 'Open the doubles bracket') + '</h3><div class="hub-games">';
      bg.forEach(function (g) { html += gameRow(D.bracketRow[g.id], gameShort(g.id)); });
      html += '</div>';
    }
    return html;
  }

  // My team during the 4s: your 4s team's name, its players (you first),
  // then a muted line for your doubles run, your next game and the 4s games.
  // Your doubles games stay below for reference.
  function meFours(me, four, team, partner, row) {
    var ft = D.fours.teams.filter(function (t) { return t.id === four.id; })[0] || { players: [] };
    var mates = ft.players.filter(function (pl) { return pl.id !== me.id; });
    var html = '<div class="hub-panel hub-me"><div class="hub-me-label">My team</div>' +
      '<h2 class="hub-me-name">' + esc(four.name) + '</h2>' +
      '<p class="hub-me-four">' + [me].concat(mates).map(playerName).join('<span class="hub-muted"> \u00b7 </span>') + '</p>' +
      (team ? '<p class="hub-muted hub-me-doubles">Doubles' + (partner ? ' with ' + esc(partner.name) : '') + ': ' +
        viewLink(team.pool, 'Pool ' + esc(team.pool), 'Pool ' + team.pool + ': open the pool') +
        (row ? ', ' + (PLACES[row.rank - 1] || '#' + row.rank) + ', ' + record(row) : '') + '</p>' : '') +
      '<p class="hub-change-team">Not you? <button type="button" class="hub-link" data-act="picker-open">Change</button></p></div>';
    html += nextGameCard();
    var fg = (D.bracketGames.fours || []).filter(function (g) { return (g.teamA === four.id || g.teamB === four.id) && D.bracketRow[g.id]; });
    if (fg.length) {
      html += '<h3>' + headLink('fours', '4s games', 'Open the 4s') + '</h3><div class="hub-games">';
      fg.forEach(function (g) { html += gameRow(D.bracketRow[g.id], gameShort(g.id)); });
      html += '</div>';
    }
    return html + doublesGames(team);
  }

  // ------------------------------------------------------- score pop-up
  //
  // The pop-up lives on <body>, not inside the hub card: the card is
  // transformed (so position:fixed would be relative to it), and the template
  // closes the card on any click that reaches <body> or on Escape.

  var modal = null;

  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement('div');
    modal.className = 'hub hub-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'hub-modal-title');
    modal.hidden = true;
    document.body.appendChild(modal);
    modal.addEventListener('click', function (ev) {
      ev.stopPropagation();
      // A tap on the dimmed area closes the pop-up, unless a score has been
      // typed: people tap outside to put the keyboard away, and that
      // shouldn't throw the score away. Cancel and Escape still close it.
      if (ev.target === modal) { if (!entryTyped()) closeModal(); return; }
      onClick(ev);
    });
    modal.addEventListener('input', onInput);
    modal.addEventListener('keydown', onKeydown);
    modal.addEventListener('keydown', trapTab);
    // Leaving a score box with both filled in shows any error right away.
    modal.addEventListener('focusout', function (ev) {
      var e = state.entry;
      if (!e || e.checked || !/^hub-s[ab]$/.test(ev.target.id) || !entryValues().ready) return;
      e.checked = true;
      updateEntryUI();
    });
    // Escape closes the pop-up only, not the hub card behind it.
    window.addEventListener('keyup', function (ev) {
      if ((state.entry || state.picker) && (ev.key === 'Escape' || ev.keyCode === 27)) {
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        closeModal();
      }
    }, true);
    return modal;
  }

  // Keyboard focus while a pop-up is open: Tab cycles inside it, and on close
  // focus goes back to what opened it (or the same game, if the page was
  // rebuilt meanwhile).
  var opener = null;
  function trapTab(ev) {
    if (ev.key !== 'Tab' || modal.hidden) return;
    var items = Array.prototype.filter.call(
      modal.querySelectorAll('button, input, [tabindex="0"]'),
      function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!items.length) return;
    var first = items[0], last = items[items.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  }
  function rememberOpener() {
    var el = document.activeElement;
    if (!el || el === document.body || (modal && modal.contains(el))) { opener = null; return; }
    var act = el.getAttribute('data-act');
    opener = { el: el, sel: act ? '[data-act="' + act + '"]' + (el.getAttribute('data-id') ? '[data-id="' + el.getAttribute('data-id') + '"]' : '') : null };
  }
  var focusAfterRender = null; // a selector, when a rebuild may follow the close
  function focusEl(el) {
    if (el && el.focus) { try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); } }
  }
  function restoreFocus() {
    var o = opener;
    opener = null;
    if (!o) return;
    focusEl(o.el && o.el.isConnected ? o.el : (o.sel && root ? root.querySelector(o.sel) : null));
    focusAfterRender = o.sel;
  }

  function renderModal() {
    var wasOpen = !!modal && !modal.hidden;
    if (!wasOpen && (state.entry || state.picker)) rememberOpener();
    drawModal();
    var isOpen = !!modal && !modal.hidden;
    if (wasOpen && !isOpen) restoreFocus();
    if (wasOpen !== isOpen) modalHistory(isOpen);
  }

  // An open pop-up is its own history entry, so the phone's Back button
  // closes it (popstate, at the end of this file) instead of changing the
  // page behind it. Closing it any other way steps back over that entry.
  function modalHistory(open) {
    var h = window.history;
    if (!h || !h.pushState) return;
    if (open) {
      try { h.pushState({ hubView: state.view, hubModal: true }, '', window.location.href); } catch (e) { /* not essential */ }
    } else if (h.state && h.state.hubModal) {
      h.back();
    }
  }

  function drawModal() {
    var e = state.entry;
    if (!e && state.picker) {
      ensureModal().innerHTML = pickerHtml();
      modal.hidden = false;
      document.documentElement.classList.add('hub-modal-open');
      return;
    }
    if (!e) {
      if (modal) { modal.hidden = true; modal.innerHTML = ''; }
      document.documentElement.classList.remove('hub-modal-open');
      return;
    }
    var m = D.matchById[e.matchId];
    var gv = m && gameView(m);
    if (!gv) { state.entry = null; drawModal(); return; }
    var a = esc(e.nameA);
    var b = esc(e.nameB);
    var label = gv.row.stage === 'pool' || gv.row.stage === 'swiss' ? nextGameLabel(gv) : gameTitle(gv.bracketId);
    // Your team's name is orange, and the pop-up's accents follow: orange on
    // your game, blue (the app's colour) on anyone else's.
    var meA = !!state.myTeam && isMe(gv.teamA), meB = !!state.myTeam && isMe(gv.teamB);
    var you = '<span class="hub-sr"> (your team)</span>';
    ensureModal().innerHTML = '<div class="hub-modal-card' + (meA || meB ? ' is-mine' : '') + '" id="hub-entry">' +
      '<h3 id="hub-modal-title">' + (gv.scoreA !== null ? 'Edit score' : 'Enter score') + '</h3>' +
      '<p class="hub-muted hub-modal-sub">' + esc(label) + '</p>' +
      // A saved score is about to be replaced: say which one.
      (gv.scoreA !== null ? '<p class="hub-entry-replace">Replacing the saved score, ' + gv.scoreA + '\u2013' + gv.scoreB + '.' +
        // Players can't clear a score, only the host can. (One still waiting
        // to send isn't on the host page yet.)
        (gv.row.pending ? '' : '<span class="hub-entry-wrong">Wrong game? Ask the host to clear it.</span>') + '</p>' : '') +
      '<div class="hub-entry-scores">' +
        '<label><span class="hub-name' + (meA ? ' is-me' : '') + '">' + a + (meA ? you : '') + '</span><input id="hub-sa" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="' + esc(e.a) + '"></label>' +
        '<label><span class="hub-name' + (meB ? ' is-me' : '') + '">' + b + (meB ? you : '') + '</span><input id="hub-sb" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="' + esc(e.b) + '"></label>' +
      '</div>' +
      '<p class="hub-entry-rule">To 21. Overtime ends at a 2-point lead (23-21). Forfeit: 21-0.</p>' +
      (e.needCode ? '<input id="hub-code" class="hub-code" type="text" autocomplete="off" autocapitalize="characters" placeholder="Event code" aria-label="Event code" value="' + esc(e.code) + '">' : '') +
      '<div class="hub-entry-msg" id="hub-entry-msg" aria-live="polite"></div>' +
      '<div class="hub-entry-actions">' +
        '<button type="button" class="hub-btn hub-btn-score hub-btn-wide" id="hub-save" data-act="save" aria-describedby="hub-entry-msg">Save score</button>' +
        '<button type="button" class="hub-btn hub-btn-wide" data-act="cancel">Cancel</button>' +
      '</div></div>';
    modal.hidden = false;
    document.documentElement.classList.add('hub-modal-open');
    updateEntryUI();
  }

  // Has the score pop-up been changed since it opened?
  function entryTyped() {
    var e = state.entry;
    return !!e && (e.a !== e.a0 || e.b !== e.b0);
  }

  function entryValues() {
    var e = state.entry;
    var a = /^\d{1,3}$/.test(e.a.trim()) ? parseInt(e.a, 10) : null;
    var b = /^\d{1,3}$/.test(e.b.trim()) ? parseInt(e.b, 10) : null;
    return { a: a, b: b, ready: a !== null && b !== null };
  }

  function updateEntryUI() {
    var e = state.entry;
    if (!e) return;
    var msg = document.getElementById('hub-entry-msg');
    var save = document.getElementById('hub-save');
    if (!msg || !save) return;
    var v = entryValues();
    var text = e.message || '';
    var cls = e.message ? 'is-bad' : '';
    var valid = false;
    if (v.ready) {
      var r = L.validateScore(v.a, v.b);
      valid = r.valid;
      if (!e.message) {
        if (r.valid) { text = (r.winner === 'a' ? e.nameA : e.nameB) + ' win ' + Math.max(v.a, v.b) + '–' + Math.min(v.a, v.b); cls = 'is-good'; }
        // A one-digit box may still be mid-typing (the "2" of 23-21), so
        // hold the error until both have two digits, a box is left, or Save.
        else if (e.checked || (e.a.trim().length > 1 && e.b.trim().length > 1)) { text = r.reason; cls = 'is-bad'; }
        // Held back while typing (the reason may be about a half-typed
        // number), so say quietly why Save is off without calling it wrong.
        else { text = 'Save turns on once the score is a finished game.'; cls = 'is-hint'; }
      }
    } else if (!e.message && [e.a, e.b].some(function (x) { return x.trim() && !/^\d{1,3}$/.test(x.trim()); })) {
      text = 'Each score is a number, like 21.';
      cls = 'is-bad';
    }
    var codeOk = !e.needCode || e.code.trim().length > 0;
    if (valid && !codeOk && !e.message) text += '. Enter the event code to save.';
    msg.textContent = text;
    msg.className = 'hub-entry-msg ' + cls;
    save.disabled = !(valid && codeOk) || e.busy;
    save.textContent = e.busy ? 'Saving…' : 'Save score';
  }

  function openEntry(matchId) {
    var m = D.matchById[matchId];
    var gv = m && gameView(m);
    if (!gv || entryBlock(gv)) return;
    var stored = lsGet(KEYS.code);
    var a0 = gv.scoreA !== null ? String(gv.scoreA) : '';
    var b0 = gv.scoreB !== null ? String(gv.scoreB) : '';
    // What the player is looking at: the saved score, or for one still
    // waiting to send, the score it was meant to replace.
    var waiting = state.queue.filter(function (it) { return it.matchId === matchId; })[0];
    var saved = state.matches.filter(function (x) { return x.id === matchId; })[0] || {};
    var seen = waiting ? waiting.seen || [null, null] : [saved.score_a, saved.score_b];
    state.entry = {
      matchId: matchId,
      a: a0,
      b: b0,
      a0: a0,
      b0: b0,
      seen: seen,
      code: stored || '',
      needCode: !stored,
      nameA: teamName(gv.teamA),
      nameB: teamName(gv.teamB),
      message: '',
      checked: false,
      busy: false
    };
    renderModal();
    var el = document.getElementById('hub-sa');
    if (el) { el.focus(); el.select(); }
  }

  function closeModal() {
    if (state.entry) closeEntry(); else if (state.picker) closePicker();
  }

  function closeEntry() {
    var wasDeferred = state.deferred;
    state.entry = null;
    state.deferred = false;
    renderModal();
    if (wasDeferred) render();
  }

  function saveEntry() {
    var e = state.entry;
    var v = entryValues();
    if (e && v.ready && !e.checked) { e.checked = true; updateEntryUI(); }
    if (!e || e.busy || !v.ready || !L.validateScore(v.a, v.b).valid) return;
    var code = e.code.trim();
    if (!code) { e.message = 'Enter the event code.'; e.needCode = true; renderModal(); return; }
    var item = { matchId: e.matchId, a: v.a, b: v.b, code: code, ts: Date.now() };
    e.busy = true;
    e.message = '';
    updateEntryUI();
    // Let a send in progress finish first: it may be this game's waiting score.
    (flushing || Promise.resolve()).then(function () {
      item.seen = e.seen;
      return sendScore(item, true);
    }).then(function (res) {
      if (res.status === 'ok') {
        var line = (v.a > v.b ? e.nameA : e.nameB) + ' win ' + Math.max(v.a, v.b) + '\u2013' + Math.min(v.a, v.b);
        state.entry = null;
        state.deferred = false;
        renderModal();
        render();
        toast('Saved.', line, item.matchId);
      } else if (res.status !== 'rejected') {
        // No signal, or the database is down: keep the score on this phone
        // and keep trying.
        removeFromQueue(item.matchId);
        state.queue.push(item);
        saveQueue();
        waitingNotice(res.status);
        state.entry = null;
        renderModal();
        render();
        // The notice is at the top of the page; this shows where you are.
        if (res.status === 'network') toast('Not sent yet: no signal.', 'Kept on this phone. It sends when you\'re back online.', null, true);
        else toast('Not sent yet: the database isn\'t answering.', 'Kept on this phone. It keeps trying.', null, true);
      } else {
        e.busy = false;
        e.message = res.message;
        if (res.code === 'score_changed') {
          // Now they've seen it, so saving again is a choice, not an accident.
          e.seen = [res.match.score_a, res.match.score_b];
          removeFromQueue(item.matchId);
          D = derive(); // the pop-up names the score being replaced
          e.message = changedText(res.match) + ' Save again to replace it with yours.';
        }
        if (res.code === 'bad_code') { e.needCode = true; e.message = res.message + ' ' + CODE_HINT; }
        // Re-render so the event code box appears after a wrong code, with
        // what was typed still in it and selected, ready to fix.
        renderModal();
        var box = res.code === 'bad_code' && document.getElementById('hub-code');
        if (box) { focusEl(box); box.select(); }
      }
    });
  }

  // ----------------------------------------------------------- event code

  var CODE_HINT = 'Check the code with the host.';
  var NO_CODE_MSG = 'Score entry isn\'t set up yet: the host hasn\'t set an event code for this tournament. Let the host know.';

  // A link like https://site/?code=ABC123#hub (from the host's QR code)
  // stores the code on this phone, then removes it from the address bar.
  function takeCodeFromUrl() {
    var m = /[?&]code=([^&#]*)/.exec(window.location.search);
    if (!m) return;
    var code = '';
    try { code = decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch (e) { code = ''; }
    if (code) {
      if (lsGet(KEYS.code) !== code) notice('Score entry is unlocked on this phone.', false);
      lsSet(KEYS.code, code);
      state.askTeam = true;
      state.view = 'home';
    }
    if (window.history && window.history.replaceState) {
      var rest = window.location.search.replace(/([?&])code=[^&#]*&?/, '$1').replace(/[?&]$/, '');
      window.history.replaceState(null, '', window.location.pathname + rest + window.location.hash);
    }
  }

  // ----------------------------------------------------------------- render

  function chipHtml() {
    var q = state.queue.length;
    // While there's no connection, say how old the scores on screen are.
    var asOf = state.error && state.updatedAt ? ' \u00b7 updated ' + esc(shortTime(state.updatedAt)) : '';
    if (q) {
      return '<span class="hub-chip is-warn">' + q + ' score' + (q > 1 ? 's' : '') + (asOf ? ' waiting' + asOf : ' waiting to send') + ' ' +
        '<button type="button" data-act="retry">Retry now</button></span>';
    }
    if (state.error) {
      return '<span class="hub-chip is-bad">' + esc(state.error) + asOf + ' <button type="button" data-act="refresh">Try again</button></span>';
    }
    var pulse = state.pulseUntil && Date.now() < state.pulseUntil;
    return '<span class="hub-chip"><span class="hub-live-dot' + (pulse ? ' is-pulse' : '') + '" aria-hidden="true"></span>' + esc(updatedText()) + '</span>';
  }

  function updatedText() {
    if (!state.updatedAt) return 'Live';
    var mins = Math.floor((Date.now() - state.updatedAt.getTime()) / 60000);
    if (mins < 1) return 'Updated just now';
    if (mins < 60) return 'Updated ' + mins + ' min ago';
    return 'Updated at ' + clockTime(state.updatedAt);
  }

  function updateChip() {
    var el = document.getElementById('hub-chip');
    if (el) el.innerHTML = chipHtml();
  }

  // Your team is shown in orange; screen readers hear "(your team)" after
  // its name instead.
  function markYourTeam() {
    if (!state.myTeam) return;
    var els = root.querySelectorAll('.is-me, tr.is-mine .hub-team');
    for (var i = 0; i < els.length; i++) {
      var el = els[i].querySelector('.hub-name') || els[i];
      if (el.querySelector('.hub-sr')) continue;
      var sr = document.createElement('span');
      sr.className = 'hub-sr';
      sr.textContent = ' (your team)';
      el.appendChild(sr);
    }
  }

  function render() {
    if (!root) return;
    if (state.loading) { root.innerHTML = '<p>Loading the tournament…</p>'; return; }
    D = derive();
    POOLS = D.pools || ALL_POOLS;
    var html = state.tournament ? banner() : '';
    html += '<div class="hub-bar"><div id="hub-chip">' + chipHtml() + '</div></div>';
    state.notices.forEach(function (n) {
      html += '<div class="hub-notice' + (n.error ? ' is-error' : '') + (n.seen ? '' : ' is-new') + '"><span>' + esc(n.text) +
        '</span><button type="button" data-act="dismiss" data-id="' + n.id + '">OK</button></div>';
    });
    if (!state.tournament) {
      showTabbar(false);
      root.innerHTML = html + (state.error
        ? '<p>Could not load the tournament. Check your connection and try again.</p>'
        : '<p>No tournament is active right now. Check back soon!</p>');
      return;
    }
    html += navHtml();
    var dir = state.anim.view;
    html += '<div class="hub-view' + (dir ? (dir > 0 ? ' is-enter-next' : ' is-enter-prev') : '') + '">';
    // A view left over from a tournament of the other format.
    if (isSwiss() && ALL_POOLS.indexOf(state.view) >= 0) state.view = 'swiss';
    if (!isSwiss() && state.view === 'swiss') state.view = defaultPool();
    if (ALL_POOLS.indexOf(state.view) >= 0 && POOLS.indexOf(state.view) < 0 && !isSwiss()) state.view = defaultPool();
    if (state.view === 'fours' && !isCaptains()) state.view = 'home';
    if (state.view === 'home') html += renderHome();
    else if (state.view === 'swiss') html += renderSwiss();
    else if (state.view === 'fours') html += renderFours();
    else if (POOLS.indexOf(state.view) >= 0) html += renderPool(state.view);
    else if (state.view === 'brackets') html += renderBrackets();
    else html += renderTeam();
    root.innerHTML = html + '</div>';
    markYourTeam();
    renderTabbar();
    drawSwissLines();
    fitNames();
    slideThumbs();
    flashScores();
    flashRoad();
    state.notices.forEach(function (n) { n.seen = true; });
    state.anim.view = 0;
    state.anim.step = null;
    if (state.entry) renderModal();
    // The rebuild replaced the element that had focus: give it to the new copy.
    if (focusAfterRender) {
      var a = document.activeElement;
      if (!a || a === document.body || !a.isConnected) focusEl(root.querySelector(focusAfterRender));
      focusAfterRender = null;
    }
  }

  // ---------------------------------------------------------------- motion
  //
  // The page is rebuilt on every live update, so each animation is tied to
  // the change that should trigger it, never to the rebuild itself.

  var reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  // The highlight starts where it was and slides to the new selection.
  function slideThumbs() {
    [['seg', '.hub-seg-thumb'], ['chip', '.hub-chip-thumb']].forEach(function (k) {
      var els = document.querySelectorAll(k[1]);
      Array.prototype.forEach.call(els, function (el) {
        var to = el.getAttribute('data-to');
        if (to === null) return;
        void el.offsetWidth;
        el.style.setProperty('--i', to);
      });
    });
  }

  // A score that changed since the last look (yours or a live update) glows once.
  function flashScores() {
    var seen = {};
    state.matches.forEach(function (m) { if (hasScore(m)) seen[m.id] = m.score_a + '-' + m.score_b; });
    var before = state.scoreSeen;
    state.scoreSeen = seen;
    if (!before || reduceMotion.matches) return;
    Object.keys(seen).forEach(function (id) {
      if (before[id] === seen[id]) return;
      Array.prototype.forEach.call(root.querySelectorAll('[data-mid="' + id + '"]'), function (el) {
        el.classList.add('is-fresh');
      });
    });
  }

  // -------------------------------------------------------------- navigation
  //
  // Four sections in one segmented control; Pools adds a row of pool chips.
  // The bar sticks to the top of the screen while scrolling.

  var SECTIONS = [['home', 'Home', 'fa-home'], ['pools', 'Pools', 'fa-list-ol'], ['brackets', 'Brackets', 'fa-sitemap'], ['team', 'My team', 'fa-user']];
  var phoneMq = window.matchMedia ? window.matchMedia('(max-width: 736px)') : { matches: false };
  var tabbar = null;

  function sections() {
    // Draw & Captains: one bracket before the draft; then the 4s take the
    // second tab and the doubles (bracket and pools) move under "2s".
    if (draftStarted()) return [SECTIONS[0], ['fours', '4s', 'fa-users'], ['brackets', '2s', 'fa-sitemap'], SECTIONS[3]];
    if (isCaptains()) return SECTIONS.map(function (it) { return it[0] === 'brackets' ? ['brackets', 'Bracket', it[2]] : it; });
    if (!isSwiss()) return SECTIONS;
    return SECTIONS.map(function (it) { return it[0] === 'pools' ? ['swiss', 'Swiss', it[2]] : it; });
  }

  function sectionIndex(view) {
    if (draftStarted() && POOLS.indexOf(view) >= 0) return 2;
    if (POOLS.indexOf(view) >= 0 || view === 'swiss' || view === 'fours') return 1;
    for (var i = 0; i < SECTIONS.length; i++) if (SECTIONS[i][0] === view) return i;
    return 0;
  }

  // The thumb is drawn at the old position (--i) and moved to data-to after
  // the page is built, so the browser animates the slide.
  // inBar: the phone's bottom bar. There, on a pool page, the Pools tab
  // names the pool and opens a short list of the four (S2), in place of a
  // second bar of pool buttons.
  function segHtml(withIcons, inBar) {
    var cur = sectionIndex(state.view);
    // From any page the Pools tab opens the list, so any pool is two taps away.
    var poolHere = inBar && !isSwiss() && !draftStarted();
    var inPool = POOLS.indexOf(state.view) >= 0;
    var from = state.anim.seg === null ? cur : state.anim.seg;
    var html = '<div class="hub-seg' + (withIcons ? ' has-icons' : '') + '">' +
      '<span class="hub-seg-thumb" aria-hidden="true" style="--i:' + from + '"' + (from !== cur ? ' data-to="' + cur + '"' : '') + '></span>';
    sections().forEach(function (it, i) {
      var on = i === cur;
      if (poolHere && it[0] === 'pools') {
        html += '<button type="button" class="hub-seg-item is-pool' + (inPool ? ' is-active' : '') + '" data-act="pool-menu"' + (inPool ? ' aria-current="page"' : '') + ' aria-expanded="' +
          (state.poolMenu ? 'true' : 'false') + '" aria-controls="hub-pool-menu" aria-label="' + (inPool ? 'Pool ' + state.view + ': choose a pool' : 'Pools: choose a pool') + '">' +
          '<span class="hub-seg-label">' + (inPool ? 'Pool ' + state.view : 'Pools') + '</span><span class="fa fa-angle-' + (state.poolMenu ? 'down' : 'up') + ' hub-seg-caret" aria-hidden="true"></span></button>';
        return;
      }
      html += '<button type="button" class="hub-seg-item' + (on ? ' is-active' : '') + '" data-act="tab" data-view="' + it[0] + '"' +
        (on ? ' aria-current="page"' : '') + '>' +
        (withIcons ? '<span class="fa ' + it[2] + '" aria-hidden="true"></span>' : '') +
        '<span class="hub-seg-label">' + it[1] + '</span></button>';
    });
    return html + '</div>';
  }

  function navHtml() {
    var inPool = POOLS.indexOf(state.view) >= 0;
    var phone = phoneMq.matches;
    var html = '<div id="hub-navmark"></div>';
    if (phone) return html; // phones: everything is in the bottom bar
    html += '<nav class="hub-nav" id="hub-nav" aria-label="Tournament Hub">' + segHtml(false);
    if (inPool && !draftStarted()) html += chipsHtml();
    return html + '</nav>';
  }

  // Pool A-D: on computers a row of chips under the bar. (Phones use the
  // pool list in the bottom bar, poolMenuHtml.)
  function chipsHtml() {
    var cur = POOLS.indexOf(state.view);
    var from = state.anim.chip === null ? cur : state.anim.chip;
    var html = '<div class="hub-chips" role="group" aria-label="Pools">' +
      '<span class="hub-chip-thumb" aria-hidden="true" style="--i:' + from + '"' + (from !== cur ? ' data-to="' + cur + '"' : '') + '></span>';
    POOLS.forEach(function (p) {
      var on = state.view === p;
      html += '<button type="button" class="hub-chip-pool' + (on ? ' is-active' : '') + '" data-act="tab" data-view="' + p + '"' +
        (on ? ' aria-current="page"' : '') + '>Pool ' + p + '</button>';
    });
    return html + '</div>';
  }

  // The list the phone's Pools tab opens: each pool with its court and how
  // far along it is.
  function poolMenuHtml() {
    var html = '<div class="hub-pool-menu" id="hub-pool-menu" role="group" aria-label="Pools">';
    var team = state.myTeam && D.teamById[state.myTeam];
    POOLS.forEach(function (p) {
      var on = state.view === p, mine = !!team && team.pool === p;
      var ms = D.poolMatches[p] || [];
      var court = (ms[0] && ms[0].court) || POOLS.indexOf(p) + 1;
      html += '<button type="button" class="hub-pool-menu-item' + (on ? ' is-active' : '') + '" data-act="tab" data-view="' + p + '"' +
        (on ? ' aria-current="page"' : '') + '><span class="hub-pool-menu-name' + (mine ? ' is-mine' : '') + '">Pool ' + p +
        (mine ? '<span class="hub-sr"> (your pool)</span>' : '') + '</span> ' +
        '<span class="hub-pool-menu-info">Court ' + court + ' · ' + ms.filter(hasScore).length + ' of ' + ms.length + ' played</span></button>';
    });
    return html + '</div>';
  }

  function setPoolMenu(on) {
    if (!!state.poolMenu === on) return;
    state.poolMenu = on;
    renderTabbar();
    var el = tabbar && (on ? tabbar.querySelector('.hub-pool-menu-item.is-active') || tabbar.querySelector('.hub-pool-menu-item') : tabbar.querySelector('.hub-seg-item.is-pool'));
    focusEl(el);
  }

  // Phones: the four sections live in a bar floating at the bottom of the
  // screen. It sits outside the hub card (which is transformed, so fixed
  // positioning inside it would not stick to the screen), like the pop-ups.
  function ensureTabbar() {
    if (tabbar) return tabbar;
    tabbar = document.createElement('nav');
    tabbar.className = 'hub hub-tabbar';
    tabbar.setAttribute('aria-label', 'Tournament Hub');
    tabbar.hidden = true;
    // First on the page, so keyboard users reach the sections before the
    // hub's content (it is fixed to the bottom of the screen either way).
    document.body.insertBefore(tabbar, document.body.firstChild);
    tabbar.addEventListener('click', function (ev) {
      ev.stopPropagation(); // the template closes the hub on outside clicks
      onClick(ev);
    });
    return tabbar;
  }

  function showTabbar(on) {
    if (!on && !tabbar) return;
    ensureTabbar().hidden = !on;
    document.documentElement.classList.toggle('hub-tabbar-on', on);
    if (!on) tabbar.innerHTML = '';
  }

  function renderTabbar() {
    var on = state.open && phoneMq.matches && !!state.tournament;
    if (!on || isSwiss() || draftStarted()) state.poolMenu = false;
    showTabbar(on);
    if (on) tabbar.innerHTML = (state.poolMenu ? poolMenuHtml() : '') + segHtml(false, true);
  }

  // On a phone the hub card nearly fills the screen, so a tap on the thin
  // edge beside it is a slip, not a request to leave: the template closes an
  // article on any click that reaches <body>, so stop those here while the
  // hub is open. The × (and Escape) still close it.
  var wrapperEl = document.getElementById('wrapper');
  if (wrapperEl) wrapperEl.addEventListener('click', function (ev) {
    if (state.open && phoneMq.matches) ev.stopPropagation();
  });

  // An open definition closes on a tap anywhere else, or on Escape.
  document.addEventListener('click', function (ev) {
    if (!ev.target.closest || !ev.target.closest('.hub-q')) closeTerms();
  }, true);
  window.addEventListener('keyup', function (ev) {
    if ((ev.key === 'Escape' || ev.keyCode === 27) && root && root.querySelector('.hub-q[aria-expanded="true"]')) {
      ev.stopImmediatePropagation();
      closeTerms();
    }
  }, true);

  // The pool list closes on a tap anywhere else, or on Escape.
  document.addEventListener('click', function (ev) {
    if (state.poolMenu && tabbar && !tabbar.contains(ev.target)) setPoolMenu(false);
  }, true);
  window.addEventListener('keyup', function (ev) {
    if (state.poolMenu && (ev.key === 'Escape' || ev.keyCode === 27)) {
      ev.stopImmediatePropagation();
      setPoolMenu(false);
    }
  }, true);

  if (phoneMq.addEventListener) phoneMq.addEventListener('change', function () { if (state.open) render(); });
  else if (phoneMq.addListener) phoneMq.addListener(function () { if (state.open) render(); });

  // Pools opens on your team's pool, else the last pool you looked at, else A.
  function defaultPool() {
    var t = state.myTeam && D && D.teamById[state.myTeam];
    if (t && POOLS.indexOf(t.pool) >= 0) return t.pool;
    return state.lastPool || 'A';
  }

  // fromHistory: the back or forward button brought us here, so don't add
  // another history entry.
  function goTo(view, fromHistory) {
    if (view === 'pools') view = isSwiss() ? 'swiss' : POOLS.indexOf(state.view) >= 0 ? state.view : defaultPool();
    if (view === state.view) return;
    // Each hub page is its own history entry (same #hub address, the page
    // kept in history.state), so Back steps through the hub, and a reloaded
    // tab opens where it was.
    if (!fromHistory && window.history && window.history.pushState) {
      try { window.history.pushState({ hubView: view }, '', window.location.href); } catch (e) { /* not essential */ }
    }
    if (POOLS.indexOf(view) >= 0) state.lastPool = view;
    var fromSec = sectionIndex(state.view);
    var toSec = sectionIndex(view);
    var fromPool = POOLS.indexOf(state.view);
    var toPool = POOLS.indexOf(view);
    state.anim.seg = fromSec;
    state.anim.chip = fromPool >= 0 && toPool >= 0 ? fromPool : null;
    // Content slides in from the side you're heading towards.
    var a = fromSec !== toSec ? [fromSec, toSec] : [fromPool, toPool];
    state.anim.view = reduceMotion.matches ? 0 : (a[1] > a[0] ? 1 : -1);
    // If you scrolled down, start the new section at the top.
    var mark = document.getElementById('hub-navmark');
    var scrolled = mark && mark.getBoundingClientRect().top < 0;
    state.view = view;
    render();
    state.anim.seg = null;
    state.anim.chip = null;
    if (scrolled) {
      var top = document.getElementById('hub-navmark').getBoundingClientRect().top + window.pageYOffset;
      window.scrollTo(0, Math.max(0, top - 1));
    }
  }

  // ----------------------------------------------------------------- events

  function onClick(ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-act]') : null;
    // Tapping anywhere on a game row that can be scored opens the score pop-up
    // (the Score / edit button stays the keyboard target).
    if (!btn && ev.target.closest) {
      var row = ev.target.closest('.hub-game.is-open');
      if (row && root.contains(row)) btn = row.querySelector('[data-act="open"]');
    }
    if (!btn || !(root.contains(btn) || (modal && modal.contains(btn)) || (tabbar && tabbar.contains(btn)))) return;
    var act = btn.getAttribute('data-act');
    if (act === 'tab') {
      state.poolMenu = false;
      var roadKey = btn.getAttribute('data-road-open');
      if (roadKey) { state.roadOpen[roadKey] = true; state.roadTeam = null; }
      goTo(btn.getAttribute('data-view'));
      renderTabbar();
      if (roadKey && arriveRoad(roadKey)) return;
      var to = btn.getAttribute('data-scroll') && root.querySelector(btn.getAttribute('data-scroll'));
      // Opening the Swiss tab: bring your latest game into view.
      if (!to && state.view === 'swiss') {
        var mineCards = root.querySelectorAll('.hub-sw .hub-tree-card.is-mine');
        to = mineCards.length ? mineCards[mineCards.length - 1] : null;
      }
      if (to) to.scrollIntoView({ block: 'center' });
    } else if (act === 'pool-menu') {
      setPoolMenu(!state.poolMenu);
    } else if (act === 'open') {
      openEntry(btn.getAttribute('data-id'));
    } else if (act === 'cancel') {
      closeEntry();
    } else if (act === 'save') {
      saveEntry();
    } else if (act === 'define') {
      var open = btn.getAttribute('aria-expanded') !== 'true';
      closeTerms(btn);
      btn.setAttribute('aria-expanded', String(open));
      var def = document.getElementById(btn.getAttribute('aria-controls'));
      if (def) def.hidden = !open;
    } else if (act === 'road-toggle') {
      var rk = btn.closest('[data-road]').getAttribute('data-road');
      state.roadOpen[rk] = !state.roadOpen[rk];
      render();
    } else if (act === 'road-pick') {
      var pk = btn.closest('[data-road]').getAttribute('data-road');
      state.roadPicks[pk] = state.roadPicks[pk] || {};
      state.roadPicks[pk][btn.getAttribute('data-game')] = btn.getAttribute('data-w');
      state.roadPoints = null;
      focusAfterRender = '[data-act="road-pick"][data-game="' + btn.getAttribute('data-game').replace(/"/g, '') + '"][data-w="' + btn.getAttribute('data-w').replace(/"/g, '') + '"]';
      render();
      // The answer below changed: glow its first line once, and read it out.
      var ansEl = null;
      Array.prototype.forEach.call(root.querySelectorAll('[data-road]'), function (el) { if (el.getAttribute('data-road') === pk) ansEl = el.querySelector('.hub-road-ans'); });
      if (ansEl) {
        if (!reduceMotion.matches && ansEl.firstElementChild) ansEl.firstElementChild.classList.add('is-fresh');
        announce(ansEl.textContent.replace(/\s+/g, ' ').trim());
      }
    } else if (act === 'road-more') {
      var mk = btn.closest('[data-road]').getAttribute('data-road');
      var mid = btn.getAttribute('data-id');
      state.roadMore[mk] = state.roadMore[mk] || {};
      state.roadMore[mk][mid] = !state.roadMore[mk][mid];
      focusAfterRender = '[data-act="road-more"][data-id="' + mid.replace(/"/g, '') + '"]';
      render();
    } else if (act === 'road-points') {
      var tk = btn.closest('[data-road]').getAttribute('data-road');
      var tid2 = btn.getAttribute('data-id');
      state.roadPoints = state.roadPoints && state.roadPoints.key === tk && state.roadPoints.id === tid2 ? null : { key: tk, id: tid2 };
      focusAfterRender = '[data-act="road-points"][data-id="' + tid2.replace(/"/g, '') + '"]';
      render();
    } else if (act === 'road-team') {
      var tid = btn.getAttribute('data-id');
      state.roadTeam = tid ? { pool: btn.getAttribute('data-pool'), id: tid } : null;
      if (tid) state.roadOpen[btn.getAttribute('data-pool') + '|' + tid] = true;
      render();
    } else if (act === 'left-toggle') {
      var lp = btn.getAttribute('data-pool');
      state.showAllLeft[lp] = !state.showAllLeft[lp];
      render();
    } else if (act === 'results-sort') {
      lsSet(KEYS.sort, btn.getAttribute('data-sort') === 'team' ? 'team' : 'order');
      render();
    } else if (act === 'bracket-step') {
      var kind = btn.getAttribute('data-kind');
      var dir = parseInt(btn.getAttribute('data-dir'), 10);
      if (kind === 'swiss') {
        state.bracketStart.swiss = Math.max(0, Math.min(SWISS_COLS.length - 2, swissStart() + dir));
      } else {
        var cols = treeColumns(kind);
        state.bracketStart[kind] = Math.max(0, Math.min(cols.length - 2, bracketStart(kind, cols) + dir));
      }
      state.anim.step = { kind: kind, dir: dir };
      render();
    } else if (act === 'picker-open') {
      openPicker(false);
    } else if (act === 'picker-close') {
      closePicker();
    } else if (act === 'pick-team') {
      chooseTeam(btn.getAttribute('data-id'));
    } else if (act === 'pick-player') {
      choosePlayer(btn.getAttribute('data-id'));
    } else if (act === 'retry') {
      flushQueue();
    } else if (act === 'refresh') {
      refresh();
    } else if (act === 'dismiss') {
      var id = btn.getAttribute('data-id');
      state.notices = state.notices.filter(function (n) { return String(n.id) !== id; });
      render();
    }
  }

  function onInput(ev) {
    var id = ev.target.id;
    var e = state.entry;
    if (!e) return;
    if (id === 'hub-sa') e.a = ev.target.value;
    else if (id === 'hub-sb') e.b = ev.target.value;
    else if (id === 'hub-code') e.code = ev.target.value;
    else return;
    e.message = '';
    if (id !== 'hub-code') e.checked = false; // typing again: hold errors again
    updateEntryUI();
    // Phone number pads have no Return key: after two digits in the first
    // box, go on to the second (only while it is still empty).
    if (id === 'hub-sa' && /^\d{2}$/.test(e.a) && !e.b) {
      var sb = document.getElementById('hub-sb');
      if (sb) sb.focus();
    }
  }

  function onKeydown(ev) {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.classList && (ev.target.classList.contains('hub-tree-card') || ev.target.classList.contains('hub-sl') || ev.target.classList.contains('hub-tb-game')) && ev.target.getAttribute('data-act') === 'open') {
      ev.preventDefault();
      openEntry(ev.target.getAttribute('data-id'));
      return;
    }
    if (ev.key !== 'Enter') return;
    if (state.entry && /^hub-(sa|sb|code)$/.test(ev.target.id)) {
      ev.preventDefault();
      saveEntry();
    }
  }

  // --------------------------------------------------------------- lifecycle

  function startHub() {
    root = document.getElementById('hub-root');
    if (!root) return;
    if (!listening) {
      listening = true;
      root.addEventListener('click', onClick);
      root.addEventListener('input', onInput);
      root.addEventListener('keydown', onKeydown);
      // <details> toggles don't bubble; catch them on the way down.
      root.addEventListener('toggle', function (ev) {
        if (ev.target.getAttribute && ev.target.getAttribute('data-how')) state.howOpen = ev.target.open;
      }, true);
      window.addEventListener('online', function () { if (state.open) { flushQueue(); refresh(); } });
      document.addEventListener('visibilitychange', function () {
        if (state.open && document.visibilityState === 'visible') { updateChip(); refresh(); }
      });
    }
    loadQueue();
    takeCodeFromUrl();
    var hs = window.history && window.history.state;
    if (hs && hs.hubView && !hs.hubModal) state.view = hs.hubView;
    else if (window.history && window.history.replaceState) {
      // (Reloading with a pop-up open lands here too: it's closed now.)
      if (hs && hs.hubView) state.view = hs.hubView;
      try { window.history.replaceState({ hubView: state.view }, '', window.location.href); } catch (e) { /* not essential */ }
    }
    state.myTeam = lsGet(KEYS.team);
    state.myPlayer = lsGet(KEYS.player);
    syncMe();
    state.loading = !state.tournament;
    render();
    flushQueue();
    refresh();
    clearInterval(pollTimer);
    clearInterval(retryTimer);
    pollTimer = setInterval(function () {
      if (document.visibilityState === 'hidden') return;
      updateChip(); // keeps "Updated 2 min ago" true while a check is slow
      refresh();
    }, POLL_MS);
    retryTimer = setInterval(flushQueue, RETRY_MS);
  }

  function stopHub() {
    clearInterval(pollTimer);
    clearInterval(retryTimer);
    state.entry = null;
    state.picker = null;
    state.deferred = false;
    renderModal();
    showTabbar(false);
  }

  function onHash() {
    var shouldOpen = window.location.hash === '#hub';
    if (shouldOpen && !state.open) { state.open = true; startHub(); }
    else if (!shouldOpen && state.open) { state.open = false; stopHub(); }
  }

  window.addEventListener('hashchange', onHash);
  // Back / forward between hub pages.
  window.addEventListener('popstate', function (ev) {
    if (!state.open || window.location.hash !== '#hub') return;
    var v = ev.state && ev.state.hubView;
    if (!v) return;
    if ((state.entry || state.picker) && !ev.state.hubModal) closeModal();
    state.poolMenu = false;
    goTo(v, true);
    renderTabbar();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onHash);
  else onHash();

  // Exposed for tests only.
  window.__hub = { state: state, refresh: refresh, flushQueue: flushQueue, render: render };
})();
