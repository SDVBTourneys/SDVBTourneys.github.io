// The hub's first request is written into index.html so it can leave before
// any file downloads. This keeps it in step with config.js.
// Run with:  node --test tests/first-load.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(read('index.html'))[1];
const win = {};
new Function('window', read('assets/js/tracker/config.js'))(win);

// Runs the script on a page with this hash. Returns the request it sent.
function run(hash, reply) {
  const sent = [];
  const page = { location: { hash }, fetch: true };
  const fetch = (url, opts) => { sent.push({ url, opts }); return reply(); };
  new Function('window', 'fetch', script)(page, fetch);
  return { sent, answer: page.SDVB_FIRST_LOAD };
}
const ok = (rows) => () => Promise.resolve({ ok: true, json: () => Promise.resolve(rows) });

test('uses the URL and key from config.js', async () => {
  const { sent, answer } = run('#hub', ok([{ id: 1 }]));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.startsWith(win.SDVB_CONFIG.supabaseUrl + '/rest/v1/tournaments?'));
  assert.equal(sent[0].opts.headers.apikey, win.SDVB_CONFIG.publishableKey);
  assert.deepEqual(await answer, [{ id: 1 }]);
});

test('asks only when the page opens on the hub', () => {
  for (const hash of ['', '#', '#intro']) assert.equal(run(hash, ok([])).sent.length, 0);
});

test('answers null when the request fails, so the hub asks again', async () => {
  assert.equal(await run('#hub', () => Promise.resolve({ ok: false })).answer, null);
  assert.equal(await run('#hub', () => Promise.reject(new Error('offline'))).answer, null);
});
