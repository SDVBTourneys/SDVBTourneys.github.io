/*
 * Tournament Hub: core logic
 *
 * Pure functions only (no DOM, no network), so they can be tested in Node and
 * reused in the browser. Loads as window.TrackerLogic in the browser and as a
 * CommonJS module in Node.
 *
 * Three formats, every game to 21 (win by 2, no cap):
 *
 * "pools": 20 teams, 4 pools of 5, round robin. Top 3 per pool -> winners
 * bracket (pool winners get a bye), bottom 2 per pool -> losers bracket.
 *
 * "swiss": 16 teams. Swiss rounds: round 1 is drawn at random, then teams
 * with the same record play each other (no rematches where possible). A
 * team that reaches 3 wins goes to the winners bracket, one that reaches 3
 * losses to the losers bracket, so it ends after at most 5 rounds with
 * exactly 8 and 8. Ranked by wins, then Buchholz (the wins minus losses of
 * the teams you played), then point difference.
 *
 * "captains" (Draw & Captains): 16 players drawn into 8 doubles teams, 2
 * pools of 4, then all 8 in one bracket seeded across pools (A1 v B4,
 * B2 v A3, B1 v A4, A2 v B3). The 4 players in the doubles final become
 * captains and snake-draft the other 12 into 4 teams of four; the 4s
 * bracket is champion v champion and runner-up v runner-up, then the final.
 *
 * All brackets are single elimination.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TrackerLogic = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var WIN_SCORE = 21;

  // ---------------------------------------------------------------------
  // Score validation
  // ---------------------------------------------------------------------

  /**
   * A final score is valid only if the winner has exactly
   * max(21, loser + 2). Returns { valid, reason?, winner? ('a' | 'b') }.
   */
  function validateScore(a, b) {
    if (!Number.isInteger(a) || !Number.isInteger(b)) {
      return { valid: false, reason: 'Scores must be whole numbers.' };
    }
    if (a < 0 || b < 0) {
      return { valid: false, reason: 'Scores cannot be negative.' };
    }
    if (a === b) {
      return { valid: false, reason: 'A game cannot end in a tie.' };
    }
    var hi = Math.max(a, b);
    var lo = Math.min(a, b);
    var expected = Math.max(WIN_SCORE, lo + 2);
    if (hi < WIN_SCORE) {
      return { valid: false, reason: 'The winning team must reach ' + WIN_SCORE + '.' };
    }
    if (hi - lo < 2) {
      return { valid: false, reason: 'The winning team must win by 2.' };
    }
    if (hi !== expected) {
      return {
        valid: false,
        reason: 'The game should have ended at ' + expected + '-' + lo + '.'
      };
    }
    return { valid: true, winner: a > b ? 'a' : 'b' };
  }

  function hasScore(m) {
    return Number.isInteger(m.scoreA) && Number.isInteger(m.scoreB);
  }

  // ---------------------------------------------------------------------
  // Pool standings and tiebreakers
  // ---------------------------------------------------------------------

  /**
   * Rank one pool.
   *
   * teamIds: ids of the teams in the pool.
   * matches: [{ teamA, teamB, scoreA, scoreB }]; unplayed games have null scores.
   * opts.manualOrder: { teamId: number } used only to settle ties the rules
   *   cannot break (lower number ranks higher).
   *
   * Teams are grouped by record: more wins, then fewer losses. Once every
   * game is in, each team has played the same number of games, so this is
   * the same as grouping by wins; during pool play it keeps a 1-1 team from
   * counting as tied with 1-0 teams.
   *
   * Tiebreakers, for teams with the same record:
   *   - two teams: head-to-head result
   *   - three or more: point differential counting only games among the tied
   *     teams. If that splits the group, the rules are applied again to any
   *     teams still tied (head-to-head for two, a new mini-table for three+).
   *   - still tied: flagged for a manual decision by the host. Until that
   *     decision, such teams are listed by overall point differential (only
   *     a display order: during pool play they may simply not have met yet).
   */
  function poolStandings(teamIds, matches, opts) {
    opts = opts || {};
    var manual = opts.manualOrder || {};

    var stats = {};
    teamIds.forEach(function (id) {
      stats[id] = { teamId: id, w: 0, l: 0, pf: 0, pa: 0, diff: 0, played: 0 };
    });

    var finals = matches.filter(hasScore);
    finals.forEach(function (m) {
      var A = stats[m.teamA];
      var B = stats[m.teamB];
      if (!A || !B) throw new Error('Match references a team outside this pool.');
      A.pf += m.scoreA; A.pa += m.scoreB;
      B.pf += m.scoreB; B.pa += m.scoreA;
      A.played++; B.played++;
      if (m.scoreA > m.scoreB) { A.w++; B.l++; } else { B.w++; A.l++; }
    });
    teamIds.forEach(function (id) { stats[id].diff = stats[id].pf - stats[id].pa; });

    var complete = matches.length > 0 && finals.length === matches.length;
    var out = [];
    var unresolved = [];
    // Each team's point differential in the first mini-table it was ranked
    // by (three or more tied teams), so the hub can show the numbers.
    var tiePoints = {};

    function headToHead(x, y) {
      for (var i = 0; i < finals.length; i++) {
        var g = finals[i];
        if ((g.teamA === x && g.teamB === y) || (g.teamA === y && g.teamB === x)) return g;
      }
      return null;
    }

    function settleManually(ids) {
      var allSet = ids.every(function (id) { return Number.isFinite(manual[id]); });
      var distinct = new Set(ids.map(function (id) { return manual[id]; })).size === ids.length;
      if (allSet && distinct) {
        ids.slice().sort(function (p, q) { return manual[p] - manual[q]; })
          .forEach(function (id) { out.push({ teamId: id, tiebreak: 'manual' }); });
      } else {
        ids.slice().sort(function (p, q) { return stats[q].diff - stats[p].diff; })
          .forEach(function (id) { out.push({ teamId: id, tiebreak: 'unresolved' }); });
        unresolved.push(ids.slice());
      }
    }

    function groupConsecutive(ids, keyFn) {
      var groups = [];
      ids.forEach(function (id) {
        var last = groups[groups.length - 1];
        if (last && keyFn(last[0]) === keyFn(id)) last.push(id); else groups.push([id]);
      });
      return groups;
    }

    function resolve(ids, via) {
      if (ids.length === 1) {
        out.push({ teamId: ids[0], tiebreak: via });
        return;
      }
      if (ids.length === 2) {
        var g = headToHead(ids[0], ids[1]);
        if (!g) { settleManually(ids); return; }
        var firstWon = (g.teamA === ids[0]) === (g.scoreA > g.scoreB);
        var winner = firstWon ? ids[0] : ids[1];
        var loser = firstWon ? ids[1] : ids[0];
        out.push({ teamId: winner, tiebreak: 'head-to-head' });
        out.push({ teamId: loser, tiebreak: 'head-to-head' });
        return;
      }
      // Three or more: point differential among the tied teams only.
      var mini = {};
      ids.forEach(function (id) { mini[id] = 0; });
      finals.forEach(function (g) {
        if (mini[g.teamA] !== undefined && mini[g.teamB] !== undefined) {
          mini[g.teamA] += g.scoreA - g.scoreB;
          mini[g.teamB] += g.scoreB - g.scoreA;
        }
      });
      ids.forEach(function (id) { if (tiePoints[id] === undefined) tiePoints[id] = mini[id]; });
      var sorted = ids.slice().sort(function (p, q) { return mini[q] - mini[p]; });
      var groups = groupConsecutive(sorted, function (id) { return mini[id]; });
      if (groups.length === 1) { settleManually(ids); return; }
      groups.forEach(function (grp) {
        resolve(grp, 'point differential among tied teams');
      });
    }

    // Group by record (more wins, then fewer losses), then resolve each group.
    var byRecord = teamIds.slice().sort(function (p, q) { return stats[q].w - stats[p].w || stats[p].l - stats[q].l; });
    groupConsecutive(byRecord, function (id) { return stats[id].w + '-' + stats[id].l; })
      .forEach(function (grp) { resolve(grp, null); });

    var rows = out.map(function (r, i) {
      return Object.assign({ rank: i + 1 }, stats[r.teamId], {
        tiebreak: r.tiebreak,
        tiePoints: tiePoints[r.teamId] === undefined ? null : tiePoints[r.teamId]
      });
    });

    return {
      rows: rows,
      complete: complete,
      provisional: !complete,
      unresolvedGroups: complete ? unresolved : [],
      needsManual: complete && unresolved.length > 0
    };
  }

  // ---------------------------------------------------------------------
  // Road to the winners bracket ("what does my team need?")
  // ---------------------------------------------------------------------

  /**
   * Every way the rest of a pool can go for one team, as a tree.
   *
   * teamIds, matches: as for poolStandings, matches in schedule order.
   * teamId: the team to work it out for. opts.cut: places that make the
   * winners bracket (default 3).
   *
   * The remaining games are tried with every winner (at most 2^4 = 16 ways
   * when the hub shows it). A result only depends on point margins when the
   * team ends level with two or more others across the cut line: then the
   * margins (2 to 21) of the remaining games among those tied teams are
   * tried too. Every outcome comes from poolStandings itself, so the road
   * can never disagree with the table. With three or more such margins
   * still open, it says 'early' (too close to call) instead of guessing.
   *
   * Returns { teamId, games, tree, status } where games are the remaining
   * matches (own games first, then the rest in schedule order), status is
   * 'clinched', 'out' or 'open', and tree is one of:
   *   { type: 'result', result: 'in' | 'out' | 'early' | 'host' }
   *     (an 'early' result has until: the game after which it can be told)
   *   { type: 'split', game: i, branches: [{ winner, node }, ...] }  (best first)
   *   { type: 'margin', game: i, winner, ranges: [{ from, to, result }] }
   *   { type: 'table', rows: { game, winner }, cols: { game, winner },
   *     lines: [{ from, to, cell: { kind, n } }] }
   *     kind: 'any', 'none', 'atLeast' (n+), 'atMost' (n or fewer),
   *     'between' (n to m), 'mixed' (runs: [{ from, to }], several runs);
   *     tied: the teams level on wins with this one (points among them decide)
   * i indexes games. Margins run 2..21; to = 21 means "or more".
   */
  var MARGIN_MIN = 2;
  var MARGIN_MAX = WIN_SCORE;
  var RESULT_RANK = { 'in': 3, early: 1, host: 1, out: 0 };

  function poolRoad(teamIds, matches, teamId, opts) {
    var cut = (opts && opts.cut) || 3;
    var finals = matches.filter(hasScore);
    var open = matches.filter(function (m) { return !hasScore(m); });
    var mine = function (m) { return m.teamA === teamId || m.teamB === teamId; };
    var games = open.filter(mine).concat(open.filter(function (m) { return !mine(m); }));
    var k = games.length;

    var baseWins = {};
    teamIds.forEach(function (id) { baseWins[id] = 0; });
    finals.forEach(function (m) { baseWins[m.scoreA > m.scoreB ? m.teamA : m.teamB]++; });

    // Where the team finishes when game i is won by winners[i] by margins[i].
    function place(winners, margins) {
      var played = games.map(function (m, i) {
        var lo = WIN_SCORE - margins[i];
        var aWon = winners[i] === m.teamA;
        return Object.assign({}, m, { scoreA: aWon ? WIN_SCORE : lo, scoreB: aWon ? lo : WIN_SCORE });
      });
      var st = poolStandings(teamIds, finals.concat(played));
      var row = st.rows.filter(function (r) { return r.teamId === teamId; })[0];
      var rankOf = {};
      st.rows.forEach(function (r) { rankOf[r.teamId] = r.rank; });
      var undecided = st.unresolvedGroups.some(function (g) {
        if (g.indexOf(teamId) === -1) return false;
        var ranks = g.map(function (id) { return rankOf[id]; });
        return Math.min.apply(null, ranks) <= cut && Math.max.apply(null, ranks) > cut;
      });
      if (undecided) return 'host';
      return row.rank <= cut ? 'in' : 'out';
    }

    // The outcome once every winner is known: a result, or how it depends
    // on the margins of the games among the teams tied with this one.
    function leaf(winners) {
      var wins = Object.assign({}, baseWins);
      winners.forEach(function (w) { wins[w]++; });
      var mineW = wins[teamId];
      var above = teamIds.filter(function (id) { return wins[id] > mineW; }).length;
      var level = teamIds.filter(function (id) { return wins[id] === mineW; });
      var fixed = games.map(function () { return 10; });
      if (level.length < 3 || above + level.length <= cut || above >= cut) {
        return { type: 'result', result: place(winners, fixed) };
      }
      var vars = [];
      games.forEach(function (m, i) {
        if (level.indexOf(m.teamA) !== -1 && level.indexOf(m.teamB) !== -1) vars.push(i);
      });
      if (!vars.length) return { type: 'result', result: place(winners, fixed) };
      if (vars.length > 2) {
        // Once the first of these games is played it can be worked out.
        var until = vars.slice().sort(function (x, y) { return matches.indexOf(games[x]) - matches.indexOf(games[y]); })[0];
        return { type: 'result', result: 'early', until: until };
      }
      var span = MARGIN_MAX - MARGIN_MIN + 1;
      var grid = [];
      for (var a = 0; a < span; a++) {
        grid.push([]);
        for (var b = 0; b < (vars.length > 1 ? span : 1); b++) {
          var ms = fixed.slice();
          ms[vars[0]] = MARGIN_MIN + a;
          if (vars.length > 1) ms[vars[1]] = MARGIN_MIN + b;
          grid[a].push(place(winners, ms));
        }
      }
      var node = marginLeaf(vars, winners, grid);
      // The teams level on wins with this one, ranked by points among them.
      if (node.type === 'table') node.tied = level;
      return node;
    }

    function marginLeaf(vars, winners, grid) {
      var flat = [].concat.apply([], grid);
      if (flat.every(function (r) { return r === flat[0]; })) return { type: 'result', result: flat[0] };
      if (vars.length === 2) {
        // Drop a margin that changes nothing.
        var rowsSame = grid.every(function (row) { return row.join() === grid[0].join(); });
        var colsSame = grid.every(function (row) { return row.every(function (r) { return r === row[0]; }); });
        if (rowsSame) return marginLeaf([vars[1]], winners, grid[0].map(function (r) { return [r]; }));
        if (colsSame) return marginLeaf([vars[0]], winners, grid.map(function (row) { return [row[0]]; }));
      }
      if (vars.length === 1) {
        var ranges = [];
        grid.forEach(function (row, a) {
          var last = ranges[ranges.length - 1];
          if (last && last.result === row[0]) last.to = MARGIN_MIN + a;
          else ranges.push({ from: MARGIN_MIN + a, to: MARGIN_MIN + a, result: row[0] });
        });
        return { type: 'margin', game: vars[0], winner: winners[vars[0]], ranges: ranges };
      }
      var lines = [];
      grid.forEach(function (row, a) {
        var cell = cellFor(row);
        var last = lines[lines.length - 1];
        if (last && JSON.stringify(last.cell) === JSON.stringify(cell)) last.to = MARGIN_MIN + a;
        else lines.push({ from: MARGIN_MIN + a, to: MARGIN_MIN + a, cell: cell });
      });
      return { type: 'table', rows: { game: vars[0], winner: winners[vars[0]] },
        cols: { game: vars[1], winner: winners[vars[1]] }, lines: lines };
    }

    // Which margins of the second game get the team in, for one row.
    function cellFor(row) {
      var ins = [];
      row.forEach(function (r, b) { if (r === 'in') ins.push(MARGIN_MIN + b); });
      if (!ins.length) return { kind: 'none' };
      var contiguous = ins[ins.length - 1] - ins[0] === ins.length - 1;
      if (ins.length === row.length) return { kind: 'any' };
      if (contiguous && ins[ins.length - 1] === MARGIN_MAX) return { kind: 'atLeast', n: ins[0] };
      if (contiguous && ins[0] === MARGIN_MIN) return { kind: 'atMost', n: ins[ins.length - 1] };
      // A window in the middle: too small and too big a margin both fail.
      if (contiguous) return { kind: 'between', n: ins[0], m: ins[ins.length - 1] };
      // Several runs: in, out for a few points, in again (a margin can
      // push one rival past the team and, bigger, pull another below it).
      var runs = [];
      ins.forEach(function (x) {
        var last = runs[runs.length - 1];
        if (last && last.to === x - 1) last.to = x; else runs.push({ from: x, to: x });
      });
      return { kind: 'mixed', runs: runs };
    }

    function score(node) {
      if (node.type === 'result') return RESULT_RANK[node.result];
      if (node.type === 'split') return Math.max.apply(null, node.branches.map(function (b) { return score(b.node); }));
      return 2;
    }

    function leaves(node) {
      return node.type === 'split' ? leaves(node.branches[0].node) + leaves(node.branches[1].node) : 1;
    }

    // Own games split first, in schedule order. Then whichever other game
    // gives the shortest tree, so "Jack & Rose win: in" comes before a
    // game that doesn't matter on that branch.
    var memo = {};
    function build(winners) {
      var todo = [];
      games.forEach(function (m, i) { if (!winners[i]) todo.push(i); });
      if (!todo.length) return leaf(winners);
      var key = winners.join('|');
      if (memo[key]) return memo[key];
      var own = todo.filter(function (i) { return mine(games[i]); });
      var best = null;
      (own.length ? [own[0]] : todo).forEach(function (i) {
        var m = games[i];
        var branches = [m.teamA, m.teamB].map(function (w) {
          var next = winners.slice();
          next[i] = w;
          return { winner: w, node: build(next) };
        });
        var node;
        if (JSON.stringify(branches[0].node) === JSON.stringify(branches[1].node)) node = branches[0].node;
        else {
          branches.sort(function (x, y) {
            if (mine(m)) return (y.winner === teamId) - (x.winner === teamId);
            return score(y.node) - score(x.node);
          });
          node = { type: 'split', game: i, branches: branches };
        }
        if (!best || leaves(node) < leaves(best)) best = node;
      });
      memo[key] = best;
      return best;
    }

    var tree = k ? build(games.map(function () { return ''; })) : { type: 'result', result: place([], []) };
    var status = tree.type === 'result' && tree.result === 'in' ? 'clinched'
      : tree.type === 'result' && tree.result === 'out' ? 'out' : 'open';
    return { teamId: teamId, games: games, tree: tree, status: status };
  }

  /**
   * The fewest of its own games a team must win to be in whatever else
   * happens (other results and every margin included), from a poolRoad.
   * Returns every smallest such set, each a list of indexes into
   * road.games in schedule order, or [] when no set of wins is enough on
   * its own (the team needs help, or is already in or out).
   * "Win both" is the answer only when one win isn't enough.
   */
  function roadSureWins(road) {
    if (road.status !== 'open') return [];
    var own = [];
    road.games.forEach(function (g, i) { if (g.teamA === road.teamId || g.teamB === road.teamId) own.push(i); });
    function sure(node, must) {
      if (node.type === 'result') return node.result === 'in';
      if (node.type !== 'split' || own.indexOf(node.game) === -1) return false;
      return node.branches.every(function (b) {
        return (must.indexOf(node.game) !== -1 && b.winner !== road.teamId) || sure(b.node, must);
      });
    }
    for (var size = 1; size <= own.length; size++) {
      var found = [];
      (function pick(from, set) {
        if (set.length === size) { if (sure(road.tree, set)) found.push(set); return; }
        for (var j = from; j < own.length; j++) pick(j + 1, set.concat([own[j]]));
      })(0, []);
      if (found.length) return found;
    }
    return [];
  }

  /**
   * A rule of thumb for a poolRoad 'table' node, which says how the margin
   * of one game (y, the columns) must compare with the margin of another
   * (x, the rows): y <= slope * x + c ('atMost') or y >= slope * x + c
   * ('atLeast'), slope 1 or 2. The rule is always safe: every pair of
   * margins it allows gets the team in. It may be stricter than the table,
   * so the hub shows the exact numbers next to it. Returns
   * { kind, slope, c } or null when no such rule is close enough to help
   * (it would be on average more than 4 points stricter, or allow almost
   * nothing). Slope 1 with a gap of at most 4 points is preferred, as
   * the easiest to read.
   */
  function roadMarginRule(node) {
    var pts = [];
    node.lines.forEach(function (l) { for (var x = l.from; x <= l.to; x++) pts.push({ x: x, cell: l.cell }); });
    if (pts.some(function (p) { return p.cell.kind === 'mixed' || p.cell.kind === 'between'; })) return null;
    var kinds = pts.map(function (p) { return p.cell.kind; }).filter(function (k) { return k === 'atMost' || k === 'atLeast'; });
    if (!kinds.length || kinds.some(function (k) { return k !== kinds[0]; })) return null;
    var kind = kinds[0];
    var found = [];
    [1, 2].forEach(function (slope) {
      var c = null;
      pts.forEach(function (p) {
        var k = p.cell.kind, v = null;
        if (kind === 'atMost') v = k === 'atMost' ? p.cell.n - slope * p.x : k === 'none' ? MARGIN_MIN - 1 - slope * p.x : null;
        else v = k === 'atLeast' ? p.cell.n - slope * p.x : k === 'none' ? MARGIN_MAX + 1 - slope * p.x : null;
        if (v !== null) c = c === null ? v : kind === 'atMost' ? Math.min(c, v) : Math.max(c, v);
      });
      var slack = 0, counted = 0, usable = 0;
      pts.forEach(function (p) {
        var t = Math.max(MARGIN_MIN - 1, Math.min(MARGIN_MAX + 1, slope * p.x + c));
        if (kind === 'atMost' ? t >= MARGIN_MIN : t <= MARGIN_MAX) usable++;
        if (p.cell.kind === kind) { slack += Math.abs(p.cell.n - t); counted++; }
      });
      var avg = slack / counted;
      var open = pts.filter(function (p) { return p.cell.kind !== 'none'; }).length;
      // A slope-1 rule reads well only with a small gap ("4 points bigger").
      if (avg <= 4 && usable * 2 >= open && (slope === 2 || Math.abs(c) <= 4)) found.push({ kind: kind, slope: slope, c: c, avg: avg });
    });
    // "Smaller than your win" reads easier than "twice your win plus 2",
    // so slope 2 only when slope 1 doesn't fit.
    var best = found[0];
    return best ? { kind: best.kind, slope: best.slope, c: best.c } : null;
  }

  /**
   * Standings marks while pool games are left, from poolRoad: 'bye' for a
   * team that has clinched 1st (pool winners get a bye), 'in' for one that
   * has clinched the top `cut`, 'out' for one that can't reach it. Teams
   * whose place is still open are left out. Returns { teamId: mark }.
   */
  function poolMarks(teamIds, matches, opts) {
    var cut = (opts && opts.cut) || 3;
    var marks = {};
    if (!matches.some(function (m) { return !hasScore(m); })) return marks;
    teamIds.forEach(function (id) {
      var top = poolRoad(teamIds, matches, id, { cut: cut }).status;
      if (top === 'out') marks[id] = 'out';
      else if (top === 'clinched') {
        marks[id] = poolRoad(teamIds, matches, id, { cut: 1 }).status === 'clinched' ? 'bye' : 'in';
      }
    });
    return marks;
  }

  // ---------------------------------------------------------------------
  // Cross-pool ranking (for bracket seeding)
  // ---------------------------------------------------------------------

  /**
   * Rank teams that finished the same place in different pools:
   * wins, then total pool point differential, then fewest points allowed,
   * then a manual decision.
   * entries: [{ teamId, pool, w, diff, pa }]
   */
  function crossPoolRank(entries, opts) {
    var manual = (opts && opts.manualOrder) || {};
    var sorted = entries.slice().sort(function (a, b) {
      return (b.w - a.w) || (b.diff - a.diff) || (a.pa - b.pa);
    });
    var key = function (e) { return e.w + '|' + e.diff + '|' + e.pa; };

    var groups = [];
    sorted.forEach(function (e) {
      var last = groups[groups.length - 1];
      if (last && key(last[0]) === key(e)) last.push(e); else groups.push([e]);
    });

    var ranked = [];
    var unresolved = [];
    groups.forEach(function (grp) {
      if (grp.length === 1) { ranked.push(grp[0]); return; }
      var allSet = grp.every(function (e) { return Number.isFinite(manual[e.teamId]); });
      var distinct = new Set(grp.map(function (e) { return manual[e.teamId]; })).size === grp.length;
      if (allSet && distinct) {
        grp.slice().sort(function (p, q) { return manual[p.teamId] - manual[q.teamId]; })
          .forEach(function (e) { ranked.push(e); });
      } else {
        grp.forEach(function (e) { ranked.push(e); });
        unresolved.push(grp.map(function (e) { return e.teamId; }));
      }
    });

    return { ranked: ranked, unresolvedGroups: unresolved, needsManual: unresolved.length > 0 };
  }

  /**
   * Turn finished pools into bracket seeds.
   *
   * poolResults: { A: poolStandings(...), B: ..., C: ..., D: ... }
   * Winners seeds 1-4 = pool winners, 5-8 = runners-up, 9-12 = third place.
   * Losers seeds 1-4 = fourth place, 5-8 = fifth place.
   *
   * Returns { ready: true, winnersSeeds, losersSeeds, poolOf } or
   * { ready: false, blockers: [...] } when a pool is unfinished or a tie
   * needs the host's decision.
   */
  function seedBrackets(poolResults, opts) {
    var pools = Object.keys(poolResults).sort();
    var blockers = [];
    pools.forEach(function (p) {
      var r = poolResults[p];
      if (!r.complete) blockers.push({ type: 'pool-incomplete', pool: p });
      else if (r.needsManual) blockers.push({ type: 'pool-tie', pool: p, groups: r.unresolvedGroups });
    });
    if (blockers.length) return { ready: false, blockers: blockers };

    var poolOf = {};
    var seeds = {};
    for (var place = 1; place <= 5; place++) {
      var entries = pools.map(function (p) {
        var row = poolResults[p].rows[place - 1];
        poolOf[row.teamId] = p;
        return { teamId: row.teamId, pool: p, w: row.w, diff: row.diff, pa: row.pa };
      });
      var res = crossPoolRank(entries, opts);
      if (res.needsManual) {
        res.unresolvedGroups.forEach(function (g) {
          blockers.push({ type: 'cross-pool-tie', place: place, teams: g });
        });
      }
      seeds[place] = res.ranked.map(function (e) { return e.teamId; });
    }
    if (blockers.length) return { ready: false, blockers: blockers };

    return {
      ready: true,
      winnersSeeds: [].concat(seeds[1], seeds[2], seeds[3]),
      losersSeeds: [].concat(seeds[4], seeds[5]),
      poolOf: poolOf
    };
  }

  // ---------------------------------------------------------------------
  // Brackets
  // ---------------------------------------------------------------------

  // Standard 12-team layout with 4 byes. Seeds 1-4 skip round 1.
  var WINNERS_TEMPLATE = [
    { id: 'W-R1-1', round: 1, a: { seed: 5 }, b: { seed: 12 } },
    { id: 'W-R1-2', round: 1, a: { seed: 6 }, b: { seed: 11 } },
    { id: 'W-R1-3', round: 1, a: { seed: 7 }, b: { seed: 10 } },
    { id: 'W-R1-4', round: 1, a: { seed: 8 }, b: { seed: 9 } },
    { id: 'W-QF-1', round: 2, a: { seed: 1 }, b: { winnerOf: 'W-R1-4' } },
    { id: 'W-QF-2', round: 2, a: { seed: 4 }, b: { winnerOf: 'W-R1-1' } },
    { id: 'W-QF-3', round: 2, a: { seed: 2 }, b: { winnerOf: 'W-R1-3' } },
    { id: 'W-QF-4', round: 2, a: { seed: 3 }, b: { winnerOf: 'W-R1-2' } },
    { id: 'W-SF-1', round: 3, a: { winnerOf: 'W-QF-1' }, b: { winnerOf: 'W-QF-2' } },
    { id: 'W-SF-2', round: 3, a: { winnerOf: 'W-QF-3' }, b: { winnerOf: 'W-QF-4' } },
    { id: 'W-F', round: 4, a: { winnerOf: 'W-SF-1' }, b: { winnerOf: 'W-SF-2' } }
  ];

  // Standard 8-team layout, no byes.
  var LOSERS_TEMPLATE = [
    { id: 'L-QF-1', round: 1, a: { seed: 1 }, b: { seed: 8 } },
    { id: 'L-QF-2', round: 1, a: { seed: 4 }, b: { seed: 5 } },
    { id: 'L-QF-3', round: 1, a: { seed: 2 }, b: { seed: 7 } },
    { id: 'L-QF-4', round: 1, a: { seed: 3 }, b: { seed: 6 } },
    { id: 'L-SF-1', round: 2, a: { winnerOf: 'L-QF-1' }, b: { winnerOf: 'L-QF-2' } },
    { id: 'L-SF-2', round: 2, a: { winnerOf: 'L-QF-3' }, b: { winnerOf: 'L-QF-4' } },
    { id: 'L-F', round: 3, a: { winnerOf: 'L-SF-1' }, b: { winnerOf: 'L-SF-2' } }
  ];

  // Swiss format: both brackets are 8 teams, no byes.
  var SWISS_WINNERS_TEMPLATE = LOSERS_TEMPLATE.map(function (g) {
    var w = function (side) { return side.winnerOf ? { winnerOf: 'W' + side.winnerOf.slice(1) } : side; };
    return { id: 'W' + g.id.slice(1), round: g.round, a: w(g.a), b: w(g.b) };
  });

  // Draw & Captains, part 2: the 4s. Seeds 1-2 are the doubles champions'
  // teams, 3-4 the runners-up's (see deriveFours).
  var FOURS_TEMPLATE = [
    { id: 'C-SF-1', round: 1, a: { seed: 1 }, b: { seed: 2 } },
    { id: 'C-SF-2', round: 1, a: { seed: 3 }, b: { seed: 4 } },
    { id: 'C-F', round: 2, a: { winnerOf: 'C-SF-1' }, b: { winnerOf: 'C-SF-2' } }
  ];

  function bracketTemplate(kind, format) {
    if (kind === 'fours') return FOURS_TEMPLATE;
    var t = kind === 'winners' ? (format === 'swiss' || format === 'captains' ? SWISS_WINNERS_TEMPLATE : WINNERS_TEMPLATE)
      : kind === 'losers' && format !== 'captains' ? LOSERS_TEMPLATE : null;
    if (!t) throw new Error('Unknown bracket kind: ' + kind);
    return t;
  }

  /**
   * Swap lower-seeded teams between first-round games so that two teams from
   * the same pool do not meet in round 1, where possible. Deterministic:
   * tries the nearest game first.
   * pairs: [[teamA, teamB], ...]; poolOf: { teamId: poolName }
   */
  function avoidRematches(pairs, poolOf) {
    // poolOf may also be a function (a, b) -> true when a and b should not
    // meet (Swiss: they already played).
    var clash = typeof poolOf === 'function' ? poolOf : function (x, y) { return poolOf[x] === poolOf[y]; };
    var out = pairs.map(function (p) { return p.slice(); });
    for (var i = 0; i < out.length; i++) {
      if (!clash(out[i][0], out[i][1])) continue;
      var order = out.map(function (_, j) { return j; })
        .filter(function (j) { return j !== i; })
        .sort(function (x, y) { return (Math.abs(x - i) - Math.abs(y - i)) || (x - y); });
      for (var k = 0; k < order.length; k++) {
        var j = order[k];
        var okI = !clash(out[i][0], out[j][1]);
        var okJ = !clash(out[j][0], out[i][1]);
        if (okI && okJ) {
          var tmp = out[i][1];
          out[i][1] = out[j][1];
          out[j][1] = tmp;
          break;
        }
      }
    }
    return out;
  }

  /**
   * Place seeded teams into a bracket. Games where both sides are seeds
   * (winners round 1, losers quarterfinals) get the same-pool swap rule.
   */
  function buildBracket(kind, seedTeams, poolOf, format) {
    var template = bracketTemplate(kind, format);
    var expected = template.reduce(function (n, g) { return n + (g.a.seed ? 1 : 0) + (g.b.seed ? 1 : 0); }, 0);
    if (seedTeams.length !== expected) {
      throw new Error(kind + ' bracket needs ' + expected + ' seeds, got ' + seedTeams.length + '.');
    }
    var firstRoundGames = template.filter(function (g) { return g.a.seed && g.b.seed; });
    var pairs = firstRoundGames.map(function (g) {
      return [seedTeams[g.a.seed - 1], seedTeams[g.b.seed - 1]];
    });
    var arranged = avoidRematches(pairs, poolOf || {});
    var firstRound = {};
    firstRoundGames.forEach(function (g, i) { firstRound[g.id] = arranged[i]; });
    return { kind: kind, games: template, seedTeams: seedTeams, firstRound: firstRound };
  }

  function sideLabel(side) {
    return side.seed ? 'Seed ' + side.seed : 'Winner of ' + side.winnerOf;
  }

  /**
   * Work out who plays whom from standings and entered scores. Nothing about
   * advancement is stored: edit a score and the bracket recomputes.
   * results: { gameId: { scoreA, scoreB } }
   */
  function resolveBracket(bracket, results) {
    var byId = {};
    var out = [];
    bracket.games.forEach(function (t) {
      var fr = bracket.firstRound[t.id];
      function teamFor(side, idx) {
        if (fr) return fr[idx];
        if (side.seed) return bracket.seedTeams[side.seed - 1];
        if (side.winnerOf) return byId[side.winnerOf].winner;
        return null;
      }
      var g = {
        id: t.id,
        round: t.round,
        teamA: teamFor(t.a, 0),
        teamB: teamFor(t.b, 1),
        labelA: sideLabel(t.a),
        labelB: sideLabel(t.b),
        scoreA: null,
        scoreB: null,
        winner: null,
        status: 'waiting'
      };
      if (g.teamA && g.teamB) {
        g.status = 'ready';
        var r = results && results[t.id];
        if (r && Number.isInteger(r.scoreA) && Number.isInteger(r.scoreB) && r.scoreA !== r.scoreB) {
          g.scoreA = r.scoreA;
          g.scoreB = r.scoreB;
          g.winner = r.scoreA > r.scoreB ? g.teamA : g.teamB;
          g.status = 'final';
        }
      }
      byId[t.id] = g;
      out.push(g);
    });
    return out;
  }

  /**
   * A bracket score cannot be edited once a game that depends on it has been
   * scored (only the host can override).
   */
  function isGameLocked(bracket, resolvedGames, gameId) {
    var status = {};
    resolvedGames.forEach(function (g) { status[g.id] = g.status; });
    return bracket.games.some(function (t) {
      return (t.a.winnerOf === gameId || t.b.winnerOf === gameId) && status[t.id] === 'final';
    });
  }

  // ---------------------------------------------------------------------
  // Pool schedule
  // ---------------------------------------------------------------------

  // 10 games, every pair once, and no team plays two games in a row. Numbers
  // are positions in the pool's team list (1-5).
  var POOL_GAME_ORDER = [
    [1, 2], [3, 4], [1, 5], [2, 3], [4, 5],
    [1, 3], [2, 4], [3, 5], [1, 4], [2, 5]
  ];

  // Pools of 4 (Draw & Captains): 6 games. Some team has to play twice in a
  // row in any order of 6; this one keeps it to two games, twice.
  var POOL4_GAME_ORDER = [[1, 2], [3, 4], [1, 3], [2, 4], [1, 4], [2, 3]];

  function generatePoolSchedule(teamIds, court) {
    var order = teamIds.length === 5 ? POOL_GAME_ORDER : teamIds.length === 4 ? POOL4_GAME_ORDER : null;
    if (!order) throw new Error('A pool needs exactly 5 teams (or 4 in Draw & Captains).');
    return order.map(function (pair, i) {
      return {
        gameNumber: i + 1,
        court: court,
        teamA: teamIds[pair[0] - 1],
        teamB: teamIds[pair[1] - 1]
      };
    });
  }

  // ---------------------------------------------------------------------
  // Swiss rounds (16 teams; 3 wins -> winners bracket, 3 losses -> losers)
  // ---------------------------------------------------------------------

  var SWISS = { teams: 16, wins: 3, losses: 3, courts: 4 };

  /**
   * Standings for the Swiss stage.
   * matches: [{ teamA, teamB, scoreA, scoreB }]; unplayed games have null scores.
   * opts.manualOrder: { teamId: n } settles ties the rules cannot (lower first).
   *
   * Order: more wins, fewer losses, Buchholz (the sum of your opponents' wins
   * minus losses: with 3 wins to advance and 3 losses to go out, teams play
   * 3 to 5 games, so counting wins alone would favour teams whose opponents
   * simply played more rounds),
   * point difference, then head-to-head when exactly two teams are tied and
   * have played, then the host's order. A tie still open after that is
   * reported (needsManual) only once every team's fate is settled, since it
   * only matters for bracket seeding.
   */
  function swissStandings(teamIds, matches, opts) {
    var manual = (opts && opts.manualOrder) || {};
    var st = {};
    teamIds.forEach(function (id) { st[id] = { teamId: id, w: 0, l: 0, pf: 0, pa: 0, opponents: [], beat: {} }; });
    var unscored = 0;
    matches.forEach(function (m) {
      var a = st[m.teamA], b = st[m.teamB];
      if (!a || !b) return;
      if (!Number.isInteger(m.scoreA) || !Number.isInteger(m.scoreB)) { unscored++; return; }
      a.opponents.push(m.teamB); b.opponents.push(m.teamA);
      a.pf += m.scoreA; a.pa += m.scoreB; b.pf += m.scoreB; b.pa += m.scoreA;
      if (m.scoreA > m.scoreB) { a.w++; b.l++; a.beat[m.teamB] = true; } else { b.w++; a.l++; b.beat[m.teamA] = true; }
    });
    var rows = teamIds.map(function (id) {
      var r = st[id];
      r.diff = r.pf - r.pa;
      r.buchholz = r.opponents.reduce(function (n, o) { return n + st[o].w - st[o].l; }, 0);
      r.status = r.w >= SWISS.wins ? 'winners' : r.l >= SWISS.losses ? 'losers' : 'alive';
      r.tiebreak = null;
      return r;
    });
    var key = function (r) { return [-r.w, r.l, -r.buchholz, -r.diff]; };
    var cmpKey = function (x, y) {
      var kx = key(x), ky = key(y);
      for (var i = 0; i < kx.length; i++) if (kx[i] !== ky[i]) return kx[i] - ky[i];
      return 0;
    };
    rows.sort(function (x, y) { return cmpKey(x, y) || (teamIds.indexOf(x.teamId) - teamIds.indexOf(y.teamId)); });

    // Settle groups still level on every number.
    var unresolved = [];
    var out = [];
    for (var i = 0; i < rows.length;) {
      var j = i + 1;
      while (j < rows.length && cmpKey(rows[i], rows[j]) === 0) j++;
      var grp = rows.slice(i, j);
      if (grp.length === 2 && (grp[0].beat[grp[1].teamId] || grp[1].beat[grp[0].teamId])) {
        if (grp[1].beat[grp[0].teamId]) grp.reverse();
        grp.forEach(function (r) { r.tiebreak = 'head-to-head'; });
      } else if (grp.length > 1) {
        var allManual = grp.every(function (r) { return manual[r.teamId] !== undefined; });
        if (allManual) {
          grp.sort(function (x, y) { return manual[x.teamId] - manual[y.teamId]; });
          grp.forEach(function (r) { r.tiebreak = 'manual'; });
        } else {
          grp.forEach(function (r) { r.tiebreak = 'unresolved'; });
          unresolved.push(grp.map(function (r) { return r.teamId; }));
        }
      }
      out = out.concat(grp);
      i = j;
    }
    out.forEach(function (r, k) { r.rank = k + 1; });

    var decided = out.every(function (r) { return r.status !== 'alive'; });
    var complete = teamIds.length === SWISS.teams && decided && unscored === 0;
    return {
      rows: out,
      complete: complete,
      unscored: unscored,
      needsManual: complete && unresolved.length > 0,
      unresolvedGroups: complete ? unresolved : []
    };
  }

  /**
   * Pair the teams still playing for the next round. Teams with the same
   * record play each other: within a record the team with the highest
   * Buchholz meets the lowest that it has not played yet. A team that cannot
   * be paired in its record (odd group) drops to the next record down. If no
   * pairing without a rematch exists, the fewest rematches are allowed.
   * standings: swissStandings(...); played(a, b) -> true if a and b met.
   * Returns [[teamA, teamB], ...], best records first.
   */
  function swissPairings(standings, played) {
    var alive = standings.rows.filter(function (r) { return r.status === 'alive'; });
    var groups = [];
    alive.forEach(function (r) {
      var last = groups[groups.length - 1];
      if (last && last.w === r.w && last.l === r.l) last.rows.push(r);
      else groups.push({ w: r.w, l: r.l, rows: [r] });
    });
    // Best first; inside a group by Buchholz, then point difference.
    groups.sort(function (x, y) { return (y.w - x.w) || (x.l - y.l); });
    groups.forEach(function (g) {
      g.rows.sort(function (x, y) { return (y.buchholz - x.buchholz) || (y.diff - x.diff) || (x.rank - y.rank); });
    });

    // Top vs bottom, backtracking to avoid rematches. maxRematches is how
    // many rematches the search may use.
    function pairUp(list, maxRematches) {
      if (!list.length) return [];
      var first = list[0];
      for (var k = list.length - 1; k >= 1; k--) {
        var re = played(first.teamId, list[k].teamId) ? 1 : 0;
        if (re > maxRematches) continue;
        var rest = list.slice(1, k).concat(list.slice(k + 1));
        var sub = pairUp(rest, maxRematches - re);
        if (sub) return [[first.teamId, list[k].teamId]].concat(sub);
      }
      return null;
    }
    function pairGroup(list) {
      for (var allow = 0; allow <= list.length / 2; allow++) {
        var r = pairUp(list, allow);
        if (r) return r;
      }
      return [];
    }

    var pairs = [];
    var carry = [];
    groups.forEach(function (g, gi) {
      var list = carry.concat(g.rows);
      carry = [];
      if (list.length % 2 === 1 && gi < groups.length - 1) carry = [list.pop()];
      pairs = pairs.concat(pairGroup(list.length % 2 ? list.slice(0, -1) : list));
    });
    return pairs;
  }

  /** Round 1: shuffle the teams (random() defaults to Math.random) and pair in order. */
  function swissFirstRound(teamIds, random) {
    var rnd = random || Math.random;
    var ids = teamIds.slice();
    for (var i = ids.length - 1; i > 0; i--) {
      var j = Math.floor(rnd() * (i + 1));
      var t = ids[i]; ids[i] = ids[j]; ids[j] = t;
    }
    var pairs = [];
    for (var k = 0; k + 1 < ids.length; k += 2) pairs.push([ids[k], ids[k + 1]]);
    return pairs;
  }

  /** Games for one round: numbered on from firstNumber, spread over the courts. */
  function swissRoundGames(pairs, round, firstNumber) {
    return pairs.map(function (p, i) {
      return { round: round, gameNumber: firstNumber + i, court: (i % SWISS.courts) + 1, teamA: p[0], teamB: p[1] };
    });
  }

  /**
   * Bracket seeds once the Swiss stage is over: the 8 teams with 3 wins in
   * standings order (3-0 first) and the 8 with 3 losses (2-3 first).
   */
  function seedSwiss(standings) {
    if (!standings.complete) return { ready: false, blockers: [{ type: 'swiss-incomplete' }] };
    if (standings.needsManual) {
      return { ready: false, blockers: standings.unresolvedGroups.map(function (g) { return { type: 'swiss-tie', teams: g }; }) };
    }
    var w = standings.rows.filter(function (r) { return r.status === 'winners'; }).map(function (r) { return r.teamId; });
    var l = standings.rows.filter(function (r) { return r.status === 'losers'; }).map(function (r) { return r.teamId; });
    if (w.length !== 8 || l.length !== 8) return { ready: false, blockers: [{ type: 'swiss-incomplete' }] };
    return { ready: true, winnersSeeds: w, losersSeeds: l };
  }

  // ---------------------------------------------------------------------
  // Everything the hub and the admin page need, from raw database rows
  // ---------------------------------------------------------------------

  var POOL_NAMES = ['A', 'B', 'C', 'D'];
  var CAPTAINS = { players: 16, pools: ['A', 'B'], poolSize: 4, captains: 4, picks: 12 };

  /**
   * Draw & Captains bracket seeds once both pools are final: seeds 1-8 are
   * A1, B1, A2, B2, A3, B3, A4, B4, so the 8-team template (1v8, 4v5, 2v7,
   * 3v6) plays A1 v B4 and B2 v A3 in one half, B1 v A4 and A2 v B3 in the
   * other.
   */
  function seedCaptains(poolResults) {
    var blockers = [];
    CAPTAINS.pools.forEach(function (p) {
      var r = poolResults[p];
      if (!r || !r.complete || r.rows.length !== CAPTAINS.poolSize) blockers.push({ type: 'pool-incomplete', pool: p });
      else if (r.needsManual) blockers.push({ type: 'pool-tie', pool: p, groups: r.unresolvedGroups });
    });
    if (blockers.length) return { ready: false, blockers: blockers };
    var seeds = [];
    var poolOf = {};
    for (var i = 0; i < CAPTAINS.poolSize; i++) {
      CAPTAINS.pools.forEach(function (p) {
        var id = poolResults[p].rows[i].teamId;
        seeds.push(id);
        poolOf[id] = p;
      });
    }
    return { ready: true, winnersSeeds: seeds, losersSeeds: [], poolOf: poolOf };
  }

  /**
   * Which captain (by pick number 1-4) makes draft pick n (1-12). Snake
   * order: 1-2-3-4, 4-3-2-1, 1-2-3-4.
   */
  function snakeSlot(n) {
    var i = n - 1;
    var round = Math.floor(i / CAPTAINS.captains);
    var pos = i % CAPTAINS.captains;
    return round % 2 === 0 ? pos + 1 : CAPTAINS.captains - pos;
  }

  /** Random pairs and pools for the draw: [{ pool, slot, players: [id, id] }] x 8. */
  function drawPartners(playerIds, random) {
    if (playerIds.length !== CAPTAINS.players) throw new Error('The draw needs exactly 16 players.');
    var rnd = random || Math.random;
    var ids = playerIds.slice();
    for (var i = ids.length - 1; i > 0; i--) {
      var j = Math.floor(rnd() * (i + 1));
      var t = ids[i]; ids[i] = ids[j]; ids[j] = t;
    }
    var out = [];
    for (var k = 0; k < 8; k++) {
      out.push({ pool: k < 4 ? 'A' : 'B', slot: (k % 4) + 1, players: [ids[2 * k], ids[2 * k + 1]] });
    }
    return out;
  }

  /** Swap two players in a draw layout (returns a new layout). */
  function swapPartners(pairs, x, y) {
    return pairs.map(function (p) {
      return { pool: p.pool, slot: p.slot, players: p.players.map(function (id) { return id === x ? y : id === y ? x : id; }) };
    });
  }

  /**
   * Part 2 from database rows.
   * players: [{ id, name, team_id, four_team_id, captain_pick, draft_pick }]
   * doublesFinal: the resolved doubles final (from resolveBracket), or null.
   * Returns the captains, picks, who is on the clock, the four 4s teams and,
   * once the draft is complete and the final is decided, the bracket seeds.
   */
  function deriveFours(players, teams, matches, doublesFinal) {
    var byId = {};
    (players || []).forEach(function (p) { byId[p.id] = p; });
    var captains = (players || []).filter(function (p) { return p.captain_pick; })
      .sort(function (a, b) { return a.captain_pick - b.captain_pick; });
    var started = captains.length === CAPTAINS.captains;
    var picks = (players || []).filter(function (p) { return p.draft_pick; })
      .sort(function (a, b) { return a.draft_pick - b.draft_pick; });
    var complete = started && picks.length === CAPTAINS.picks;
    var teamOfCaptain = {};
    var fourTeams = captains.map(function (c) {
      teamOfCaptain[c.captain_pick] = c.four_team_id;
      var members = [c].concat(picks.filter(function (p) { return p.four_team_id === c.four_team_id; }));
      return { id: c.four_team_id, captain: c, pick: c.captain_pick, players: members };
    });
    var next = started && !complete ? picks.length + 1 : null;
    var onClock = next ? captains[snakeSlot(next) - 1] : null;
    var after = [];
    if (next) {
      for (var n = next + 1; n <= CAPTAINS.picks && after.length < 2; n++) after.push(captains[snakeSlot(n) - 1]);
    }
    var available = started ? (players || []).filter(function (p) { return !p.four_team_id; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); }) : [];

    // Finalists: the players on the two teams in the doubles final.
    var finalists = null;
    if (doublesFinal && doublesFinal.teamA && doublesFinal.teamB) {
      finalists = (players || []).filter(function (p) { return p.team_id === doublesFinal.teamA || p.team_id === doublesFinal.teamB; });
    }
    var seeds = null;
    if (started && doublesFinal && doublesFinal.winner) {
      var champs = captains.filter(function (c) { return c.team_id === doublesFinal.winner; });
      var others = captains.filter(function (c) { return c.team_id !== doublesFinal.winner; });
      if (champs.length === 2 && others.length === 2) {
        seeds = champs.concat(others).map(function (c) { return c.four_team_id; });
      }
    }
    var rows = (matches || []).filter(function (m) { return m.stage === 'fours'; });
    return {
      started: started,
      complete: complete,
      captains: captains,
      picks: picks,
      teams: fourTeams,
      teamOfCaptain: teamOfCaptain,
      nextPick: next,
      onClock: onClock,
      after: after,
      available: available,
      finalists: finalists,
      seeds: seeds,
      rows: rows,
      fourTeamOf: function (playerId) { var p = byId[playerId]; return p ? p.four_team_id : null; }
    };
  }

  /**
   * input: {
   *   teams:   [{ id, name, pool, slot }],
   *   matches: [{ id, stage, pool, game_number, bracket_game, team_a, team_b, score_a, score_b }],
   *   manual:  { pool: { teamId: n }, cross: { teamId: n } },
   *   poolsFinalized: boolean,
   *   format: 'pools' | 'swiss' | 'captains',
   *   players: [{ id, name, team_id, four_team_id, captain_pick, draft_pick }] (captains only)
   * }
   * Returns standings per pool, bracket seeds, and (once pools are finalized and
   * seeding has no open ties) both resolved brackets.
   */
  function deriveTournament(input) {
    var manual = input.manual || { pool: {}, cross: {} };
    var matches = input.matches || [];
    var d = {
      teamById: {}, byPool: {}, poolMatches: {}, standings: {}, seeds: null,
      brackets: {}, bracketGames: {}, bracketRow: {}, matchById: {}, matches: matches
    };
    var format = input.format === 'swiss' ? 'swiss' : input.format === 'captains' ? 'captains' : 'pools';
    d.format = format;
    var poolNames = format === 'captains' ? CAPTAINS.pools : POOL_NAMES;
    var poolSize = format === 'captains' ? CAPTAINS.poolSize : 5;
    d.pools = poolNames;
    POOL_NAMES.forEach(function (p) { d.byPool[p] = []; });
    (input.teams || []).forEach(function (t) {
      d.teamById[t.id] = t;
      if (t.pool && d.byPool[t.pool]) d.byPool[t.pool].push(t);
    });
    POOL_NAMES.forEach(function (p) { d.byPool[p].sort(function (a, b) { return a.slot - b.slot; }); });
    matches.forEach(function (m) { d.matchById[m.id] = m; });

    var scored = function (m) { return m.score_a !== null && m.score_a !== undefined; };
    var allFive = true;
    poolNames.forEach(function (p) {
      var ms = matches.filter(function (m) { return m.stage === 'pool' && m.pool === p; })
        .sort(function (a, b) { return a.game_number - b.game_number; });
      d.poolMatches[p] = ms;
      var ids = d.byPool[p].map(function (t) { return t.id; });
      try {
        d.standings[p] = poolStandings(ids, ms.map(function (m) {
          return { teamA: m.team_a, teamB: m.team_b, scoreA: m.score_a, scoreB: m.score_b };
        }), { manualOrder: manual.pool });
      } catch (e) {
        d.standings[p] = { rows: [], complete: false, provisional: true, needsManual: false, unresolvedGroups: [] };
      }
      if (d.standings[p].rows.length !== poolSize) allFive = false;
    });

    var conflict = null;
    if (format === 'swiss') {
      d.swiss = deriveSwiss(input.teams || [], matches, manual);
      d.seeds = seedSwiss(d.swiss.standings);
      conflict = d.swiss.played;
    } else if (format === 'captains') {
      d.seeds = seedCaptains(d.standings);
    } else if (allFive) {
      d.seeds = seedBrackets(d.standings, { manualOrder: manual.cross });
    }
    var kinds = format === 'captains' ? ['winners'] : ['winners', 'losers'];
    d.kinds = kinds;
    d.templates = {};
    kinds.forEach(function (k) { d.templates[k] = bracketTemplate(k, format); });

    if (input.poolsFinalized && d.seeds && d.seeds.ready) {
      kinds.forEach(function (kind) {
        var results = {};
        matches.forEach(function (m) {
          if (m.stage !== kind) return;
          d.bracketRow[m.bracket_game] = m;
          if (scored(m)) results[m.bracket_game] = { scoreA: m.score_a, scoreB: m.score_b };
        });
        var seeds = kind === 'winners' ? d.seeds.winnersSeeds : d.seeds.losersSeeds;
        d.brackets[kind] = buildBracket(kind, seeds, conflict || d.seeds.poolOf, format);
        d.bracketGames[kind] = resolveBracket(d.brackets[kind], results);
      });
    }
    if (format === 'captains') {
      var dfinal = null;
      (d.bracketGames.winners || []).forEach(function (g) { if (g.id === 'W-F') dfinal = g; });
      d.fours = deriveFours(input.players || [], input.teams || [], matches, dfinal);
      d.templates.fours = FOURS_TEMPLATE;
      if (d.fours.complete && d.fours.seeds) {
        var fres = {};
        matches.forEach(function (m) {
          if (m.stage !== 'fours') return;
          d.bracketRow[m.bracket_game] = m;
          if (scored(m)) fres[m.bracket_game] = { scoreA: m.score_a, scoreB: m.score_b };
        });
        d.brackets.fours = buildBracket('fours', d.fours.seeds, function () { return false; }, format);
        d.bracketGames.fours = resolveBracket(d.brackets.fours, fres);
      }
    }
    if (d.bracketGames.winners) d.playoffs = playoffSchedule(d.templates, d.bracketGames, d.bracketRow);
    return d;
  }

  /**
   * Courts and play order for bracket games. Every game has a default court:
   * winners on courts 1 and 2, losers on 3 and 4, each round split in half
   * between its two courts (first half on the lower court; a one-game round,
   * the final, on the lower one). A court the host set on a game (row.court)
   * replaces the default. On each court, games play in round order, then
   * bracket order.
   * Returns { byGame: { id: { court, auto, order } },
   *           courts: [{ court, queue: [ready game ids in order] }] }:
   * a court's first queued game is on now, the second is next.
   */
  function playoffSchedule(templates, bracketGames, bracketRow) {
    var byGame = {};
    [['winners', 1, 2, 0], ['losers', 3, 4, 1], ['fours', 1, 2, 2]].forEach(function (k) {
      var rounds = {};
      (templates[k[0]] || []).forEach(function (g) { (rounds[g.round] = rounds[g.round] || []).push(g); });
      Object.keys(rounds).forEach(function (r) {
        var games = rounds[r];
        var half = Math.ceil(games.length / 2);
        games.forEach(function (g, i) {
          var row = bracketRow && bracketRow[g.id];
          var set = row && row.court ? row.court : null;
          byGame[g.id] = { court: set || (i < half ? k[1] : k[2]), auto: !set, order: Number(r) * 100 + k[3] * 10 + i };
        });
      });
    });
    var courts = {};
    ['winners', 'losers', 'fours'].forEach(function (kind) {
      (bracketGames[kind] || []).forEach(function (g) {
        var c = byGame[g.id] && byGame[g.id].court;
        if (!c) return;
        if (!courts[c]) courts[c] = { court: c, queue: [] };
        if (g.status === 'ready') courts[c].queue.push(g.id);
      });
    });
    var list = Object.keys(courts).map(function (c) { return courts[c]; }).sort(function (a, b) { return a.court - b.court; });
    list.forEach(function (c) { c.queue.sort(function (a, b) { return byGame[a].order - byGame[b].order; }); });
    return { byGame: byGame, courts: list };
  }

  /**
   * The Swiss stage from database rows: standings, games by round, and what
   * the host can do next.
   */
  function deriveSwiss(teams, matches, manual) {
    var ids = teams.map(function (t) { return t.id; });
    var games = matches.filter(function (m) { return m.stage === 'swiss'; })
      .sort(function (a, b) { return (a.swiss_round - b.swiss_round) || (a.game_number - b.game_number); });
    var met = {};
    games.forEach(function (m) { met[m.team_a + '|' + m.team_b] = true; met[m.team_b + '|' + m.team_a] = true; });
    var standings = swissStandings(ids, games.map(function (m) {
      return { teamA: m.team_a, teamB: m.team_b, scoreA: m.score_a, scoreB: m.score_b };
    }), { manualOrder: manual.cross });
    var rounds = [];
    games.forEach(function (m) {
      var r = rounds[m.swiss_round - 1];
      if (!r) r = rounds[m.swiss_round - 1] = { round: m.swiss_round, games: [] };
      r.games.push(m);
    });
    rounds = rounds.filter(Boolean);
    var current = rounds.length ? rounds[rounds.length - 1] : null;
    var currentDone = !!current && current.games.every(function (m) { return m.score_a !== null && m.score_a !== undefined; });
    var decided = standings.rows.length > 0 && standings.rows.every(function (r) { return r.status !== 'alive'; });
    return {
      standings: standings,
      games: games,
      rounds: rounds,
      currentRound: current ? current.round : 0,
      currentDone: currentDone,
      finished: currentDone && decided,
      // The next round can be drawn once every game so far has a score.
      canDraw: ids.length === SWISS.teams && (!current || (currentDone && !decided)),
      nextRound: current ? current.round + 1 : 1,
      nextNumber: games.reduce(function (n, m) { return Math.max(n, m.game_number); }, 0) + 1,
      played: function (a, b) { return !!met[a + '|' + b]; }
    };
  }

  return {
    SWISS: SWISS,
    swissStandings: swissStandings,
    swissPairings: swissPairings,
    swissFirstRound: swissFirstRound,
    swissRoundGames: swissRoundGames,
    seedSwiss: seedSwiss,
    deriveSwiss: deriveSwiss,
    deriveTournament: deriveTournament,
    CAPTAINS: CAPTAINS,
    seedCaptains: seedCaptains,
    snakeSlot: snakeSlot,
    drawPartners: drawPartners,
    swapPartners: swapPartners,
    deriveFours: deriveFours,
    WIN_SCORE: WIN_SCORE,
    validateScore: validateScore,
    poolStandings: poolStandings,
    poolRoad: poolRoad,
    roadSureWins: roadSureWins,
    roadMarginRule: roadMarginRule,
    poolMarks: poolMarks,
    crossPoolRank: crossPoolRank,
    seedBrackets: seedBrackets,
    bracketTemplate: bracketTemplate,
    avoidRematches: avoidRematches,
    buildBracket: buildBracket,
    resolveBracket: resolveBracket,
    isGameLocked: isGameLocked,
    playoffSchedule: playoffSchedule,
    generatePoolSchedule: generatePoolSchedule,
    POOL_GAME_ORDER: POOL_GAME_ORDER
  };
});
