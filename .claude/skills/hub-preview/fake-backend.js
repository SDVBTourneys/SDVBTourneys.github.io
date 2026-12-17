// A small, stateful stand-in for the Supabase REST API, enough to drive the
// Tournament Hub (index.html#hub) and the host page (admin.html) in a
// browser without touching the real database. Every request to the
// project's Supabase URL is answered from the in-memory `db` below.
//
// It mirrors the parts of supabase/migrations that the pages rely on
// (score checks, round locks, finalize/reopen). It is a test double, not
// a copy of the database rules: when a migration changes behavior the
// pages depend on, update the matching rpc here too.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const L = require(path.join(ROOT, 'assets/js/tracker/logic.js'));
const SUPABASE_URL = /supabaseUrl:\s*'([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'assets/js/tracker/config.js'), 'utf8'))[1];
const uuid = () => crypto.randomUUID();

const db = { tournaments: [], teams: [], matches: [], manual_order: [], score_log: [], codes: {} };

// Bracket games created when pool play (or the Swiss stage) is finalized,
// as in finalize_pools: [bracket_game, stage, feeds_into].
const BRACKETS = {
  pools: [['W-R1-1', 'winners', 'W-QF-2'], ['W-R1-2', 'winners', 'W-QF-4'], ['W-R1-3', 'winners', 'W-QF-3'], ['W-R1-4', 'winners', 'W-QF-1'],
    ['W-QF-1', 'winners', 'W-SF-1'], ['W-QF-2', 'winners', 'W-SF-1'], ['W-QF-3', 'winners', 'W-SF-2'], ['W-QF-4', 'winners', 'W-SF-2'],
    ['W-SF-1', 'winners', 'W-F'], ['W-SF-2', 'winners', 'W-F'], ['W-F', 'winners', null],
    ['L-QF-1', 'losers', 'L-SF-1'], ['L-QF-2', 'losers', 'L-SF-1'], ['L-QF-3', 'losers', 'L-SF-2'], ['L-QF-4', 'losers', 'L-SF-2'],
    ['L-SF-1', 'losers', 'L-F'], ['L-SF-2', 'losers', 'L-F'], ['L-F', 'losers', null]],
  swiss: [['W-QF-1', 'winners', 'W-SF-1'], ['W-QF-2', 'winners', 'W-SF-1'], ['W-QF-3', 'winners', 'W-SF-2'], ['W-QF-4', 'winners', 'W-SF-2'],
    ['W-SF-1', 'winners', 'W-F'], ['W-SF-2', 'winners', 'W-F'], ['W-F', 'winners', null],
    ['L-QF-1', 'losers', 'L-SF-1'], ['L-QF-2', 'losers', 'L-SF-1'], ['L-QF-3', 'losers', 'L-SF-2'], ['L-QF-4', 'losers', 'L-SF-2'],
    ['L-SF-1', 'losers', 'L-F'], ['L-SF-2', 'losers', 'L-F'], ['L-F', 'losers', null]]
};

function newMatch(o) {
  return Object.assign({ id: uuid(), stage: null, pool: null, swiss_round: null, game_number: null, court: null, bracket_game: null, feeds_into: null,
    team_a: null, team_b: null, score_a: null, score_b: null, is_forfeit: false, edit_count: 0 }, o);
}

function reset(data) {
  db.tournaments = []; db.teams = []; db.matches = []; db.manual_order = []; db.score_log = []; db.codes = {};
  if (!data) return;
  ['tournaments', 'teams', 'manual_order'].forEach((k) => { if (data[k]) db[k] = data[k].map((r) => Object.assign({}, r)); });
  db.tournaments = db.tournaments.map((t) => Object.assign({ id: uuid(), name: 'Preview', format: 'pools', status: 'pool_play', pools_finalized: false,
    entry_open: true, locked: false, is_current: true, data_version: 1, event_date: null, created_at: new Date().toISOString() }, t));
  db.teams = db.teams.map((t) => Object.assign({ pool: null, slot: null, players: null }, t));
  db.matches = (data.matches || []).map(newMatch);
  Object.assign(db.codes, data.codes || {});
}

function parseFilters(url) {
  const u = new URL(url);
  const f = [];
  for (const [k, v] of u.searchParams) {
    if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
    const m = /^(eq|neq|gt|lt)\.(.*)$/.exec(v);
    if (m) f.push([k, m[1], m[2]]);
  }
  return f;
}
function matches(row, filters) {
  return filters.every(([k, op, v]) => {
    const rv = row[k] === null || row[k] === undefined ? 'null' : String(row[k]);
    if (op === 'eq') return rv === v;
    if (op === 'neq') return rv !== v;
    return true;
  });
}
function bump(tid) { const t = db.tournaments.find((x) => x.id === tid); if (t) t.data_version++; }

function setScore(m, a, b, who, source) {
  db.score_log.unshift({ id: db.score_log.length + 1, match_id: m.id, old_a: m.score_a, old_b: m.score_b, new_a: a, new_b: b, is_forfeit: false,
    source, entered_by: who, created_at: new Date().toISOString() });
  if (m.score_a !== null && a !== null) m.edit_count++;
  m.score_a = a; m.score_b = b; bump(m.tournament_id);
}

const rpcs = {
  is_admin: () => true,
  has_event_code: (b) => !!db.codes[b.p_tournament_id],
  set_event_code: (b) => { db.codes[b.p_tournament_id] = String(b.p_code).trim().toUpperCase(); return null; },
  admin_set_score: (b) => { const m = db.matches.find((x) => x.id === b.p_match_id); setScore(m, b.p_score_a, b.p_score_b, 'host', 'admin'); return { ok: true, match: m }; },
  submit_score: (b) => {
    const m = db.matches.find((x) => x.id === b.p_match_id);
    if (!m) return { ok: false, error: 'match_not_found', message: 'That game was not found.' };
    const t = db.tournaments.find((x) => x.id === m.tournament_id);
    if (t.locked || !t.entry_open) return { ok: false, error: 'entry_closed', message: 'Score entry is closed.' };
    if (!db.codes[t.id]) return { ok: false, error: 'no_event_code', message: 'Score entry is not open yet.' };
    if (String(b.p_event_code || '').trim().toUpperCase() !== db.codes[t.id]) return { ok: false, error: 'bad_code', message: 'That event code is not right.' };
    if (m.stage === 'pool' && t.pools_finalized) return { ok: false, error: 'pools_finalized', message: 'Pool play is finalized.' };
    if (m.stage === 'swiss') {
      if (t.pools_finalized) return { ok: false, error: 'pools_finalized', message: 'The Swiss rounds are finalized.' };
      if (db.matches.some((n) => n.tournament_id === t.id && n.stage === 'swiss' && n.swiss_round > m.swiss_round)) {
        return { ok: false, error: 'round_closed', message: 'The next round has been drawn. Ask the host to change this score.' };
      }
    }
    if (!L.validateScore(b.p_score_a, b.p_score_b).valid) return { ok: false, error: 'invalid_score', message: 'That is not a valid final score (to 21, win by 2).' };
    setScore(m, b.p_score_a, b.p_score_b, b.p_entered_by, 'player');
    return { ok: true, match: m };
  },
  finalize_pools: (b) => {
    const t = db.tournaments.find((x) => x.id === b.p_tournament_id);
    const stage = t.format === 'swiss' ? 'swiss' : 'pool';
    const ms = db.matches.filter((m) => m.tournament_id === t.id && m.stage === stage);
    if (!ms.length || ms.some((m) => m.score_a === null)) throw new Error('games still have no score');
    BRACKETS[t.format === 'swiss' ? 'swiss' : 'pools'].forEach(([g, s, f]) => db.matches.push(newMatch({ tournament_id: t.id, stage: s, bracket_game: g, feeds_into: f })));
    t.pools_finalized = true; t.status = 'playoffs'; bump(t.id); return null;
  },
  reopen_pools: (b) => {
    db.matches = db.matches.filter((m) => !(m.tournament_id === b.p_tournament_id && (m.stage === 'winners' || m.stage === 'losers')));
    const t = db.tournaments.find((x) => x.id === b.p_tournament_id); t.pools_finalized = false; t.status = 'pool_play'; bump(t.id); return null;
  }
};

async function handle(route) {
  const req = route.request();
  const url = req.url();
  const method = req.method();
  const json = (body, status) => route.fulfill({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });
  if (url.includes('/auth/v1/token')) {
    return json({ access_token: 'preview', refresh_token: 'preview', expires_in: 3600, user: { email: 'host@example.com' } });
  }
  const rp = /\/rest\/v1\/rpc\/(\w+)/.exec(url);
  if (rp) {
    if (!rpcs[rp[1]]) return json({ message: 'fake backend: rpc ' + rp[1] + ' is not implemented' }, 404);
    try { return json(rpcs[rp[1]](JSON.parse(req.postData() || '{}'))); } catch (e) { return json({ message: e.message }, 400); }
  }
  const tm = /\/rest\/v1\/(\w+)/.exec(url);
  const table = tm && tm[1];
  if (!db[table] || table === 'codes') return json([]);
  const filters = parseFilters(url);
  if (method === 'GET') {
    let rows = db[table].filter((r) => matches(r, filters));
    if (table === 'tournaments' && url.includes('order=created_at.desc')) rows = rows.slice().reverse();
    if (/limit=1\b/.test(url)) rows = rows.slice(0, 1);
    return json(rows);
  }
  if (method === 'POST') {
    const body = JSON.parse(req.postData());
    const list = Array.isArray(body) ? body : [body];
    let made;
    try {
      made = list.map((o) => {
        if (table === 'tournaments') return Object.assign({ id: uuid(), format: 'pools', status: 'setup', pools_finalized: false, entry_open: true, locked: false, is_current: false, data_version: 0, event_date: null, created_at: new Date().toISOString() }, o);
        if (table === 'teams') return Object.assign({ id: uuid(), pool: null, slot: null, players: null }, o);
        if (table === 'matches') {
          const row = newMatch(o);
          if (row.stage === 'swiss' && db.matches.some((m) => m.tournament_id === row.tournament_id && m.stage === 'swiss' && m.game_number === row.game_number)) {
            throw new Error('duplicate key value violates unique constraint "matches_swiss_game"');
          }
          return row;
        }
        return Object.assign({}, o);
      });
    } catch (e) { return json({ message: e.message }, 409); }
    made.forEach((r) => { db[table].push(r); if (r.tournament_id) bump(r.tournament_id); });
    return json(made, 201);
  }
  if (method === 'PATCH') {
    const body = JSON.parse(req.postData());
    const rows = db[table].filter((r) => matches(r, filters));
    if (table === 'tournaments' && body.is_current) db.tournaments.forEach((t) => { t.is_current = false; });
    rows.forEach((r) => { Object.assign(r, body); bump(r.tournament_id || r.id); });
    return json(rows);
  }
  if (method === 'DELETE') {
    const gone = db[table].filter((r) => matches(r, filters));
    db[table] = db[table].filter((r) => !matches(r, filters));
    gone.forEach((r) => bump(r.tournament_id));
    return json(gone);
  }
  return json([]);
}

// Answer every request to the project's Supabase URL from `db`.
async function install(page) {
  await page.route(SUPABASE_URL + '/**', handle);
}

module.exports = { db, reset, install, SUPABASE_URL };
