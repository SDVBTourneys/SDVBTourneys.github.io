# Sand Dunes Volleyball site

A static GitHub Pages site built on the HTML5 UP "Dimension" template, with
a Tournament Hub backed by Supabase. This repo is public, so never put
secrets, personal details or real event codes in it.

## Layout
- `index.html`: the site. The Tournament Hub is the `#hub` article.
  Past tournaments are `<details>`/`<summary>` dropdowns.
- `admin.html`: host page (not linked, noindex). Login, then tabs:
  overview, teams, games, finalize, activity.
- `assets/js/tracker/logic.js`: all tournament rules, shared by both pages
  and the tests. It covers:
  - score validation;
  - pool standings and tiebreaks;
  - cross-pool ranking and seeding;
  - brackets;
  - Swiss pairings and standings;
  - Draw & Captains: partner draw, snake draft, 4s bracket.
- `assets/js/tracker/tracker.js`: the hub UI. `admin.js`: the host page UI.
  `config.js`: the public Supabase URL and publishable key only.
- The inline script at the top of `index.html`: on `#hub`, asks for the whole
  tournament in one request before the rest of the page downloads. `loadAll`
  in tracker.js uses the answer once, then polls as usual. If the hub needs a
  new table or column, add it in both places. It repeats the URL and key from
  `config.js`; `tests/first-load.test.js` checks they match.
- `assets/css/hub-theme.css`: hub styling (index.html only).
  `tracker.css` is shared. `main.css` is the template's own CSS.
- `supabase/migrations/`: the database schema and the database functions
  the pages call (rpcs). **They apply to the live database automatically
  when merged to main**, so treat a migration PR as a deploy.
- `tests/`: `logic.test.js` (rules), `migration.test.js` (keeps the SQL
  bracket rows in step with logic.js) and `first-load.test.js` (the hub's
  first request). CI runs them on every PR.

## Commands
- Tests: `node --test tests/logic.test.js tests/migration.test.js tests/first-load.test.js`.
  No install step: they use Node's built-in runner.
- Screenshots of the hub or host page at any tournament stage: the
  `hub-preview` skill (`.claude/skills/hub-preview/`). It uses a fake
  backend, so it never touches the real database. When a migration changes
  an rpc, update `fake-backend.js` to match.
- A hook in `.claude/settings.json` runs the tests after edits to
  logic.js, migrations or tests. Edits made with shell commands (sed and
  the like) skip it, so run the tests yourself after those.

## Workflow the owner wants
- One PR per feature, then stop and wait for the owner's review.
- Never push to a branch whose PR is still open unless asked. First check
  whether the last PR merged:
  `gh api repos/SDVBTourneys/SDVBTourneys.github.io/pulls/N --jq '.state+" merged="+(.merged|tostring)'`.
  A follow-up pushed after a merge is lost from that PR.
- After a merge, restart the working branch from `origin/main`.
- For UI ideas, show mockups and options first; build only the one chosen.
- Check UI changes visually (hub-preview) on a phone-sized screen. Most
  players use phones.
- Don't rewrite main's history. The owner decided against it.

## Design rules (hub)
- Line-art style: thin `--line` rules and underlines, no boxes or cards,
  no filled highlight rows. The one exception is bracket games: faint
  outlined boxes with no fill, and a dashed one-line box for a game whose
  teams aren't known yet.
- Orange `--acc` (#f2a65e) means "you / your team". Blue `--sys` (#6f9cff)
  is the app's own voice: links, the active tab, the live dot, notices and
  warnings. Don't use either for decoration. The one other color: the
  champion lines use gold `--gold` (winners bracket, both Draw & Captains
  titles) and silver `--silver` (losers bracket), on the trophy and rule only.
- Your team is shown by an orange name only, not by highlighting the row.
  That includes the champion lines when your team won.
- Bold means the winner. Muted `--mute` text is for secondary details.
- Tap targets are at least 44px tall.
- Point diff is hidden from pool standings (pool table, Home All pools,
  My team): seeing a big negative number discourages teams doing poorly.
  It shows only where it decides something: 3-way tie notes, Your road's
  margin tables, and the "How seeding works" dropdown (diff only for teams
  on the same place and wins). Swiss and the host page still show it.
- Tiebreak notes: one for every tie, kept short and led by the record
  ("2–1: Ross & Rachel beat Homer & Marge 21–19."), not "Tied at 2–1".
  Ties the rules can't split yet share one line saying they are listed by
  point diff for now. On a pool page the notes sit inside the one "Ties and
  seeding" dropdown under the table (with the tie rules and seeding), and its
  summary shows the tie count in muted text ("2 ties for now", "1 tie").

## Template quirks
- `main.css` forces `color: #fff !important` on buttons. Overriding it
  needs `!important` too.
- main.js opens the article in the URL right away, not on window `load`, so
  a slow image can't hide the hub. Article photos use `data-src` and load
  when their article opens (`loading="lazy"` doesn't stop them).
- The font stylesheet doesn't block the page, so text can be measured before
  the site font arrives: re-measure on `document.fonts` `loadingdone`.
- The hub article is CSS-transformed, which breaks `position: fixed`
  inside it. So the score modal and the phone tab bar are appended to
  `<body>`.
- An open pop-up is its own history entry (`modalHistory` in tracker.js), so
  the phone's Back button closes it.
- Because the tab bar is fixed, full-page screenshots show it mid-page.
  That's an artifact of the screenshot, not a bug.

## Hub details worth knowing
- localStorage keys: `sdvb_team`, `sdvb_player`, `sdvb_code`, `sdvb_queue`,
  `sdvb_team_skip`, `sdvb_results_sort`.
- Score rules: a game ends at exactly 21, or in overtime at exactly a
  2-point lead (23-21, not 25-21). Forfeits are recorded as 21-0.
  `validateScore` in logic.js is the source of truth.
- The hub saves scores with the rpc `enter_score`, which refuses a score if
  the game changed since the player saw it (a phone with no signal sends
  late), then calls `submit_score`. Players can't call `submit_score`
  directly: don't grant it back.
- A score that can't be sent stays on the phone (`sdvb_queue`) and is retried
  every 10s: no signal, the database failing, or a refusal that can pass
  (`canPass` in tracker.js). Only a final refusal drops it, with a notice
  naming the game.
- Host page: only the server refusing the sign-in signs the host out, never a
  lost connection. `act()` runs one change at a time and, when the answer is
  lost, reloads to see whether it was saved. Failed forms keep what was typed:
  use `formError()` for something to fix in a form (it shows under the field
  and doesn't redraw) and `flash()` for the message at the bottom of the screen.
- Host page: checks for changes every 15s, but only while nothing is open or
  half-typed (`isIdle`). Saving a score first gets the games again and asks if
  that game's score changed since the host opened it (`checkThenSend`).
- Status Complete closes score entry for players (in `enter_score` and on the
  hub), like Score entry set to Final. The host can still fix scores.
- Pools: 4 pools of 5, 10 games each. Standings group teams by record;
  the rules settle ties, and the host settles any left.
- Swiss: 16 teams; 3 wins goes to the winners bracket, 3 losses to the
  losers bracket (5 rounds at most), each an 8-team bracket.
- Draw & Captains (`format = 'captains'`): the host enters 16 players
  (`players` table); the host page draws them into 8 pairs (`set_partners`),
  2 pools of 4, then one 8-team doubles bracket (stage `winners`, seeded
  A1-B4, B2-A3, B1-A4, A2-B3). The 4 doubles finalists become captains; the
  host sets the pick order (decided in person, `start_draft`) and enters the
  snake draft (`draft_pick`, `draft_undo`, `reset_draft`). The 12th pick
  creates the 4s bracket (stage `fours`, `C-SF-1`: the champions' teams,
  `C-SF-2`: the runners-up', `C-F`). On the hub players pick their own name
  (`sdvb_player`); once the draft starts the tabs become Home · 4s · 2s ·
  My team, with the doubles pools under 2s.
