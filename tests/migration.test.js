// Keeps the SQL and the JavaScript from drifting apart.
// Run with:  node --test tests/migration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../assets/js/tracker/logic.js');

const dir = path.join(__dirname, '..', 'supabase', 'migrations');
const file = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()[0];
const sql = fs.readFileSync(path.join(dir, file), 'utf8');

// Rows of the bracket VALUES list inside finalize_pools().
function sqlBracketRows() {
  const rows = {};
  const re = /\('([WL]-[A-Z0-9-]+)',\s*'(winners|losers)',\s*(null|'[^']+')\)/g;
  let m;
  while ((m = re.exec(sql))) {
    rows[m[1]] = { stage: m[2], feedsInto: m[3] === 'null' ? null : m[3].replace(/'/g, '') };
  }
  return rows;
}

// What each game feeds, worked out from the JavaScript templates.
function jsBracketRows() {
  const rows = {};
  for (const kind of ['winners', 'losers']) {
    const template = L.bracketTemplate(kind);
    template.forEach((g) => { rows[g.id] = { stage: kind, feedsInto: null }; });
    template.forEach((g) => {
      [g.a, g.b].forEach((side) => {
        if (side.winnerOf) rows[side.winnerOf].feedsInto = g.id;
      });
    });
  }
  return rows;
}

test('SQL bracket games and feed links match the JavaScript templates', () => {
  const fromSql = sqlBracketRows();
  const fromJs = jsBracketRows();
  assert.equal(Object.keys(fromSql).length, 18);
  assert.deepEqual(fromSql, fromJs);
});

test('migration contains no obvious secrets', () => {
  assert.ok(!/service_role/i.test(sql.replace(/--.*$/gm, '')), 'no service_role key in code');
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}/.test(sql), 'no JWT-looking strings');
});

test('Swiss migration: bracket games match the Swiss templates', () => {
  const swissFile = fs.readdirSync(dir).find((f) => /swiss_format\.sql$/.test(f));
  const swissSql = fs.readFileSync(path.join(dir, swissFile), 'utf8');
  // The Swiss VALUES list comes first in finalize_pools.
  const block = swissSql.slice(swissSql.indexOf("if v_t.format = 'swiss'"), swissSql.indexOf('  else\n    select count(*)'));
  const rows = {};
  const re = /\('([WL]-[A-Z0-9-]+)',\s*'(winners|losers)',\s*(null|'[^']+')\)/g;
  let m;
  while ((m = re.exec(block))) rows[m[1]] = { stage: m[2], feedsInto: m[3] === 'null' ? null : m[3].replace(/'/g, '') };
  const js = {};
  for (const kind of ['winners', 'losers']) {
    const t = L.bracketTemplate(kind, 'swiss');
    t.forEach((g) => { js[g.id] = { stage: kind, feedsInto: null }; });
    t.forEach((g) => [g.a, g.b].forEach((s) => { if (s.winnerOf) js[s.winnerOf].feedsInto = g.id; }));
  }
  assert.equal(Object.keys(rows).length, 14);
  assert.deepEqual(rows, js);
});

test('Draw & Captains migration: bracket games match the JavaScript templates', () => {
  const capFile = fs.readdirSync(dir).find((f) => /captains_format\.sql$/.test(f));
  const capSql = fs.readFileSync(path.join(dir, capFile), 'utf8');
  const parse = (block, re) => {
    const rows = {};
    let m;
    while ((m = re.exec(block))) rows[m[1]] = m[2] === 'null' ? null : m[2].replace(/'/g, '');
    return rows;
  };
  const js = (kind) => {
    const rows = {};
    const t = L.bracketTemplate(kind, 'captains');
    t.forEach((g) => { rows[g.id] = null; });
    t.forEach((g) => [g.a, g.b].forEach((s) => { if (s.winnerOf) rows[s.winnerOf] = g.id; }));
    return rows;
  };
  // Doubles bracket: the captains branch of finalize_pools.
  const doubles = capSql.slice(capSql.indexOf("elsif v_t.format = 'captains'"), capSql.indexOf('  else\n    select count(*)', capSql.indexOf("elsif v_t.format = 'captains'")));
  const fromSql = parse(doubles, /\('(W-[A-Z0-9-]+)',\s*'winners',\s*(null|'[^']+')\)/g);
  assert.equal(Object.keys(fromSql).length, 7);
  assert.deepEqual(fromSql, js('winners'));
  // 4s bracket: created by draft_pick.
  const fours = capSql.slice(capSql.indexOf('function public.draft_pick'), capSql.indexOf('function public.draft_undo'));
  const fromSql4 = parse(fours, /\('(C-[A-Z0-9-]+)',\s*(null|'[^']+')\)/g);
  assert.equal(Object.keys(fromSql4).length, 3);
  assert.deepEqual(fromSql4, js('fours'));
});

test('The latest enter_score refuses scores once a tournament is Complete', () => {
  // create or replace copies the whole function, so a later copy could drop it.
  const last = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .filter((s) => /create or replace function public\.enter_score/.test(s)).pop();
  assert.match(last, /status = 'complete'\s*\)\s*then\s*return public\._fail\('entry_closed'/);
});

test('Players save scores only through enter_score', () => {
  // Every later migration too: granting submit_score back would let a player
  // skip the checks in enter_score.
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const at = all.findIndex((f) => f.endsWith('enter_score.sql'));
  assert.ok(at > 0);
  const text = all.slice(at).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.match(text, /revoke execute on function public\.submit_score\(uuid, integer, integer, text, boolean, text\)\s+from anon, authenticated/);
  assert.doesNotMatch(text, /grant execute on function public\.submit_score/);
});
