# Project status — 2026-12-03

Authoritative status for the recovery and audit track. Older handoff files (`HANDOFF.md`, `STAGE_*`) are historical.

## Hosting and scope
- Production target: https://cyfsanavigator.com on Cloudflare (Pages project `cyfsa-navigator-git-staging` for staging).
- Vercel is legacy and not a deployment target. Navigator One is out of scope.
- Production promotion is manual and needs Chris's explicit approval. No merge to `main`, no production deploy, no production DB migration in this track.

## Branches
| Branch | Base | Purpose | Status |
|---|---|---|---|
| `origin/engineering/integration` | main | Integration line; recommended base for new work | Contains the Cloudflare migration branch `b1d5484` |
| `claude/project-thread-qmjjyc` | main | Audit docs (`docs/audit/`) | Draft PR #228 |
| `claude/recover-pr64-134-135` | engineering/integration | Recovered fixes from PR #134 and #135 | Draft PR #229. Tip `2ac2076` |

## Recovery status
| Item | Source | State |
|---|---|---|
| Deep Scan deadline, clearer credit errors | PR #134 `ffbf6fd` → `bcecbce` on integration | Recovered, tests pass |
| ISO due-date parse fix | PR #135 `b34665d` → `2ac2076` | Recovered. Kept integration's stricter calendar validation |
| Queue expiry (fail unclaimed queued jobs) | PR #135 `fdf79b8`, `60452bd` | Not applied. Superseded by open PR #221 (decision recorded) |
| Separate Fast and Deep views, collapsible findings | PR #64 `45c9267`, `472e4c2` | Not applied as a diff. Integration already has a Quick/Deep switcher and workspace tabs. Collapse-by-default is assigned to the "Analyzer speed and stability" thread |
| Python legal engine (Phases 1–5) | Not in repo | Being located by the "Legal intelligence engine integration" thread |

## Not done in this track
- Interactive assistant audit and the seven reasoning modes (directive §4, §7).
- Official court form live registry status (see `docs/audit/BLOCKERS.md`, B-04).
- Live Cloudflare routing and Supabase environment verification (B-02, B-03).
