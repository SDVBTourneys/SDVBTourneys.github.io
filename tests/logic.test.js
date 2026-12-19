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
  assert.deepEqual(r.rows.map((x) => x.tiePoints), [3, 1, -4, null, null]);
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
  // The numbers shown are the first mini-table's, not the head-to-head rerun.
  assert.deepEqual(r.rows.slice(0, 3).map((x) => x.tiePoints), [2, 2, -4]);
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

test('during pool play, ties are by record, not wins alone', () => {
  // After three games: A beat E by 9, B beat C by 7, C beat D by 6.
  // A and B are 1-0; C is 1-1 and must not count as tied with them.
  const matches = [g('A', 'E', 21, 12), g('B', 'C', 21, 14), g('C', 'D', 21, 15)];
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(r.rows.map((x) => x.w + '-' + x.l), ['1-0', '1-0', '1-1', '0-1', '0-1']);
  // C is alone at 1-1, so no tiebreak applies to it.
  assert.equal(r.rows[2].teamId, 'C');
  assert.equal(r.rows[2].tiebreak, null);
});

test('teams the rules cannot separate yet are listed by overall point difference', () => {
  // Same games: A (+9) and B (+7) have not met, nor have D (-6) and E (-9).
  // The other seven games have no score yet.
  const matches = [g('A', 'E', 21, 12), g('B', 'C', 21, 14), g('C', 'D', 21, 15),
    g('A', 'B', null, null), g('A', 'C', null, null), g('A', 'D', null, null), g('B', 'D', null, null),
    g('B', 'E', null, null), g('C', 'E', null, null), g('D', 'E', null, null)];
  const r = L.poolStandings(TEAMS, matches);
  assert.deepEqual(ids(r.rows), ['A', 'B', 'C', 'D', 'E']);
  assert.equal(r.rows[0].tiebreak, 'unresolved');
  assert.equal(r.needsManual, false, 'nothing for the host to decide while games are left');
  // Listed order does not depend on the order the teams were entered in.
  const r2 = L.poolStandings(['E', 'D', 'C', 'B', 'A'], matches);
  assert.deepEqual(ids(r2.rows), ['A', 'B', 'C', 'D', 'E']);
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

// ---------------------------------------------------------------------------
// Swiss format
// ---------------------------------------------------------------------------

// A seeded random generator, so failures can be reproduced.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// Play a whole Swiss stage the way the host page does: draw, score, draw...
function playSwiss(seed) {
  const rand = rng(seed);
  const teams = Array.from({ length: 16 }, (_, i) => ({ id: 'T' + (i + 1), name: 'Team ' + (i + 1) }));
  const matches = [];
  let rounds = 0;
  for (;;) {
    const sw = L.deriveSwiss(teams, matches, { cross: {} });
    if (!sw.canDraw) return { sw, matches, rounds };
    const pairs = sw.currentRound === 0
      ? L.swissFirstRound(teams.map((t) => t.id), rand)
      : L.swissPairings(sw.standings, sw.played);
    L.swissRoundGames(pairs, sw.nextRound, sw.nextNumber).forEach((g) => {
      const aWins = rand() < 0.5;
      matches.push({ id: 'm' + g.gameNumber, stage: 'swiss', swiss_round: g.round, game_number: g.gameNumber, court: g.court,
        team_a: g.teamA, team_b: g.teamB, score_a: aWins ? 21 : 15, score_b: aWins ? 15 : 21 });
    });
    rounds++;
    assert.ok(rounds <= 5, 'never more than 5 rounds');
  }
}

test('Swiss: every run ends in 5 rounds or fewer with exactly 8 and 8', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const { sw, matches, rounds } = playSwiss(seed);
    assert.equal(sw.finished, true, 'seed ' + seed);
    assert.ok(rounds <= 5 && matches.length <= 33, 'seed ' + seed);
    const s = L.seedSwiss(sw.standings);
    // Ties that only the host can break are allowed; otherwise seeds are 8 and 8.
    if (s.ready) {
      assert.equal(s.winnersSeeds.length, 8);
      assert.equal(s.losersSeeds.length, 8);
    } else {
      assert.ok(s.blockers.every((b) => b.type === 'swiss-tie'), 'seed ' + seed);
    }
  }
});

test('Swiss: teams only meet teams with the same record, and never twice', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const { matches } = playSwiss(seed);
    const seen = new Set();
    const rec = {};
    const byRound = {};
    matches.forEach((m) => { (byRound[m.swiss_round] = byRound[m.swiss_round] || []).push(m); });
    Object.keys(byRound).sort((a, b) => a - b).forEach((r) => {
      const inRound = new Set();
      byRound[r].forEach((m) => {
        const ra = rec[m.team_a] || [0, 0], rb = rec[m.team_b] || [0, 0];
        assert.deepEqual(ra, rb, 'same record, seed ' + seed + ' round ' + r);
        const key = [m.team_a, m.team_b].sort().join('|');
        assert.ok(!seen.has(key), 'no rematch, seed ' + seed);
        seen.add(key);
        assert.ok(!inRound.has(m.team_a) && !inRound.has(m.team_b), 'one game per team per round');
        inRound.add(m.team_a); inRound.add(m.team_b);
      });
      byRound[r].forEach((m) => {
        const ra = rec[m.team_a] || [0, 0], rb = rec[m.team_b] || [0, 0];
        rec[m.team_a] = m.score_a > m.score_b ? [ra[0] + 1, ra[1]] : [ra[0], ra[1] + 1];
        rec[m.team_b] = m.score_b > m.score_a ? [rb[0] + 1, rb[1]] : [rb[0], rb[1] + 1];
      });
    });
  }
});

test('Swiss: games spread over 4 courts, numbered on from the last round', () => {
  const games = L.swissRoundGames([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h'], ['i', 'j']], 2, 9);
  assert.deepEqual(games.map((g) => g.court), [1, 2, 3, 4, 1]);
  assert.deepEqual(games.map((g) => g.gameNumber), [9, 10, 11, 12, 13]);
  assert.ok(games.every((g) => g.round === 2));
});

test('Swiss standings: wins, then fewer losses, then Buchholz, then diff', () => {
  // A beat B and C; D beat E. B beat E. A: 2-0, B: 1-1, D: 1-0, C: 0-1, E: 0-2.
  const st = L.swissStandings(['A', 'B', 'C', 'D', 'E'], [
    g('A', 'B', 21, 10), g('A', 'C', 21, 19), g('D', 'E', 21, 5), g('B', 'E', 21, 18)
  ]);
  assert.deepEqual(ids(st.rows), ['A', 'D', 'B', 'C', 'E']);
  const row = (id) => st.rows.find((r) => r.teamId === id);
  // Buchholz: each opponent's wins minus losses, added up.
  assert.equal(row('A').buchholz, -1); // B 1-1 (0) + C 0-1 (-1)
  assert.equal(row('B').buchholz, 0); // A 2-0 (+2) + E 0-2 (-2)
  assert.equal(row('E').buchholz, 1); // D 1-0 (+1) + B 1-1 (0)
});

test('Swiss standings: Buchholz counts opponents\' losses, not just their wins', () => {
  // X and Y both won 21-10. X's opponent P then went 3-2 (5 games); Y's
  // opponent Q went 3-1. Both have 3 wins, but Q lost less: Y ranks higher.
  const st = L.swissStandings(['X', 'Y', 'P', 'Q', 'A1', 'A2', 'A3', 'C1', 'B1', 'B2', 'B3'], [
    g('X', 'P', 21, 10), g('Y', 'Q', 21, 10),
    g('C1', 'P', 21, 15), g('P', 'A1', 21, 15), g('P', 'A2', 21, 15), g('P', 'A3', 21, 15),
    g('Q', 'B1', 21, 15), g('Q', 'B2', 21, 15), g('Q', 'B3', 21, 15)
  ]);
  const row = (id) => st.rows.find((r) => r.teamId === id);
  assert.equal(row('X').buchholz, 1); // P 3-2
  assert.equal(row('Y').buchholz, 2); // Q 3-1
  const order = ids(st.rows);
  assert.ok(order.indexOf('Y') < order.indexOf('X'), 'Y faced the stronger opponent');
});

test('Swiss standings: Buchholz breaks a tie in record, then diff', () => {
  // X and Y are both 1-0. X beat P (who then won), Y beat Q (who lost again).
  const st = L.swissStandings(['X', 'Y', 'P', 'Q', 'R', 'S'], [
    g('Y', 'Q', 21, 0), g('X', 'P', 21, 19), g('P', 'R', 21, 0), g('S', 'Q', 21, 3)
  ]);
  const order = ids(st.rows);
  assert.ok(order.indexOf('X') < order.indexOf('Y'), 'X has the better Buchholz');
});

test('Swiss standings: head-to-head for two teams level on everything, host order otherwise', () => {
  // A and B: both 1-1, same Buchholz and diff, and A beat B.
  const games = [g('A', 'B', 21, 19), g('B', 'C', 21, 19), g('C', 'A', 21, 19)];
  let st = L.swissStandings(['B', 'A', 'C'], games);
  // All three are 1-1 with equal numbers: a three-way tie.
  assert.equal(st.rows.every((r) => r.tiebreak === 'unresolved'), true);
  st = L.swissStandings(['B', 'A', 'C'], games, { manualOrder: { C: 1, A: 2, B: 3 } });
  assert.deepEqual(ids(st.rows), ['C', 'A', 'B']);
});

test('Swiss pairings: highest Buchholz meets the lowest in the same record', () => {
  const rows = [
    { teamId: 'a', w: 1, l: 0, buchholz: 3, diff: 0, rank: 1, status: 'alive' },
    { teamId: 'b', w: 1, l: 0, buchholz: 2, diff: 0, rank: 2, status: 'alive' },
    { teamId: 'c', w: 1, l: 0, buchholz: 1, diff: 0, rank: 3, status: 'alive' },
    { teamId: 'd', w: 1, l: 0, buchholz: 0, diff: 0, rank: 4, status: 'alive' }
  ];
  const pairs = L.swissPairings({ rows }, () => false);
  assert.deepEqual(pairs, [['a', 'd'], ['b', 'c']]);
  // a already played d: a takes c instead.
  const again = L.swissPairings({ rows }, (x, y) => [x, y].sort().join('') === 'ad');
  assert.deepEqual(again, [['a', 'c'], ['b', 'd']]);
});

test('Swiss brackets: 8 seeds each, 1v8 4v5 2v7 3v6, and a full tournament resolves', () => {
  let run = null;
  for (let seed = 1; seed < 100 && !run; seed++) {
    const r = playSwiss(seed);
    if (L.seedSwiss(r.sw.standings).ready) run = r;
  }
  const teams = Array.from({ length: 16 }, (_, i) => ({ id: 'T' + (i + 1), name: 'Team ' + (i + 1), pool: null, slot: null }));
  const d = L.deriveTournament({ teams, matches: run.matches, manual: { pool: {}, cross: {} }, poolsFinalized: true, format: 'swiss' });
  assert.equal(d.format, 'swiss');
  assert.equal(d.bracketGames.winners.length, 7);
  assert.equal(d.bracketGames.losers.length, 7);
  assert.deepEqual(d.bracketGames.winners.map((x) => x.id), ['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'W-SF-1', 'W-SF-2', 'W-F']);
  // Every first-round game is ready, between two different seeded teams.
  d.bracketGames.winners.filter((x) => x.round === 1).forEach((x) => {
    assert.equal(x.status, 'ready');
    assert.notEqual(x.teamA, x.teamB);
  });
  // 3-0 teams are the top seeds.
  const top = d.seeds.winnersSeeds.slice(0, 2).map((id) => d.swiss.standings.rows.find((r) => r.teamId === id));
  assert.ok(top.every((r) => r.l === 0));
});

test('playoff courts: winners on 1-2, losers on 3-4, each round split, host can override', () => {
  const s = L.seedBrackets(fourPools());
  const templates = { winners: L.bracketTemplate('winners'), losers: L.bracketTemplate('losers') };
  const games = {
    winners: L.resolveBracket(L.buildBracket('winners', s.winnersSeeds, s.poolOf), {}),
    losers: L.resolveBracket(L.buildBracket('losers', s.losersSeeds, s.poolOf), {})
  };
  let sched = L.playoffSchedule(templates, games, {});
  const court = (id) => sched.byGame[id].court;
  assert.deepEqual(['W-R1-1', 'W-R1-2', 'W-R1-3', 'W-R1-4'].map(court), [1, 1, 2, 2]);
  assert.deepEqual(['W-QF-1', 'W-QF-4', 'W-SF-1', 'W-SF-2', 'W-F'].map(court), [1, 2, 1, 2, 1]);
  assert.deepEqual(['L-QF-1', 'L-QF-2', 'L-QF-3', 'L-QF-4', 'L-SF-2', 'L-F'].map(court), [3, 3, 4, 4, 4, 3]);
  assert.ok(sched.byGame['W-F'].auto);
  // Only ready games queue, in round order: round 1 before the quarterfinals.
  const q = (c) => sched.courts.find((x) => x.court === c).queue;
  assert.deepEqual(q(1), ['W-R1-1', 'W-R1-2']);
  assert.deepEqual(q(3), ['L-QF-1', 'L-QF-2']);

  // The host moves L-QF-2 to court 1: it joins that queue and leaves court 3.
  sched = L.playoffSchedule(templates, games, { 'L-QF-2': { court: 1 } });
  assert.equal(sched.byGame['L-QF-2'].court, 1);
  assert.equal(sched.byGame['L-QF-2'].auto, false);
  assert.deepEqual(q(1), ['W-R1-1', 'W-R1-2', 'L-QF-2']);
  assert.deepEqual(q(3), ['L-QF-1']);

  // Swiss brackets: quarterfinals split the same way.
  const sw = { winners: L.bracketTemplate('winners', 'swiss'), losers: L.bracketTemplate('losers', 'swiss') };
  const sched2 = L.playoffSchedule(sw, { winners: [], losers: [] }, {});
  assert.deepEqual(['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'W-F'].map((id) => sched2.byGame[id].court), [1, 1, 2, 2, 1]);
});

// ---------------------------------------------------------------------------
// Draw & Captains
// ---------------------------------------------------------------------------

// 16 players P1-P16, drawn in order: P1 & P2 = A1, P3 & P4 = A2, ... P9 & P10 = B1.
// In each pool the team in slot s beats every team in a higher slot, so the
// standings are slot order. Doubles bracket and 4s games are added as asked.
function captainsRows(opts) {
  opts = opts || {};
  const players = Array.from({ length: 16 }, (_, i) => ({ id: 'P' + (i + 1), name: 'P' + (i + 1), team_id: null, four_team_id: null, captain_pick: null, draft_pick: null }));
  const layout = [];
  for (let k = 0; k < 8; k++) layout.push({ pool: k < 4 ? 'A' : 'B', slot: (k % 4) + 1, players: ['P' + (2 * k + 1), 'P' + (2 * k + 2)] });
  const teams = layout.map((x) => ({ id: x.pool + x.slot, name: x.players.join(' & '), pool: x.pool, slot: x.slot }));
  layout.forEach((x) => x.players.forEach((id) => { players.find((p) => p.id === id).team_id = x.pool + x.slot; }));
  const matches = [];
  let n = 0;
  for (const p of ['A', 'B']) {
    const ids = [1, 2, 3, 4].map((s) => p + s);
    L.generatePoolSchedule(ids, p === 'A' ? 1 : 2).forEach((g) => {
      const aWins = ids.indexOf(g.teamA) < ids.indexOf(g.teamB);
      matches.push({ id: 'm' + n++, stage: 'pool', pool: p, game_number: g.gameNumber, team_a: g.teamA, team_b: g.teamB, score_a: aWins ? 21 : 15, score_b: aWins ? 15 : 21 });
    });
  }
  if (opts.bracket) {
    ['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4', 'W-SF-1', 'W-SF-2', 'W-F'].forEach((id) => {
      const top = opts.bracket === 'all' || opts.bracket.includes(id);
      // Side A (the higher seed) always wins.
      matches.push({ id: id, stage: 'winners', bracket_game: id, score_a: top ? 21 : null, score_b: top ? 12 : null });
    });
  }
  return { players, teams, matches };
}

test('Draw & Captains: pool schedule of 4 is 6 games, every pairing once', () => {
  const s = L.generatePoolSchedule(['a', 'b', 'c', 'd'], 1);
  assert.equal(s.length, 6);
  const seen = new Set(s.map((g) => [g.teamA, g.teamB].sort().join()));
  assert.equal(seen.size, 6);
  // Nobody plays three in a row.
  for (let i = 2; i < 6; i++) {
    const common = [s[i - 2], s[i - 1], s[i]].map((g) => [g.teamA, g.teamB]).reduce((x, y) => x.filter((t) => y.includes(t)));
    assert.equal(common.length, 0);
  }
  assert.throws(() => L.generatePoolSchedule(['a', 'b', 'c'], 1));
});

test('Draw & Captains: drawPartners makes 8 pairs over pools A and B, everyone once', () => {
  const ids = Array.from({ length: 16 }, (_, i) => 'p' + i);
  const pairs = L.drawPartners(ids);
  assert.equal(pairs.length, 8);
  assert.deepEqual(pairs.map((p) => p.pool + p.slot).sort(), ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4']);
  assert.deepEqual(pairs.flatMap((p) => p.players).sort(), ids.slice().sort());
  assert.throws(() => L.drawPartners(ids.slice(1)));
  const swapped = L.swapPartners(pairs, pairs[0].players[0], pairs[7].players[1]);
  assert.equal(swapped[0].players[0], pairs[7].players[1]);
  assert.equal(swapped[7].players[1], pairs[0].players[0]);
  assert.equal(pairs[0].players[0], ids.find((x) => x === pairs[0].players[0]), 'original untouched');
});

test('Draw & Captains: bracket is seeded across pools, A1 v B4, B2 v A3, B1 v A4, A2 v B3', () => {
  const r = captainsRows({ bracket: [] });
  const d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  assert.deepEqual(d.pools, ['A', 'B']);
  assert.ok(d.seeds.ready);
  assert.deepEqual(d.seeds.winnersSeeds, ['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'A4', 'B4']);
  assert.equal(d.bracketGames.losers, undefined);
  const qf = d.bracketGames.winners.filter((g) => g.round === 1).map((g) => g.teamA + '-' + g.teamB);
  assert.deepEqual(qf, ['A1-B4', 'B2-A3', 'B1-A4', 'A2-B3']);
  // Quarterfinals on courts 1 and 2.
  assert.deepEqual(['W-QF-1', 'W-QF-2', 'W-QF-3', 'W-QF-4'].map((id) => d.playoffs.byGame[id].court), [1, 1, 2, 2]);
});

test('Draw & Captains: snake order is 1-2-3-4, 4-3-2-1, 1-2-3-4', () => {
  assert.deepEqual(Array.from({ length: 12 }, (_, i) => L.snakeSlot(i + 1)), [1, 2, 3, 4, 4, 3, 2, 1, 1, 2, 3, 4]);
});

test('Draw & Captains: the draft, then champions v champions and runners-up v runners-up', () => {
  const r = captainsRows({ bracket: 'all' });
  let d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  // Side A always won: final is A1 (W-SF-1 winner) v B1, A1 champions.
  const fin = d.bracketGames.winners.find((g) => g.id === 'W-F');
  assert.equal(fin.winner, 'A1');
  assert.deepEqual(d.fours.finalists.map((p) => p.id).sort(), ['P1', 'P10', 'P2', 'P9']);
  assert.equal(d.fours.started, false);

  // Pick order agreed in person: P9, P1, P10, P2.
  ['P9', 'P1', 'P10', 'P2'].forEach((id, i) => {
    const p = r.players.find((x) => x.id === id);
    p.captain_pick = i + 1;
    p.four_team_id = 'F' + id;
    r.teams.push({ id: 'F' + id, name: 'Team ' + id, fours: true, pool: null, slot: null });
  });
  d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  assert.equal(d.fours.started, true);
  assert.equal(d.fours.nextPick, 1);
  assert.equal(d.fours.onClock.id, 'P9');
  assert.deepEqual(d.fours.after.map((c) => c.id), ['P1', 'P10']);
  assert.equal(d.fours.available.length, 12);

  // Five picks: P9, P1, P10, P2, then P2 again.
  const pool = ['P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P11', 'P12', 'P13', 'P14', 'P15', 'P16'];
  const pick = (k) => {
    const p = r.players.find((x) => x.id === pool[k - 1]);
    p.draft_pick = k;
    p.four_team_id = d.fours.teamOfCaptain[L.snakeSlot(k)];
  };
  for (let k = 1; k <= 5; k++) pick(k);
  d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  assert.equal(d.fours.nextPick, 6);
  assert.equal(d.fours.onClock.id, 'P10');
  assert.deepEqual(d.fours.teams.find((t) => t.captain.id === 'P2').players.map((p) => p.id), ['P2', 'P6', 'P7']);
  assert.equal(d.bracketGames.fours, undefined, 'no 4s bracket until the draft is done');

  for (let k = 6; k <= 12; k++) pick(k);
  ['C-SF-1', 'C-SF-2', 'C-F'].forEach((id) => r.matches.push({ id, stage: 'fours', bracket_game: id, score_a: null, score_b: null }));
  d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  assert.equal(d.fours.complete, true);
  assert.equal(d.fours.onClock, null);
  assert.ok(d.fours.teams.every((t) => t.players.length === 4));
  const g = (id) => d.bracketGames.fours.find((x) => x.id === id);
  // Champions P1 and P2 (pick 2 and 4) meet; runners-up P9 and P10 meet.
  assert.deepEqual([g('C-SF-1').teamA, g('C-SF-1').teamB], ['FP1', 'FP2']);
  assert.deepEqual([g('C-SF-2').teamA, g('C-SF-2').teamB], ['FP9', 'FP10']);
  assert.equal(g('C-F').status, 'waiting');
  assert.deepEqual(['C-SF-1', 'C-SF-2', 'C-F'].map((id) => d.playoffs.byGame[id].court), [1, 2, 1]);

  r.matches.find((m) => m.id === 'C-SF-1').score_a = 15; r.matches.find((m) => m.id === 'C-SF-1').score_b = 21;
  r.matches.find((m) => m.id === 'C-SF-2').score_a = 21; r.matches.find((m) => m.id === 'C-SF-2').score_b = 19;
  d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: true, format: 'captains' });
  assert.deepEqual([g('C-F').teamA, g('C-F').teamB], ['FP2', 'FP9']);
});

test('Draw & Captains: an unfinished pool or an open tie blocks seeding', () => {
  const r = captainsRows();
  r.matches[0].score_a = null; r.matches[0].score_b = null;
  const d = L.deriveTournament({ teams: r.teams, matches: r.matches, players: r.players, poolsFinalized: false, format: 'captains' });
  assert.equal(d.seeds.ready, false);
  assert.deepEqual(d.seeds.blockers.map((b) => b.type + b.pool), ['pool-incompleteA']);
});
