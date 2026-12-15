/*
 * Tournament Hub (front end)
 *
 * Lives inside the #hub article of index.html. Talks to Supabase with plain
 * fetch (no libraries): reads through the REST API and writes scores through the
 * submit_score function. Standings, tiebreakers and brackets come from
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
  var POOLS = ['A', 'B', 'C', 'D'];
  var KEYS = { team: 'sdvb_team', code: 'sdvb_code', name: 'sdvb_name', queue: 'sdvb_queue' };

  var state = {
    open: false,
    loading: true,
    error: null,
    tournament: null,
    teams: [],
    matches: [],
    manual: { pool: {}, cross: {} },
    view: 'home',
    entry: null,
    notices: [],
    queue: [],
    updatedAt: null,
    myTeam: null,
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

  function hasScore(m) { return m.score_a !== null && m.score_a !== undefined; }

  function teamName(id) {
    var t = D && D.teamById[id];
    return t ? t.name : '';
  }

  var ROUND_TITLES = {
    winners: ['Round 1', 'Quarterfinals', 'Semifinals', 'Final'],
    losers: ['Quarterfinals', 'Semifinals', 'Final']
  };

  // "W-QF-2" -> "Quarterfinal 2", "W-R1-4" -> "Round 1, Game 4", "L-F" -> "Final"
  function gameTitle(id) {
    var p = id.split('-');
    var kind = p[0] === 'W' ? 'Winners ' : 'Losers ';
    if (p[1] === 'F') return kind + 'Final';
    if (p[1] === 'SF') return 'Semifinal ' + p[2];
    if (p[1] === 'QF') return 'Quarterfinal ' + p[2];
    if (p[1] === 'R1') return 'Round 1, Game ' + p[2];
    return id;
  }

  function slotLabel(side) {
    return side.seed ? 'Seed ' + side.seed : 'Winner of ' + gameTitle(side.winnerOf);
  }

  // ---------------------------------------------------------------- network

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
      clearTimeout(timer);
      if (!res.ok) {
        var err = new Error('HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }, function (err) {
      clearTimeout(timer);
      err.network = true;
      throw err;
    });
  }

  var MATCH_COLS = 'id,stage,pool,game_number,court,bracket_game,feeds_into,team_a,team_b,score_a,score_b,is_forfeit,edit_count';

  function loadAll() {
    return api('/rest/v1/tournaments?is_current=eq.true&select=id,name,event_date,status,pools_finalized,entry_open,locked&limit=1')
      .then(function (rows) {
        var t = rows[0] || null;
        if (!t) {
          return { tournament: null, teams: [], matches: [], manual: { pool: {}, cross: {} } };
        }
        var q = 'tournament_id=eq.' + t.id;
        var needTeams = !state.teams.length || state.polls % 12 === 0;
        var jobs = [
          api('/rest/v1/matches?' + q + '&select=' + MATCH_COLS),
          api('/rest/v1/manual_order?' + q + '&select=scope,team_id,order_no')
        ];
        if (needTeams) jobs.push(api('/rest/v1/teams?' + q + '&select=id,name,players,pool,slot'));
        return Promise.all(jobs).then(function (r) {
          var manual = { pool: {}, cross: {} };
          r[1].forEach(function (x) { manual[x.scope][x.team_id] = x.order_no; });
          return { tournament: t, matches: r[0], manual: manual, teams: needTeams ? r[2] : state.teams };
        });
      });
  }

  function refresh() {
    state.polls++;
    return loadAll().then(function (data) {
      state.error = null;
      state.loading = false;
      state.updatedAt = new Date();
      var sig = JSON.stringify(data);
      var changed = sig !== state.sig;
      state.sig = sig;
      state.tournament = data.tournament;
      state.teams = data.teams;
      state.matches = data.matches;
      state.manual = data.manual;
      if (state.myTeam && !state.teams.some(function (t) { return t.id === state.myTeam; })) {
        state.myTeam = null;
      }
      afterData(changed);
    }, function () {
      state.loading = false;
      state.error = 'Cannot reach the server.';
      afterData(true);
    });
  }

  function afterData(changed) {
    if (state.entry) {
      // Don't rebuild the page under someone who is typing a score.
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

  function notice(text, isError) {
    state.notices.push({ text: text, error: !!isError, id: Date.now() + Math.random() });
    if (state.notices.length > 3) state.notices.shift();
  }

  function mergeMatch(row) {
    state.matches = state.matches.map(function (m) { return m.id === row.id ? pickCols(row) : m; });
    state.sig = '';
  }
  function pickCols(row) {
    var out = {};
    MATCH_COLS.split(',').forEach(function (c) { out[c] = row[c]; });
    return out;
  }

  /**
   * Send one score. Resolves to 'ok', 'rejected' (server said no), or
   * 'network' (no signal; caller decides whether to queue).
   */
  function sendScore(item, interactive) {
    return api('/rest/v1/rpc/submit_score', {
      method: 'POST',
      body: {
        p_match_id: item.matchId,
        p_score_a: item.a,
        p_score_b: item.b,
        p_event_code: item.code,
        p_forfeit: !!item.forfeit,
        p_entered_by: item.by || null
      }
    }).then(function (r) {
      if (r && r.ok) {
        lsSet(KEYS.code, item.code);
        removeFromQueue(item.matchId);
        if (r.match) mergeMatch(r.match);
        return { status: 'ok' };
      }
      var msg = (r && r.message) || 'The score was not accepted.';
      if (r && r.error === 'bad_code') lsDel(KEYS.code);
      return { status: 'rejected', message: msg, code: r && r.error };
    }, function (err) {
      return { status: err.network ? 'network' : 'server', message: 'Server error. Please try again.' };
    });
  }

  var flushing = false;
  function flushQueue() {
    if (flushing || !state.queue.length) return Promise.resolve();
    flushing = true;
    var items = state.queue.slice();
    var chain = Promise.resolve();
    var stop = false;
    items.forEach(function (it) {
      chain = chain.then(function () {
        if (stop) return null;
        return sendScore(it, false).then(function (res) {
          if (res.status === 'rejected') {
            removeFromQueue(it.matchId);
            notice('A score you entered was not saved: ' + res.message, true);
          } else if (res.status !== 'ok') {
            stop = true;
          }
        });
      });
    });
    return chain.then(function () {
      flushing = false;
      if (!state.entry) render(); else updateChip();
    });
  }

  // ------------------------------------------------------------- derivation

  function derive() {
    var d = {
      teamById: {}, byPool: {}, poolMatches: {}, standings: {}, seeds: null,
      brackets: {}, bracketGames: {}, bracketRow: {}, matchById: {}, matches: []
    };
    POOLS.forEach(function (p) { d.byPool[p] = []; });
    state.teams.forEach(function (t) {
      d.teamById[t.id] = t;
      if (t.pool && d.byPool[t.pool]) d.byPool[t.pool].push(t);
    });
    POOLS.forEach(function (p) { d.byPool[p].sort(function (a, b) { return a.slot - b.slot; }); });

    var pending = {};
    state.queue.forEach(function (it) { pending[it.matchId] = it; });
    d.matches = state.matches.map(function (m) {
      var c = Object.assign({}, m);
      var it = pending[m.id];
      if (it) { c.score_a = it.a; c.score_b = it.b; c.is_forfeit = !!it.forfeit; c.pending = true; }
      return c;
    });
    d.matches.forEach(function (m) { d.matchById[m.id] = m; });

    var allRows = true;
    POOLS.forEach(function (p) {
      var ms = d.matches.filter(function (m) { return m.stage === 'pool' && m.pool === p; })
        .sort(function (a, b) { return a.game_number - b.game_number; });
      d.poolMatches[p] = ms;
      var ids = d.byPool[p].map(function (t) { return t.id; });
      try {
        d.standings[p] = L.poolStandings(ids, ms.map(function (m) {
          return { teamA: m.team_a, teamB: m.team_b, scoreA: m.score_a, scoreB: m.score_b };
        }), { manualOrder: state.manual.pool });
      } catch (e) {
        d.standings[p] = { rows: [], complete: false, provisional: true, needsManual: false, unresolvedGroups: [] };
      }
      if (d.standings[p].rows.length !== 5) allRows = false;
    });

    if (allRows) d.seeds = L.seedBrackets(d.standings, { manualOrder: state.manual.cross });

    var t = state.tournament;
    if (t && t.pools_finalized && d.seeds && d.seeds.ready) {
      ['winners', 'losers'].forEach(function (kind) {
        var results = {};
        d.matches.forEach(function (m) {
          if (m.stage !== kind) return;
          d.bracketRow[m.bracket_game] = m;
          if (hasScore(m)) results[m.bracket_game] = { scoreA: m.score_a, scoreB: m.score_b };
        });
        var b = L.buildBracket(kind, kind === 'winners' ? d.seeds.winnersSeeds : d.seeds.losersSeeds, d.seeds.poolOf);
        d.brackets[kind] = b;
        d.bracketGames[kind] = L.resolveBracket(b, results);
      });
    }
    return d;
  }

  // A pool game, or a resolved bracket game, as one uniform shape for display.
  function gameView(m) {
    if (m.stage === 'pool') {
      return { id: m.id, title: 'Game ' + m.game_number, teamA: m.team_a, teamB: m.team_b,
        labelA: '', labelB: '', scoreA: m.score_a, scoreB: m.score_b, row: m, status: hasScore(m) ? 'final' : 'ready' };
    }
    var g = null;
    (D.bracketGames[m.stage] || []).forEach(function (x) { if (x.id === m.bracket_game) g = x; });
    if (!g) return null;
    var tpl = L.bracketTemplate(m.stage).filter(function (x) { return x.id === g.id; })[0];
    return { id: m.id, title: gameTitle(g.id), teamA: g.teamA, teamB: g.teamB, labelA: slotLabel(tpl.a), labelB: slotLabel(tpl.b),
      scoreA: g.scoreA, scoreB: g.scoreB, row: m, status: g.status, bracketId: g.id, kind: m.stage };
  }

  function entryBlock(gv) {
    var t = state.tournament;
    if (t.locked || !t.entry_open) return 'Score entry is closed.';
    if (gv.row.stage === 'pool') return t.pools_finalized ? 'Pool play is finalized.' : null;
    if (gv.status === 'waiting') return 'Waiting on earlier games.';
    if (L.isGameLocked(D.brackets[gv.kind], D.bracketGames[gv.kind], gv.bracketId)) {
      return 'Locked: the next game has a score.';
    }
    return null;
  }

  // ------------------------------------------------------------------ views

  function tiebreakTag(row, complete) {
    if (!row.tiebreak) return '';
    if (row.tiebreak === 'unresolved') return '<span class="hub-tag is-warn">Tie: host to decide</span>';
    if (row.tiebreak === 'manual') return '<span class="hub-tag">Host decision</span>';
    if (row.tiebreak === 'head-to-head') return '<span class="hub-tag">Head-to-head</span>';
    return '<span class="hub-tag">Tied-team point diff</span>';
  }

  function standingsTable(p) {
    var st = D.standings[p];
    if (!st.rows.length) return '<p class="hub-muted">Teams for this pool have not been set up yet.</p>';
    var html = '<table class="hub-table"><thead><tr><th>#</th><th>Team</th><th class="num">W-L</th><th class="num">Diff</th></tr></thead><tbody>';
    st.rows.forEach(function (r) {
      var cls = (r.rank <= 3 ? 'hub-adv-w' : 'hub-adv-l') + (r.teamId === state.myTeam ? ' is-mine' : '');
      html += '<tr class="' + cls + '"><td>' + r.rank + '</td><td class="hub-team">' + esc(teamName(r.teamId)) +
        tiebreakTag(r, st.complete) + '</td><td class="num">' + r.w + '-' + r.l + '</td><td class="num">' +
        (r.diff > 0 ? '+' : '') + r.diff + '</td></tr>';
    });
    html += '</tbody></table>';
    var played = D.poolMatches[p].filter(hasScore).length;
    html += '<div class="hub-legend">' + played + ' of ' + D.poolMatches[p].length + ' games played' +
      (st.complete ? '' : ' (standings are provisional)') + '</div>';
    return html;
  }

  function banner() {
    var t = state.tournament;
    var label = { setup: 'Setting up', pool_play: 'Pool play', playoffs: 'Playoffs', complete: 'Final results' }[t.status] || t.status;
    if (t.locked) label = 'Final results';
    return '<div class="hub-banner">' + esc(t.name) + ' · ' + label + '</div>';
  }

  function champions() {
    var out = '';
    [['winners', 'Winners bracket champion'], ['losers', 'Losers bracket champion']].forEach(function (k) {
      (D.bracketGames[k[0]] || []).forEach(function (g) {
        if (g.id === (k[0] === 'winners' ? 'W-F' : 'L-F') && g.winner) {
          out += '<div class="hub-champ">' + k[1] + ': ' + esc(teamName(g.winner)) + '</div>';
        }
      });
    });
    return out;
  }

  // The next unplayed game for a team: pool first, then bracket.
  function nextGameFor(teamId) {
    var i;
    var t = D.teamById[teamId];
    if (!t) return null;
    var ms = D.poolMatches[t.pool] || [];
    for (i = 0; i < ms.length; i++) {
      if (!hasScore(ms[i]) && (ms[i].team_a === teamId || ms[i].team_b === teamId)) return gameView(ms[i]);
    }
    var found = null;
    ['winners', 'losers'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if (!found && g.status === 'ready' && (g.teamA === teamId || g.teamB === teamId)) {
          found = gameView(D.bracketRow[g.id]);
        }
      });
    });
    return found;
  }

  function nextGameCard() {
    if (!state.myTeam) return '';
    var gv = nextGameFor(state.myTeam);
    var html = '<div class="hub-panel"><h3>Your next game</h3>';
    if (!gv) {
      html += '<p>No upcoming games right now. Check the brackets for what is next.</p></div>';
      return html;
    }
    var opp = gv.teamA === state.myTeam ? gv.teamB : gv.teamA;
    var court = gv.row.court ? ' · Court ' + gv.row.court : '';
    html += '<p><strong>vs ' + esc(teamName(opp)) + '</strong><br><span class="hub-muted">' + esc(gv.title) + court + '</span></p></div>';
    return html;
  }

  function teamPicker() {
    var opts = '<option value="">Pick your team…</option>';
    state.teams.slice().sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (t) {
      opts += '<option value="' + esc(t.id) + '"' + (t.id === state.myTeam ? ' selected' : '') + '>' + esc(t.name) + '</option>';
    });
    return '<div class="hub-pick"><select id="hub-team" class="hub-select" aria-label="Pick your team">' + opts + '</select></div>';
  }

  function renderHome() {
    var html = banner() + champions() + teamPicker() + nextGameCard() + '<div class="hub-grid">';
    POOLS.forEach(function (p) {
      var court = (D.poolMatches[p][0] && D.poolMatches[p][0].court) || POOLS.indexOf(p) + 1;
      html += '<div class="hub-panel"><h3>Pool ' + p + ' · Court ' + court + '</h3>' + standingsTable(p) +
        '<button type="button" data-act="tab" data-view="' + p + '">Games &amp; scores</button></div>';
    });
    html += '</div><p class="hub-legend">Green marks teams moving to the winners bracket (top 3, pool winners get a bye). ' +
      'Gold marks teams moving to the losers bracket (4th and 5th).</p>';
    return html;
  }

  function gameRow(m) {
    var gv = gameView(m);
    if (!gv) return '';
    var winA = gv.scoreA !== null && gv.scoreA > gv.scoreB;
    var winB = gv.scoreB !== null && gv.scoreB > gv.scoreA;
    var mine = state.myTeam && (gv.teamA === state.myTeam || gv.teamB === state.myTeam);
    var nameA = gv.teamA ? esc(teamName(gv.teamA)) : '<span class="hub-slot">' + esc(gv.labelA) + '</span>';
    var nameB = gv.teamB ? esc(teamName(gv.teamB)) : '<span class="hub-slot">' + esc(gv.labelB) + '</span>';
    var scored = gv.scoreA !== null;
    var tags = '';
    if (m.pending) tags += '<span class="hub-tag is-warn">Waiting to send</span>';
    if (m.is_forfeit) tags += '<span class="hub-tag">Forfeit</span>';
    if (m.edit_count > 0) tags += '<span class="hub-tag">Edited</span>';
    var act = '';
    var why = gv.teamA && gv.teamB ? entryBlock(gv) : 'Waiting on earlier games.';
    if (!why) {
      act = '<button type="button" data-act="open" data-id="' + esc(m.id) + '"' + (scored ? '' : ' class="hub-primary"') + '>' +
        (scored ? 'Edit' : 'Enter score') + '</button>';
    } else {
      act = '<span class="hub-why">' + esc(why) + '</span>';
    }
    var html = '<div class="hub-game' + (mine ? ' is-mine' : '') + '"><div class="hub-game-row">' +
      '<div class="hub-game-no">' + (m.stage === 'pool' ? '#' + m.game_number : '') + '</div>' +
      '<div class="hub-game-teams">' +
        '<div class="' + (winA ? 'is-win' : '') + '"><span>' + nameA + '</span><span class="hub-score">' + (scored ? gv.scoreA : '') + '</span></div>' +
        '<div class="' + (winB ? 'is-win' : '') + '"><span>' + nameB + '</span><span class="hub-score">' + (scored ? gv.scoreB : '') + '</span></div>' +
        (tags ? '<div>' + tags + '</div>' : '') +
      '</div><div class="hub-game-act">' + act + '</div></div>';
    if (state.entry && state.entry.matchId === m.id) html += entryPanel(gv);
    return html + '</div>';
  }

  function renderPool(p) {
    var ms = D.poolMatches[p];
    var court = (ms[0] && ms[0].court) || POOLS.indexOf(p) + 1;
    var html = '<h3>Pool ' + p + ' · Court ' + court + '</h3>' + standingsTable(p);
    var st = D.standings[p];
    if (st.needsManual) {
      html += '<div class="hub-notice"><span>This pool has a tie the rules cannot break. The host will decide.</span></div>';
    }
    html += '<h3>Games</h3>';
    if (!ms.length) html += '<p class="hub-muted">The schedule has not been set up yet.</p>';
    ms.forEach(function (m) { html += gameRow(m); });
    return html;
  }

  function renderBrackets() {
    var t = state.tournament;
    var html = '';
    if (!t.pools_finalized) {
      html += '<div class="hub-panel"><p>The brackets are set once pool play is finished and the host finalizes the pools. ' +
        'The top 3 teams in each pool play in the winners bracket (pool winners get a bye); the other two play in the losers bracket.</p></div>';
      return html;
    }
    if (!D.seeds || !D.seeds.ready) {
      html += '<div class="hub-panel"><p>Waiting for the host to settle a tie before the brackets can be set.</p></div>';
      return html;
    }
    html += champions();
    ['winners', 'losers'].forEach(function (kind) {
      html += '<h3>' + (kind === 'winners' ? 'Winners bracket' : 'Losers bracket') + '</h3>';
      var games = D.bracketGames[kind];
      var titles = ROUND_TITLES[kind];
      titles.forEach(function (title, i) {
        var round = games.filter(function (g) { return g.round === i + 1; });
        if (!round.length) return;
        html += '<div class="hub-round"><h3>' + title + '</h3>';
        round.forEach(function (g) {
          var row = D.bracketRow[g.id];
          if (row) html += gameRow(row).replace('<div class="hub-game-no"></div>', '<div class="hub-game-no">' + esc(gameShort(g.id)) + '</div>');
        });
        html += '</div>';
      });
    });
    return html;
  }

  function gameShort(id) {
    var p = id.split('-');
    return p[1] === 'F' ? 'F' : p[1] + p[p.length - 1];
  }

  function renderTeam() {
    var html = teamPicker();
    if (!state.myTeam) return html + '<p class="hub-muted">Pick your team to see your games and results in one place.</p>';
    var team = D.teamById[state.myTeam];
    if (!team) return html;
    var row = null;
    (D.standings[team.pool] ? D.standings[team.pool].rows : []).forEach(function (r) { if (r.teamId === team.id) row = r; });
    html += '<div class="hub-panel"><h3>' + esc(team.name) + '</h3>' +
      '<p>Pool ' + esc(team.pool) + (row ? ' · currently #' + row.rank + ' (' + row.w + '-' + row.l + ', ' + (row.diff > 0 ? '+' : '') + row.diff + ')' : '') + '</p></div>';
    html += nextGameCard();
    html += '<h3>Pool games</h3>';
    (D.poolMatches[team.pool] || []).forEach(function (m) {
      if (m.team_a === team.id || m.team_b === team.id) html += gameRow(m);
    });
    var any = false;
    ['winners', 'losers'].forEach(function (kind) {
      (D.bracketGames[kind] || []).forEach(function (g) {
        if ((g.teamA === team.id || g.teamB === team.id) && D.bracketRow[g.id]) {
          if (!any) { html += '<h3>Playoffs</h3>'; any = true; }
          html += gameRow(D.bracketRow[g.id]);
        }
      });
    });
    return html;
  }

  // ------------------------------------------------------------ entry panel

  function entryPanel(gv) {
    var e = state.entry;
    var a = esc(teamName(gv.teamA));
    var b = esc(teamName(gv.teamB));
    return '<div class="hub-entry" id="hub-entry">' +
      '<div class="hub-entry-scores">' +
        '<label>' + a + '<input id="hub-sa" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="' + esc(e.a) + '"></label>' +
        '<label>' + b + '<input id="hub-sb" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="' + esc(e.b) + '"></label>' +
      '</div>' +
      '<div class="hub-entry-msg" id="hub-entry-msg" aria-live="polite"></div>' +
      (e.needCode ? '<input id="hub-code" class="hub-code" type="text" autocomplete="off" autocapitalize="characters" placeholder="Event code" value="' + esc(e.code) + '">' : '') +
      '<input id="hub-name" class="hub-name" type="text" autocomplete="off" placeholder="Your name (optional)" value="' + esc(e.name) + '">' +
      '<div class="hub-entry-actions">' +
        '<button type="button" class="hub-primary" id="hub-save" data-act="save">Save score</button>' +
        '<button type="button" data-act="cancel">Cancel</button>' +
        '<button type="button" class="hub-link" data-act="forfeit" data-side="a">' + a + ' forfeits</button>' +
        '<button type="button" class="hub-link" data-act="forfeit" data-side="b">' + b + ' forfeits</button>' +
      '</div></div>';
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
        if (r.valid) { text = (r.winner === 'a' ? e.nameA : e.nameB) + ' wins ' + Math.max(v.a, v.b) + '-' + Math.min(v.a, v.b); cls = 'is-good'; }
        else { text = r.reason; cls = 'is-bad'; }
      }
    }
    msg.textContent = text;
    msg.className = 'hub-entry-msg ' + cls;
    var codeOk = !e.needCode || e.code.trim().length > 0;
    save.disabled = !(valid && codeOk) || e.busy;
  }

  function openEntry(matchId) {
    var m = D.matchById[matchId];
    var gv = m && gameView(m);
    if (!gv || entryBlock(gv)) return;
    var stored = lsGet(KEYS.code);
    state.entry = {
      matchId: matchId,
      a: gv.scoreA !== null ? String(gv.scoreA) : '',
      b: gv.scoreB !== null ? String(gv.scoreB) : '',
      forfeit: false,
      code: stored || '',
      needCode: !stored,
      name: lsGet(KEYS.name) || (state.myTeam ? teamName(state.myTeam) : ''),
      nameA: teamName(gv.teamA),
      nameB: teamName(gv.teamB),
      message: '',
      busy: false
    };
    render();
    var el = document.getElementById('hub-sa');
    if (el) { el.focus(); el.select(); }
    var panel = document.getElementById('hub-entry');
    if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
  }

  function closeEntry() {
    state.entry = null;
    state.deferred = false;
    render();
  }

  function saveEntry() {
    var e = state.entry;
    var v = entryValues();
    if (!e || e.busy || !v.ready || !L.validateScore(v.a, v.b).valid) return;
    var code = e.code.trim();
    if (!code) { e.message = 'Enter the event code.'; e.needCode = true; updateEntryUI(); return; }
    var item = { matchId: e.matchId, a: v.a, b: v.b, forfeit: e.forfeit, code: code, by: e.name.trim(), ts: Date.now() };
    if (e.name.trim()) lsSet(KEYS.name, e.name.trim());
    e.busy = true;
    e.message = 'Saving…';
    updateEntryUI();
    sendScore(item, true).then(function (res) {
      if (res.status === 'ok') {
        closeEntry();
      } else if (res.status === 'network') {
        // No signal: keep the score on this phone and keep trying.
        removeFromQueue(item.matchId);
        state.queue.push(item);
        saveQueue();
        notice('No signal. Your score is saved on this phone and will send automatically when you are back online.', false);
        closeEntry();
      } else {
        e.busy = false;
        e.message = res.message;
        if (res.code === 'bad_code') { e.needCode = true; e.code = ''; }
        // Re-render so the event code box appears after a wrong code.
        render();
      }
    });
  }

  // ----------------------------------------------------------------- render

  function chipHtml() {
    var q = state.queue.length;
    if (q) {
      return '<span class="hub-chip is-warn">' + q + ' score' + (q > 1 ? 's' : '') + ' waiting to send ' +
        '<button type="button" data-act="retry">Retry now</button></span>';
    }
    if (state.error) {
      return '<span class="hub-chip is-bad">' + esc(state.error) + ' <button type="button" data-act="refresh">Try again</button></span>';
    }
    return '<span class="hub-chip">Live' + (state.updatedAt ? ' · updated ' + clockTime(state.updatedAt) : '') +
      ' <button type="button" data-act="refresh">Refresh</button></span>';
  }

  function updateChip() {
    var el = document.getElementById('hub-chip');
    if (el) el.innerHTML = chipHtml();
  }

  function render() {
    if (!root) return;
    if (state.loading) { root.innerHTML = '<p>Loading the tournament…</p>'; return; }
    D = derive();
    var html = '<div class="hub-bar"><div id="hub-chip">' + chipHtml() + '</div></div>';
    state.notices.forEach(function (n) {
      html += '<div class="hub-notice' + (n.error ? ' is-error' : '') + '"><span>' + esc(n.text) +
        '</span><button type="button" data-act="dismiss" data-id="' + n.id + '">OK</button></div>';
    });
    if (!state.tournament) {
      root.innerHTML = html + (state.error
        ? '<p>Could not load the tournament. Check your connection and try again.</p>'
        : '<p>No tournament is active right now. Check back soon!</p>');
      return;
    }
    var tabs = [['home', 'Home']].concat(POOLS.map(function (p) { return [p, 'Pool ' + p]; }))
      .concat([['brackets', 'Brackets'], ['team', 'My team']]);
    html += '<div class="hub-tabs">';
    tabs.forEach(function (tb) {
      html += '<button type="button" class="hub-tab' + (state.view === tb[0] ? ' is-active' : '') + '" data-act="tab" data-view="' + tb[0] + '">' + tb[1] + '</button>';
    });
    html += '</div>';
    if (state.view === 'home') html += renderHome();
    else if (POOLS.indexOf(state.view) >= 0) html += renderPool(state.view);
    else if (state.view === 'brackets') html += renderBrackets();
    else html += renderTeam();
    root.innerHTML = html;
    if (state.entry) updateEntryUI();
  }

  // ----------------------------------------------------------------- events

  function onClick(ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!btn || !root.contains(btn)) return;
    var act = btn.getAttribute('data-act');
    if (act === 'tab') {
      state.view = btn.getAttribute('data-view');
      state.entry = null;
      render();
    } else if (act === 'open') {
      openEntry(btn.getAttribute('data-id'));
    } else if (act === 'cancel') {
      closeEntry();
    } else if (act === 'save') {
      saveEntry();
    } else if (act === 'forfeit') {
      var e = state.entry;
      if (!e) return;
      e.forfeit = true;
      e.a = btn.getAttribute('data-side') === 'a' ? '0' : '21';
      e.b = btn.getAttribute('data-side') === 'a' ? '21' : '0';
      e.message = '';
      document.getElementById('hub-sa').value = e.a;
      document.getElementById('hub-sb').value = e.b;
      updateEntryUI();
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
    var e = state.entry;
    if (!e) return;
    var id = ev.target.id;
    if (id === 'hub-sa') { e.a = ev.target.value; e.forfeit = false; }
    else if (id === 'hub-sb') { e.b = ev.target.value; e.forfeit = false; }
    else if (id === 'hub-code') e.code = ev.target.value;
    else if (id === 'hub-name') e.name = ev.target.value;
    else return;
    e.message = '';
    updateEntryUI();
  }

  function onChange(ev) {
    if (ev.target.id === 'hub-team') {
      state.myTeam = ev.target.value || null;
      if (state.myTeam) lsSet(KEYS.team, state.myTeam); else lsDel(KEYS.team);
      render();
    }
  }

  function onKeydown(ev) {
    if (ev.key === 'Enter' && state.entry && /^hub-(sa|sb|code|name)$/.test(ev.target.id)) {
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
      root.addEventListener('change', onChange);
      root.addEventListener('keydown', onKeydown);
      window.addEventListener('online', function () { if (state.open) { flushQueue(); refresh(); } });
      document.addEventListener('visibilitychange', function () {
        if (state.open && document.visibilityState === 'visible') refresh();
      });
    }
    loadQueue();
    state.myTeam = lsGet(KEYS.team);
    state.loading = !state.tournament;
    render();
    flushQueue();
    refresh();
    clearInterval(pollTimer);
    clearInterval(retryTimer);
    pollTimer = setInterval(function () {
      if (document.visibilityState !== 'hidden') refresh();
    }, POLL_MS);
    retryTimer = setInterval(flushQueue, RETRY_MS);
  }

  function stopHub() {
    clearInterval(pollTimer);
    clearInterval(retryTimer);
    state.entry = null;
  }

  function onHash() {
    var shouldOpen = window.location.hash === '#hub';
    if (shouldOpen && !state.open) { state.open = true; startHub(); }
    else if (!shouldOpen && state.open) { state.open = false; stopHub(); }
  }

  window.addEventListener('hashchange', onHash);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onHash);
  else onHash();

  // Exposed for tests only.
  window.__hub = { state: state, refresh: refresh, flushQueue: flushQueue, render: render };
})();
