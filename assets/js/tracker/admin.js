/*
 * Tournament Hub: host page.
 *
 * Signs in with the host's email and password (Supabase Auth over plain fetch),
 * then manages the tournament through the same REST API the hub uses. What the
 * host may do is decided by the database (is_admin() and row-level security),
 * not by this page.
 */
(function () {
  'use strict';

  var L = window.TrackerLogic;
  var CFG = window.SDVB_CONFIG || {};
  var ALL_POOLS = ['A', 'B', 'C', 'D'];
  var POOLS = ALL_POOLS; // the pools this tournament uses (set in derive)
  var SESSION_KEY = 'sdvb_admin_session';

  var S = {
    session: null,
    booting: true,
    entryBusy: null,  // score entry mode being saved
    entrySaved: null, // score entry mode just saved, for the "Saved" note
    tournaments: [],
    tid: null,
    tournament: null,
    teams: [],
    players: [],
    matches: [],
    swapFrom: null,
    manual: { pool: {}, cross: {} },
    manualRows: [],
    log: [],
    view: 'overview',
    gameFilter: 'A',
    flash: null,
    confirm: null,
    editId: null,
    qrCode: '',
    filling: null,
    draft: null,      // a score that didn't save: { id, a, b, note, message }
    seen: null,       // the open game's score when it was opened: { id, a, b }
    conflict: null,   // the open game's score changed since: what you were saving
    loads: 0,         // how many times everything has been loaded
    busy: false,      // an action is on its way to the server
    unreachable: null, // signed in, but nothing could be loaded yet: why
    updatedAt: null
  };
  var root = null;
  var D = null;

  // ---------------------------------------------------------------- helpers

  function ssGet(k) { try { return window.sessionStorage.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { window.sessionStorage.setItem(k, v); } catch (e) { /* unavailable */ } }
  function ssDel(k) { try { window.sessionStorage.removeItem(k); } catch (e) { /* unavailable */ } }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function $(id) { return document.getElementById(id); }
  function val(id) { var el = $(id); return el ? el.value : ''; }
  function hasScore(m) { return m.score_a !== null && m.score_a !== undefined; }
  function teamName(id) { var t = D && D.teamById[id]; return t ? t.name : ''; }
  // The message at the bottom of the screen. Errors stay until dismissed; so
  // does anything marked `stay`. The rest go away by themselves.
  function flash(text, isError, stay) { S.flash = { text: text, error: !!isError, stay: !!(isError || stay) }; }
  function clockTime(d) { return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }

  // Turn an error into something a person can act on.
  function friendly(err) {
    if (err.network) return 'Couldn\u2019t reach the scores database. Check your connection and try again.';
    if (isDown(err)) return 'The scores database isn\u2019t answering right now. Try again in a minute.';
    var msg = String(err.message || '');
    if (/teams_pool_slot/.test(msg)) return 'Another team already has that pool and slot.';
    if (/duplicate key/.test(msg) && /teams/.test(msg)) return 'A team with that name already exists in this tournament.';
    if (/duplicate key/.test(msg) && /players/.test(msg)) return 'A player with that name is already in this tournament.';
    if (/matches_swiss_game/.test(msg)) return 'That round was already drawn (maybe from another device). Refresh to see it.';
    if (/duplicate key/.test(msg)) return 'That already exists.';
    if (/foreign key/.test(msg) && /matches/.test(msg)) return 'This team has games scheduled. Delete the pool schedule first.';
    if (/permission denied|row-level security|not authorized/i.test(msg)) return 'Not allowed. Sign in again as the host.';
    return msg || 'Something went wrong.';
  }

  function gameTitle(id) {
    var p = id.split('-');
    if (p[0] === 'C') return p[1] === 'F' ? '4s final' : '4s semifinal ' + p[2];
    if (isCaptains()) {
      if (p[1] === 'F') return 'Doubles final';
      return 'Doubles ' + (p[1] === 'SF' ? 'semifinal ' : 'quarterfinal ') + p[2];
    }
    var kind = p[0] === 'W' ? 'Winners ' : 'Losers ';
    if (p[1] === 'F') return kind + 'Final';
    if (p[1] === 'SF') return 'Semifinal ' + p[2];
    if (p[1] === 'QF') return 'Quarterfinal ' + p[2];
    if (p[1] === 'R1') return 'Round 1, Game ' + p[2];
    return id;
  }
  function slotLabel(side, kind) {
    if (kind === 'fours' && side.seed) return side.seed <= 2 ? 'A doubles champion\u2019s team' : 'A doubles runner-up\u2019s team';
    return side.seed ? 'Seed ' + side.seed : 'Winner of ' + gameTitle(side.winnerOf);
  }

  // ---------------------------------------------------------------- network

  // The database stops a host action after 8s, so 15s without a full answer
  // means the connection is the problem.
  var TIMEOUT_MS = 15000;

  // Resolves with the answer. A failure has err.status when the server
  // answered with an error, or err.network when no full answer came back. A
  // change may have been saved even then: only its answer was lost.
  function send(path, opts) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(CFG.supabaseUrl + path, opts).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        if (txt) { try { data = JSON.parse(txt); } catch (e) { data = txt; } }
        if (!res.ok) {
          var err = new Error((data && (data.error_description || data.message || data.msg)) || ('HTTP ' + res.status));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    }).then(function (data) {
      clearTimeout(timer);
      return data;
    }, function (err) {
      clearTimeout(timer);
      if (!err.status) err.network = true;
      throw err;
    });
  }

  // The connection or the server is failing, which says nothing about the
  // request itself or the sign-in.
  function isDown(err) { return !!err.network || err.status >= 500 || err.status === 429; }

  // ------------------------------------------------------------------- auth

  function authToken(grant, body) {
    return send('/auth/v1/token?grant_type=' + grant, {
      method: 'POST',
      headers: { apikey: CFG.publishableKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  function storeSession(j) {
    S.session = {
      access: j.access_token,
      refresh: j.refresh_token,
      expiresAt: Date.now() + (j.expires_in || 3600) * 1000,
      email: j.user && j.user.email
    };
    ssSet(SESSION_KEY, JSON.stringify(S.session));
  }

  function signOut() {
    S.session = null;
    ssDel(SESSION_KEY);
    S.tournament = null;
    S.matches = [];
    S.teams = [];
    S.updatedAt = null;
    S.unreachable = null;
  }

  // Renews the sign-in when it has under 5 minutes left. Only the server
  // saying no signs you out: if it can't be reached, the current sign-in is
  // used while it lasts, and the next request tries again.
  var renewing = null; // one at a time: a renewal can't be used twice
  function ensureToken() {
    if (!S.session) return Promise.resolve();
    if (S.session.expiresAt - Date.now() > 5 * 60000) return Promise.resolve();
    if (renewing) return renewing;
    renewing = authToken('refresh_token', { refresh_token: S.session.refresh }).then(function (j) {
      renewing = null;
      if (S.session) storeSession(j); // unless you signed out meanwhile
    }, function (err) {
      renewing = null;
      if (isDown(err)) {
        if (S.session && S.session.expiresAt > Date.now()) return;
        throw err;
      }
      signOut();
      throw new Error('Your session expired. Please sign in again.');
    });
    return renewing;
  }

  // -------------------------------------------------------------------- API

  function request(path, method, body, extraHeaders) {
    return ensureToken().then(function () {
      var headers = { apikey: CFG.publishableKey, 'Content-Type': 'application/json' };
      if (S.session) headers.Authorization = 'Bearer ' + S.session.access;
      Object.keys(extraHeaders || {}).forEach(function (k) { headers[k] = extraHeaders[k]; });
      return send(path, {
        method: method || 'GET',
        headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    });
  }
  function rpc(name, args) { return request('/rest/v1/rpc/' + name, 'POST', args || {}); }

  // Nothing on the page changes until everything has arrived, so a drop part
  // way never mixes one tournament with another's teams and games.
  // stillWanted (optional) is asked once it has: false drops the answer.
  function loadAll(stillWanted) {
    S.loads++;
    return request('/rest/v1/tournaments?select=*&order=created_at.desc').then(function (list) {
      var t = list.filter(function (x) { return x.id === S.tid; })[0] ||
        list.filter(function (x) { return x.is_current; })[0] || list[0] || null;
      var show = function () {
        S.tournaments = list;
        S.tournament = t;
        S.tid = t ? t.id : null;
        S.updatedAt = new Date();
        S.unreachable = null;
      };
      if (!t) {
        if (stillWanted && !stillWanted()) return null;
        show();
        S.teams = []; S.players = []; S.matches = []; S.manual = { pool: {}, cross: {} }; S.manualRows = []; S.log = [];
        return null;
      }
      var q = 'tournament_id=eq.' + t.id;
      return Promise.all([
        request('/rest/v1/teams?' + q + '&select=*'),
        request('/rest/v1/matches?' + q + '&select=*'),
        request('/rest/v1/manual_order?' + q + '&select=scope,team_id,order_no'),
        request('/rest/v1/score_log?select=*&order=id.desc&limit=80'),
        // null = unknown (e.g. the has_event_code migration is not applied yet)
        rpc('has_event_code', { p_tournament_id: t.id }).then(function (v) { return v === true; }, function () { return null; }),
        // Players exist only in Draw & Captains tournaments.
        t.format === 'captains' ? request('/rest/v1/players?' + q + '&select=*&order=name.asc') : []
      ]).then(function (r) {
        if (stillWanted && !stillWanted()) return;
        show();
        S.hasCode = r[4];
        S.players = r[5] || [];
        S.teams = r[0];
        S.matches = r[1];
        S.manualRows = r[2];
        S.manual = { pool: {}, cross: {} };
        r[2].forEach(function (x) { S.manual[x.scope][x.team_id] = x.order_no; });
        var mine = {};
        r[1].forEach(function (m) { mine[m.id] = true; });
        S.log = r[3].filter(function (x) { return mine[x.match_id]; });
      });
    }).catch(function (e) {
      // Still showing the tournament from before: actions must go to that one.
      if (S.tournament) S.tid = S.tournament.id;
      throw e;
    });
  }

  function derive() {
    D = L.deriveTournament({
      teams: S.teams, matches: S.matches, manual: S.manual,
      poolsFinalized: !!(S.tournament && S.tournament.pools_finalized),
      format: S.tournament && S.tournament.format,
      players: S.players
    });
    POOLS = D.pools || ALL_POOLS;
  }

  function isSwiss() { return !!S.tournament && S.tournament.format === 'swiss'; }
  function isCaptains() { return !!S.tournament && S.tournament.format === 'captains'; }
  function playerName(id) { var p = S.players.filter(function (x) { return x.id === id; })[0]; return p ? p.name : ''; }
  function doublesTeams() { return S.teams.filter(function (t) { return !t.fours; }); }

  /**
   * Run an action, reload, redraw, and say what happened. Resolves to true if
   * the action went through.
   *
   * When the connection drops before the answer arrives, the change may or
   * may not have been saved. wentThrough (optional) looks at the reloaded
   * data and says which. Without it, the message asks the host to look.
   */
  function act(fn, okMessage, wentThrough) {
    if (S.busy) return Promise.resolve(false);
    S.flash = null;
    if (!S.entryBusy) S.entrySaved = null;
    S.busy = true;
    showBusy();
    var failed = null;
    return Promise.resolve().then(fn).catch(function (e) { failed = e; }).then(function () {
      if (failed && !S.session) return null;
      return loadAll().then(function () { return null; }, function (e) { return e; });
    }).then(function (loadError) {
      if (failed && failed.network && !loadError && wentThrough && wentThrough()) failed = null;
      if (!S.session) flash(friendly(failed || loadError), true);
      else if (!failed && !loadError) { if (okMessage) flash(okMessage, false); }
      else if (!failed) flash((okMessage || 'Done.') + ' The page couldn\u2019t reload, so what you see may be out of date. Tap Refresh in a minute.', false, true);
      else if (!failed.network || (wentThrough && !loadError)) flash(friendly(failed), true);
      else if (!loadError) flash('The connection dropped before an answer came back. The page is up to date now, so check if your change is there before you try again.', true);
      else flash('Couldn\u2019t reach the scores database, so your change may not have been saved. When you\u2019re back online, tap Refresh and check.', true);
      S.busy = false;
      S.confirm = null;
      if (failed) renderKeepingTyped(); else render();
      return !failed;
    });
  }

  // While an action is on its way: the button you pressed says so.
  var pressed = null;
  function showBusy() {
    if (pressed && pressed.isConnected && pressed.tagName === 'BUTTON' && !pressed.getAttribute('role')) {
      pressed.disabled = true;
      pressed.textContent = 'Saving\u2026';
    }
    var chip = $('adm-chip');
    if (chip) chip.textContent = 'Saving\u2026';
  }

  /** Reload everything from the server and redraw (used when changing tabs). */
  function reload() {
    return loadAll().catch(function (e) {
      flash(friendly(e) + (S.session && S.updatedAt ? ' Showing data from ' + clockTime(S.updatedAt) + '.' : ''), true);
    }).then(renderKeepingTyped);
  }

  // The form fields on the page. Not the pickers that act as soon as they
  // change: they show what's saved.
  function formFields() {
    return [].slice.call(root.querySelectorAll('input, textarea, select')).filter(function (el) {
      return el.id !== 'adm-tournament' && !el.hasAttribute('data-court-for');
    });
  }
  function formToggles() { return [].slice.call(root.querySelectorAll('[data-act="toggle"]')); }

  // Has this field been changed since it was drawn?
  function isTyped(el) {
    if (el.tagName !== 'SELECT') return el.value !== el.defaultValue;
    var o = [].slice.call(el.options).filter(function (x) { return x.defaultSelected; })[0] || el.options[0];
    return el.value !== (o ? o.value : '');
  }

  // Redraw without losing what's typed in a form that is still there after.
  function renderKeepingTyped() {
    var key = function (el) {
      var row = el.closest('[data-team],[data-player]');
      var scope = el.closest('[data-scope]');
      return [el.id, el.className, row ? row.getAttribute('data-team') || row.getAttribute('data-player') : '', scope ? scope.getAttribute('data-scope') : ''].join('|');
    };
    var typed = {};
    formFields().forEach(function (el) { if (isTyped(el)) typed[key(el)] = el.value; });
    var on = formToggles().filter(function (el) { return isOn(el.id); }).map(function (el) { return el.id; });
    var focused = document.activeElement && document.activeElement.id;
    render();
    formFields().forEach(function (el) {
      var k = key(el);
      if (Object.prototype.hasOwnProperty.call(typed, k)) el.value = typed[k];
    });
    on.forEach(function (id) { if ($(id)) $(id).setAttribute('aria-checked', 'true'); });
    showPlayersBox();
    if (focused && $(focused)) $(focused).focus();
  }

  // The New tournament form asks for player names only for Draw & Captains.
  function showPlayersBox() {
    var wrap = $('new-players-wrap');
    if (wrap) wrap.hidden = val('new-format') !== 'captains';
  }

  // Something in a form needs fixing: say so under the field, and leave
  // everything typed as it is. `after` is what the message goes under when
  // that isn't the field itself.
  function formError(field, text, after) {
    clearFormError();
    S.flash = null;
    showFlash();
    var p = document.createElement('p');
    p.className = 'adm-err';
    p.id = 'adm-err';
    p.setAttribute('role', 'alert');
    p.textContent = text;
    (after || field.closest('label') || field).insertAdjacentElement('afterend', p);
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', 'adm-err');
    field.focus();
    p.scrollIntoView({ block: 'nearest' });
  }
  function clearFormError() {
    var p = $('adm-err');
    if (p) p.remove();
    [].forEach.call(root.querySelectorAll('[aria-invalid]'), function (el) {
      el.removeAttribute('aria-invalid');
      el.removeAttribute('aria-describedby');
    });
  }

  // ---- Keeping up with scores players enter

  var CHECK_MS = 15000;

  // Nothing is open, half-typed or on its way, so a redraw interrupts nobody.
  function isIdle() {
    if (!S.session || !S.tournament || S.booting || S.busy || S.unreachable || document.hidden) return false;
    if (S.editId || S.confirm || S.swapFrom || $('adm-err')) return false;
    var el = document.activeElement;
    if (el && root.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return false;
    return !formFields().some(isTyped) && !formToggles().some(function (t) { return isOn(t.id); });
  }

  // Looks at the tournament's row, whose data_version goes up with every
  // change to its teams and games, and loads everything only if it changed.
  var checking = false;
  function checkForNews() {
    if (checking || !isIdle()) return;
    checking = true;
    var loads = S.loads;
    var wanted = function () { return S.loads === loads && isIdle(); };
    request('/rest/v1/tournaments?id=eq.' + S.tid + '&select=*').then(function (rows) {
      if (!wanted()) return null;
      if (rows[0] && JSON.stringify(rows[0]) === JSON.stringify(S.tournament)) {
        S.updatedAt = new Date();
        if ($('adm-time')) $('adm-time').textContent = clockTime(S.updatedAt);
        return null;
      }
      loads++; // the load below
      return loadAll(wanted).then(function () { if (wanted()) redrawInPlace(); });
    }).catch(function (e) {
      // A failed check changes nothing on the page: the time at the top shows
      // how old the data is. Only the sign-in ending needs saying.
      if (!S.session) { flash(friendly(e), true); render(); }
    }).then(function () { checking = false; });
  }

  // Redraw with the tab rows and the focused button where they were.
  function redrawInPlace() {
    var el = document.activeElement;
    var at = el && root.contains(el) ? [].indexOf.call(root.querySelectorAll('button'), el) : -1;
    var same = at >= 0 ? el.textContent + el.getAttribute('data-id') : '';
    var left = [].map.call(root.querySelectorAll('.hub-tabs'), function (row) { return row.scrollLeft; });
    render();
    [].forEach.call(root.querySelectorAll('.hub-tabs'), function (row, i) { row.scrollLeft = left[i]; });
    var now = root.querySelectorAll('button')[at];
    if (now && now.textContent + now.getAttribute('data-id') === same) now.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ views

  function loginView() {
    return '<div class="hub-panel"><h3>Host sign-in</h3>' +
      '<p class="hub-muted">Use the email and password you created in Supabase.</p>' +
      '<input id="adm-email" type="text" autocomplete="username" placeholder="Email" style="margin-bottom:0.6em">' +
      '<input id="adm-pass" type="password" autocomplete="current-password" placeholder="Password" style="margin-bottom:0.8em">' +
      '<button type="button" class="hub-primary" data-act="login">Sign in</button></div>';
  }

  // Signed in, but nothing has loaded yet (the page was opened with no
  // connection, or while the database is down).
  function unreachableView() {
    return '<div class="hub-panel"><h3>Can\u2019t load the tournament</h3><p>' + esc(S.unreachable) + '</p>' +
      '<p class="hub-muted">You\u2019re still signed in.</p>' +
      '<button type="button" class="hub-primary" data-act="retry">Try again</button> ' +
      '<button type="button" data-act="logout">Sign out</button></div>';
  }

  function topBar() {
    var html = '<div class="hub-bar"><div class="hub-chip" id="adm-chip">' + (S.busy ? 'Saving\u2026' : '<span>Signed in as ' + esc(S.session.email || 'host') +
      (S.updatedAt ? ' \u00b7 data from <span id="adm-time">' + clockTime(S.updatedAt) + '</span>' : '') + '</span> ' +
      '<button type="button" data-act="refresh">Refresh</button> ' +
      '<button type="button" data-act="logout">Sign out</button>') + '</div>';
    if (S.tournaments.length) {
      html += '<select id="adm-tournament" class="hub-select" style="max-width:20em" aria-label="Tournament">';
      S.tournaments.forEach(function (t) {
        html += '<option value="' + esc(t.id) + '"' + (t.id === S.tid ? ' selected' : '') + '>' + esc(t.name) + (t.is_current ? ' (current)' : '') + '</option>';
      });
      html += '</select>';
    }
    return html + '</div>';
  }

  function tabs() {
    var items = [['overview', 'Overview'], ['teams', isSwiss() ? 'Teams & rounds' : isCaptains() ? 'Players & draw' : 'Teams & schedule'], ['games', 'Games'], ['finalize', 'Ties & finalize'], ['activity', 'Activity']];
    if (isCaptains()) items.splice(4, 0, ['draft', '4s draft']);
    var html = '<div class="hub-tabs">';
    items.forEach(function (i) {
      html += '<button type="button" class="hub-tab' + (S.view === i[0] ? ' is-active' : '') + '" data-act="view" data-view="' + i[0] + '">' + i[1] + '</button>';
    });
    return html + '</div>';
  }

  // An on/off switch. Used instead of checkboxes: the site template hides
  // real checkboxes and only draws its own for one exact HTML layout.
  function toggle(id, on, label) {
    return '<button type="button" class="hub-toggle" id="' + id + '" role="switch" aria-checked="' + (on ? 'true' : 'false') +
      '" data-act="toggle"><span class="hub-toggle-track" aria-hidden="true"><span class="hub-toggle-knob"></span></span>' +
      '<span class="hub-toggle-label">' + esc(label) + '</span></button>';
  }

  function isOn(id) {
    var el = $(id);
    return !!el && el.getAttribute('aria-checked') === 'true';
  }

  function opt(value, label, selected) {
    return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
  }

  // ---- Test teams (same names as supabase/test-data/placeholder-teams.sql)

  var TEST_TEAMS = {
    A: ['Ross & Rachel', 'Jim & Pam', 'Homer & Marge', 'Jack & Rose', 'Noah & Allie'],
    B: ['Shrek & Fiona', 'Aladdin & Jasmine', 'Barbie & Ken', 'Mickey & Minnie', 'Fred & Wilma'],
    C: ['Mulder & Scully', 'Carrie & Big', 'Leslie & Ben', 'Peter & Lois', 'Bella & Edward'],
    D: ['Danny & Sandy', 'Bonnie & Clyde', 'Beyoncé & Jay-Z', 'Johnny & June', 'Sonny & Cher']
  };

  // Draw & Captains test players: the first names from the first 8 test teams.
  function testPlayerNames() {
    var names = [];
    ALL_POOLS.forEach(function (p) {
      TEST_TEAMS[p].slice(0, 2).forEach(function (team) { team.split(' & ').forEach(function (n) { names.push(n); }); });
    });
    return names;
  }

  function testTeamRows(tournamentId, format) {
    var rows = [];
    if (format === 'swiss') {
      // 16 teams: the first four of each pool list, with no pools.
      ALL_POOLS.forEach(function (p) {
        TEST_TEAMS[p].slice(0, 4).forEach(function (name) { rows.push({ tournament_id: tournamentId, name: name }); });
      });
      return rows;
    }
    ALL_POOLS.forEach(function (p) {
      TEST_TEAMS[p].forEach(function (name, i) {
        rows.push({ tournament_id: tournamentId, name: name, pool: p, slot: i + 1 });
      });
    });
    return rows;
  }

  // ---- Overview

  function overviewView() {
    var t = S.tournament;
    var html = '';
    var deleteHtml = '';
    if (t) {
      var stage = isSwiss() ? 'swiss' : 'pool';
      var poolGames = S.matches.filter(function (m) { return m.stage === stage; });
      var scored = poolGames.filter(hasScore).length;
      var sw = isSwiss() ? D.swiss : null;
      html += '<div class="hub-panel"><h3>' + esc(t.name) + '</h3>' +
        '<p>' + (isSwiss() ? 'Swiss (16 teams) · ' + S.teams.length + ' teams · ' : isCaptains() ? 'Draw & Captains · ' + S.players.length + ' players · ' : 'Pools (20 teams) · ' + S.teams.length + ' teams · ') +
        (sw ? (sw.currentRound ? 'round ' + sw.currentRound + ' · ' : '') + scored + ' of ' + poolGames.length + ' Swiss games scored · ' +
          (t.pools_finalized ? 'Swiss finalized' : 'Swiss open')
        : isCaptains() && !poolGames.length ? 'partners not drawn yet'
        : scored + ' of ' + poolGames.length + ' pool games scored · ' + (t.pools_finalized ? 'pools finalized' : 'pools open') +
          (isCaptains() && D && D.fours && D.fours.started ? ' · 4s draft: ' + (D.fours.complete ? 'done' : D.fours.picks.length + ' of 12 picks') : '')) +
        (t.is_current ? ' · shown on the site' : ' · not shown on the site') + '</p>';
      if (S.hasCode === false) html += noCodeWarning();
      if (sw) html += swissStaleNotice(true);
      if (!t.is_current) html += '<button type="button" data-act="make-current">Show this tournament on the site</button>';
      html += '</div>';

      html += entryPanel(t);

      html += '<div class="hub-panel"><h3>Settings</h3>' +
        '<label>Name<input id="set-name" type="text" value="' + esc(t.name) + '"></label>' +
        '<label>Date<input id="set-date" type="text" placeholder="YYYY-MM-DD (leave blank if TBD)" value="' + esc(t.event_date || '') + '"></label>' +
        '<label>Status<select id="set-status" class="hub-select">' +
          opt('setup', 'Setting up', t.status === 'setup') + opt('pool_play', isSwiss() ? 'Swiss rounds' : 'Pool play', t.status === 'pool_play') +
          opt('playoffs', 'Playoffs', t.status === 'playoffs') + opt('complete', 'Complete', t.status === 'complete') +
        '</select></label>' +
        '<button type="button" class="hub-primary" data-act="save-settings">Save settings</button></div>';

      html += '<div class="hub-panel"><h3>Event code</h3>' +
        '<p class="hub-muted">The shared code players type to enter scores. At least 6 characters; letters are not case-sensitive. ' +
        'Setting a new code replaces the old one. Players cannot enter scores until a code is set.</p>' +
        (S.hasCode === false ? noCodeWarning() : S.hasCode === true ? '<p class="hub-ok">A code is set for this tournament.</p>' : '') +
        '<input id="set-code" type="text" autocomplete="off" placeholder="New event code" style="margin-bottom:0.6em">' +
        '<button type="button" data-act="set-code">Set event code</button></div>';

      html += qrPanel();

      // Delete goes last, under Manage tournaments, away from the day-of controls.
      deleteHtml = '<div class="hub-panel"><h3>Delete tournament</h3>' +
        '<p class="hub-muted">Deletes "' + esc(t.name) + '" for good: its teams, games, scores and event code. This cannot be undone.' +
        (t.is_current ? ' It is the tournament shown on the site, so the Tournament Hub will show "No tournament is active" until you show another one.' : '') +
        '</p>' +
        confirmOr('tournament-delete', 'Delete this tournament', 'This permanently deletes "' + t.name + '" and everything in it.', true) +
        '</div>';
      html += '<h3 class="adm-section">Manage tournaments</h3>';
    } else {
      html += '<div class="hub-panel"><p>There is no tournament yet. Create one below.</p></div>';
    }
    html += '<div class="hub-panel"><h3>New tournament</h3>' +
      '<input id="new-name" type="text" placeholder="Name, e.g. Len\'s Bday Tournament" style="margin-bottom:0.6em">' +
      '<label>Format<select id="new-format" class="hub-select">' +
        opt('pools', 'Pools: 20 teams, 4 pools of 5, then brackets', true) +
        opt('swiss', 'Swiss: 16 teams, 3 wins or 3 losses, then brackets') +
        opt('captains', 'Draw & Captains: 16 players, doubles then 4s') +
      '</select></label>' +
      '<div id="new-players-wrap" hidden><label>Players<textarea id="new-players" rows="6" placeholder="One name per line (you can add them later too)"></textarea></label></div>' +
      '<input id="new-code" type="text" autocomplete="off" placeholder="Event code (at least 6 characters; you can set it later)" style="margin-bottom:0.6em">' +
      '<div class="hub-toggles">' + toggle('new-test-teams', false, 'Fill it with test teams (20 for pools, 16 for Swiss, 16 players for Draw & Captains), for testing') + '</div>' +
      '<button type="button" data-act="new-tournament">Create tournament</button></div>';
    return html + deleteHtml;
  }

  // Score entry: one choice instead of two switches, saved as soon as it's
  // picked. Open and Closed differ only for players; Final also changes the
  // hub's heading to "Final results". The host can fix scores in Games in
  // every mode.
  var ENTRY_MODES = [
    ['open', 'Open', 'Players enter scores with the event code.'],
    ['closed', 'Closed', 'Players tell you their scores and you enter them in Games.'],
    ['final', 'Final', 'The hub shows "Final results" and nobody else can enter scores. You can still fix them in Games.']
  ];

  function entryMode(t) { return t.locked ? 'final' : t.entry_open ? 'open' : 'closed'; }

  // Status Complete closes score entry for players whatever is picked here, so
  // the panel shows Final and can't be changed until the status is.
  function entryPanel(t) {
    var over = t.status === 'complete';
    var cur = S.entryBusy || (over ? 'final' : entryMode(t));
    var html = '<div class="hub-panel"><h3>Score entry</h3><div class="adm-choice" role="radiogroup" aria-label="Score entry">';
    ENTRY_MODES.forEach(function (m) {
      html += '<button type="button" class="adm-choice-opt" role="radio" aria-checked="' + (cur === m[0] ? 'true' : 'false') + '"' +
        ' data-act="entry-mode" data-mode="' + m[0] + '"' + (S.entryBusy || over ? ' disabled' : '') + '>' +
        '<span class="adm-choice-dot" aria-hidden="true"></span><span class="adm-choice-text"><span class="adm-choice-label">' + m[1] + '</span>' +
        '<span class="adm-choice-desc">' + esc(m[2]) + '</span></span></button>';
    });
    html += '</div>';
    if (S.entryBusy) html += '<p class="hub-muted adm-choice-note" aria-live="polite">Saving…</p>';
    else if (over) html += '<p class="hub-muted adm-choice-note">The tournament\u2019s status is Complete, so score entry is closed for players. To reopen it, first change Status in Settings below.</p>';
    else if (S.entrySaved) html += '<p class="hub-ok adm-choice-note" aria-live="polite">Saved. Score entry is ' + S.entrySaved + '.</p>';
    return html + '</div>';
  }

  function noCodeWarning() {
    return '<p class="hub-warn">No event code yet, so players can\'t enter scores. Set one in the Event code panel.</p>';
  }

  // ---- Player QR code

  // The page players open: the site's home page with the code in it. The hub
  // stores the code on the phone and removes it from the address bar.
  function playerLink(code) {
    var base = window.location.origin + window.location.pathname.replace(/admin\.html$/, '');
    return base + '?code=' + encodeURIComponent(code.trim()) + '#hub';
  }

  function qrSvg(text) {
    if (typeof window.qrcode !== 'function') return '';
    var qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
  }

  function qrPanel() {
    var html = '<div class="hub-panel"><h3>Player QR code</h3>' +
      '<p class="hub-muted">Post this at the courts. Scanning it opens the Tournament Hub with score entry already unlocked, ' +
      'so players never type the code. Type the current event code to make it (the code is not saved here). ' +
      'If you change the event code, make a new QR code.</p>' +
      '<input id="qr-code" type="text" autocomplete="off" placeholder="Current event code" value="' + esc(S.qrCode) + '" style="margin-bottom:0.6em">' +
      '<button type="button" data-act="qr-make">Make QR code</button>';
    if (S.qrCode) {
      var link = playerLink(S.qrCode);
      html += '<div class="hub-qr">' + qrSvg(link) + '</div>' +
        '<p class="hub-muted" style="word-break:break-all">' + esc(link) + '</p>' +
        '<button type="button" data-act="qr-print">Print</button> ' +
        '<button type="button" data-act="qr-copy">Copy link</button>';
    }
    return html + '</div>';
  }

  function printQr() {
    var w = window.open('', '_blank');
    if (!w) { flash('Allow pop-ups to print the QR code.', true); render(); return; }
    var name = S.tournament ? S.tournament.name : 'Tournament';
    w.document.write('<!DOCTYPE html><html><head><title>' + esc(name) + ' QR code</title>' +
      '<style>body{font-family:sans-serif;text-align:center;padding:2rem}svg{width:70vmin;height:70vmin}h1{margin:0 0 .3em}p{font-size:1.4em}</style>' +
      '</head><body><h1>' + esc(name) + '</h1><p>Scan to see live scores and report your games</p>' +
      qrSvg(playerLink(S.qrCode)) + '</body></html>');
    w.document.close();
    w.focus();
    w.print();
  }

  // ---- Teams and schedule

  function teamsView() {
    var t = S.tournament;
    if (!t) return '<p>Create a tournament first.</p>';
    if (isSwiss()) return swissRoundsPanel() + teamsList(false);
    if (isCaptains()) return partnersPanel() + playersPanel();
    var html = '';
    var poolGames = S.matches.filter(function (m) { return m.stage === 'pool'; });
    var ready = POOLS.every(function (p) {
      var slots = D.byPool[p].map(function (x) { return x.slot; }).join(',');
      return slots === '1,2,3,4,5';
    });
    html += '<div class="hub-panel"><h3>Pool schedule</h3>';
    if (poolGames.length) {
      var anyScore = poolGames.some(hasScore);
      html += '<p>' + poolGames.length + ' pool games are set up (each pool on its own court).</p>';
      if (!anyScore && !t.pools_finalized) {
        html += confirmOr('schedule-delete', 'Delete the schedule', 'This deletes all pool games so they can be regenerated.');
      } else {
        html += '<p class="hub-muted">The schedule is locked in because scores have been entered.</p>';
      }
      html += fillPanel(poolGames);
    } else if (ready) {
      html += '<p>All four pools have five teams. Each pool plays 10 games on its own court (A: court 1, B: court 2, C: court 3, D: court 4), ' +
        'in an order where nobody plays two games in a row.</p><button type="button" class="hub-primary" data-act="schedule-create">Create pool schedule</button>';
    } else {
      html += '<p class="hub-muted">Each pool needs exactly five teams, in slots 1 to 5, before the schedule can be created.</p>';
    }
    html += '</div>';

    return html + teamsList(true);
  }

  // The list of teams with edit boxes, and the add-a-team form. Pools
  // tournaments also choose each team's pool and slot.
  function teamsList(withPools) {
    var html = '';
    var sorted = S.teams.slice().sort(function (a, b) {
      if (!withPools) return a.name.localeCompare(b.name);
      var pa = a.pool || 'Z', pb = b.pool || 'Z';
      return pa === pb ? (a.slot || 9) - (b.slot || 9) : (pa < pb ? -1 : 1);
    });
    html += '<div class="hub-panel"><h3>Teams (' + S.teams.length + ')</h3>';
    sorted.forEach(function (tm) {
      var pools = '<option value="">No pool</option>' + POOLS.map(function (p) { return opt(p, 'Pool ' + p, tm.pool === p); }).join('');
      var slots = '<option value="">-</option>' + [1, 2, 3, 4, 5].map(function (n) { return opt(String(n), 'Slot ' + n, tm.slot === n); }).join('');
      html += '<div class="hub-game" data-team="' + esc(tm.id) + '"><div class="hub-game-row">' +
        '<div class="hub-game-teams"><input class="tm-name" type="text" value="' + esc(tm.name) + '" aria-label="Team name">' +
        (withPools ? '<div><select class="tm-pool hub-select" aria-label="Pool">' + pools + '</select>' +
        '<select class="tm-slot hub-select" aria-label="Slot">' + slots + '</select></div>' : '') + '</div>' +
        '<div class="hub-game-act"><button type="button" data-act="team-save" data-id="' + esc(tm.id) + '">Save</button> ' +
        '<button type="button" data-act="team-delete" data-id="' + esc(tm.id) + '">Delete</button></div></div></div>';
    });
    html += '</div>';

    html += '<div class="hub-panel"><h3>Add a team</h3>' +
      '<input id="add-name" type="text" placeholder="Team name" style="margin-bottom:0.6em">' +
      (withPools ? '<div class="hub-entry-scores"><select id="add-pool" class="hub-select"><option value="">No pool</option>' +
        POOLS.map(function (p) { return opt(p, 'Pool ' + p); }).join('') + '</select>' +
      '<select id="add-slot" class="hub-select"><option value="">-</option>' +
        [1, 2, 3, 4, 5].map(function (n) { return opt(String(n), 'Slot ' + n); }).join('') + '</select></div>' : '') +
      '<button type="button" data-act="team-add">Add team</button></div>';

    return html;
  }

  // A two-step button: first click asks, second confirms.
  function confirmOr(action, label, warning, danger) {
    if (S.confirm === action) {
      return '<div class="hub-notice is-error"><span>' + esc(warning) + ' Are you sure?</span>' +
        '<span><button type="button" class="hub-primary" data-act="' + action + '-yes">Yes, do it</button> ' +
        '<button type="button" data-act="confirm-cancel">Cancel</button></span></div>';
    }
    return '<button type="button" data-act="' + action + '"' + (danger ? '' : '') + '>' + esc(label) + '</button>';
  }

  // ---- Draw & Captains: players, partners and the 4s draft

  function parseNames(text) {
    var seen = {};
    return String(text || '').split(/[\n,]/).map(function (n) { return n.trim().replace(/\s+/g, ' ').slice(0, 40); })
      .filter(function (n) { if (!n || seen[n.toLowerCase()]) return false; seen[n.toLowerCase()] = true; return true; });
  }

  function poolGames() { return S.matches.filter(function (m) { return m.stage === 'pool'; }); }

  // The current draw as set_partners takes it: [{ pool, slot, players: [id, id] }].
  function currentLayout() {
    return doublesTeams().filter(function (t) { return t.pool; }).map(function (t) {
      var ps = S.players.filter(function (p) { return p.team_id === t.id; });
      // Keep the order of the team's name ("First & Second").
      ps.sort(function (a, b) { return t.name.indexOf(a.name) - t.name.indexOf(b.name); });
      return { pool: t.pool, slot: t.slot, players: ps.map(function (p) { return p.id; }) };
    });
  }

  function playersPanel() {
    var drawn = doublesTeams().length > 0;
    var html = '<div class="hub-panel"><h3>Players (' + S.players.length + ')</h3>';
    if (!S.players.length) html += '<p class="hub-muted">No players yet. Add the 16 names below.</p>';
    S.players.forEach(function (p) {
      html += '<div class="hub-game" data-player="' + esc(p.id) + '"><div class="hub-game-row">' +
        '<div class="hub-game-teams"><input class="pl-name" type="text" value="' + esc(p.name) + '" aria-label="Player name"></div>' +
        '<div class="hub-game-act"><button type="button" data-act="player-save" data-id="' + esc(p.id) + '">Save</button>' +
        (drawn ? '' : ' <button type="button" data-act="player-delete" data-id="' + esc(p.id) + '">Delete</button>') + '</div></div></div>';
    });
    if (drawn) {
      html += '<p class="hub-muted" style="margin-top:0.8em">Partners are drawn, so players can be renamed but not added or removed.' +
        (poolGames().length ? '' : ' Clear the draw to change the list.') + '</p></div>';
      return html;
    }
    html += '</div><div class="hub-panel"><h3>Add players</h3>' +
      '<textarea id="add-players" rows="6" placeholder="One name per line, or paste them all"></textarea>' +
      '<button type="button" class="hub-primary" data-act="players-add" style="margin-top:0.6em">Add players</button></div>';
    return html;
  }

  function addPlayers() {
    var have = {};
    S.players.forEach(function (p) { have[p.name.toLowerCase()] = true; });
    var names = parseNames(val('add-players')).filter(function (n) { return !have[n.toLowerCase()]; });
    if (!names.length) { formError($('add-players'), 'Type at least one new name.'); return; }
    if (S.players.length + names.length > L.CAPTAINS.players) {
      formError($('add-players'), 'That would make ' + (S.players.length + names.length) + ' players; the draw needs exactly ' + L.CAPTAINS.players + '.'); return;
    }
    act(function () {
      return request('/rest/v1/players', 'POST', names.map(function (n) { return { tournament_id: S.tid, name: n }; }));
    }, 'Added ' + names.length + ' player' + (names.length === 1 ? '' : 's') + '.');
  }

  // Renaming a player also renames their teams ("A & B", "Team A").
  function savePlayer(id) {
    var row = document.querySelector('[data-player="' + id + '"]');
    var name = row.querySelector('.pl-name').value.trim().replace(/\s+/g, ' ');
    var p = S.players.filter(function (x) { return x.id === id; })[0];
    if (!name) { formError(row.querySelector('.pl-name'), 'A player needs a name.', row.querySelector('.hub-game-row')); return; }
    if (!p || name === p.name) return;
    var renames = [];
    if (p.team_id) {
      var t = D.teamById[p.team_id];
      var mates = S.players.filter(function (x) { return x.team_id === p.team_id; })
        .sort(function (a, b) { return t.name.indexOf(a.name) - t.name.indexOf(b.name); })
        .map(function (x) { return x.id === id ? name : x.name; }).join(' & ');
      renames.push([p.team_id, { name: mates, players: mates }]);
    }
    if (p.captain_pick && p.four_team_id) renames.push([p.four_team_id, { name: 'Team ' + name }]);
    act(function () {
      return request('/rest/v1/players?id=eq.' + id, 'PATCH', { name: name }).then(function () {
        return Promise.all(renames.map(function (r) { return request('/rest/v1/teams?id=eq.' + r[0], 'PATCH', r[1]); }));
      });
    }, 'Renamed to ' + name + '.');
  }

  function partnersPanel() {
    var t = S.tournament;
    var games = poolGames();
    var teams = doublesTeams();
    var html = '<div class="hub-panel"><h3>Partners</h3>';
    if (!teams.length) {
      if (S.players.length !== L.CAPTAINS.players) {
        return html + '<p class="hub-muted">The draw needs exactly ' + L.CAPTAINS.players + ' players (now ' + S.players.length + ').</p></div>';
      }
      return html + '<p>Draws the 16 players into 8 teams of two at random, and the teams into pools A and B. ' +
        'You can draw again or swap players until you create the schedule.</p>' +
        '<button type="button" class="hub-primary" data-act="draw-partners">Draw partners</button></div>';
    }
    var locked = games.length > 0;
    if (!locked) html += '<p class="hub-muted">' + (S.swapFrom ? '<strong>' + esc(playerName(S.swapFrom)) + '</strong> selected. Tap another player to swap them, or tap again to cancel.' : 'Tap two players to swap them.') + '</p>';
    html += '<div class="adm-pairs">';
    POOLS.forEach(function (p) {
      html += '<div><div class="adm-pool">Pool ' + p + '</div>';
      D.byPool[p].forEach(function (tm) {
        var ps = currentLayout().filter(function (x) { return x.pool === p && x.slot === tm.slot; })[0];
        html += '<div class="adm-pair">' + (ps ? ps.players.map(function (pid) {
          if (locked) return '<span>' + esc(playerName(pid)) + '</span>';
          return '<button type="button" class="adm-player' + (S.swapFrom === pid ? ' is-on' : '') + '" data-act="swap-pick" data-id="' + esc(pid) + '"' +
            (S.swapFrom === pid ? ' aria-pressed="true"' : '') + '>' + esc(playerName(pid)) + '</button>';
        }).join('<span class="adm-amp">&amp;</span>') : esc(tm.name)) + '</div>';
      });
      html += '</div>';
    });
    html += '</div>';
    if (!locked) {
      html += '<p>Pools of 4 play 6 games each, every pair once: pool A on court 1, pool B on court 2. Once the schedule is made, the partners are set.</p>' +
        '<div class="adm-actions"><button type="button" class="hub-primary" data-act="schedule-create">Create the schedule</button>' +
        confirmOr('draw-again', 'Draw again', 'This replaces every pair with a new random draw.') + '</div>' +
        confirmOr('draw-clear', 'Clear the draw', 'This removes the pairs so players can be added or removed.');
      return html + '</div>';
    }
    var anyScore = games.some(hasScore);
    html += '<p>' + games.length + ' pool games are set up (pool A on court 1, pool B on court 2).</p>';
    if (!anyScore && !t.pools_finalized) {
      html += confirmOr('schedule-delete', 'Delete the schedule', 'This deletes all pool games so partners can be changed.');
    } else {
      html += '<p class="hub-muted">The schedule is locked in because scores have been entered.</p>';
    }
    html += fillPanel(games);
    return html + '</div>';
  }

  function drawPartners() {
    var pairs = L.drawPartners(S.players.map(function (p) { return p.id; }));
    S.swapFrom = null;
    act(function () { return rpc('set_partners', { p_tournament_id: S.tid, p_pairs: pairs }); }, 'Partners drawn.');
  }

  function swapPick(id) {
    if (!S.swapFrom || S.swapFrom === id) { S.swapFrom = S.swapFrom === id ? null : id; render(); return; }
    var a = S.swapFrom, b = id;
    var layout = currentLayout();
    var sameTeam = layout.some(function (x) { return x.players.indexOf(a) >= 0 && x.players.indexOf(b) >= 0; });
    S.swapFrom = null;
    if (sameTeam) { flash(playerName(a) + ' and ' + playerName(b) + ' are already partners.', true); render(); return; }
    act(function () { return rpc('set_partners', { p_tournament_id: S.tid, p_pairs: L.swapPartners(layout, a, b) }); },
      'Swapped ' + playerName(a) + ' and ' + playerName(b) + '.');
  }

  // The draft board: one column per captain, picks in order.
  function draftBoard() {
    var f = D.fours;
    var html = '<div class="adm-board">';
    f.teams.forEach(function (t) {
      html += '<div><div class="adm-board-hd"><strong>' + esc(t.captain.name) + '</strong><small>pick ' + t.pick + '</small></div>';
      for (var i = 1; i < 4; i++) {
        var p = t.players[i];
        var next = !p && f.onClock && f.onClock.captain_pick === t.pick && i === t.players.length;
        html += '<div class="adm-board-c' + (next ? ' is-next' : '') + '">' + (p ? esc(p.name) : next ? 'next' : '') + '</div>';
      }
      html += '</div>';
    });
    return html + '</div>';
  }

  function draftView() {
    var f = D.fours;
    var html = '';
    var fin = (D.bracketGames.winners || []).filter(function (g) { return g.id === 'W-F'; })[0];
    if (!f.started) {
      html += '<div class="hub-panel"><h3>Captains</h3>';
      if (!fin || fin.status !== 'final') {
        return html + '<p class="hub-muted">The draft starts once the doubles final has a score. The 4 players in the final become the captains.</p></div>';
      }
      var champs = fin.winner;
      var loser = fin.winner === fin.teamA ? fin.teamB : fin.teamA;
      var won = fin.winner === fin.teamA ? [fin.scoreA, fin.scoreB] : [fin.scoreB, fin.scoreA];
      html += '<p>The doubles final is in: ' + esc(teamName(champs)) + ' beat ' + esc(teamName(loser)) + ' ' + won[0] + '–' + won[1] +
        '. Give each captain the pick number agreed in person.</p>';
      var finalists = f.finalists.slice().sort(function (a, b) { return (a.team_id === champs ? 0 : 1) - (b.team_id === champs ? 0 : 1) || a.name.localeCompare(b.name); });
      finalists.forEach(function (p) {
        html += '<div class="hub-entry-scores adm-cap"><label style="flex:3">' + esc(p.name) + (p.team_id === champs ? ' <small>· champion</small>' : '') + '</label>' +
          '<select class="cap-pick hub-select" data-player="' + esc(p.id) + '" aria-label="Pick number for ' + esc(p.name) + '" style="flex:2">' +
          '<option value="">Pick…</option>' + [1, 2, 3, 4].map(function (n) { return opt(String(n), 'Pick ' + n); }).join('') + '</select></div>';
      });
      html += '<p class="hub-muted">Snake order: 1-2-3-4, then 4-3-2-1, then 1-2-3-4, so each captain makes 3 picks.</p>' +
        '<button type="button" class="hub-primary" data-act="draft-start">Start the draft</button></div>';
      return html;
    }
    var fourScored = f.rows.some(hasScore);
    if (!f.complete) {
      var c = f.onClock;
      html += '<div class="adm-clock"><div class="adm-clock-k">Pick ' + f.nextPick + ' of 12</div><div class="adm-clock-big">' + esc(c.name) + ' is picking</div>' +
        (f.after.length ? '<div class="hub-muted">Then ' + f.after.map(function (x) { return esc(x.name); }).join(', then ') + '</div>' : '') + '</div>';
      html += '<div class="hub-panel"><h3>Tap the player ' + esc(c.name) + ' picks</h3>';
      f.available.forEach(function (p) {
        html += '<div class="hub-game"><div class="hub-game-row"><div class="hub-game-teams adm-avail">' + esc(p.name) + '</div>' +
          '<div class="hub-game-act"><button type="button" data-act="draft-pick" data-id="' + esc(p.id) + '">Pick</button></div></div></div>';
      });
      html += '</div>';
    } else {
      html += '<div class="hub-panel"><h3>Draft complete</h3><p>All 12 picks are in. The 4s bracket is live: the doubles champions\u2019 teams play each other, ' +
        'the runners-up\u2019s teams play each other, then the final. Scores go in on the Games tab under 4s bracket.</p></div>';
    }
    var last = f.picks[f.picks.length - 1];
    if (last && !fourScored) {
      var by = f.teams.filter(function (t) { return t.id === last.four_team_id; })[0];
      html += '<p><button type="button" data-act="draft-undo">Undo the last pick (' + esc(last.name) + ' to ' + esc(by ? by.captain.name : '') + ')</button></p>';
    }
    html += '<div class="hub-panel"><h3>Teams' + (f.complete ? '' : ' so far') + '</h3>' + draftBoard() + '</div>';
    html += '<div class="hub-panel"><h3>Start over</h3>';
    if (fourScored) {
      html += '<p class="hub-muted">A 4s game has a score, so the draft is locked. Clear the 4s scores first to change it.</p></div>';
    } else {
      html += '<p class="hub-muted">Removes the captains, every pick and the 4s teams, so the pick order can be entered again.</p>' +
        confirmOr('draft-reset', 'Reset the draft', 'This throws away every pick.') + '</div>';
    }
    return html;
  }

  function startDraft() {
    var picks = {};
    var ok = true;
    Array.prototype.forEach.call(root.querySelectorAll('.cap-pick'), function (sel) {
      var n = parseInt(sel.value, 10);
      if (!n || picks[n]) ok = false; else picks[n] = sel.getAttribute('data-player');
    });
    if (!ok || Object.keys(picks).length !== 4) {
      var caps = root.querySelectorAll('.cap-pick');
      formError(caps[0], 'Give each captain a different pick number from 1 to 4.', caps[caps.length - 1].closest('.hub-entry-scores'));
      return;
    }
    act(function () {
      return rpc('start_draft', { p_tournament_id: S.tid, p_captains: [picks[1], picks[2], picks[3], picks[4]] });
    }, 'The draft has started. ' + playerName(picks[1]) + ' picks first.');
  }

  // ---- Games

  function gameInfo(m) {
    if (m.stage === 'swiss') {
      return { title: 'Round ' + m.swiss_round + ' · #' + m.game_number + ' · Court ' + m.court, a: teamName(m.team_a), b: teamName(m.team_b), ready: true };
    }
    if (m.stage === 'pool') {
      return { title: 'Pool ' + m.pool + ' · #' + m.game_number, a: teamName(m.team_a), b: teamName(m.team_b), ready: true };
    }
    var g = (D.bracketGames[m.stage] || []).filter(function (x) { return x.id === m.bracket_game; })[0];
    var tpl = D.templates[m.stage].filter(function (x) { return x.id === m.bracket_game; })[0];
    return {
      title: gameTitle(m.bracket_game),
      a: g && g.teamA ? teamName(g.teamA) : slotLabel(tpl.a, m.stage),
      b: g && g.teamB ? teamName(g.teamB) : slotLabel(tpl.b, m.stage),
      ready: !!(g && g.teamA && g.teamB)
    };
  }

  function gamesView() {
    if (!S.tournament) return '<p>Create a tournament first.</p>';
    var filters = isSwiss()
      ? D.swiss.rounds.map(function (r) { return ['R' + r.round, 'Round ' + r.round]; })
      : POOLS.map(function (p) { return [p, 'Pool ' + p]; });
    if (isCaptains()) {
      if (S.tournament.pools_finalized) filters.push(['winners', 'Doubles bracket']);
      if (D.fours && D.fours.rows.length) filters.push(['fours', '4s bracket']);
    } else if (S.tournament.pools_finalized) filters = filters.concat([['winners', 'Winners bracket'], ['losers', 'Losers bracket']]);
    if (!filters.some(function (f) { return f[0] === S.gameFilter; })) S.gameFilter = filters.length ? filters[isSwiss() && !S.tournament.pools_finalized ? Math.max(0, D.swiss.rounds.length - 1) : 0][0] : 'A';
    var html = '<div class="hub-tabs">';
    filters.forEach(function (f) {
      html += '<button type="button" class="hub-tab' + (S.gameFilter === f[0] ? ' is-active' : '') + '" data-act="game-filter" data-filter="' + f[0] + '">' + f[1] + '</button>';
    });
    html += '</div>';
    var swissRound = /^R\d+$/.test(S.gameFilter) ? parseInt(S.gameFilter.slice(1), 10) : 0;
    var list = S.matches.filter(function (m) {
      if (swissRound) return m.stage === 'swiss' && m.swiss_round === swissRound;
      return POOLS.indexOf(S.gameFilter) >= 0 ? (m.stage === 'pool' && m.pool === S.gameFilter) : m.stage === S.gameFilter;
    });
    if (POOLS.indexOf(S.gameFilter) >= 0 || swissRound) list.sort(function (a, b) { return a.game_number - b.game_number; });
    else {
      // Bracket games in play order: round by round, then by default court.
      var order = L.playoffSchedule(D.templates, {}, {}).byGame;
      var key = function (m) { var o = order[m.bracket_game]; return o ? o.order * 10 + o.court : 1e9; };
      list.sort(function (a, b) { return key(a) - key(b); });
    }
    if (!list.length) return html + '<p class="hub-muted">No games here yet.</p>';
    html += '<p class="hub-muted">Changes made here are logged and bypass the event code and the locks.</p>';
    var bracketTab = S.gameFilter === 'winners' || S.gameFilter === 'losers' || S.gameFilter === 'fours';
    // Default courts (winners 1-2, losers 3-4); "Auto" keeps the default.
    var autoCourt = bracketTab ? L.playoffSchedule(D.templates, {}, {}).byGame : null;
    if (bracketTab) {
      html += '<p class="hub-muted">Each bracket game has a court: by default ' +
        (isCaptains() ? 'each round is split between courts 1 and 2' : 'winners play on courts 1 and 2, losers on 3 and 4') +
        ', in round order. Change a court below; players see each court\'s game on now and the one up next.</p>';
    }
    if (swissRound && swissRound < D.swiss.currentRound) {
      html += '<p class="hub-muted">Round ' + (swissRound + 1) + ' has already been drawn. Changing a score here updates the standings, ' +
        'but games already drawn keep their pairings.</p>';
    }
    list.forEach(function (m) {
      var gi = gameInfo(m);
      var scored = hasScore(m);
      html += '<div class="hub-game"><div class="hub-game-row"><div class="hub-game-no">' + esc(gi.title) + '</div>' +
        '<div class="hub-game-teams"><div class="' + (scored && m.score_a > m.score_b ? 'is-win' : '') + '"><span>' + esc(gi.a) + '</span><span class="hub-score">' + (scored ? m.score_a : '') + '</span></div>' +
        '<div class="' + (scored && m.score_b > m.score_a ? 'is-win' : '') + '"><span>' + esc(gi.b) + '</span><span class="hub-score">' + (scored ? m.score_b : '') + '</span></div>' +
        ((m.is_forfeit ? '<span class="hub-tag">Forfeit</span>' : '') + (m.edit_count > 0 ? '<span class="hub-tag">Edited ' + m.edit_count + 'x</span>' : '')) + '</div>' +
        '<div class="hub-game-act">' + (gi.ready ? '<button type="button" data-act="game-edit" data-id="' + esc(m.id) + '">' + (scored ? 'Change' : 'Enter') + '</button>' : '<span class="hub-why">' + (m.stage === 'fours' && !D.bracketGames.fours ? 'Waiting on the doubles final.' : 'Waiting on earlier games.') + '</span>') + '</div></div>';
      if (bracketTab && !scored && autoCourt[m.bracket_game]) {
        var def = autoCourt[m.bracket_game].court;
        html += '<div class="hub-court-pick"><label>Court <select class="hub-select" data-court-for="' + esc(m.id) + '">' +
          '<option value=""' + (m.court ? '' : ' selected') + '>Auto (court ' + def + ')</option>' +
          [1, 2, 3, 4].map(function (c) { return '<option value="' + c + '"' + (m.court === c ? ' selected' : '') + '>Court ' + c + '</option>'; }).join('') +
          '</select></label></div>';
      }
      if (S.editId === m.id && S.conflict && S.conflict.id === m.id) html += conflictHtml(gi);
      else if (S.editId === m.id && S.effects && S.effects.id === m.id) html += effectsHtml();
      else if (S.editId === m.id && gi.ready) {
        var dr = S.draft && S.draft.id === m.id ? S.draft : { a: scored ? m.score_a : '', b: scored ? m.score_b : '', note: '', message: '' };
        html += '<div class="hub-entry"><div class="hub-entry-scores">' +
          '<label>' + esc(gi.a) + '<input id="gm-a" type="text" inputmode="numeric" value="' + esc(dr.a) + '"></label>' +
          '<label>' + esc(gi.b) + '<input id="gm-b" type="text" inputmode="numeric" value="' + esc(dr.b) + '"></label></div>' +
          '<input id="gm-note" class="hub-name" type="text" placeholder="Reason (optional, saved in the log)" value="' + esc(dr.note) + '">' +
          '<div class="hub-entry-actions"><button type="button" class="hub-primary" data-act="game-save" data-id="' + esc(m.id) + '">Save</button>' +
          '<button type="button" data-act="game-clear" data-id="' + esc(m.id) + '">Clear score</button>' +
          '<button type="button" data-act="game-cancel">Cancel</button></div>' +
          '<div class="hub-entry-msg' + (dr.message ? ' is-bad' : '') + '" id="gm-msg" role="alert">' + esc(dr.message) + '</div></div>';
      }
      html += '</div>';
    });
    return html;
  }

  // ---- Swiss rounds

  // The first round that no longer fits the standings because a result was
  // corrected after it was drawn, or 0.
  function swissStale() {
    var sw = D.swiss;
    if (S.tournament.pools_finalized) return 0;
    var settled = sw.finished && D.seeds && (D.seeds.ready || D.seeds.blockers.some(function (b) { return b.type === 'swiss-tie'; }));
    return settled ? 0 : sw.staleRound;
  }

  function staleRounds(stale) {
    var last = D.swiss.currentRound;
    return stale === last ? 'round ' + stale : 'rounds ' + stale + (last === stale + 1 ? ' and ' : ' to ') + last;
  }

  // Says which rounds to delete and draw again. Shown on every tab where the
  // host would look for what's wrong; withLink adds the way to the button.
  function swissStaleNotice(withLink) {
    var stale = swissStale();
    if (!stale) return '';
    var sw = D.swiss;
    var from = staleRounds(stale);
    return '<div class="hub-notice is-error"><span>Round ' + stale + ' was drawn before an earlier result was corrected, so some of its games no longer fit the standings. ' +
      (sw.stuck || sw.finished ? 'The Swiss rounds can\u2019t finish like this: delete ' + from + ' and draw again.'
        : 'Delete ' + from + ' and draw again. If you keep going, the Swiss rounds may not be able to finish.') + '</span>' +
      (withLink ? '<span><button type="button" data-act="view" data-view="teams">Go to Teams &amp; rounds</button></span>' : '') + '</div>';
  }

  function swissRoundsPanel() {
    var t = S.tournament;
    var sw = D.swiss;
    var html = '<div class="hub-panel"><h3>Swiss rounds</h3>';
    if (S.teams.length !== L.SWISS.teams) {
      return html + '<p class="hub-muted">A Swiss tournament needs exactly ' + L.SWISS.teams + ' teams (now ' + S.teams.length +
        '). Add or remove teams below, then draw round 1.</p></div>';
    }
    sw.rounds.forEach(function (r) {
      var done = r.games.filter(hasScore).length;
      html += '<p>Round ' + r.round + ': ' + done + ' of ' + r.games.length + ' games scored.</p>';
    });
    if (t.pools_finalized) return html + '<p>The Swiss rounds are finalized and the brackets are live.</p></div>';
    var stale = swissStale();
    if (stale) {
      var from = staleRounds(stale);
      var lost = sw.games.filter(function (m) { return m.swiss_round >= stale && hasScore(m); }).length;
      html += swissStaleNotice(false) +
        confirmOr('swiss-redo', 'Delete ' + from, 'This deletes ' + from + (lost ? ' and ' + lost + ' score' + (lost === 1 ? '' : 's') + ' entered there' : '') + '.');
    }
    if (sw.stuck || (stale && sw.finished)) {
      // Nothing to draw until the round above is deleted.
    } else if (sw.finished) {
      html += '<p>Every team has 3 wins or 3 losses. Next: <strong>Ties &amp; finalize</strong> to create the brackets.</p>';
    } else if (sw.canDraw) {
      html += sw.currentRound
        ? '<p>Round ' + sw.currentRound + ' is complete. Round ' + sw.nextRound + ' pairs teams with the same record: in each record, ' +
          'the team with the highest Buchholz plays the lowest it has not met yet.</p>'
        : '<p>Round 1 pairs the 16 teams at random. Games are spread over courts 1 to 4.</p>';
      html += confirmOr('swiss-draw', 'Draw round ' + sw.nextRound, 'This creates the round ' + sw.nextRound + ' games and shows them on the site.');
    } else {
      var left = sw.rounds[sw.rounds.length - 1].games.filter(function (m) { return !hasScore(m); }).length;
      html += '<p class="hub-muted">Round ' + sw.nextRound + ' can be drawn when the ' + left + ' game' + (left === 1 ? '' : 's') +
        ' left in round ' + sw.currentRound + ' ' + (left === 1 ? 'has' : 'have') + ' a score.</p>';
    }
    var last = sw.rounds[sw.rounds.length - 1];
    if (last && !stale && !last.games.some(hasScore)) {
      html += confirmOr('swiss-undo', 'Delete round ' + last.round, 'This deletes the round ' + last.round + ' games so the round can be drawn again.');
    }
    var cur = last ? last.games.filter(function (m) { return !hasScore(m); }) : [];
    html += fillPanel(cur);
    return html + '</div>';
  }

  function drawSwissRound() {
    var sw = D.swiss;
    if (!sw.canDraw) { flash('This round cannot be drawn yet.', true); render(); return; }
    var pairs = sw.currentRound === 0
      ? L.swissFirstRound(S.teams.map(function (tm) { return tm.id; }))
      : L.swissPairings(sw.standings, sw.played);
    var rows = L.swissRoundGames(pairs, sw.nextRound, sw.nextNumber).map(function (g) {
      return { tournament_id: S.tid, stage: 'swiss', swiss_round: g.round, game_number: g.gameNumber, court: g.court, team_a: g.teamA, team_b: g.teamB };
    });
    var rematches = pairs.filter(function (p) { return sw.played(p[0], p[1]); }).length;
    var startStage = S.tournament.status === 'setup';
    act(function () {
      return request('/rest/v1/matches', 'POST', rows).then(function () {
        // The hub shows "Swiss rounds" from round 1 on.
        return startStage ? request('/rest/v1/tournaments?id=eq.' + S.tid, 'PATCH', { status: 'pool_play' }) : null;
      });
    },
      'Round ' + sw.nextRound + ' drawn: ' + rows.length + ' games.' + (rematches ? ' ' + rematches + ' rematch' + (rematches === 1 ? ' was' : 'es were') + ' unavoidable.' : ''));
  }

  function swissFinalizeView() {
    var t = S.tournament;
    var sw = D.swiss;
    var html = '';
    var ties = D.seeds && !D.seeds.ready ? D.seeds.blockers.filter(function (b) { return b.type === 'swiss-tie'; }) : [];
    ties.forEach(function (b) {
      var r = sw.standings.rows.filter(function (x) { return x.teamId === b.teams[0]; })[0];
      html += tieForm('cross', 'Seeding tie (' + r.w + '–' + r.l + ' teams)', b.teams);
    });
    if (S.manualRows.length) {
      html += '<div class="hub-panel"><h3>Decisions you have made</h3>';
      S.manualRows.forEach(function (r) {
        html += '<div class="hub-game-row"><div class="hub-game-teams">' + esc(teamName(r.team_id)) + ' · seeding tie order ' + r.order_no +
          '</div><div class="hub-game-act"><button type="button" data-act="tie-clear" data-team="' + esc(r.team_id) + '" data-scope="' + r.scope + '">Remove</button></div></div>';
      });
      html += '</div>';
    }
    html += '<div class="hub-panel"><h3>Finalize the Swiss rounds</h3>';
    if (t.pools_finalized) {
      return html + '<p>The Swiss rounds are finalized and the brackets are live.</p>' +
        confirmOr('reopen', 'Reopen the Swiss rounds', 'This removes the brackets so Swiss scores can be changed. Any bracket scores entered will be lost.') + '</div>';
    }
    if (swissStale()) return html + swissStaleNotice(true) + '</div>';
    if (!sw.finished) {
      return html + '<p class="hub-muted">Not ready yet: every team needs 3 wins or 3 losses, and every game a score' +
        (sw.currentRound ? ' (now on round ' + sw.currentRound + ')' : '') + '.</p></div>';
    }
    if (ties.length) return html + '<p>Not ready yet: a tie above needs your decision. It only sets seeds; who is in which bracket is already settled.</p></div>';
    var swissInfo = function (id) {
      var r = sw.standings.rows.filter(function (x) { return x.teamId === id; })[0];
      return r ? r.w + '–' + r.l + ' · ' + signed(r.diff) : '';
    };
    return html + '<p>Every team is placed. Seeds (by record, then Buchholz, then point difference):</p>' +
      seedList('Winners bracket', D.seeds.winnersSeeds, swissInfo) +
      seedList('Losers bracket', D.seeds.losersSeeds, swissInfo) +
      '<p class="hub-muted">First round: 1 v 8, 4 v 5, 2 v 7, 3 v 6, swapped where needed so teams that already played don\'t meet again.</p>' +
      confirmOr('finalize', 'Finalize the Swiss rounds and create the brackets', 'Swiss scores will be frozen for players.') + '</div>';
  }

  // One bracket's seeds as a numbered list, one team per line, with where
  // the team finished in muted text so the host can check it at a glance.
  function seedList(title, ids, info) {
    return '<h4 class="adm-seeds-title">' + esc(title) + '</h4><ol class="adm-seeds">' + ids.map(function (id) {
      return '<li><span class="adm-seed-name">' + esc(teamName(id)) + '</span><span class="adm-seed-info">' + esc(info(id)) + '</span></li>';
    }).join('') + '</ol>';
  }

  // "A1 · 3–1 · +12": pool and place, record, point difference.
  function poolInfo(id) {
    var out = '';
    POOLS.forEach(function (p) {
      var rows = (D.standings[p] && D.standings[p].rows) || [];
      rows.forEach(function (r, i) {
        if (r.teamId === id) out = p + (i + 1) + ' · ' + r.w + '–' + r.l + ' · ' + signed(r.diff);
      });
    });
    return out;
  }

  function signed(n) { return n > 0 ? '+' + n : n < 0 ? '\u2212' + (-n) : '0'; }

  // ---- Ties and finalize

  function tieForm(scope, title, teamIds) {
    var html = '<div class="hub-panel" data-scope="' + scope + '" data-teams="' + teamIds.join(',') + '"><h3>' + esc(title) + '</h3>' +
      '<p>These teams are still tied after every rule. Number them 1 to ' + teamIds.length + ' (1 ranks highest).</p>';
    teamIds.forEach(function (id) {
      html += '<div class="hub-entry-scores"><label style="flex:3">' + esc(teamName(id)) + '</label>' +
        '<input class="tie-order" data-team="' + esc(id) + '" type="text" inputmode="numeric" placeholder="1\u2013' + teamIds.length + '" aria-label="Order for ' + esc(teamName(id)) + '"></div>';
    });
    return html + '<button type="button" class="hub-primary" data-act="tie-save">Save decision</button></div>';
  }

  function finalizeView() {
    var t = S.tournament;
    if (!t) return '<p>Create a tournament first.</p>';
    if (isSwiss()) return swissFinalizeView();
    var html = '';
    var anyOpen = false;

    POOLS.forEach(function (p) {
      var st = D.standings[p];
      if (st && st.needsManual) {
        st.unresolvedGroups.forEach(function (g) { anyOpen = true; html += tieForm('pool', 'Pool ' + p + ' tie', g); });
      }
    });
    if (D.seeds && !D.seeds.ready) {
      D.seeds.blockers.forEach(function (b) {
        if (b.type === 'cross-pool-tie') {
          anyOpen = true;
          html += tieForm('cross', 'Seeding tie (place ' + b.place + ' across pools)', b.teams);
        }
      });
    }

    if (S.manualRows.length) {
      html += '<div class="hub-panel"><h3>Decisions you have made</h3>';
      S.manualRows.forEach(function (r) {
        html += '<div class="hub-game-row"><div class="hub-game-teams">' + esc(teamName(r.team_id)) + ' · ' + (r.scope === 'pool' ? 'pool tie' : 'seeding tie') +
          ' order ' + r.order_no + '</div><div class="hub-game-act"><button type="button" data-act="tie-clear" data-team="' + esc(r.team_id) + '" data-scope="' + r.scope + '">Remove</button></div></div>';
      });
      html += '</div>';
    }

    // Readiness
    html += '<div class="hub-panel"><h3>Finalize pool play</h3>';
    if (t.pools_finalized) {
      html += '<p>Pool play is finalized and the brackets are live.</p>' +
        confirmOr('reopen', 'Reopen pool play', 'This removes the brackets so pool scores can be changed. Any bracket scores entered will be lost.');
    } else if (!S.matches.some(function (m) { return m.stage === 'pool'; })) {
      html += '<p class="hub-muted">Create the pool schedule first (' + (isCaptains() ? 'Players &amp; draw' : 'Teams &amp; schedule') + ' tab).</p>';
    } else {
      var open = [];
      POOLS.forEach(function (p) {
        if (!D.standings[p].complete) {
          var left = D.poolMatches[p].filter(function (m) { return !hasScore(m); }).length;
          open.push('Pool ' + p + ' still has ' + left + ' game' + (left === 1 ? '' : 's') + ' without a score.');
        }
      });
      if (anyOpen) open.push('A tie above needs your decision.');
      if (open.length) {
        html += '<p>Not ready yet:</p><ul>' + open.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
      } else if (D.seeds && D.seeds.ready && isCaptains()) {
        var sd = D.seeds.winnersSeeds;
        var qf = function (label, x, y) {
          return '<li><span class="adm-seed-name">' + esc(teamName(sd[x])) + ' v ' + esc(teamName(sd[y])) + '</span>' +
            '<span class="adm-seed-info">' + label + '</span></li>';
        };
        html += '<p>Both pools are complete and every tie is settled. All 8 teams play one bracket:</p>' +
          '<h4 class="adm-seeds-title">Quarterfinals</h4><ol class="adm-seeds is-games">' +
          qf('A1 v B4', 0, 7) + qf('B2 v A3', 3, 4) + qf('B1 v A4', 1, 6) + qf('A2 v B3', 2, 5) + '</ol>' +
          confirmOr('finalize', 'Finalize pools and create the bracket', 'Pool scores will be frozen for players.');
      } else if (D.seeds && D.seeds.ready) {
        html += '<p>All pools are complete and every tie is settled.</p>' +
          seedList('Winners bracket', D.seeds.winnersSeeds, poolInfo) +
          seedList('Losers bracket', D.seeds.losersSeeds, poolInfo) +
          confirmOr('finalize', 'Finalize pools and create the brackets', 'Pool scores will be frozen for players.');
      }
    }
    return html + '</div>';
  }

  // ---- Activity

  function activityView() {
    if (!S.tournament) return '<p>Create a tournament first.</p>';
    if (!S.log.length) return '<p class="hub-muted">No score changes yet.</p>';
    var html = '<table class="hub-table"><thead><tr><th>When</th><th>Game</th><th>Change</th><th>By</th></tr></thead><tbody>';
    S.log.forEach(function (x) {
      var m = D.matchById[x.match_id];
      var gi = m ? gameInfo(m) : { title: '(deleted game)', a: '', b: '' };
      var was = x.old_a === null ? 'no score' : x.old_a + '-' + x.old_b;
      var now = x.new_a === null ? 'cleared' : x.new_a + '-' + x.new_b + (x.is_forfeit ? ' (forfeit)' : '');
      html += '<tr><td>' + esc(new Date(x.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) + '</td>' +
        '<td>' + esc(gi.title) + '<br><small>' + esc(gi.a) + ' vs ' + esc(gi.b) + '</small></td>' +
        '<td>' + esc(was) + ' → ' + esc(now) + '</td>' +
        '<td>' + esc(x.entered_by || x.source) + (x.note ? '<br><small>' + esc(x.note) + '</small>' : '') + '</td></tr>';
    });
    return html + '</tbody></table>';
  }

  // ----------------------------------------------------------------- render

  function render() {
    if (!root) return;
    showFlash();
    if (S.booting) { root.innerHTML = '<p>Loading...</p>'; return; }
    if (!S.session) {
      root.innerHTML = loginView();
      return;
    }
    if (S.unreachable) { root.innerHTML = unreachableView(); return; }
    derive();
    var html = topBar() + tabs();
    if (S.view === 'overview') html += overviewView();
    else if (S.view === 'teams') html += teamsView();
    else if (S.view === 'games') html += gamesView();
    else if (S.view === 'finalize') html += finalizeView();
    else if (S.view === 'draft' && isCaptains()) html += draftView();
    else html += activityView();
    root.innerHTML = html;
    fitTabs();
  }

  // Tab rows scroll sideways on phones: bring the open tab into view, and
  // fade each edge while more tabs are hidden past it.
  function fitTabs() {
    Array.prototype.forEach.call(root.querySelectorAll('.hub-tabs'), function (row) {
      var on = row.querySelector('.is-active');
      if (on && on.offsetLeft + on.offsetWidth > row.clientWidth) row.scrollLeft = on.offsetLeft + on.offsetWidth - row.clientWidth + 16;
      var mark = function () {
        row.classList.toggle('is-cut-l', row.scrollLeft > 2);
        row.classList.toggle('is-cut-r', row.scrollLeft + row.clientWidth < row.scrollWidth - 2);
      };
      mark();
      row.addEventListener('scroll', mark, { passive: true });
    });
  }

  // The message shows at the bottom of the screen, wherever the host has
  // scrolled to. It sits outside #admin, whose transform would pin it to the
  // page instead, and outside the redraws, so a redraw doesn't repeat it.
  var toast = null;
  var toastFor = null; // the S.flash it is showing
  var toastTimer = null;
  function showFlash() {
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'adm-toast';
      toast.setAttribute('role', 'status');
      toast.addEventListener('click', onClick);
      document.body.appendChild(toast);
    }
    if (S.flash === toastFor) return;
    toastFor = S.flash;
    clearTimeout(toastTimer);
    toast.classList.toggle('is-on', !!S.flash);
    if (!S.flash) { toast.textContent = ''; return; }
    toast.classList.toggle('is-error', S.flash.error);
    toast.innerHTML = '<span>' + esc(S.flash.text) + '</span><button type="button" data-act="dismiss">OK</button>';
    var mine = S.flash;
    if (!mine.stay) {
      toastTimer = setTimeout(function () {
        if (S.flash === mine) { S.flash = null; showFlash(); }
      }, 5000 + mine.text.length * 40); // longer messages stay longer
    }
  }

  // ---------------------------------------------------------------- actions

  function intOrNull(v) { v = String(v).trim(); return /^\d{1,3}$/.test(v) ? parseInt(v, 10) : null; }

  function login() {
    var email = val('adm-email').trim();
    var pass = val('adm-pass');
    if (!email || !pass) { formError($(email ? 'adm-pass' : 'adm-email'), 'Enter your email and password.', $('adm-pass')); return; }
    if (pressed && pressed.isConnected) { pressed.disabled = true; pressed.textContent = 'Signing in\u2026'; }
    authToken('password', { email: email, password: pass }).then(function (j) {
      storeSession(j);
      S.flash = null;
      return openHostPage();
    }).catch(function (e) {
      flash(friendly(e), true);
    }).then(renderKeepingTyped);
  }

  // Signed in: check this is a host and load everything. If the server can't
  // be reached you stay signed in, and the page offers to try again.
  function openHostPage() {
    return rpc('is_admin').then(function (isAdmin) {
      if (isAdmin !== true) {
        signOut();
        throw new Error('That account is not set up as a host.');
      }
      return loadAll();
    }).catch(function (e) {
      if (!S.session || !isDown(e)) { signOut(); throw e; }
      S.unreachable = friendly(e);
    });
  }

  function retryOpen() {
    if (!S.session || !S.unreachable) return;
    if (pressed && pressed.isConnected) { pressed.disabled = true; pressed.textContent = 'Trying\u2026'; }
    openHostPage().catch(function (e) { flash(friendly(e), true); }).then(render);
  }

  function teamRow(id) {
    var el = document.querySelector('[data-team="' + id + '"]');
    return el;
  }

  function saveTeam(id) {
    var row = teamRow(id);
    var poolEl = row.querySelector('.tm-pool'), slotEl = row.querySelector('.tm-slot');
    var pool = poolEl && poolEl.value ? poolEl.value : null;
    var slot = slotEl && slotEl.value ? parseInt(slotEl.value, 10) : null;
    var name = row.querySelector('.tm-name').value.trim();
    var line = row.querySelector('.hub-game-row');
    if (!name) { formError(row.querySelector('.tm-name'), 'A team needs a name.', line); return; }
    if ((pool === null) !== (slot === null)) { formError(pool ? slotEl : poolEl, 'Choose both a pool and a slot, or neither.', line); return; }
    act(function () {
      return request('/rest/v1/teams?id=eq.' + id, 'PATCH', { name: name, pool: pool, slot: slot });
    }, 'Team saved.');
  }

  function addTeam() {
    var name = val('add-name').trim();
    var pool = val('add-pool') || null;
    var slot = val('add-slot') ? parseInt(val('add-slot'), 10) : null;
    if (!name) { formError($('add-name'), 'A team needs a name.'); return; }
    if ((pool === null) !== (slot === null)) {
      formError($(pool ? 'add-slot' : 'add-pool'), 'Choose both a pool and a slot, or neither.', $('add-pool').closest('.hub-entry-scores')); return;
    }
    act(function () {
      return request('/rest/v1/teams', 'POST', { tournament_id: S.tid, name: name, pool: pool, slot: slot });
    }, 'Team added.');
  }

  // ---- Testing: fill pool scores

  // A tournament made only of the test teams. The fill button never shows
  // for a real event.
  function isTestTournament() {
    var names = {};
    if (isCaptains()) {
      testPlayerNames().forEach(function (n) { names[n] = true; });
      return S.players.length > 0 && S.players.every(function (p) { return names[p.name]; });
    }
    ALL_POOLS.forEach(function (p) { TEST_TEAMS[p].forEach(function (n) { names[n] = true; }); });
    return S.teams.length > 0 && S.teams.every(function (tm) { return names[tm.name]; });
  }

  function fillPanel(poolGames) {
    var t = S.tournament;
    if (!isTestTournament() || t.pools_finalized) return '';
    var left = poolGames.filter(function (m) { return !hasScore(m); }).length;
    if (!left) return '';
    if (S.filling) return '<div class="hub-test"><p><strong>Testing:</strong> filling scores… ' + S.filling + '</p></div>';
    return '<div class="hub-test"><p><strong>Testing:</strong> this tournament uses the test teams, so you can fill the ' + left +
      ' unscored ' + (isSwiss() ? 'game' + (left === 1 ? '' : 's') + ' in this round' : 'pool game' + (left === 1 ? '' : 's')) +
      ' with random valid scores' + (isSwiss() ? '.' : ', then go to Ties &amp; finalize.') + '</p>' +
      confirmOr('fill-scores', isSwiss() ? 'Fill this round\'s scores' : 'Fill pool scores', 'This puts random scores on ' + left + ' games.') + '</div>';
  }

  // A random final: usually 21 to 0-19, sometimes a deuce game like 24-22.
  function randomScore() {
    var w, l;
    if (Math.random() < 0.15) { w = 22 + Math.floor(Math.random() * 4); l = w - 2; }
    else { w = 21; l = Math.floor(Math.random() * 20); }
    return Math.random() < 0.5 ? [w, l] : [l, w];
  }

  function fillScores() {
    var todo = S.matches.filter(function (m) {
      return isSwiss() ? m.stage === 'swiss' && m.swiss_round === D.swiss.currentRound && !hasScore(m) : m.stage === 'pool' && !hasScore(m);
    });
    var done = 0;
    S.confirm = null;
    S.filling = '0 of ' + todo.length;
    render();
    // A few at a time, so 40 games take a few seconds without flooding the server.
    var chunks = [];
    for (var i = 0; i < todo.length; i += 5) chunks.push(todo.slice(i, i + 5));
    var chain = Promise.resolve();
    chunks.forEach(function (chunk) {
      chain = chain.then(function () {
        return Promise.all(chunk.map(function (m) {
          var sc = randomScore();
          return rpc('admin_set_score', { p_match_id: m.id, p_score_a: sc[0], p_score_b: sc[1], p_forfeit: false, p_note: 'Test fill' })
            .then(function () { done++; });
        })).then(function () { S.filling = done + ' of ' + todo.length; render(); });
      });
    });
    act(function () {
      return chain.then(function () { S.filling = null; }, function (e) { S.filling = null; throw e; });
    }, 'Filled ' + todo.length + (isSwiss() ? ' games' : ' pool games') + ' with random scores.');
  }

  function createSchedule() {
    var rows = [];
    POOLS.forEach(function (p, pi) {
      var ids = D.byPool[p].map(function (t) { return t.id; });
      L.generatePoolSchedule(ids, pi + 1).forEach(function (g) {
        rows.push({ tournament_id: S.tid, stage: 'pool', pool: p, game_number: g.gameNumber, court: g.court, team_a: g.teamA, team_b: g.teamB });
      });
    });
    var startStage = isCaptains() && S.tournament.status === 'setup';
    act(function () {
      return request('/rest/v1/matches', 'POST', rows).then(function () {
        return startStage ? request('/rest/v1/tournaments?id=eq.' + S.tid, 'PATCH', { status: 'pool_play' }) : null;
      });
    }, 'Created ' + rows.length + ' pool games.');
  }

  // What a changed score would do to games that come after it. Bracket teams
  // are worked out from earlier results, so a later score stays on its game
  // while the teams above it change. Returns the scored bracket games whose
  // teams would change, as { title, score, was, now }, and for Swiss the next
  // round if it was already drawn from this result.
  function scoreEffects(m, a, b) {
    var after = L.deriveTournament({
      teams: S.teams, manual: S.manual, players: S.players,
      matches: S.matches.map(function (x) { return x.id === m.id ? Object.assign({}, x, { score_a: a, score_b: b }) : x; }),
      poolsFinalized: S.tournament.pools_finalized, format: S.tournament.format
    });
    var pair = function (d, x) {
      var g = (d.bracketGames[x.stage] || []).filter(function (y) { return y.id === x.bracket_game; })[0];
      return g && g.teamA && g.teamB ? [g.teamA, g.teamB] : null;
    };
    var names = function (p) { return p ? teamName(p[0]) + ' vs ' + teamName(p[1]) : 'teams not known'; };
    var order = L.playoffSchedule(D.templates, {}, {}).byGame;
    var moved = S.matches.filter(function (x) {
      return x.bracket_game && x.id !== m.id && hasScore(x) && String(pair(D, x)) !== String(pair(after, x));
    }).sort(function (x, y) { return order[x.bracket_game].order - order[y.bracket_game].order; }).map(function (x) {
      return { title: gameTitle(x.bracket_game), score: x.score_a + '\u2013' + x.score_b, was: names(pair(D, x)), now: names(pair(after, x)) };
    });
    var flipped = hasScore(m) && (a === null || (m.score_a > m.score_b) !== (a > b));
    var drawn = m.stage === 'swiss' && !S.tournament.pools_finalized && flipped && m.swiss_round < D.swiss.currentRound ? m.swiss_round + 1 : 0;
    return { moved: moved, drawn: drawn };
  }

  function effectsHtml() {
    var fx = S.effects;
    var html = '<div class="hub-notice is-error adm-effects" role="alert"><div>';
    if (fx.moved.length) {
      html += '<p>This changes who played in ' + (fx.moved.length === 1 ? 'a game that already has a score' : fx.moved.length + ' games that already have scores') +
        '. Each score stays on its game, so check ' + (fx.moved.length === 1 ? 'it' : 'them') + ' after you save.</p><ul>' +
        fx.moved.map(function (x) { return '<li><b>' + esc(x.title) + ', ' + x.score + '</b><br>Now: ' + esc(x.was) + '<br>After: ' + esc(x.now) + '</li>'; }).join('') + '</ul>';
    }
    if (fx.drawn) {
      html += '<p>Round ' + fx.drawn + ' was already drawn from the old result. After you save, go to Teams &amp; rounds to delete it and draw it again. ' +
        'If you keep it, the Swiss rounds may not be able to finish.</p>';
    }
    return html + '</div><span><button type="button" class="hub-primary" data-act="effects-save">Save anyway</button> ' +
      '<button type="button" data-act="effects-cancel">Go back</button></span></div>';
  }

  function saveGame(id, clear) {
    var m = D.matchById[id];
    var a = null, b = null;
    if (!clear) {
      a = intOrNull(val('gm-a')); b = intOrNull(val('gm-b'));
      var v = a === null || b === null ? { valid: false, reason: 'Enter both scores.' } : L.validateScore(a, b);
      if (!v.valid) { var msg = $('gm-msg'); if (msg) { msg.textContent = v.reason; msg.className = 'hub-entry-msg is-bad'; } return; }
    }
    var note = val('gm-note').trim() || null;
    // Kept until it's saved, so going back or a failed save doesn't lose it.
    S.draft = clear ? null : { id: id, a: a, b: b, note: note || '', message: '' };
    checkThenSend(id, a, b, note, '');
  }

  function scoreOf(m) { return { a: hasScore(m) ? m.score_a : null, b: hasScore(m) ? m.score_b : null }; }

  // Before a score is saved, get the games as they are now: a player may have
  // entered one since this page loaded. Asks first if this game's score isn't
  // the one the host saw on opening it, or if later games would change teams.
  // `agreed` is the list of later games the host has already said yes to.
  function checkThenSend(id, a, b, note, agreed) {
    if (S.busy) return;
    S.busy = true;
    S.flash = null;
    showFlash();
    showBusy();
    var ask = function (m) {
      // The host may have looked at another tab meanwhile.
      S.view = 'games';
      S.gameFilter = m.stage === 'pool' ? m.pool : m.stage === 'swiss' ? 'R' + m.swiss_round : m.stage;
      S.editId = id;
      render();
    };
    request('/rest/v1/matches?tournament_id=eq.' + S.tid + '&select=*').then(function (rows) {
      S.matches = rows;
      return null;
    }, function (e) { return e; }).then(function (err) {
      S.busy = false;
      if (!S.session) { flash(friendly(err), true); render(); return; }
      derive();
      var m = D.matchById[id];
      if (err) {
        if (a === null) flash('Not cleared. ' + friendly(err), true);
        else S.draft = { id: id, a: a, b: b, note: note || '', message: 'Not saved. ' + friendly(err) };
        S.effects = null;
        S.conflict = null;
        ask(m);
        return;
      }
      if (!m) { S.editId = null; flash('That game no longer exists, so nothing was saved.', true); render(); return; }
      var now = scoreOf(m);
      if (S.seen && S.seen.id === id && (now.a !== S.seen.a || now.b !== S.seen.b)) {
        if (now.a === a && now.b === b) {
          S.editId = null; S.draft = null; S.effects = null;
          flash(a === null ? 'That score is already cleared.' : 'That score is already saved.', false);
          render();
          return;
        }
        S.effects = null;
        S.conflict = { id: id, a: a, b: b, note: note, now: now };
        ask(m);
        return;
      }
      var fx = scoreEffects(m, a, b);
      if ((fx.moved.length || fx.drawn) && JSON.stringify(fx) !== agreed) {
        S.effects = { id: id, a: a, b: b, note: note, moved: fx.moved, drawn: fx.drawn };
        ask(m);
        return;
      }
      sendGame(id, a, b, note);
    });
  }

  function conflictHtml(gi) {
    var c = S.conflict;
    var score = function (x) { return '<b>' + esc(gi.a) + ' ' + x.a + ', ' + esc(gi.b) + ' ' + x.b + '</b>'; };
    var dash = function (x) { return x.a + '\u2013' + x.b; };
    return '<div class="hub-notice is-error adm-effects" role="alert"><div><p>' +
      (c.now.a === null ? 'This score was cleared after you opened the game.' : 'A newer score came in after you opened this game: ' + score(c.now) + '.') + '</p><p>' +
      (c.a === null ? 'You were clearing the score.' : 'You typed ' + score(c) + '.') + '</p></div>' +
      '<span><button type="button" class="hub-primary" data-act="conflict-save">' + (c.a === null ? 'Clear it anyway' : 'Save ' + dash(c)) + '</button> ' +
      '<button type="button" data-act="conflict-keep">' + (c.now.a === null ? 'Leave it blank' : 'Keep ' + dash(c.now)) + '</button></span></div>';
  }

  function sendGame(id, a, b, note) {
    if (S.busy) return;
    S.effects = null;
    S.conflict = null;
    var before = S.updatedAt;
    act(function () {
      return rpc('admin_set_score', { p_match_id: id, p_score_a: a, p_score_b: b, p_forfeit: false, p_note: note });
    }, a === null ? 'Score cleared.' : 'Score saved.', function () {
      var m = S.matches.filter(function (x) { return x.id === id; })[0];
      return !!m && m.score_a === a && m.score_b === b;
    }).then(function (saved) {
      if (saved) {
        if (S.editId === id) S.editId = null;
        S.draft = null;
      } else if (S.session && S.flash && a !== null) {
        // Say it in the form, next to what was typed.
        S.editId = id;
        S.draft = { id: id, a: a, b: b, note: note || '', message: S.updatedAt !== before
          ? 'Not saved. ' + S.flash.text
          : 'This may not have saved, because the database couldn\u2019t be reached. Your score is still here: tap Save again in a minute.' };
        S.flash = null;
      }
      render();
    });
  }

  function saveTie(panel) {
    var scope = panel.getAttribute('data-scope');
    var ids = panel.getAttribute('data-teams').split(',');
    var inputs = [].slice.call(panel.querySelectorAll('.tie-order'));
    var nums = inputs.map(function (i) { return intOrNull(i.value); });
    var seen = {};
    var ok = nums.every(function (n) { if (n === null || n < 1 || n > ids.length || seen[n]) return false; seen[n] = true; return true; });
    if (!ok) {
      formError(inputs[0], 'Give each team a different number from 1 to ' + ids.length + '.', inputs[inputs.length - 1].closest('.hub-entry-scores'));
      return;
    }
    var rows = inputs.map(function (inp, i) {
      return { tournament_id: S.tid, scope: scope, team_id: inp.getAttribute('data-team'), order_no: nums[i] };
    });
    act(function () {
      return request('/rest/v1/manual_order?on_conflict=tournament_id,scope,team_id', 'POST', rows,
        { Prefer: 'resolution=merge-duplicates,return=minimal' });
    }, 'Decision saved.');
  }

  function onClick(ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!btn || !(root.contains(btn) || (toast && toast.contains(btn)))) return;
    var a = btn.getAttribute('data-act');
    var id = btn.getAttribute('data-id');
    var tid = S.tid;
    // One change at a time. Looking around is fine while one is being saved.
    if (S.busy && ['view', 'game-filter', 'dismiss', 'toggle'].indexOf(a) < 0) return;
    pressed = btn;
    switch (a) {
      case 'retry': retryOpen(); break;
      case 'login': login(); break;
      case 'logout': signOut(); S.flash = null; render(); break;
      case 'dismiss': S.flash = null; showFlash(); break;
      case 'view': S.view = btn.getAttribute('data-view'); S.editId = null; S.confirm = null; S.flash = null; render(); reload(); break;
      case 'game-filter': S.gameFilter = btn.getAttribute('data-filter'); S.editId = null; render(); reload(); break;
      case 'refresh': S.flash = null; S.editId = null; S.confirm = null; reload(); break;
      case 'confirm-cancel': S.confirm = null; render(); break;
      case 'toggle':
        // Flip in place; the value is read when Save or Create is clicked.
        btn.setAttribute('aria-checked', isOn(btn.id) ? 'false' : 'true');
        break;

      case 'make-current':
        act(function () {
          return request('/rest/v1/tournaments?is_current=eq.true', 'PATCH', { is_current: false })
            .then(function () { return request('/rest/v1/tournaments?id=eq.' + tid, 'PATCH', { is_current: true }); });
        }, 'This tournament is now the one shown on the site.');
        break;
      case 'entry-mode': {
        var mode = btn.getAttribute('data-mode');
        if (!S.tournament || S.entryBusy || mode === entryMode(S.tournament)) break;
        S.entryBusy = mode;
        S.entrySaved = null;
        render();
        act(function () {
          return request('/rest/v1/tournaments?id=eq.' + tid, 'PATCH', { entry_open: mode === 'open', locked: mode === 'final' })
            .then(function () { S.entrySaved = mode; }, function (e) { S.entryBusy = null; throw e; });
        }).then(function () { S.entryBusy = null; render(); });
        break;
      }
      case 'save-settings': {
        var name = val('set-name').trim();
        var date = val('set-date').trim();
        if (!name) { formError($('set-name'), 'The tournament needs a name.'); break; }
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { formError($('set-date'), 'Use the date format YYYY-MM-DD, or leave it blank.'); break; }
        act(function () {
          return request('/rest/v1/tournaments?id=eq.' + tid, 'PATCH', {
            name: name, event_date: date || null, status: val('set-status')
          });
        }, 'Settings saved.');
        break;
      }
      case 'set-code': {
        var code = val('set-code');
        if (code.trim().length < 6) { formError($('set-code'), 'The event code must be at least 6 characters.'); break; }
        act(function () {
          return rpc('set_event_code', { p_tournament_id: tid, p_code: code }).then(function (r) { S.qrCode = code.trim(); return r; });
        }, 'Event code updated. A new player QR code is below.');
        break;
      }
      case 'new-tournament': {
        var nn = val('new-name').trim();
        if (!nn) { formError($('new-name'), 'Give the tournament a name.'); break; }
        var withTeams = isOn('new-test-teams');
        var fmt = ['swiss', 'captains'].indexOf(val('new-format')) >= 0 ? val('new-format') : 'pools';
        var newPlayers = fmt === 'captains' ? parseNames(val('new-players')) : [];
        if (withTeams && fmt === 'captains') newPlayers = testPlayerNames();
        var newCode = val('new-code').trim();
        if (newCode && newCode.length < 6) { formError($('new-code'), 'The event code must be at least 6 characters.'); break; }
        act(function () {
          var body = { name: nn, status: 'setup' };
          if (fmt !== 'pools') body.format = fmt; // pools is the database default
          return request('/rest/v1/tournaments', 'POST', body, { Prefer: 'return=representation' })
            .then(function (rows) {
              if (!rows || !rows[0]) return null;
              S.tid = rows[0].id;
              return Promise.all([
                withTeams && fmt !== 'captains' ? request('/rest/v1/teams', 'POST', testTeamRows(S.tid, fmt)) : null,
                newPlayers.length ? request('/rest/v1/players', 'POST', newPlayers.map(function (n) { return { tournament_id: S.tid, name: n }; })) : null,
                newCode ? rpc('set_event_code', { p_tournament_id: S.tid, p_code: newCode }).then(function () { S.qrCode = newCode; }) : null
              ]);
            });
        }, (fmt === 'captains'
          ? 'Tournament created' + (newPlayers.length ? ' with ' + newPlayers.length + ' players' : '') + '. Next: draw partners on the Players & draw tab.'
          : withTeams
          ? (fmt === 'swiss' ? 'Tournament created with 16 test teams. Next: draw round 1 on the Teams & rounds tab.'
            : 'Tournament created with 20 test teams. Next: create the pool schedule on the Teams & schedule tab.')
          : 'Tournament created.') +
          (newCode ? ' Event code set.' : ' Remember to set an event code before players enter scores.'));
        break;
      }

      case 'tournament-delete': S.confirm = 'tournament-delete'; render(); break;
      case 'tournament-delete-yes': {
        var gone = tid;
        act(function () {
          return request('/rest/v1/tournaments?id=eq.' + gone, 'DELETE').then(function () { S.tid = null; });
        }, 'Tournament deleted.');
        break;
      }

      case 'team-save': saveTeam(id); break;
      case 'team-add': addTeam(); break;
      case 'team-delete':
        act(function () { return request('/rest/v1/teams?id=eq.' + id, 'DELETE'); }, 'Team deleted.');
        break;
      case 'schedule-create': createSchedule(); break;
      case 'players-add': addPlayers(); break;
      case 'player-save': savePlayer(id); break;
      case 'player-delete':
        act(function () { return request('/rest/v1/players?id=eq.' + id, 'DELETE'); }, 'Player removed.');
        break;
      case 'draw-partners': drawPartners(null); break;
      case 'draw-again': S.confirm = 'draw-again'; render(); break;
      case 'draw-again-yes': S.confirm = null; drawPartners(null); break;
      case 'draw-clear': S.confirm = 'draw-clear'; render(); break;
      case 'draw-clear-yes':
        S.swapFrom = null;
        act(function () { return request('/rest/v1/teams?tournament_id=eq.' + tid + '&fours=eq.false', 'DELETE'); }, 'The draw is cleared.');
        break;
      case 'swap-pick': swapPick(id); break;
      case 'draft-start': startDraft(); break;
      case 'draft-pick': {
        var who = playerName(id);
        act(function () { return rpc('draft_pick', { p_tournament_id: tid, p_player: id }); }, who + ' picked.');
        break;
      }
      case 'draft-undo':
        act(function () { return rpc('draft_undo', { p_tournament_id: tid }); }, 'Last pick undone.');
        break;
      case 'draft-reset': S.confirm = 'draft-reset'; render(); break;
      case 'draft-reset-yes':
        act(function () { return rpc('reset_draft', { p_tournament_id: tid }); }, 'The draft is reset.');
        break;
      case 'swiss-draw': S.confirm = 'swiss-draw'; render(); break;
      case 'swiss-draw-yes': S.confirm = null; drawSwissRound(); break;
      case 'swiss-redo': S.confirm = 'swiss-redo'; render(); break;
      case 'swiss-redo-yes': {
        var firstBad = D.swiss.staleRound;
        var bad = D.swiss.rounds.map(function (r) { return r.round; }).filter(function (r) { return firstBad && r >= firstBad; }).reverse();
        act(function () {
          // Latest first, so a failure part-way never leaves a gap.
          return bad.reduce(function (chain, r) {
            return chain.then(function () { return request('/rest/v1/matches?tournament_id=eq.' + tid + '&stage=eq.swiss&swiss_round=eq.' + r, 'DELETE'); });
          }, Promise.resolve());
        }, bad.length === 1 ? 'Round ' + bad[0] + ' deleted. Draw it again below.' : 'Rounds ' + firstBad + ' to ' + bad[0] + ' deleted. Draw round ' + firstBad + ' again below.');
        break;
      }
      case 'swiss-undo': S.confirm = 'swiss-undo'; render(); break;
      case 'swiss-undo-yes': {
        var lastRound = D.swiss.currentRound;
        act(function () {
          return request('/rest/v1/matches?tournament_id=eq.' + tid + '&stage=eq.swiss&swiss_round=eq.' + lastRound, 'DELETE');
        }, 'Round ' + lastRound + ' deleted.');
        break;
      }
      case 'fill-scores': S.confirm = 'fill-scores'; render(); break;
      case 'fill-scores-yes': fillScores(); break;
      case 'schedule-delete': S.confirm = 'schedule-delete'; render(); break;
      case 'schedule-delete-yes':
        act(function () { return request('/rest/v1/matches?tournament_id=eq.' + tid + '&stage=eq.pool', 'DELETE'); }, 'Schedule deleted.');
        break;

      case 'game-edit':
        S.editId = id; S.effects = null; S.conflict = null; S.draft = null;
        S.seen = Object.assign({ id: id }, scoreOf(D.matchById[id]));
        render();
        break;
      case 'game-cancel': S.editId = null; S.effects = null; S.draft = null; render(); break;
      case 'effects-save': {
        var fx = S.effects;
        checkThenSend(fx.id, fx.a, fx.b, fx.note, JSON.stringify({ moved: fx.moved, drawn: fx.drawn }));
        break;
      }
      case 'conflict-save': {
        var c = S.conflict;
        S.seen = { id: c.id, a: c.now.a, b: c.now.b }; // seen now
        S.conflict = null;
        checkThenSend(c.id, c.a, c.b, c.note, '');
        break;
      }
      case 'conflict-keep': S.conflict = null; S.editId = null; S.draft = null; render(); break;
      case 'effects-cancel': S.effects = null; render(); break;
      case 'game-save': saveGame(id, false); break;
      case 'game-clear': saveGame(id, true); break;
      case 'qr-make': {
        var qc = val('qr-code').trim();
        if (!qc) { formError($('qr-code'), 'Type the current event code first.'); break; }
        S.qrCode = qc;
        render();
        break;
      }
      case 'qr-print': printQr(); break;
      case 'qr-copy':
        if (navigator.clipboard) {
          navigator.clipboard.writeText(playerLink(S.qrCode)).then(function () { flash('Link copied.', false); showFlash(); });
        }
        break;

      case 'tie-save': saveTie(btn.closest('[data-scope]')); break;
      case 'tie-clear':
        act(function () {
          return request('/rest/v1/manual_order?tournament_id=eq.' + tid + '&scope=eq.' + btn.getAttribute('data-scope') +
            '&team_id=eq.' + btn.getAttribute('data-team'), 'DELETE');
        }, 'Decision removed.');
        break;

      case 'finalize': S.confirm = 'finalize'; render(); break;
      case 'finalize-yes':
        act(function () { return rpc('finalize_pools', { p_tournament_id: tid }); }, isSwiss() ? 'Swiss rounds finalized. The brackets are live.' : 'Pools finalized. The brackets are live.');
        break;
      case 'reopen': S.confirm = 'reopen'; render(); break;
      case 'reopen-yes':
        act(function () { return rpc('reopen_pools', { p_tournament_id: tid, p_force: true }); }, isSwiss() ? 'Swiss rounds reopened.' : 'Pool play reopened.');
        break;
      default: break;
    }
  }

  function onChange(ev) {
    pressed = null;
    // A picker changed while something else is being saved: put it back.
    if (S.busy && ev.target.matches && ev.target.matches('#adm-tournament, [data-court-for]')) { render(); return; }
    var courtFor = ev.target.getAttribute && ev.target.getAttribute('data-court-for');
    if (courtFor) {
      var c = ev.target.value ? parseInt(ev.target.value, 10) : null;
      act(function () { return request('/rest/v1/matches?id=eq.' + encodeURIComponent(courtFor), 'PATCH', { court: c }); },
        c ? 'Moved to court ' + c + '.' : 'Back to its default court.');
      return;
    }
    if (ev.target.id === 'new-format') {
      showPlayersBox();
      return;
    }
    if (ev.target.id === 'adm-tournament') {
      S.tid = ev.target.value;
      S.editId = null;
      act(function () { return null; }, null);
    }
  }

  function onKeydown(ev) {
    if (ev.key === 'Enter' && /^adm-(email|pass)$/.test(ev.target.id)) { ev.preventDefault(); pressed = root.querySelector('[data-act=login]'); login(); }
  }

  // ------------------------------------------------------------------- boot

  function boot() {
    root = document.getElementById('admin-root');
    if (!root) return;
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('keydown', onKeydown);
    root.addEventListener('input', clearFormError);
    setInterval(checkForNews, CHECK_MS);
    document.addEventListener('visibilitychange', checkForNews);
    window.addEventListener('online', function () { pressed = null; retryOpen(); });
    var saved = null;
    try { saved = JSON.parse(ssGet(SESSION_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved) { S.booting = false; render(); return; }
    S.session = saved;
    openHostPage().catch(function (e) { flash(friendly(e), true); }).then(function () { S.booting = false; render(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
  window.__admin = { state: S };
})();
