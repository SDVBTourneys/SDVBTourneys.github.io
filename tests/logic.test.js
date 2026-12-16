// Run with:  node --test tests/logic.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../assets/js/tracker/logic.js');

// A game the first-named team won.
const g = (winner, loser, sw, sl) => ({ teamA: winner, teamB: loser, scoreA: sw, scoreB: sl });
const ids = (rows) => rows.map((r) => r.teamId);
const TEAMS = ['A', 'B', 'C', 'D', 'E'];

// ---------------------------------------------------------------------------
// Score validation
// ---------------------------------------------------------------------------

test('validateScore accepts legal finals', () => {
  for (const [a, b] of [[21, 15], [15, 21], [21, 19], [22, 20], [24, 22], [21, 0], [0, 21], [30, 28]]) {
    assert.equal(L.validateScore(a, b).valid, true, `${a}-${b} should be valid`);
  }
});

test('validateScore rejects illegal finals', () => {
  const bad = [
    [21, 20, 'win by 2'],
    [23, 22, 'win by 2'],
    [20, 18, 'reach 21'],
    [22, 19, 'ended at 21-19'],
    [30, 20, 'ended at 22-20'],
    [21, 21, 'tie'],
    [-1, 21, 'negative'],
    [21.5, 10, 'whole'],
    [NaN, 10, 'whole']
  ];
  for (const [a, b, why] of bad) {
    const r = L.validateScore(a, b);
    assert.equal(r.valid, false, `${a}-${b} should be invalid`);
    assert.ok(r.reason.toLowerCase().includes(why), `${a}-${b}: "${r.reason}" should mention "${why}"`);
  }
});

test('validateScore reports the winning side', () => {
  assert.equal(L.validateScore(21, 10).winner, 'a');
  assert.equal(L.validateScore(10, 21).winner, 'b');
});

// ---------------------------------------------------------------------------
// Pool standings and tiebreakers
// ---------------------------------------------------------------------------

// Results against D and E that give A, B and C three wins each when they
// beat both. D beats E.
const vsDE = () => [
  g('A', 'D', 21, 10), g('A', 'E', 21, 10),
  g('B', 'D', 21, 10), g('B', 'E', 21, 10),
  g('C', 'D', 21, 10), g('C', 'E', 21, 10),
  g('D', 'E', 21, 10)
];

test('clear standings with no ties', () => {
  const matches = [];
  for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) matches.push(g(TEAMS[i], TEAMS[j], 21, 10));
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(ids(r.rows), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(r.rows.map((x) => x.w), [4, 3, 2, 1, 0]);
  assert.equal(r.complete, true);
  assert.equal(r.needsManual, false);
  assert.equal(r.rows[0].tiebreak, null);
});

test('two-way ties are settled by head-to-head', () => {
  const matches = [
    g('A', 'B', 21, 15), g('C', 'A', 21, 15), g('A', 'D', 21, 15), g('A', 'E', 21, 15),
    g('B', 'C', 21, 15), g('B', 'D', 21, 15), g('B', 'E', 21, 15),
    g('D', 'C', 21, 15), g('E', 'C', 21, 15), g('D', 'E', 21, 15)
  ];
  // Wins: A3 B3 D2 C1 E1. A beat B; E beat C.
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(ids(r.rows), ['A', 'B', 'D', 'E', 'C']);
  assert.equal(r.rows[0].tiebreak, 'head-to-head');
  assert.equal(r.rows[3].tiebreak, 'head-to-head');
  assert.equal(r.needsManual, false);
});

test('three-way ties count only games among the tied teams', () => {
  // A, B, C all finish 3-1. Among them: A>B 21-15, B>C 21-19, C>A 21-18.
  // Mini-table differential: A +3, C +1, B -4.
  // Overall differential would favor B (21-0 wins over D and E), which must NOT count.
  const matches = [
    g('A', 'B', 21, 15), g('B', 'C', 21, 19), g('C', 'A', 21, 18),
    g('A', 'D', 21, 19), g('A', 'E', 21, 19),
    g('B', 'D', 21, 0), g('B', 'E', 21, 0),
    g('C', 'D', 21, 19), g('C', 'E', 21, 19),
    g('D', 'E', 21, 10)
  ];
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(ids(r.rows), ['A', 'C', 'B', 'D', 'E']);
  assert.equal(r.rows[0].tiebreak, 'point differential among tied teams');
  const overall = Object.fromEntries(r.rows.map((x) => [x.teamId, x.diff]));
  assert.ok(overall.B > overall.A, 'sanity check: overall differential would have ranked B first');
});

test('a mini-table that splits the group is re-applied (two left: head-to-head)', () => {
  // Among A, B, C: A>B 21-17, B>C 21-15, C>A 21-19 -> A +2, B +2, C -4.
  // A and B are still tied, so head-to-head decides (A beat B).
  const matches = [
    g('A', 'B', 21, 17), g('B', 'C', 21, 15), g('C', 'A', 21, 19),
    ...vsDE()
  ];
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(ids(r.rows), ['A', 'B', 'C', 'D', 'E']);
  assert.equal(r.rows[0].tiebreak, 'head-to-head');
  assert.equal(r.rows[1].tiebreak, 'head-to-head');
  assert.equal(r.rows[2].tiebreak, 'point differential among tied teams');
});

test('a fully tied mini-table is flagged, and a manual order settles it', () => {
  const matches = [
    g('A', 'B', 21, 19), g('B', 'C', 21, 19), g('C', 'A', 21, 19),
    ...vsDE()
  ];
  const flagged = L.poolStandings(TEAMS, matches);
  assert.equal(flagged.needsManual, true);
  assert.deepEqual(flagged.unresolvedGroups, [['A', 'B', 'C']]);
  assert.equal(flagged.rows[0].tiebreak, 'unresolved');

  const settled = L.poolStandings(TEAMS, matches, { manualOrder: { B: 1, A: 2, C: 3 } });
  assert.deepEqual(ids(settled.rows), ['B', 'A', 'C', 'D', 'E']);
  assert.equal(settled.rows[0].tiebreak, 'manual');
  assert.equal(settled.needsManual, false);
});

test('an incomplete manual order does not settle a tie', () => {
  const matches = [
    g('A', 'B', 21, 19), g('B', 'C', 21, 19), g('C', 'A', 21, 19),
    ...vsDE()
  ];
  const r = L.poolStandings(TEAMS, matches, { manualOrder: { A: 1, B: 2 } });
  assert.equal(r.needsManual, true);
});

test('standings are provisional until every game is entered', () => {
  const sched = L.generatePoolSchedule(TEAMS, 1).map((x) => ({ ...x, scoreA: null, scoreB: null }));
  sched[0].scoreA = 21; sched[0].scoreB = 10;
  sched[1].scoreA = 21; sched[1].scoreB = 12;
  const r = L.poolStandings(TEAMS, sched);
  assert.equal(r.complete, false);
  assert.equal(r.provisional, true);
  assert.equal(r.needsManual, false);
  assert.equal(r.rows.length, 5);
});

test('property check: random pools always produce a valid ranking', () => {
  let seed = 12345;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let trial = 0; trial < 2000; trial++) {
    const matches = [];
    for (let i = 0; i < 5; i++) {
      for (let j = i + 1; j < 5; j++) {
        const lo = Math.floor(rand() * 26);
        const hi = Math.max(21, lo + 2);
        matches.push(rand() < 0.5 ? g(TEAMS[i], TEAMS[j], hi, lo) : g(TEAMS[j], TEAMS[i], hi, lo));
      }
    }
    const r = L.poolStandings(TEAMS, matches);
    assert.deepEqual(ids(r.rows).slice().sort(), TEAMS.slice(), 'ranking is a permutation');
    for (let k = 1; k < r.rows.length; k++) assert.ok(r.rows[k - 1].w >= r.rows[k].w, 'wins never increase down the table');

    // Group sizes by win count.
    const groups = {};
    r.rows.forEach((row) => { (groups[row.w] = groups[row.w] || []).push(row); });
    for (const grp of Object.values(groups)) {
      if (grp.length === 2 && !r.needsManual) {
        const [hi, lo] = grp;
        const game = matches.find((x) => new Set([x.teamA, x.teamB]).size === 2 &&
          [x.teamA, x.teamB].includes(hi.teamId) && [x.teamA, x.teamB].includes(lo.teamId));
        const winner = game.scoreA > game.scoreB ? game.teamA : game.teamB;
        assert.equal(winner, hi.teamId, 'two-way tie goes to the head-to-head winner');
      }
      if (grp.length === 3) {
        const set = new Set(grp.map((x) => x.teamId));
        const mini = {};
        grp.forEach((x) => { mini[x.teamId] = 0; });
        matches.forEach((x) => {
          if (set.has(x.teamA) && set.has(x.teamB)) {
            mini[x.teamA] += x.scoreA - x.scoreB;
            mini[x.teamB] += x.scoreB - x.scoreA;
          }
        });
        for (let k = 1; k < grp.length; k++) {
          assert.ok(mini[grp[k - 1].teamId] >= mini[grp[k].teamId], 'three-way tie is ordered by mini-table differential');
        }
      }
    }
    assert.deepEqual(ids(L.poolStandings(TEAMS, matches).rows), ids(r.rows), 'deterministic');
  }
});

// ---------------------------------------------------------------------------
// Cross-pool ranking
// ---------------------------------------------------------------------------

test('crossPoolRank orders by wins, then differential, then fewest points allowed', () => {
  const e = [
    { teamId: 'P1', pool: 'A', w: 4, diff: 30, pa: 50 },
    { teamId: 'P2', pool: 'B', w: 4, diff: 30, pa: 40 },
    { teamId: 'P3', pool: 'C', w: 3, diff: 100, pa: 10 },
    { teamId: 'P4', pool: 'D', w: 4, diff: 35, pa: 90 }
  ];
  const r = L.crossPoolRank(e);
  assert.deepEqual(r.ranked.map((x) => x.teamId), ['P4', 'P2', 'P1', 'P3']);
  assert.equal(r.needsManual, false);
});

test('crossPoolRank flags exact ties and accepts a manual order', () => {
  const e = [
    { teamId: 'P1', pool: 'A', w: 4, diff: 30, pa: 50 },
    { teamId: 'P2', pool: 'B', w: 4, diff: 30, pa: 50 },
    { teamId: 'P3', pool: 'C', w: 2, diff: 0, pa: 60 }
  ];
  const flagged = L.crossPoolRank(e);
  assert.equal(flagged.needsManual, true);
  assert.deepEqual(flagged.unresolvedGroups, [['P1', 'P2']]);
  const settled = L.crossPoolRank(e, { manualOrder: { P2: 1, P1: 2 } });
  assert.deepEqual(settled.ranked.map((x) => x.teamId), ['P2', 'P1', 'P3']);
  assert.equal(settled.needsManual, false);
});

// ---------------------------------------------------------------------------
// Seeding and brackets
// ---------------------------------------------------------------------------

// Four complete pools. In each pool team 1 beats everyone below it, and so on.
// Pools differ in margin so cross-pool ranking is predictable.
function fourPools(skipLastGameIn) {
  const margins = { A: 10, B: 12, C: 14, D: 16 };
  const results = {};
  for (const p of Object.keys(margins)) {
    const teams = [1, 2, 3, 4, 5].map((n) => `${p}${n}`);
    const sched = L.generatePoolSchedule(teams, 1).map((x, i) => {
      const done = !(skipLastGameIn === p && i === 9);
      return { ...x, scoreA: done ? 21 : null, scoreB: done ? margins[p] : null };
    });
    results[p] = L.poolStandings(teams, sched);
  }
  return results;
}

test('seedBrackets builds 12 winners seeds and 8 losers seeds', () => {
  const s = L.seedBrackets(fourPools());
  assert.equal(s.ready, true);
  assert.deepEqual(s.winnersSeeds, ['A1', 'B1', 'C1', 'D1', 'A2', 'B2', 'C2', 'D2', 'A3', 'B3', 'C3', 'D3']);
  assert.deepEqual(s.losersSeeds, ['D4', 'C4', 'B4', 'A4', 'D5', 'C5', 'B5', 'A5']);
  assert.equal(s.poolOf.C3, 'C');
});

test('seedBrackets waits for unfinished pools', () => {
  const s = L.seedBrackets(fourPools('C'));
  assert.equal(s.ready, false);
  assert.deepEqual(s.blockers, [{ type: 'pool-incomplete', pool: 'C' }]);
});

test('same-pool teams are swapped out of round 1 where possible', () => {
  const seedTeams = ['W1', 'W2', 'W3', 'W4', 'X5', 'Y6', 'Z7', 'V8', 'U9', 'T10', 'S11', 'X12'];
  const poolOf = {};
  seedTeams.forEach((t) => { poolOf[t] = 'P-' + t; });
  poolOf.X5 = 'A';
  poolOf.X12 = 'A';
  const b = L.buildBracket('winners', seedTeams, poolOf);
  assert.deepEqual(b.firstRound['W-R1-1'], ['X5', 'S11']);
  assert.deepEqual(b.firstRound['W-R1-2'], ['Y6', 'X12']);
  assert.deepEqual(b.firstRound['W-R1-3'], ['Z7', 'T10']);
  assert.deepEqual(b.firstRound['W-R1-4'], ['V8', 'U9']);
});

test('buildBracket rejects the wrong number of seeds', () => {
  assert.throws(() => L.buildBracket('winners', ['a', 'b'], {}));
  assert.throws(() => L.buildBracket('losers', Array(12).fill('x'), {}));
});

test('brackets have the expected number of games', () => {
  assert.equal(L.bracketTemplate('winners').length, 11);
  assert.equal(L.bracketTemplate('losers').length, 7);
});

test('bracket fills in as scores are entered, and pool winners get byes', () => {
  const s = L.seedBrackets(fourPools());
  const b = L.buildBracket('winners', s.winnersSeeds, s.poolOf);
  let games = L.resolveBracket(b, {});
  const byId = (id) => games.find((x) => x.id === id);

  // Round 1 is ready, quarterfinals wait on it for the non-bye side.
  assert.equal(byId('W-R1-1').status, 'ready');
  assert.equal(byId('W-QF-1').teamA, 'A1');
  assert.equal(byId('W-QF-1').teamB, null);
  assert.equal(byId('W-QF-1').status, 'waiting');
  assert.equal(byId('W-QF-4').teamA, 'C1');

  // Play every game, first-listed team wins.
  const results = {};
  for (let pass = 0; pass < 6; pass++) {
    games = L.resolveBracket(b, results);
    games.filter((x) => x.status === 'ready').forEach((x) => { results[x.id] = { scoreA: 21, scoreB: 10 }; });
  }
  games = L.resolveBracket(b, results);
  assert.ok(games.every((x) => x.status === 'final'));
  assert.equal(byId('W-F').winner, 'A1');
  assert.equal(byId('W-F').teamB, 'B1');
});

test('losers bracket plays as a straight 8-team single elimination', () => {
  const s = L.seedBrackets(fourPools());
  const b = L.buildBracket('losers', s.losersSeeds, s.poolOf);
  const games = L.resolveBracket(b, {});
  assert.ok(games.filter((x) => x.round === 1).every((x) => x.status === 'ready'));
  assert.equal(games.find((x) => x.id === 'L-QF-1').teamA, 'D4');
  assert.equal(games.find((x) => x.id === 'L-QF-1').teamB, 'A5');
  assert.equal(games.find((x) => x.id === 'L-F').status, 'waiting');
});

test('correcting a score re-flows the bracket automatically', () => {
  const s = L.seedBrackets(fourPools());
  const b = L.buildBracket('winners', s.winnersSeeds, s.poolOf);
  const r = { 'W-R1-4': { scoreA: 21, scoreB: 10 } };
  assert.equal(L.resolveBracket(b, r).find((x) => x.id === 'W-QF-1').teamB, 'D2');
  r['W-R1-4'] = { scoreA: 15, scoreB: 21 }; // corrected: the other team won
  assert.equal(L.resolveBracket(b, r).find((x) => x.id === 'W-QF-1').teamB, 'A3');
});

test('a bracket score locks once a game that depends on it has been scored', () => {
  const s = L.seedBrackets(fourPools());
  const b = L.buildBracket('winners', s.winnersSeeds, s.poolOf);
  const r = { 'W-R1-4': { scoreA: 21, scoreB: 10 } };
  let games = L.resolveBracket(b, r);
  assert.equal(L.isGameLocked(b, games, 'W-R1-4'), false);
  r['W-QF-1'] = { scoreA: 21, scoreB: 12 };
  games = L.resolveBracket(b, r);
  assert.equal(L.isGameLocked(b, games, 'W-R1-4'), true);
  assert.equal(L.isGameLocked(b, games, 'W-QF-1'), false);
});

// ---------------------------------------------------------------------------
// Pool schedule
// ---------------------------------------------------------------------------

test('pool schedule: 10 games, every pairing once, nobody plays back-to-back', () => {
  const sched = L.generatePoolSchedule(TEAMS, 3);
  assert.equal(sched.length, 10);
  assert.ok(sched.every((x) => x.court === 3));
  assert.deepEqual(sched.map((x) => x.gameNumber), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const pairs = new Set(sched.map((x) => [x.teamA, x.teamB].sort().join('-')));
  assert.equal(pairs.size, 10);

  const plays = Object.fromEntries(TEAMS.map((t) => [t, 0]));
  sched.forEach((x) => { plays[x.teamA]++; plays[x.teamB]++; });
  assert.ok(Object.values(plays).every((n) => n === 4), 'each team plays 4 games');

  for (let i = 1; i < sched.length; i++) {
    const prev = new Set([sched[i - 1].teamA, sched[i - 1].teamB]);
    assert.ok(!prev.has(sched[i].teamA) && !prev.has(sched[i].teamB), `games ${i} and ${i + 1} share a team`);
  }
});

test('pool schedule requires exactly five teams', () => {
  assert.throws(() => L.generatePoolSchedule(['A', 'B', 'C'], 1));
});

// ---------------------------------------------------------------------------
// deriveTournament (shared by the hub and the admin page)
// ---------------------------------------------------------------------------

function dbRows(skipLast, manualCross) {
  const margins = { A: 10, B: 12, C: 14, D: 16 };
  const teams = [];
  const matches = [];
  let n = 0;
  for (const p of Object.keys(margins)) {
    const ids = [1, 2, 3, 4, 5].map((s) => `${p}${s}`);
    ids.forEach((id, i) => teams.push({ id, name: id, pool: p, slot: i + 1 }));
    L.generatePoolSchedule(ids, 1).forEach((x, i) => {
      const done = !(skipLast === p && i === 9);
      matches.push({
        id: 'm' + (n++), stage: 'pool', pool: p, game_number: x.gameNumber,
        team_a: x.teamA, team_b: x.teamB,
        score_a: done ? 21 : null, score_b: done ? margins[p] : null
      });
    });
  }
  return { teams, matches };
}

test('deriveTournament: standings and seeds for a finished set of pools', () => {
  const { teams, matches } = dbRows();
  const d = L.deriveTournament({ teams, matches, poolsFinalized: false });
  assert.equal(d.standings.A.complete, true);
  assert.equal(d.seeds.ready, true);
  assert.deepEqual(d.brackets, {}, 'no brackets before pools are finalized');
});

test('deriveTournament: brackets appear once pools are finalized and bracket rows exist', () => {
  const { teams, matches } = dbRows();
  L.bracketTemplate('winners').concat(L.bracketTemplate('losers')).forEach((g) => {
    matches.push({ id: g.id, stage: g.id[0] === 'W' ? 'winners' : 'losers', bracket_game: g.id, score_a: null, score_b: null });
  });
  const d = L.deriveTournament({ teams, matches, poolsFinalized: true });
  assert.equal(d.bracketGames.winners.length, 11);
  assert.equal(d.bracketGames.losers.length, 7);
  assert.equal(d.bracketGames.winners.find((x) => x.id === 'W-QF-1').teamA, 'A1');
  assert.ok(d.bracketRow['W-F']);
});

test('deriveTournament: an unfinished pool blocks seeding', () => {
  const { teams, matches } = dbRows('C');
  const d = L.deriveTournament({ teams, matches, poolsFinalized: true });
  assert.equal(d.seeds.ready, false);
  assert.deepEqual(d.seeds.blockers, [{ type: 'pool-incomplete', pool: 'C' }]);
  assert.deepEqual(d.bracketGames, {});
});

test('deriveTournament: identical pools tie across pools until the host decides', () => {
  const { teams, matches } = dbRows();
  matches.forEach((m) => { m.score_b = 10; });
  let d = L.deriveTournament({ teams, matches, poolsFinalized: false });
  assert.equal(d.seeds.ready, false);
  assert.equal(d.seeds.blockers[0].type, 'cross-pool-tie');
  const manual = { pool: {}, cross: { D1: 1, C1: 2, B1: 3, A1: 4 } };
  // Each place has its own tie; give all places an order.
  for (let place = 1; place <= 5; place++) ['D', 'C', 'B', 'A'].forEach((p, i) => { manual.cross[p + place] = i + 1; });
  d = L.deriveTournament({ teams, matches, manual, poolsFinalized: false });
  assert.equal(d.seeds.ready, true);
  assert.deepEqual(d.seeds.winnersSeeds.slice(0, 4), ['D1', 'C1', 'B1', 'A1']);
});

test('deriveTournament: pools without five teams do not crash', () => {
  const d = L.deriveTournament({ teams: [], matches: [], poolsFinalized: false });
  assert.equal(d.seeds, null);
  assert.equal(d.standings.A.rows.length, 0);
});
