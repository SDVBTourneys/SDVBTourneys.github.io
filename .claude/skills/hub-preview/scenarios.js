// Ready-made tournaments for previews. Each scenario returns the rows the
// fake backend starts with: { tournaments, teams, matches, manual_order, codes }.
// Everything is deterministic, so the same scenario always looks the same.
'use strict';
const path = require('path');
const L = require(path.resolve(__dirname, '../../../assets/js/tracker/logic.js'));

const TID = 'preview-tournament';
const CODE = 'TEST'; // the event code every scenario uses

const NAMES = ['Ross & Rachel', 'Jim & Pam', 'Homer & Marge', 'Jack & Rose', 'Shrek & Fiona',
  'Aladdin & Jasmine', 'Barbie & Ken', 'Mickey & Minnie', 'Mulder & Scully', 'Carrie & Big',
  'Leslie & Ben', 'Peter & Lois', 'Danny & Sandy', 'Bonnie & Clyde', 'Johnny & June',
  'Kermit & Piggy', 'Bert & Ernie', 'Lilo & Stitch', 'Tom & Jerry', 'Beyoncé & Jay-Z'];

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// A valid final score (to 21, win by 2): usually 21 to 8-19, sometimes
// an overtime game like 23-21.
function score(r) {
  if (r() < 0.15) { const k = Math.floor(r() * 3); return [23 + k, 21 + k]; }
  return [21, 8 + Math.floor(r() * 12)];
}

function tournament(o) {
  return Object.assign({ id: TID, name: 'Preview Tournament', format: 'pools', status: 'pool_play', pools_finalized: false,
    entry_open: true, locked: false, is_current: true, data_version: 1 }, o);
}

// 4 pools of 5. `played` says which game numbers have scores in each pool;
// `fixed` pins specific results ({ 'B': { '1-2': [21, 15] } }, by slot pair).
function pools(played, fixed, edited) {
  const r = rng(7);
  const teams = [];
  const ms = [];
  ['A', 'B', 'C', 'D'].forEach((p, pi) => {
    const ids = [];
    for (let s = 1; s <= 5; s++) {
      const id = 'T' + p + s;
      ids.push(id);
      teams.push({ id, tournament_id: TID, name: NAMES[pi * 5 + s - 1], pool: p, slot: s });
    }
    L.generatePoolSchedule(ids, pi + 1).forEach((g) => {
      const on = (played[p] || []).includes(g.gameNumber);
      let sc = null;
      if (on) {
        const a = +g.teamA.slice(2), b = +g.teamB.slice(2);
        const f = fixed && fixed[p];
        if (f && f[a + '-' + b]) sc = f[a + '-' + b];
        else if (f && f[b + '-' + a]) sc = f[b + '-' + a].slice().reverse();
        else { sc = score(r); if (r() < 0.5) sc.reverse(); }
      }
      ms.push({ id: 'm' + p + g.gameNumber, tournament_id: TID, stage: 'pool', pool: p, game_number: g.gameNumber, court: g.court,
        team_a: g.teamA, team_b: g.teamB, score_a: sc ? sc[0] : null, score_b: sc ? sc[1] : null,
        edit_count: on && edited && edited[p] === g.gameNumber ? 1 : 0 });
    });
  });
  return { teams, matches: ms };
}

const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
// Pool B ends in a three-way tie at 3-1 (slots 1, 2, 3) settled by points
// among the tied teams, so tiebreak notes show once the pool is done.
const B_TIE = { '1-2': [21, 15], '2-3': [21, 19], '1-3': [18, 21], '1-4': [21, 19], '1-5': [21, 19],
  '2-4': [21, 0], '2-5': [21, 0], '3-4': [21, 19], '3-5': [21, 19], '4-5': [21, 10] };

function swiss(stopAfter) {
  const r = rng(5);
  const teams = NAMES.slice(0, 16).map((n, i) => ({ id: 'S' + (i + 1), tournament_id: TID, name: n, pool: null, slot: null }));
  const ms = [];
  const manual = { cross: {} };
  for (;;) {
    const sw = L.deriveSwiss(teams, ms, manual);
    if (!sw.canDraw) break;
    if (stopAfter && sw.nextRound > stopAfter.round) break;
    const pairs = sw.currentRound === 0 ? L.swissFirstRound(teams.map((t) => t.id), r) : L.swissPairings(sw.standings, sw.played);
    L.swissRoundGames(pairs, sw.nextRound, sw.nextNumber).forEach((g, i) => {
      const partial = stopAfter && g.round === stopAfter.round && i >= stopAfter.scored;
      const sc = partial ? null : score(r);
      if (sc && r() < 0.5) sc.reverse();
      ms.push({ id: 'g' + g.gameNumber, tournament_id: TID, stage: 'swiss', swiss_round: g.round, game_number: g.gameNumber, court: g.court,
        team_a: g.teamA, team_b: g.teamB, score_a: sc ? sc[0] : null, score_b: sc ? sc[1] : null, edit_count: 0 });
    });
  }
  // Settle any seeding tie the rules could not, as the host would.
  const manualRows = [];
  const st = L.deriveSwiss(teams, ms, manual).standings;
  (st.unresolvedGroups || []).forEach((grp) => grp.forEach((id, i) => manualRows.push({ tournament_id: TID, scope: 'cross', team_id: id, order_no: i + 1 })));
  return { teams, matches: ms, manual_order: manualRows };
}

function bracketRows(kind, scored) {
  const rows = kind === 'swiss'
    ? ['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'W-SF-1', 'W-SF-2', 'W-F', 'L-QF-1', 'L-QF-2', 'L-QF-3', 'L-QF-4', 'L-SF-1', 'L-SF-2', 'L-F']
    : ['W-R1-1', 'W-R1-2', 'W-R1-3', 'W-R1-4', 'W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'W-SF-1', 'W-SF-2', 'W-F', 'L-QF-1', 'L-QF-2', 'L-QF-3', 'L-QF-4', 'L-SF-1', 'L-SF-2', 'L-F'];
  const feeds = { 'W-R1-1': 'W-QF-2', 'W-R1-2': 'W-QF-4', 'W-R1-3': 'W-QF-3', 'W-R1-4': 'W-QF-1', 'W-QF-1': 'W-SF-1', 'W-QF-2': 'W-SF-1', 'W-QF-3': 'W-SF-2', 'W-QF-4': 'W-SF-2',
    'W-SF-1': 'W-F', 'W-SF-2': 'W-F', 'L-QF-1': 'L-SF-1', 'L-QF-2': 'L-SF-1', 'L-QF-3': 'L-SF-2', 'L-QF-4': 'L-SF-2', 'L-SF-1': 'L-F', 'L-SF-2': 'L-F' };
  return rows.map((g, i) => {
    const sc = scored.includes(g) ? (i % 2 ? [17, 21] : [21, 16]) : null;
    return { id: 'b' + g, tournament_id: TID, stage: g[0] === 'W' ? 'winners' : 'losers', bracket_game: g, feeds_into: feeds[g] || null,
      score_a: sc ? sc[0] : null, score_b: sc ? sc[1] : null };
  });
}

// Draw & Captains: 16 players (made-up first names), drawn into these pairs.
// In each pool the lower slot always wins, so standings are slot order, and in
// the bracket side A always wins: the doubles final is Dana & Kai (A1) over
// Eli & Nia (B1).
const PLAYERS = ['Alex', 'Bri', 'Cam', 'Dana', 'Eli', 'Fran', 'Gus', 'Hana', 'Ivy', 'Jules', 'Kai', 'Lena', 'Max', 'Nia', 'Omar', 'Pia'];
const DRAW = { A: [['Dana', 'Kai'], ['Gus', 'Ivy'], ['Bri', 'Omar'], ['Hana', 'Max']], B: [['Eli', 'Nia'], ['Alex', 'Lena'], ['Cam', 'Pia'], ['Fran', 'Jules']] };
// Pick order agreed in person, then the 12 picks in order.
const CAPTAIN_ORDER = ['Nia', 'Kai', 'Eli', 'Dana'];
const PICKS = ['Omar', 'Cam', 'Max', 'Ivy', 'Gus', 'Hana', 'Lena', 'Jules', 'Fran', 'Alex', 'Bri', 'Pia'];
const pid = (name) => 'P' + name;

// stage: 'setup' (players only) | 'pools' (some games) | 'pools-done' |
// 'playoffs' (quarterfinals scored) | 'final' (doubles final scored) |
// 'draft' (5 picks made) | 'fours' (draft done, semifinal 1 scored)
function captains(stage) {
  const r = rng(11);
  const players = PLAYERS.map((n) => ({ id: pid(n), tournament_id: TID, name: n }));
  const t = tournament({ format: 'captains', name: 'Summer Draw', status: stage === 'setup' ? 'setup' : 'pool_play' });
  if (stage === 'setup') return { tournaments: [t], teams: [], players, matches: [] };
  const teams = [];
  const ms = [];
  ['A', 'B'].forEach((p, pi) => {
    const ids = DRAW[p].map((pair, i) => {
      const id = 'C' + p + (i + 1);
      teams.push({ id, tournament_id: TID, name: pair.join(' & '), players: pair.join(' & '), pool: p, slot: i + 1 });
      pair.forEach((n) => { players.find((x) => x.name === n).team_id = id; });
      return id;
    });
    L.generatePoolSchedule(ids, pi + 1).forEach((g) => {
      const on = stage !== 'pools' || g.gameNumber <= (p === 'A' ? 4 : 2);
      let sc = null;
      if (on) { sc = [21, 9 + Math.floor(r() * 11)]; if (ids.indexOf(g.teamA) > ids.indexOf(g.teamB)) sc.reverse(); }
      ms.push({ id: 'm' + p + g.gameNumber, tournament_id: TID, stage: 'pool', pool: p, game_number: g.gameNumber, court: g.court,
        team_a: g.teamA, team_b: g.teamB, score_a: sc ? sc[0] : null, score_b: sc ? sc[1] : null });
    });
  });
  if (stage === 'pools' || stage === 'pools-done') return { tournaments: [t], teams, players, matches: ms };

  t.status = 'playoffs'; t.pools_finalized = true;
  const feeds = { 'W-QF-1': 'W-SF-1', 'W-QF-2': 'W-SF-1', 'W-QF-3': 'W-SF-2', 'W-QF-4': 'W-SF-2', 'W-SF-1': 'W-F', 'W-SF-2': 'W-F' };
  const done = stage === 'playoffs' ? ['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4'] : Object.keys(feeds).concat('W-F');
  Object.keys(feeds).concat('W-F').forEach((g, i) => {
    const sc = done.includes(g) ? [21, 13 + (i % 3) * 2] : null;
    ms.push({ id: 'b' + g, tournament_id: TID, stage: 'winners', bracket_game: g, feeds_into: feeds[g] || null, score_a: sc ? sc[0] : null, score_b: sc ? sc[1] : null });
  });
  if (stage === 'playoffs' || stage === 'final') return { tournaments: [t], teams, players, matches: ms };

  CAPTAIN_ORDER.forEach((n, i) => {
    const pl = players.find((x) => x.name === n);
    pl.captain_pick = i + 1; pl.four_team_id = 'F' + n;
    teams.push({ id: 'F' + n, tournament_id: TID, name: 'Team ' + n, players: n, pool: null, slot: null, fours: true });
  });
  const upto = stage === 'draft' ? 5 : 12;
  PICKS.slice(0, upto).forEach((n, i) => {
    const pl = players.find((x) => x.name === n);
    pl.draft_pick = i + 1; pl.four_team_id = 'F' + CAPTAIN_ORDER[L.snakeSlot(i + 1) - 1];
  });
  if (stage === 'fours') {
    ms.push({ id: 'cC-SF-1', tournament_id: TID, stage: 'fours', bracket_game: 'C-SF-1', feeds_into: 'C-F', score_a: 19, score_b: 21 });
    ms.push({ id: 'cC-SF-2', tournament_id: TID, stage: 'fours', bracket_game: 'C-SF-2', feeds_into: 'C-F', score_a: null, score_b: null });
    ms.push({ id: 'cC-F', tournament_id: TID, stage: 'fours', bracket_game: 'C-F', feeds_into: null, score_a: null, score_b: null });
  }
  return { tournaments: [t], teams, players, matches: ms };
}

const SCENARIOS = {
  'empty': {
    about: 'A tournament in setup with no teams yet.',
    build: () => ({ tournaments: [tournament({ status: 'setup' })], teams: [], matches: [] })
  },
  'pools-start': {
    about: '4 pools of 5, schedule made, no scores yet.',
    build: () => Object.assign({ tournaments: [tournament()] }, pools({}))
  },
  'pools-mid': {
    about: 'Pool play under way: A has 6 of 10 played (game 4 edited), B none, C 2, D games 1, 3, 5 (out of order).',
    build: () => Object.assign({ tournaments: [tournament()] }, pools({ A: [1, 2, 3, 4, 5, 6], C: [1, 2], D: [1, 3, 5] }, null, { A: 4 }))
  },
  'pools-done': {
    about: 'Every pool game scored, not finalized. Pool B has a three-way tie broken by points among the tied teams.',
    build: () => Object.assign({ tournaments: [tournament()] }, pools({ A: ALL, B: ALL, C: ALL, D: ALL }, { B: B_TIE }))
  },
  'playoffs': {
    about: 'Pools finalized, brackets live: winners round 1 and losers quarterfinals scored.',
    build: () => {
      const p = pools({ A: ALL, B: ALL, C: ALL, D: ALL }, { B: B_TIE });
      const scored = ['W-R1-1', 'W-R1-2', 'W-R1-3', 'W-R1-4', 'L-QF-1', 'L-QF-2', 'L-QF-3', 'L-QF-4'];
      return { tournaments: [tournament({ status: 'playoffs', pools_finalized: true })], teams: p.teams, matches: p.matches.concat(bracketRows('pools', scored)) };
    }
  },
  'complete': {
    about: 'Every bracket game scored: both champions known.',
    build: () => {
      const p = pools({ A: ALL, B: ALL, C: ALL, D: ALL }, { B: B_TIE });
      const all = bracketRows('pools', []).map((r) => r.bracket_game);
      return { tournaments: [tournament({ status: 'playoffs', pools_finalized: true })], teams: p.teams, matches: p.matches.concat(bracketRows('pools', all)) };
    }
  },
  'swiss-mid': {
    about: 'Swiss, 16 teams: round 1 done, round 2 drawn with 4 of 8 games scored.',
    build: () => Object.assign({ tournaments: [tournament({ format: 'swiss', name: 'Preview Swiss' })] }, swiss({ round: 2, scored: 4 }))
  },
  'swiss-done': {
    about: 'Swiss rounds finished (every team at 3 wins or 3 losses), not finalized yet.',
    build: () => Object.assign({ tournaments: [tournament({ format: 'swiss', name: 'Preview Swiss' })] }, swiss())
  },
  'swiss-playoffs': {
    about: 'Swiss finalized, brackets live: both quarterfinal rounds scored.',
    build: () => {
      const s = swiss();
      const scored = ['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'L-QF-1', 'L-QF-2', 'L-QF-3', 'L-QF-4'];
      return { tournaments: [tournament({ format: 'swiss', name: 'Preview Swiss', status: 'playoffs', pools_finalized: true })],
        teams: s.teams, matches: s.matches.concat(bracketRows('swiss', scored)), manual_order: s.manual_order };
    }
  },
  'captains-setup': { about: 'Draw & Captains: 16 players entered, partners not drawn yet.', build: () => captains('setup') },
  'captains-pools': { about: 'Draw & Captains: partners drawn, pool A 4 of 6 played, pool B 2 of 6.', build: () => captains('pools') },
  'captains-pools-done': { about: 'Draw & Captains: all 12 pool games scored, not finalized.', build: () => captains('pools-done') },
  'captains-playoffs': { about: 'Draw & Captains: doubles bracket live, quarterfinals scored.', build: () => captains('playoffs') },
  'captains-final': { about: 'Draw & Captains: doubles final scored (Dana & Kai beat Eli & Nia), draft not started.', build: () => captains('final') },
  'captains-draft': { about: 'Draw & Captains: 4s draft under way, 5 of 12 picks made (Eli on the clock).', build: () => captains('draft') },
  'captains-fours': { about: 'Draw & Captains: draft done, 4s semifinal 1 scored.', build: () => captains('fours') }
};

function build(name, opts) {
  const sc = SCENARIOS[name];
  if (!sc) throw new Error('Unknown scenario "' + name + '". Try: ' + Object.keys(SCENARIOS).join(', '));
  const data = sc.build();
  opts = opts || {};
  if (opts.closed) data.tournaments[0].entry_open = false;
  data.codes = opts.noCode ? {} : { [TID]: CODE };
  return data;
}

module.exports = { SCENARIOS, build, CODE, TID };
