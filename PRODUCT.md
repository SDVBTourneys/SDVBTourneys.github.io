# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Mostly players on tournament day, on their phones at the courts. They open the
site to find their next game, enter scores, and follow pool standings, Swiss
rounds and brackets as they change. A host (the owner) runs the tournament from
a separate host page (`admin.html`).

## Product Purpose
The site for Sand Dunes Volleyball, a personal tournament the owner hosts once
or twice a year. It holds tournament info, the day-of details and the live
Tournament Hub. Success means players get what they need at a glance:
streamlined, quick to understand, and not distracting.

## Positioning
Made by the host for this one tournament, so it feels personal rather than like
a generic tournament service. The hub shows things other score sites miss and
the owner values on tournament day, such as sorting pool scores by team and
showing point differentials.

## Operating Context
- Players use the public site (`index.html`) and its Tournament Hub (`#hub`).
- The host uses an unlinked host page (`admin.html`) with overview, teams,
  games, finalize and activity tabs.
- Formats: 4 pools of 5 with cross-pool seeding into brackets; 16-team Swiss
  into 8-team winners and losers brackets; or Draw & Captains (16 players
  drawn into doubles pairs, 2 pools of 4, an 8-team doubles bracket, then
  the 4 doubles finalists draft 4s teams for a 4-team bracket).

## Capabilities and Constraints
- Static GitHub Pages site on the HTML5 UP "Dimension" template, with a
  Supabase backend for live scores. The repo is public.
- Players enter scores themselves; scores are checked against the game rules
  (a game ends at 21, or at a 2-point lead in overtime; forfeits are 21-0).
- Standings, tiebreaks, seeding, brackets and Swiss pairings are computed by
  the site's rules code; the host settles ties the rules can't.
- Hub features: your-team view, pool results sortable by team, point
  differentials, live updates.

## Brand Commitments
- The name "Sand Dunes Volleyball" must stay.
- Open to a large redesign. Any set of redesign options must include at least
  one that keeps the current homepage as it is and builds from it; the owner
  likes it.

## Evidence on Hand
- Real tournament formats and rules (in the code and `CLAUDE.md`).
- Existing images in `images/` and an intro video referenced on the homepage.
- No testimonials, sponsors, pricing or stats to cite; don't invent any.

## Product Principles
- Glanceable first: a player between games should get the answer in seconds.
- Nothing distracting: every element earns its place on tournament day.
- Personal, not corporate: it is one host's tournament, and it should feel it.
- Show the numbers players care about (records, point differentials, sorting by
  team) that generic sites leave out.
