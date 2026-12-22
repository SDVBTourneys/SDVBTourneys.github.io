---
name: hub-preview
description: Preview the Tournament Hub (index.html#hub) or the host page (admin.html) in a headless phone browser with a fake Supabase backend and ready-made tournaments (pools or Swiss, any stage), and save screenshots. Use it to check any change to the hub or host page visually, to reproduce a layout bug at a given tournament stage, or to make before/after screenshots for a PR, without touching the real database.
---

# Hub preview

Serves this repo locally, answers every Supabase request from an in-memory
fake database loaded with a scenario, opens the page in headless Chromium
(iPhone 13 by default), goes to a view and saves a screenshot. Nothing
reaches the real Supabase project.

Files in this folder:
- `preview.js`: the command-line tool.
- `scenarios.js`: the ready-made tournaments.
- `fake-backend.js`: the fake Supabase REST API, for custom Playwright scripts too.

## Quick start

```bash
node .claude/skills/hub-preview/preview.js --list
node .claude/skills/hub-preview/preview.js --scenario pools-mid --view A --team Homer --scroll .hub-h3-count --out /path/to/shot.png
```

It prints `Saved <file>`, then either `No page errors.` or the page's errors
(exit code 1). Open the PNG with the Read tool to look at it. Exit code 2
means bad input; the message lists what is available.

## Scenarios

| Scenario | What it is |
|---|---|
| `empty` | Tournament in setup, no teams |
| `pools-start` | 4 pools of 5, schedule made, no scores |
| `pools-mid` (default) | A: games 1–6 played, game 4 edited · B: none · C: 1–2 · D: 1, 3, 5 (out of order) |
| `pools-done` | All 40 pool games scored, not finalized; pool B has a three-way tie broken by points among tied teams |
| `playoffs` | Pools finalized; winners round 1 and losers quarterfinals scored |
| `complete` | Every bracket game scored: both champions known |
| `swiss-mid` | 16-team Swiss: round 1 done, round 2 drawn with 4 of 8 scored |
| `swiss-done` | Swiss rounds finished (all teams at 3 wins or 3 losses), not finalized |
| `swiss-playoffs` | Swiss finalized; both quarterfinal rounds scored |
| `captains-setup` | Draw & Captains: 16 players in, partners not drawn |
| `captains-pools` | Partners drawn, 2 pools of 4, some games scored |
| `captains-pools-done` | All 12 pool games scored, not finalized |
| `captains-playoffs` | Doubles bracket made, quarterfinals scored |
| `captains-final` | Doubles final scored, 4s draft not started |
| `captains-draft` | Captains set, 5 of 12 picks made |
| `captains-fours` | Draft done, 4s semifinal 1 scored |

Every scenario sets the event code `TEST`, and by default the page has it
stored, so games are scoreable. Team ids are `TA1`–`TD5` for pools (pool,
slot) and `S1`–`S16` for Swiss. In captains scenarios, doubles teams are `CA1`…,
4s teams `F<Captain>` (e.g. `FNia`) and players `P<Name>`.

## Views

- Hub: `home`, `pools`, `A`–`D`, `brackets`, `team`, `swiss` (Swiss scenarios only),
  `fours` (captains scenarios once the draft has started; pool views then
  open through the 2s tab).
  On a phone, `pools` shows the pool list open (the Pools tab opens it), and
  `A`–`D` pick a pool from that list.
- Host page, signed in: `host` (Overview), `host:teams`, `host:games`, `host:finalize`, `host:activity`.

## Options

| Option | Meaning |
|---|---|
| `--scenario, -s <name>` | Which tournament (default `pools-mid`) |
| `--view, -v <view>` | Where to go (default `home`) |
| `--team, -t <id or name part>` | Set "your team" (orange). In captains scenarios it matches a player name instead. Without it, the picker is skipped |
| `--scroll <css>` | Scroll so this element is near the top before the shot |
| `--click <css>` | Click this before the shot (repeatable; runs before `--scroll`) |
| `--out, -o <file.png>` | Where to save. Default: `$PREVIEW_DIR` or `/tmp` |
| `--desktop` | 1280×900 window instead of a phone |
| `--device "<name>"` | Another Playwright device, e.g. `"Pixel 7"` |
| `--scale <n>` | Pixel density: 1 for a quick check you'll look at yourself, 2 for a screenshot a person will see. Phones default to their real density (3 for iPhone 13) |
| `--full` | Whole page. The fixed tab bar then shows mid-page; prefer `--scroll` |
| `--no-code` | No stored event code: the score pop-up then asks for the event code |
| `--closed` | Score entry closed by the host |
| `--wait <ms>` | Pause after each step (default 400) |
| `--text` | Also print the page's text, handy for checking order and labels |

## Recipes

- **Pool page games list:** `-s pools-mid -v A -t Homer --scroll .hub-h3-count`
- **Out-of-order pool:** `-s pools-mid -v D --scroll .hub-h3-count`
- **By team results:** `-s pools-mid -v A --click '[data-sort="team"]' --scroll .hub-sort`
- **Tiebreak notes:** `-s pools-done -v B --scroll .hub-table`
- **Swiss bracket after stepping back a round:** `-s swiss-done -v swiss --click '[data-act="bracket-step"][data-dir="-1"]' --wait 700` (the bracket opens on the latest rounds, so stepping right is disabled there)
- **Score pop-up:** `-s pools-mid -v A --click '.hub-sl.is-open'`
- **Host finalize screen:** `-s pools-done -v host:finalize`
- **Before/after for a PR:** run the same command on `main` (for example in a `git worktree`) and on the branch, then compare.

## Custom scripts

For an interaction the options don't cover (typing a score, saving,
checking state after), write a short Playwright script that reuses the
fake backend and scenarios:

```js
const { chromium, devices } = require('playwright');
const backend = require('./.claude/skills/hub-preview/fake-backend.js');
const scenarios = require('./.claude/skills/hub-preview/scenarios.js');
backend.reset(scenarios.build('pools-mid'));
// ...serve the repo (e.g. python3 -m http.server), then on each page:
await backend.install(page);            // before page.goto
// backend.db holds the live rows: check backend.db.matches after saving
```

## Keeping it accurate

- The fake backend mirrors the database functions the pages call
  (`enter_score`, `submit_score`, `admin_set_score`, `finalize_pools`, `reopen_pools`,
  `has_event_code`, `set_event_code`, `is_admin`, and for Draw & Captains
  `set_partners`, `start_draft`, `draft_pick`, `draft_undo`, `reset_draft`). When a migration in
  `supabase/migrations/` changes what one of them does, or adds one the
  pages call, update `fake-backend.js` to match. An rpc it doesn't know
  answers 404 with "not implemented".
- Scenarios are built with the site's own `assets/js/tracker/logic.js`
  (pool schedule, Swiss pairings), so they follow rule changes on their own.
- Playwright: preinstalled in cloud sessions. Locally:
  `npm i -g playwright && npx playwright install chromium`.
