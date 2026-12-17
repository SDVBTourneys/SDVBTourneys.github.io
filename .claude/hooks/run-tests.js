#!/usr/bin/env node
// PostToolUse hook: after Claude edits the scoring logic, a migration or a
// test, run the test suite. A failure exits with code 2, so Claude sees the
// failing tests right away and fixes them before going on.
// Edits to anything else (HTML, CSS, the hub's UI code) are ignored.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  let file = '';
  try { file = (JSON.parse(input).tool_input || {}).file_path || ''; } catch (e) { process.exit(0); }
  const root = process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..', '..');
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  const watched = rel === 'assets/js/tracker/logic.js'
    || /^supabase\/migrations\/.+\.sql$/.test(rel)
    || /^tests\/.+\.js$/.test(rel);
  if (!watched) process.exit(0);

  const run = spawnSync(process.execPath,
    ['--test', '--test-reporter=spec', 'tests/logic.test.js', 'tests/migration.test.js'],
    { cwd: root, encoding: 'utf8', timeout: 60000 });
  if (run.status === 0) process.exit(0);

  const out = ((run.stdout || '') + (run.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
  // The spec reporter ends with a "failing tests:" section; show that and the counts.
  const at = out.indexOf('failing tests:');
  const report = at >= 0 ? out.slice(at) : out.slice(-4000);
  process.stderr.write('Tests failed after editing ' + rel + ':\n' + report.slice(0, 6000) + '\n');
  process.exit(2);
});
