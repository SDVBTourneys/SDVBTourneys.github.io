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
