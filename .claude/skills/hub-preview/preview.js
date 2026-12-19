#!/usr/bin/env node
// Preview the Tournament Hub or host page with a fake Supabase backend.
// Serves the repo locally, loads a scenario, opens the page in headless
// Chromium (iPhone 13 by default), goes to a view and saves a screenshot.
//
//   node .claude/skills/hub-preview/preview.js --scenario pools-mid --view A
//   node .claude/skills/hub-preview/preview.js --list
//
// See SKILL.md for every option.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const backend = require('./fake-backend.js');
const scenarios = require('./scenarios.js');

const ROOT = path.resolve(__dirname, '../../..');
const HUB_VIEWS = ['home', 'pools', 'A', 'B', 'C', 'D', 'brackets', 'team', 'swiss', 'fours'];
const HOST_VIEWS = ['overview', 'teams', 'games', 'finalize', 'activity'];

function parseArgs(argv) {
  const o = { scenario: 'pools-mid', view: 'home', device: 'iPhone 13', out: null, team: null, scale: null,
    scroll: null, click: [], wait: 400, full: false, code: true, closed: false, desktop: false, list: false, text: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + ' needs a value'); return argv[++i]; };
    if (a === '--scenario' || a === '-s') o.scenario = next();
    else if (a === '--view' || a === '-v') o.view = next();
    else if (a === '--team' || a === '-t') o.team = next();
    else if (a === '--out' || a === '-o') o.out = next();
    else if (a === '--device') o.device = next();
    else if (a === '--desktop') o.desktop = true;
    else if (a === '--scale') o.scale = Number(next());
    else if (a === '--scroll') o.scroll = next();
    else if (a === '--click') o.click.push(next());
    else if (a === '--wait') o.wait = Number(next());
    else if (a === '--full') o.full = true;
    else if (a === '--no-code') o.code = false;
    else if (a === '--closed') o.closed = true;
    else if (a === '--text') o.text = true;
    else if (a === '--list') o.list = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('Unknown option ' + a + ' (try --help)');
  }
  return o;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json', '.ico': 'image/x-icon' };

// A minimal static server for the repo, on a free port.
function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function loadPlaywright() {
  try { return require('playwright'); } catch (e) {
    throw new Error('Playwright is not installed. In a cloud session it is preinstalled; locally run "npm i -g playwright && npx playwright install chromium".');
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(fs.readFileSync(path.join(__dirname, 'SKILL.md'), 'utf8').split('## Options')[1] || 'See SKILL.md'); return; }
  if (o.list) {
    console.log('Scenarios:');
    Object.entries(scenarios.SCENARIOS).forEach(([k, v]) => console.log('  ' + k.padEnd(15) + v.about));
    console.log('Hub views:  ' + HUB_VIEWS.join(', '));
    console.log('Host views: ' + HOST_VIEWS.map((v) => 'host:' + v).join(', ') + '  (host = signed-in host page, Overview tab)');
    return;
  }

  const data = scenarios.build(o.scenario, { closed: o.closed, noCode: false });
  backend.reset(data);
  const isHost = o.view === 'host' || o.view.startsWith('host:');
  const hostTab = isHost ? (o.view.split(':')[1] || 'overview') : null;

  // Pick "your team": an id (TA3, S5) or part of a name. In Draw & Captains
  // scenarios it picks a player instead (a name, e.g. Hana).
  let teamId = null;
  let playerId = null;
  if (o.team && data.players && data.players.length) {
    const p = data.players.find((x) => x.id === o.team) || data.players.find((x) => x.name.toLowerCase().includes(o.team.toLowerCase()));
    if (!p) throw new Error('No player matches "' + o.team + '". Players: ' + data.players.map((x) => x.name).join(', '));
    playerId = p.id;
  } else if (o.team) {
    const t = data.teams.find((x) => x.id === o.team) || data.teams.find((x) => x.name.toLowerCase().includes(o.team.toLowerCase()));
    if (!t) throw new Error('No team matches "' + o.team + '". Teams: ' + data.teams.map((x) => x.id + ' ' + x.name).join(', '));
    teamId = t.id;
  }

  const { chromium, devices } = loadPlaywright();
  const server = await serve();
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch();
  const problems = [];
  try {
    let ctxOpts = o.desktop ? { viewport: { width: 1280, height: 900 } } : Object.assign({}, devices[o.device]);
    if (!o.desktop && !devices[o.device]) throw new Error('Unknown device "' + o.device + '" (Playwright device names, e.g. "iPhone 13", "Pixel 7")');
    if (o.scale) ctxOpts.deviceScaleFactor = o.scale;
    const context = await browser.newContext(ctxOpts);
    const page = await context.newPage();
    page.on('pageerror', (e) => problems.push('page error: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') problems.push('console error: ' + m.text()); });
    await backend.install(page);
    await page.addInitScript(([team, player, code, tid]) => {
      if (team) localStorage.setItem('sdvb_team', team);
      else if (player) localStorage.setItem('sdvb_player', player);
      else localStorage.setItem('sdvb_team_skip', tid); // no team-picker pop-up
      if (code) localStorage.setItem('sdvb_code', code);
    }, [teamId, playerId, o.code ? scenarios.CODE : null, scenarios.TID]);

    if (isHost) {
      await page.goto(base + 'admin.html');
      await page.fill('#adm-email', 'host@example.com');
      await page.fill('#adm-pass', 'preview');
      await page.click('[data-act="login"]');
      await page.waitForSelector('[data-act="view"]', { timeout: 10000 });
      if (hostTab !== 'overview') {
        const tab = page.locator('[data-act="view"][data-view="' + hostTab + '"]');
        if (!(await tab.count())) throw new Error('No host tab "' + hostTab + '". Tabs: ' + (await page.$$eval('[data-act="view"]', (a) => a.map((x) => x.dataset.view).join(', '))));
        await tab.first().click();
      }
    } else {
      await page.goto(base + '#hub');
      await page.waitForSelector('#hub-navmark', { state: 'attached', timeout: 10000 });
      await page.waitForTimeout(300);
      if (o.view !== 'home') {
        let there = false;
        const poolMenu = page.locator('[data-act="pool-menu"]:visible');
        if (o.view === 'pools' && await poolMenu.count()) {
          // Phones: "pools" shows the pool list open.
          await poolMenu.first().click();
          there = true;
        } else if (/^[A-D]$/.test(o.view)) {
          // Phones pick a pool from the list the Pools tab opens.
          const menu = page.locator('[data-act="pool-menu"]:visible');
          if (await menu.count()) {
            if ((await menu.first().textContent()).trim() === 'Pool ' + o.view) there = true;
            else await menu.first().click();
          } else if (await page.locator('[data-act="tab"][data-view="pools"]').count()) {
            await page.locator('[data-act="tab"][data-view="pools"]').first().click();
          } else {
            // Draw & Captains after the draft: pools are under the 2s tab.
            await page.locator('[data-act="tab"][data-view="brackets"]:visible').first().click();
            await page.waitForTimeout(300);
          }
        }
        if (!there) {
        const tab = page.locator('[data-act="tab"][data-view="' + o.view + '"]:visible');
        if (!(await tab.count())) {
          const views = await page.$$eval('[data-act="tab"]', (a) => [...new Set(a.map((x) => x.dataset.view))].join(', '));
          throw new Error('No hub view "' + o.view + '" in this scenario. Available: ' + views);
        }
        await tab.first().click();
        }
      }
    }
    await page.waitForTimeout(o.wait);
    for (const sel of o.click) {
      const el = page.locator(sel).first();
      if (!(await el.count())) throw new Error('Nothing matches --click ' + sel);
      try { await el.click({ timeout: 5000 }); } catch (e) { throw new Error('Could not click ' + sel + ' (hidden or disabled?)'); }
      await page.waitForTimeout(o.wait);
    }
    if (o.scroll) {
      const el = page.locator(o.scroll).first();
      if (!(await el.count())) throw new Error('Nothing matches --scroll ' + o.scroll);
      await el.evaluate((e) => window.scrollTo(0, e.getBoundingClientRect().top + window.scrollY - 70));
      await page.waitForTimeout(250);
    }

    const out = path.resolve(o.out || path.join(process.env.PREVIEW_DIR || '/tmp', 'hub-preview-' + o.scenario + '-' + o.view.replace(':', '-') + (o.desktop ? '-desktop' : '') + '.png'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await page.screenshot({ path: out, fullPage: o.full });
    console.log('Saved ' + out);
    if (o.text) {
      const sel = isHost ? '#admin-root, main, body' : '#hub-root';
      console.log('--- page text ---\n' + (await page.locator(sel).first().innerText()).replace(/\n{3,}/g, '\n\n'));
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (problems.length) {
    console.log('Problems on the page:\n  ' + problems.join('\n  '));
    process.exitCode = 1;
  } else {
    console.log('No page errors.');
  }
}

main().catch((e) => { console.error(e.message); process.exit(2); });
