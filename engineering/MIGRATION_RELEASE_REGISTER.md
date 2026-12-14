# Database migration release register (A–G, P) — authoritative

This is the one register for A–G and P. Edited only by the register session (Devin Boards "Consolidate migration register");
other sessions (A/B incident, backup/restore, payments G/P/D, E, free counters, F, C, lead engineer T-05) send their results to it.
Last verified: 2026-11-27 ~21:00 UTC. Repo state verified: `release/rc-20261127` `dd02ef3` + #187 (`516b6aa` local merge).
**Staging line reconciled 2026-12-13** (repository files and offline synthetic tests only; no live access, nothing applied): this copy lives on `migration/cloudflare-staging-20261029` (the Pages production branch), checked at `641c416` against PR heads #195 `7a855e7`, #283 `67719b3`, #211 `bfbf5a0`, #216 `d5c8967`, #217 `6fcf48d`, #212 `eae57c5`, #202 `8034750`, #200 `29f0594`, #192 `4a59b9f` and #187 `063d30b`. See **Staging line reconciliation** below. [#195](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/195) carries the same entries for `release/rc-20261127`; which branch keeps the register once both land is a lead/owner decision (**PENDING**).
**This is the single authoritative register.** [#187](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/187) no longer edits it (reverted at `063d30b` after the Chief of Staff confirmed #195 at `d322c68` carries all of #187's register content). The P package files it cites (`preserve_monthly_renewal_P.*`, `migration-p-preserve-monthly-renewal.pg.test.ts`) land with #187, and the #198/#199/#200/#202/#211 artifacts with those PRs; this register adds no SQL.

**Rules:** nothing is applied without the owner's written approval and Claude's qualification of that entry. Take a backup first
(hosted backups/PITR on `nxfhvebzzobegubefcda`: owner-confirmed 2026-11-27, not tool-verified; no snapshot was taken for A/B). Every SQL file runs first on disposable PostgreSQL only. Never weaken grants or RLS.

## Status key

- **PASS**: the evidence named in the row exists and was reproduced; this is not an approval to apply.
- **FAIL**: a test or check fails today.
- **BLOCKED**: cannot proceed until the named prerequisite or owner decision.
- **PENDING**: evidence or decision still to come; nothing known to be wrong.

## Authoritative status (2026-11-27)

| ID | Live on `nxfhvebzzobegubefcda` | Disposable PG (this register, `516b6aa`) | Claude qualification | Owner approval | Overall | Next action / owner |
|---|---|---|---|---|---|---|
| A | Applied `20261127163256` without snapshot; per #164 evidence from audited SQL `0888970` (`left(uid, length(lo)) = lo`) | Audited `0888970`: **PASS** own `.test.sql` + re-apply on `en_US.utf8` and `C`. Release-branch file (`dd02ef3`): **FAIL** on `en_US.utf8` (range matcher). [#199](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/199) restores the audited matcher: 22/22 under `C` and `en_US.utf8` on PG 16 and 17 (originals 18/22 under `en_US.utf8`) | PENDING | **BLOCKED** (ratify, incident) | **BLOCKED** on owner ratification | Owner Supabase sign-in: confirm live SQL and collation, capture replaced definitions and grants (#199); merge #199 before any re-apply |
| B | Applied `20261127163309` without snapshot | [#199](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/199): audited matcher restored in B and its rollback; 22/22 under `C` and `en_US.utf8` on PG 16 and 17 (A+B suite) | PENDING | **BLOCKED** (ratify, incident) | **BLOCKED** on owner ratification | Same live check as A; snapshot incident stays open |
| P | Not applied (drift: in `supabase/migrations/`, absent from live history) | **PASS** 7/7 here; harness 27/27; [#200](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/200): G+P+D 81 tests PASS on disposable PG with real PostgREST, approve-vs-refund race fixed, P rollback and preflight added | PENDING | PENDING | **PENDING** | Merge #200; apply in the same window as G (step 2), after backup |
| G | Not applied; live `service_role` has no `UPDATE` on `payments` | **PASS** harness 27/27, 14/14 e-Transfer recovery; [#200](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/200) (81 tests) | PENDING | PENDING | **PENDING**; never alone | Ship with P: on today's pre-P schema, production app `82dfe65` refunding an activated order records the refund, fails 501 and the customer keeps access (#200) |
| D | Not applied; live preflight fails 2 blocking checks (needs P) | **PASS** 11/11 here; [#200](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/200) (81 tests) | PENDING | PENDING | **BLOCKED** on P | Apply only after P postcheck `ok` |
| C | Not applied (table/function absent) | **PASS** 7/7 here (`rate-limit-migration.pg.test.ts`); **PASS** 32/32 in [#198](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/198) (head `85ee557`, PG 16 + PostgREST 12.2.3): concurrency over 40 connections, concurrent pruning with 0 deadlocks, interrupted transactions, re-apply, RLS/grants (`service_role` execute-only), constraints, customer-table preservation, old/new app before/after apply and after rollback. Read-only preflight/post-apply SQL added in #198 | PENDING | PENDING | **PENDING** | Merge #198; apply with `PERSISTENT_RATE_LIMITS` unset; preflight checksum per #198 |
| F | Not applied | **PASS** `create_transactional_email_outbox.test.sh` (preflight, migrate, re-run, rollback, re-apply); #193: 8/8 `transactional-email-outbox.pg.test.ts` on PG 17 + PostgREST incl. old build `82dfe65` | PENDING | PENDING | **BLOCKED** for live email. Both #193 blockers fixed in [#211](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/211) (head `bfbf5a0`, stacked on #193; SQL checksums unchanged from `ece34cf`): checkout retry or the admin email drain now queues any missing payment, approval or refund email; `.down.sql` refuses while the outbox has rows. 119 outbox + 250 security tests PASS on disposable PG; old build compatible. Chief of Staff independent pass ([#216](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/216), head `4359ca4`) returned **HOLD** at `1a734d1` on refund-amount accuracy and ambiguous Gmail 200 handling. At `a6157e1` #211 holds an ambiguous Gmail 200 as `unknown` (not resent, sealed payload cleared); Chief of Staff requalification of `a6157e1` (#216 at `44e39ed`): 7/8 PASS; refund notices **FAIL** until partial refunds ([#217](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/217), Migration H) land. At `bfbf5a0` #211 reads refund amounts from #217's ledger (fails closed with an operator warning) and honors Gmail `Retry-After`; combined #211+#217 **PASS** 163/163 on disposable PG. Chief of Staff independent requalification **PASS** 8/8 on #211 `bfbf5a0` + #217 `f732c94` (#216 report at `d5c8967`); rerun on #217 `6fcf48d` with #211 `bfbf5a0` + #216 `d5c8967`: 176/176 disposable PG, `tsc` clean, H verify 7/7, email path never writes the pack receipt table, $5.00/$14.99 refund amounts correct under concurrent drains, no refund notice without a ledger row. Not covered: overpayment policy; live Gmail auth/scope/quota; deployment binding. Live Gmail auth not revalidated. Limit: an access-code email never queued can't be rebuilt from its hash (operator uses manual reissue) | Live email **disabled**. F integration now waits only on Claude qualification (pending). Integrate #193 then #211 after both; then live F preflight and written owner authorization; schema-only apply with no sends stays PENDING |
| Free Quick/Forensic counters (uses A/B; proposed SQL bridge in #192) | A/B live | **PASS** ledger on PG 14 ([#192](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/192), head `4a59b9f`): 77/77 tests, typecheck clean; preservation, concurrency, restoration, interruption, RLS, A→B re-apply, backup/restore. Of the 3 reproduced failures: **resolved** A-alone re-apply dropping B's guard (`7b80dee`: `apply-a-if-absent.sql` skips A when installed; running the archived A file directly is still unsafe); **resolved locally** old worker settling new Forensic markers via proposed bridge `free-queue-settlement-compat.sql` (`35d9bba`; re-apply, rollback and forward repair kept settled transactions) | PENDING | PENDING | **BLOCKED** on owner approval of the cutover. Old Pages Quick over-grant (old function gets only the user ID; the new Quick counter isn't linked to it) is now handled by a tested cutover step that pauses old Quick admission (`4a59b9f`: `pause-free-admission.sql`, `verify-admission-pause.sql`, `resume-free-admission.sql`) | Worker-first cutover still recommended (old worker lacks the provider-attempt cap); review of the bridge SQL; owner authorization |
| E | Not applied | Release-branch SQL: **FAIL** ([#197](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/197)). Combined [#200](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/200) + [#202](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/202) (#202 head `8034750`, all current checks pass: duplicate-restore 409 plus an old-app guard on stacked entitlements): **PASS** 432/432 on disposable PG + PostgREST (was 430/431 at `caa2368`), `tsc` 0, backup and forward-repair rehearsal PASS. Approval/refund after G/P/D/E (12 simultaneous pairs), restore lock contention, stacked renewal/refund accounting, interruption, entitlements, RLS, re-apply, rollback refusal all PASS. Mixed-version: **PASS (rejection only)** at `8034750`: `82dfe65` on the E schema now gets HTTP 502 `ADMIN_STORE_REJECTED` on a stacked refund (no receipt, keeps 10 credits and 60 days; retry sends the shortening to manual review) instead of the silent partial refund seen at `caa2368` (60→30 days, 10 credits kept). This is not mixed-version refund support | PENDING | PENDING | **BLOCKED**: deferred from production; not in this release (no additional features) | When scheduled: pause top-up, refund and manual-restore writes until the combined app serves all traffic (gate not rehearsed on Cloudflare); never roll back to `82dfe65` after top-ups exist; once H is applied, forward repair is E then H then `payment_partial_refunds.verify.sql` |
| Spending-reservation / refund ledger | Not applied. No currency spend reservations exist: analysis units go through `free_usage`, inference cost is telemetry only. Gap: refund and settlement history is written to Storage non-atomically (read, then append). Package: [#212](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/212) (head `eae57c5`; 3 review bugs fixed, checksums unchanged from `6aa2acc`; `payment_accounting_ledger.sql`) with write-pause cutover, preflight, rollback and forward-repair runbook | **PASS** 152/152 disposable PG + `tsc` (#212 `eae57c5`). SonarCloud fails on #212 and on its base (logs unavailable) | PENDING | PENDING | **BLOCKED** for live: `82dfe65` must be off the refund and settlement routes before writes resume (it doesn't know the activation flag). Unverified: hosted export/recovery, production routing, pause length | Review of #212; owner authorization of the write-pause cutover; E stays deferred |
| H (partial refunds, [#217](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/217)) | Not applied. Pending package at head `6fcf48d`: `payment_partial_refunds.sql` with preflight, rollback and verify; exact cents, proportional unused-analysis removal (one-off packs) or day removal (monthly), idempotent per-order ledger. Builds on E's schema and functions | E+H on #217 `6fcf48d`: **PASS** 271/271 on disposable PG 16.16 (E unchanged, byte-identical to qualified `57f6fea9…`/`a6e7a78a…`/`74aa1be7…`; old app still fails closed). `paid_refund_one_off_pack` is SECURITY DEFINER, owner `postgres`, `search_path` pinned. `service_role` on `navigator_paid_session_refunds`: SELECT+INSERT after E, SELECT only after H; rollback restores exactly E's ACL. A forged `service_role` receipt is denied (42501). All earlier `f732c94`–`4474905` failures fixed. Residual risk: a DB owner can disable the guard trigger; verify/preflight reject that state. Evidence: `e217-evidence-r5.tgz` (sha256 `ff0462c36a129d3c0b4394fb2cd092ae7d4043182c2ab886b4f10116a3da97a9`, held by the #217 session; checksum, artifact hashes and 271/271 confirmed by this register session) | PENDING | PENDING | **PENDING** owner authorization for live; no longer blocked by qualification. Not schedulable while E stays deferred (H builds on E). Owner review of the adjustment rule (#217 brief `engineering/reviews/partial-refunds-20261129.md`). E reconciliation onto #202 done (the earlier `0fd00761…` E edit without #202's guard is superseded) | Forward repair must be E then H, followed by `payment_partial_refunds.verify.sql` (never E alone after H; verify returns 7 rows and checks the guard trigger is enabled and the fingerprints `paid_record_refund` `5593859d3204531c55ecec4bb6224f9d`, `paid_reserve_credit` `e2c980bd79bbef26d9088848f7021739`, `paid_refund_one_off_pack` `6b21791ed85d5885d70fd7cb95c68858`); Claude qualification; owner authorization |

**Release as a whole: BLOCKED** on owner decisions: (1) ratify A/B or recover their prior definitions, (2) A re-apply safety and the free-counter worker-first cutover (#192),
(3) a verified backup (step 1; procedure PASS in #196; hosted PITR/backups owner-confirmed, not tool-verified), (4) written approval of steps 2–6, (5) before any live email (disabled): #217 (H) landed (E+H PASS 271/271 at `6fcf48d`), Claude qualification (Chief of Staff 8/8 PASS on #211 `bfbf5a0` + #217), overpayment policy decided, live Gmail auth/scope/quota and deployment binding verified, integration of #193 then #211, a live F preflight and owner authorization. (6) staging line: requalify F at `ed93e7d9` with #211's remaining commits, read-only live verification of the four 2026-12-06 migrations, and the BLOCKED items in Staging line reconciliation. Claude qualification: **requested 2026-11-27** (owner handed Claude `engineering/handoffs/devin-migration-register-qualification-request-2026-11-27.md`), **verdict PENDING** for every entry.

Disposable run: `npx vitest run tests/devin/*.pg.test.ts api/services/*free*` on PostgreSQL 16 (`en_US.utf8`) + PostgREST 12.2.3
(CI-pinned checksum): 8 files, 100/100 passed. A's and F's SQL scripts were run with `psql` on the same server. Live state above comes from
the lead engineer's read-only check (2026-11-27 18:40 UTC); this session had no Supabase access and changed nothing.

**RC `release/rc-20261128` (2026-11-28, Claude).**
- Not in the table above, used by the RC, off by default:
  - `create_navigator_analysis_ledger.sql` (usage ledger and checkpoints; `ANALYZER_JOB_LEDGER=on`);
  - `create_navigator_report_cache.sql` (reuse planner and foundations).
  - Do not set either flag until its migration's live state is confirmed.
- Re-verify the live column before any apply: run `engineering/migration-qualification/rc-20261128-live-verify.sql`.
  - It is read-only and uses catalog queries only.
  - It gives one row per register entry and per runtime dependency of the RC.
  - A migration whose objects are already present must not be re-applied.
- Local PostgreSQL 16 (`en-US`, UTC), all `*.pg.test.ts`: 492 passed, 0 failed. The 51 PostgREST-backed tests were not run locally.
- On Windows, SQL must be checked out LF (`.gitattributes`), or function fingerprints and the checksums below don't match.

## Deployment bindings (verified in Cloudflare, read-only, 2026-11-27)

Project names are misleading: everything live uses the Supabase project **named** `cyfsa-navigator-staging`.

| Cloudflare resource | Role | Supabase project it uses |
|---|---|---|
| Pages `cyfsa-navigator-git-staging`, production branch `migration/cloudflare-staging-20261029`, deployment `0cc59589-2be1-43d9-b41f-ff0c0c048792` (commit `82dfe65`) | Serves `cyfsanavigator.com`, `www.cyfsanavigator.com`, `cyfsa-navigator-git-staging.pages.dev` | `nxfhvebzzobegubefcda` (production and preview `STAGING_SUPABASE_URL`) |
| Pages `cyfsa-navigator-git-staging`, preview deployments | Automatic previews set from all branches to **none** (2026-11-27; read-only check confirms `preview_deployment_setting: none`; production `0cc59589`, domains, credentials and queue bindings unchanged; home and health 200 before/after). Three pre-existing previews still serve | `nxfhvebzzobegubefcda` with analyzer enabled: the 3 remaining previews share the live ledger; **retirement PENDING owner decision** |
| Worker `cyfsa-analyzer-queue-consumer` (queue `cyfsa-staging-analyzer-jobs`) | Analyzer jobs | `nxfhvebzzobegubefcda` |
| Worker `cyfsa-production-analyzer-queue-consumer` | Analyzer flag off | `nxfhvebzzobegubefcda` |
| Pages `cyfsa-navigator-staging` | Unused | none (`https://unconfigured.invalid`) |

No Cloudflare resource binds to `qboidsfpjuxeqtfotryj`. Nothing in this register goes there until the owner resolves which project is production.

## Exact artifacts (SHA-256 of the file at `516b6aa`)

Live history versions are apply times, not filenames. Apply through Supabase `apply_migration` and record the new version here.

| ID | Forward file (`supabase/…`) | Version | SHA-256 (repo file) | Companion files (SHA-256) |
|---|---|---|---|---|
| A | `migrations_pending_approval/free_scan_reservation_functions.sql` | live `20261127163256` (from `0888970`, sha256 `89d5e381e00800e1b654130ec32a55b22de1df691f8c40b0d9fd955e619f6e9b`) | `95cdcb773313036b7aad972dc321480b2234c934bd507566d2739894f9d43b2c` | `free_scan_reservation_functions.test.sql` `d4f66dbf058dd00263ac40cc1889afde2bd7b9585769378a50f0ba194286faae`<br>`free_scan_reservation_functions.down.sql` `e01d92f439bd824d8d47a2e2ef313d0484827ffe8706c6fff77f94783a7e1d34` |
| B | `migrations_pending_approval/reconcile_skip_live_analyzer_jobs.sql` | live `20261127163309` | `6a97b17a03fa56f09c79a897383fcbfbf9f0cfcfaa4d6cd7cd57468e34dca3d5` | `reconcile_skip_live_analyzer_jobs.down.sql` `0dd1c212172bc09f0ae59e274d71f222b677714d71fe70052251059c62d71527`<br>Staging line carries #199 `38df0e7` (audited matcher): forward `9c12c84701f22b169329ea6fa2eb3ad21c81f283108de5a8e3e2bf24c504c763`, down `b8897600afe5dbfd17c6e505725cbc5a351329153393cec243c67a5d56ebb7f0`. B is live; never re-apply it from either file |
| P | `migrations/20261110004740_preserve_monthly_renewal.sql` | repo `20261110004740`; not in live history | `6916521f08840cad96ee69632c3b01b16728ae669b7d0e05cb001f17f375f1f9` | `preserve_monthly_renewal_P.preflight.sql` `227cdf76efb3b04c072f0f1483ac844cc8022348e269e3081913594a115031ce`<br>`preserve_monthly_renewal_P.postcheck.sql` `96545c506abce8efe490656b84ef123e6aebb2ed030ab129db3efda4c3c22e36`<br>`preserve_monthly_renewal_P.rollback.sql` `4de1a8a9036662fd86db60079648a64bd288f36ecca25cbd63822eaa61555e13`<br>`preserve_monthly_renewal_P.reapply_backfill.sql` `c0c4bc16eee85c5c77a008c4a0b8cb7b775dda0615088a08b13a464f55e1cfb1`<br>**#200 supersedes:** preflight `4392226b55d4fad621abe78451ca095ced48a241930cebd053865567e23759ae`, rollback `86e537154c859b1142e980598471d23c2e3723240e7ca914c9e9a3289024daf8`; use these once #200 merges |
| G | `migrations_pending_approval/payments_service_role_review_update.sql` | not applied | `6dd5117a4972ca63fe7feca0008ec2791a1dd09b9618e4f5d2fd430c88b684ce` | `payments_service_role_review_update.preflight.sql` `8d065f0cec27dfa2b16093c34ac07add3af58faa53704e81140fdd170a01ab59`<br>`payments_service_role_review_update.rollback.sql` `b3250e83c40d96b56b2477b0c37345c2bf045ea12038c81c27d35bbc1e9f2d0a` |
| D | `migrations_pending_approval/access_codes_one_redemption_per_reference.sql` | not applied | `f7087176c3f6cfba9343bd02019500e8825befffd1d2992b670b423507b680ae` | `access_codes_one_redemption_per_reference.preflight.sql` `12dcb26dfb9458bc146cfb86c74f22666e39ae046106966c14a9fe6871e1c06f`<br>`access_codes_one_redemption_per_reference.rollback.sql` `c7931ede4860bede7e60c742e845f03b94185a8ad7bcf4420713601d2c88b90d` |
| C | `migrations_pending_approval/create_navigator_rate_limit_hits.sql` | not applied | `3396742b16942a1a22ae0b8e35d28c9bdc7d9afe344fa5d17984c654048e29b2` | `rollback_navigator_rate_limit_hits.sql` `b9641e6d4ccd0894e96639774041905069209ace3568e1a9876b2a183564a43e` |
| F | `migrations_pending_approval/create_transactional_email_outbox.sql` | not applied | Staging line (`e154b13e` adds `matter_invitation` to the `kind` CHECK): `ed93e7d9d819677e4ea662f955af4523584fe465402327c3489b7ca1ff5f32de` (not yet qualified, see Staging line reconciliation). Release line and #211 `bfbf5a0` (qualified by #193/#211/#216): `8dda8b08d429741fd2f94bf9b3a330ace009fad346fcafc8d5e08c9fa91e3d8c` | `create_transactional_email_outbox.preflight.sql` `ff78d5317256ce0bca5255b3d150b27acc0dd6cb25feae976c317e0ae00fb340`<br>`create_transactional_email_outbox.down.sql` `56c1ec2034b8129ac4c49117542653cc21f2df9c79e66cad388888ea25b6e9f9` (#211 `ece34cf` and staging line: `fe4ceae6aaf4dcd47b2d1c292e00f5bc3f57f603677714932c63d481ad3100e4`)<br>`create_transactional_email_outbox.test.sh` (#211 `ece34cf` and staging line) `6a2dec25ed1d0e70768b02d8421d63470fd1975952300a159aa1d039b9f84a5b`<br>`create_transactional_email_outbox.test.sql` `86fa79d230e7525a3d6a6f3b39149ab203b5c15a9b7120bb30e227f21f872ea9` |
| Free counters | #192 `engineering/migration-qualification/free-counters/free-queue-settlement-compat.sql` (proposed bridge) | not applied | `ed7720e270e659614e764ff8cd02566315c5d110afec00a67b558b847d9ddc58` (#192 `35d9bba`, unchanged at `4a59b9f`) | `apply-a-if-absent.sql` `97c88cb17c9a3ffce43087964fc525bb5109d849b189061164a4d890675c8542`<br>`worker-compatibility.sql` `7c90455482245e08c9aeeeec455b6a117e7f8ecbd856a9b9e1e46deb20d531a0`<br>`pause-free-admission.sql` `9c8e8885564cc61beef1782372efa64d16a8ccb8c64ddfbc3eb9078ef381ca5f`<br>`resume-free-admission.sql` `8a3fbe726c403af26c38d0fa643ce32693b43e9ce5308469203c4cd2e8ae1bba`<br>`verify-admission-pause.sql` `f948e08e7af00529f5d2e9b01b95f1fe50906e5a483cf4a224568911de5f4432` |
| Refund/settlement ledger | #212 `migrations_pending_approval/payment_accounting_ledger.sql` | not applied | `8082633b424b818d1e50ce15704b2274eea98ad20d086b211a9e534130905e42` (#212 `6aa2acc`, unchanged at `eae57c5`) | `payment_accounting_ledger.preflight.sql` `218423f032c6c9d8ec2e52fcd59e0d721e81462b2fe052144d89e15e4585bc03`<br>`payment_accounting_ledger.rollback.sql` `5fc3ff956d2fb6f9ae8e092babde1dfd5b58c2fa44e6aa321bd66c3d8d01446a` |
| H partial refunds | #217 `migrations_pending_approval/payment_partial_refunds.sql` | not applied | `ae9c5bcc323074034ef3865dfcc8411cdb93c45bf181e815f97fcb30c769cf1b` (#217 `6fcf48d`) | `payment_partial_refunds.preflight.sql` `4e5ab672627f6e6363eeec34b16489ec00bd9bc1add201bac53c2f6d6d391cee`<br>`payment_partial_refunds.rollback.sql` `b0533a9f23652dafbc5c9153b33f6f0f82867bc54f0cfc92474dcdd195da74a8`<br>`payment_partial_refunds.verify.sql` `3d8265e49952be0a67d2f940efc0176b2f009578c5a444963801c8ed392bd40f` (7 rows; function fingerprints as in the H status row)<br>E on #217 `6fcf48d` byte-identical to qualified #202 `57f6fea9…` (rollback `74aa1be7…`) |
| E | `migrations_pending_approval/paid_sessions_early_renewal_keeps_credits.sql` | not applied (deferred) | Release branch `81d972ccf7347a9f48af17f2a434b622fb159c82603621321df725b6f516fe12` (FAIL, do not apply). #202 `8034750` (432/432, with old-app guard): `57f6fea9c42ddaa5677c7315e9deea8b210779cf93a25c3e95ec9b82b7319f73`; superseded `caa2368`: `80c7484bf4efa43a953a9c0c5ba472c26d05124f878e67f24fc26995ab3bbeef` | `paid_sessions_early_renewal_keeps_credits.preflight.sql` `a6e7a78af6d8d1c06d9a7407d4b9633df041a79ae1f2f076fac624e7cfaf90ac`<br>`paid_sessions_early_renewal_keeps_credits.rollback.sql` release branch `a676a05ef986edb6a349434f38a74e267ad0f6c30748d400eeb6e2f5930b0433`; #202 `8034750` `74aa1be7562f44d3ac7cc89d25b4acc7004ac55832ee0ce4916bf8d7d4732908` (refuses when refund receipts exist; superseded `caa2368` `6e02bb1b13fb742276de50b5bf5485f3d3b60fffa0e56a1d95ba043fbcc565c3`) |

Recompute before applying: `sha256sum <file>` must equal the forward value above, or this register is updated first.
**A:** the RC file differs from the audited SQL applied live (`0888970`). Never re-apply the `dd02ef3` file; re-apply only the audited matcher (`0888970`, or #199 once merged), and always A then B (#192: A alone drops B's live-job guard; use #192's `apply-a-if-absent.sql` wrapper, never the archived A file directly). `.down.sql` files of A, B and F must never run on live.

## Staging line reconciliation (2026-12-13)

Checked from repository files at `migration/cloudflare-staging-20261029` `641c416` and the PR heads in the header. No live access, no SQL changed, nothing applied. Statuses below are about the staging line only; the release-line rows above are unchanged.

**Checksum identity (staging file vs this register)**

| ID | Staging line SHA-256 | Recorded above | Result |
|---|---|---|---|
| F apply | `ed93e7d9…` (`e154b13e`, adds `matter_invitation`) | `8dda8b08…` (release line, #211) | **Drift, now recorded.** #193/#211/#216 qualification covers `8dda8b08…`, not `ed93e7d9…` |
| F preflight, down, test.sh, test.sql | `ff78d531…`, `fe4ceae6…`, `6a2dec25…`, `86fa79d2…` | same (#211 values) | Match |
| A | `89d5e381…` | audited `0888970` (live) | Match |
| B | `9c12c847…`, down `b8897600…` (#199 `38df0e7`) | `6a97b17a…`, `0dd1c212…` | **Drift, now recorded.** B is live; never re-apply |
| E | `57f6fea9…`, `a6e7a78a…`, `74aa1be7…` | #202 `8034750` | Match (#202 is in staging history) |
| P, G, D, C | as in Exact artifacts | same | Match. #200's superseding P preflight/rollback are not on staging (#200 not merged) |
| H | not on staging; [#283](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/283) `67719b3`: `ae9c5bcc…`, `4e5ab672…`, `b0533a9f…`, `3d8265e4…` | #217 `6fcf48d` | Match (byte-identical; #283's E files also identical) |
| Refund/settlement ledger | not on staging (#212 not merged) | #212 `eae57c5` | n/a |

**Code lineage on the staging line**
- #211 is in staging history only up to `1a734d1`. Its later commits are not: `a6157e1` (ambiguous Gmail 200 quarantine), `ef1b313`, `01de8ff` (refund amounts from the recorded ledger), `08158ad` and `bfbf5a0` (Gmail Retry-After). So staging F code is #216's **HOLD** state (`1a734d1`) plus matter invitations. The Chief of Staff 8/8 and the 176/176 run apply to #211 `bfbf5a0` + #217, not to staging. F on the staging line: **BLOCKED** (requalify `ed93e7d9…` with #211's remaining commits). Live email stays disabled.
- `e154b13e` (Claude): the staging `_matter-access-handler.ts` queues invitations as `matter_invitation`. If queuing fails, the code keeps the grant and returns `emailQueued: false` (matches its header comment); the commit message says the grant is revoked. The code governs.
- #200, #212 and #217 are not in staging history; #283 ports #217's H. #283's own register edit carries unresolved conflict markers (`<<<<<<< HEAD` … `>>>>>>> pr-217`) and an H row without checksums; this register supersedes it, and #283 should drop that edit as #187 did. The E+H 271/271 run used #217's application code, so qualification of the shipped app must name #283's head.

**Offline evidence (2026-12-13, synthetic data, disposable PostgreSQL 16.16)**
- `create_transactional_email_outbox.test.sh` on the staging F files (`ed93e7d9…`): 6/6 PASS (preflight, apply, re-run, rollback refuses a populated outbox, rollback of an empty one, re-apply).
- Synthetic `matter_invitation` insert: accepted on `ed93e7d9…`; rejected by `transactional_email_outbox_kind_check` on `8dda8b08…`.
- `npx vitest run` at staging `641c416` with PostgREST 12.2.3: 6 files, 153/153 (`transactional-email-outbox.pg`, `cloudflare-transactional-email`, `matter-access-grants-port`, `cloudflare-admin-api`, `trust-interac-admin`, `trust-interac-confirm`).
- #283 CI `Test` at `67719b3` (existing run, not re-run): 523 files passed, 3 skipped, including `partial-refunds.pg` 25, `early-renewal-credits-migration.pg` 32 and `transactional-email-outbox.pg` 11. Its 3 Vercel checks fail (obsolete platform).

**Staging-line migrations outside A–G/P/H**

| File (`supabase/…`) | SHA-256 | Repo record | Dependency / risk | Status |
|---|---|---|---|---|
| `migrations/20261206190000_create_navigator_case_items.sql` (down `ea0936a6…`) | `0f145fdbdca2b4c2d082cc6dc3575c75d510fb630202a50d697115921ba3dd3f` | Commit `b243754` (Claude) records it applied to `nxfhvebzzobegubefcda` on 2026-12-06 after a verified backup; the file header still says NOT APPLIED | Contradicts this register's "P is the only repo version absent from live" | **PENDING** read-only live verification (owner) |
| `migrations/20261206190100_create_navigator_case_assessments.sql` (down `e91ee956…`) | `d7def474a8c30f15de7622e6299682b2102be7e5570d3cef0169a28bece4f60c` | Same commit; header says not applied | Needs 190000 | **PENDING** live verification |
| `migrations/20261206190200_create_legal_chatbot_tables.sql` (rollback `01668ce9…`) | `e77624df14aa7ba4d4bd72ed083238ca40f2484754d91ef4f3bbb4ef33f55e5a` | Same commit; header says draft, not applied | — | **PENDING** live verification |
| `migrations/20261206190300_case_workspace_service_role_grants.sql` | `5799eb2db689da31f192727e4bb3a3b9279003b7283fa85ac4450051debc2522` | Header and commit: applied 2026-12-06 | Grants on the tables of 190000–190200; rollback revokes them | **PENDING** live verification |
| `migrations_pending_approval/payments_trust_confirmation.sql` (down `dc64bfc7…`) | `f8e591f8b8620b0a784fdc6439145d7f04081e12c1373c09ec4b4a83f8c53d2c` | Pending owner approval and verified backup | Needs G plus a `service_role` UPDATE grant on the new columns (none in the repo) before `TRUST_INTERAC_ENABLED` (default off) can work | **BLOCKED** on the missing grant and qualification |
| `migrations_pending_approval/20261207041244_prepare_analysis_storage_retention.sql` (down `3f6b6e5c…`) | `0529500e06d1457fd6f1915ec78c96edbf5871db7a6c20fadfefe8aff1708c46` | Pending explicit approval and a verified recovery plan | A Cloudflare scheduled trigger deletes Storage objects; gate the RPC, the trigger and recovery evidence separately | **BLOCKED** on a recovery plan |
| `migrations_pending_approval/create_navigator_matter_access_grants.sql`, `…_event_log.sql`, `…_lifecycle_audit_v3.sql`, `…_lifecycle_recipient_v4.sql`, `remediate_navigator_matter_access_grants_lifecycle.sql` | `e5d6b1bd…`, `ae0d13f0…`, `d10b923d…`, `d63b94e7…`, `f6afcbeb…` | Pending | Event log needs accounts, matters and grants; invitation email needs F `ed93e7d9…` | **PENDING** |
| `migrations_pending_approval/create_navigator_analysis_ledger.sql` (preflight `c68b5d23…`, rollback `a743e4ac…`), `create_navigator_report_cache.sql` (rollback `12e41403…`) | `9d8d4fed…`, `941bd282…` | Pending; flags off (RC note above) | — | **PENDING** |

**Rollback prerequisites (staging line)**
- **H:** the rollback restores exactly E's ACL; the #283 app then answers 501 `PARTIAL_REFUNDS_UNAVAILABLE`. After any refund, forward repair only: E → H → `verify.sql`.
- **E:** the rollback refuses once refund receipts exist, so after the first refund E and H are forward-repair only; no Pages rollback to `82dfe65` after top-ups.
- **F:** forward-repair only; `.down.sql` refuses while the outbox has rows, including `matter_invitation` rows.
- **App rollback past `e154b13e`** (for example to `0cc59589`/`82dfe65`): stop the outbox drain and clear pending `matter_invitation` rows first. How older outbox code handles that kind is untested.
- **2026-12-06 migrations:** revoke (190300), then the down files in reverse order; not rehearsed here against live data.
- **Preview isolation:** `wrangler.pages.jsonc` has no `env.preview` block, so previews inherit `ANALYZER_JOBS_QUEUE` → `cyfsa-staging-analyzer-jobs` and the dashboard variables (live Supabase per the 2026-11-27 check). Before any E, H, F or trust window, previews need a non-live Supabase, a separate queue and outbox sending off, or the 3 old previews retired (**PENDING** owner decision; nothing deleted). Automatic previews `none` was last checked 2026-11-27. `.github/workflows/cloudflare-staging-deploy.yml` (manual) targets project `cyfsa-navigator-staging`, whose bindings are not in the repo.

**Navigator memory follow-up (outside the current release; no live verification or apply)**

| Sequence | Pending file (`supabase/migrations_pending_approval/`) | SHA-256 | Status / dependency |
|---|---|---|---|
| 1 | `create_legal_chatbot_tables.sql` | `e77624df14aa7ba4d4bd72ed083238ca40f2484754d91ef4f3bbb4ef33f55e5a` | **PENDING** target verification. Identical to `20261206190200` above; do not apply both copies or assume deployed from the repo record. Verify the chatbot tables and the applicable `20261206190300` service-role grants before using storage. |
| 1 rollback | `create_legal_chatbot_tables_rollback.sql` | `db1c5e119ecb8c3c96ea220bee4d4db1f23cf39f96ddfb10260c6b94e48eed2e` | **PENDING**. Only after memory has been removed and all three chatbot tables are empty. |
| 2 preflight | `create_navigator_memory.preflight.sql` | `7a96f02514b1a6dd2cfc403cab5d4f338dd2c5be88665bb3bbd9d92debf09230` | **PENDING**. Read-only: all checks must pass. Requires chatbot sessions and messages and the `navigator_matters` → `accounts` ownership foundation. |
| 2 | `create_navigator_memory.sql` | `ffd7c28f5da6308f867e6f1826d75d0e0e0ec3e0065d9b654f98e23a756f72d5` | **PENDING**. Requires step 1, passing preflight, a verified backup, target verification and written owner authorization. |
| 2 verify | `create_navigator_memory.verify.sql` | `7945a9089dfc66d3103a5c1bc6c004276b8dda9addc608b39110ed45fce4abf9` | **PENDING**. Read-only: all checks must pass before considering use. |
| 2 rollback | `rollback_navigator_memory.sql` | `215350136b562710666d336b866f21da7264bb8808bce4a87210dfc4ca4545f3` | **PENDING**. Refuses a nonempty memory table after acquiring an exclusive lock; use forward repair if populated. Never roll back chatbot before memory. |

Keep the memory flags off. The database RPC is `navigator_memory_forget_chain(p_user_id text, p_note_id uuid) returns integer`; Firebase owner IDs remain text, and matter, note, session and message IDs are UUIDs. The Pages single-note delete path still uses its existing bounded read/delete flow; wiring the new RPC into the app is not part of this SQL package.

## Intended revisions vs #187's register

This register replaces #187's copy; these differences are deliberate, from later evidence:
- **G and P in one window** (step 2), both preflights first, G revoked directly if P does not commit: #200 showed `82dfe65` on G without P records an activated-order refund, returns 501 and leaves access. #187 had G and P as separate steps.
- **F is forward-repair only** (step 5): its `.down.sql` deletes delivery history and dedupe state (#193). #187 listed `.down.sql` as F's rollback.
- **Backup** (step 1): hosted backups/PITR on `nxfhvebzzobegubefcda` are **owner-confirmed** (2026-11-27 attestation, not tool-verified). #187 stated Free plan (none) as fact.
- **E order**: writes-paused E, then the combined app (E row of the sequence), replacing #187's "deploy #181's handler first"; #187's #181 qualification gate is kept.
- Steps renumbered (G+P merged), so #187's step 7 is step 6 here.

## Dependencies (verified from the SQL)

- **D needs P**: D's preflight requires `access_codes.redeemed_session_id` and P's RPC (`md5(prosrc)` `b835b252…`).
- **P's rollback refuses while D's index exists**, so D is rolled back before P.
- **E needs D** and the combined #200+#202 app, which carries #181's handler (#202 is stacked on #181). That handler calls `paid_refund_one_off_pack` only once `granted_credits` exists; Claude must qualify #181 at `d51dea0` or later. Deferred; order is the E row of the execution sequence.
- **G, C, F** are independent of each other and of P/D; G must precede any live e-Transfer approval.
- **A, B** are live; production code calls A's functions, so they are kept, not rolled back.
- **H needs E** (#283 and #217 ship E byte-identical to #202). Order E → H → `verify.sql`; never re-apply E alone after H. F's refund notices use H's ledger amounts only in #211 `bfbf5a0` (not on the staging line).
- **Matter invitations need F at `ed93e7d9`** (staging line): on `8dda8b08` every `matter_invitation` insert fails `transactional_email_outbox_kind_check`. They also need the matter-access grant migrations (pending).
- **Trust confirmation needs G plus a column grant**: `_trust-interac.ts` PATCHes `customer_confirmed_at` and `trust_suspended_*` as `service_role`; G grants UPDATE on `status` and `approved_at` only, and no repo migration grants the new columns.
- **`20261206190300` needs `20261206190000`–`20261206190200`**: it grants on the tables they create.

## A/B: missing pre-migration snapshot

See `engineering/incidents/2026-11-27-migrations-a-b-applied-without-snapshot.md`. A and B were applied to `nxfhvebzzobegubefcda`
at 16:32:56 and 16:33:09 UTC with no snapshot and no capture of the prior function bodies. Consequences for this register:
- No restore point exists before A/B; the earliest backup will be the one taken in step 1.
- A's and B's `.down.sql` drop objects that production code (`82dfe65`) calls, and cannot restore unknown prior definitions: never run them on live.
- Forward repair is the only recovery path for A/B. The RC copy of A must be corrected to the audited predicate before it is ever re-applied.

## Qualification: real PostgreSQL + PostgREST harness ([#188](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/188))

Real handlers through the real PostgREST 12.2.3 binary on disposable PostgreSQL 16, with a live-schema baseline (`md5(prosrc) = ca9f13a8…`).
Only Firebase verification is stubbed. 27/27 pass locally; detail in `engineering/reviews/payment-schema-qualification-20261127.md`.
Claude has not yet re-qualified.

| Entry | Result |
|---|---|
| Baseline (today, before P) | Claim 503 `ACTIVATION_UNAVAILABLE`, nothing written. My Orders 503 and refund of an activated order 501 on #171 head `1773183`; #188 fixes both (orders listed without `accessActive`; refund revokes). Monthly renewal makes 2 overlapping entitlements |
| G | Without G: approve 502, nothing issued. With G: approve, reissue and refund work before P |
| P | 1 activation from 5 concurrent claims; approve versus claim, approve then claim, 3 interruption points (after code insert, after RPC, before refund history) all end with 1 entitlement; monthly renewal extends one entitlement by 30 days. Two live codes of one payment still both activate (S-34) |
| P + D | Same as P, and D refuses the second code (`ORDER_ALREADY_ACTIVATED`): 1 entitlement |
| Refund versus reissue (P and P + D) | On #171 head the reissued code activated a refunded order; #188 cancels it (409 `PAYMENT_REFUNDED`) |
| E | Disposable PG with P + D + E (`tests/devin/early-renewal-credits-migration.pg.test.ts`, 22/22 at `a7584d2`; 24/24 re-run at `516b6aa`): refund with analyses used, reserved, retried, concurrent (separate connections), successive refunds of both packs (access ends, overage counted once) and with other entitlements; a reservation racing a refund waits and gets `limit` (it got `reserved` before the wrapper fix). Not yet qualified by Claude |

## P: repo/live drift (new launch blocker for payments)

- **Code already expecting P:**
  - `functions/api/admin/[[path]].ts` (on `engineering/integration` and in production `82dfe65`) queries
    `access_codes?select=id&redeemed_session_id=eq.…`. On live, PostgREST rejects an unknown column with HTTP 400.
  - PR #171 also selects `redeemed_session_id` in `_customer-payments.ts`, which `claim-purchase.ts` and `my-payments.ts` use.
  - Those payment paths fail on live until P is applied.
- **Customer data today:** `access_codes` has 0 rows and `navigator_paid_sessions` has 5. Applying P adds a nullable column and
  replaces the RPC; no row changes.
- **What P does:** `add column if not exists redeemed_session_id uuid references navigator_paid_sessions(id)` and
  `create or replace redeem_access_code_atomic(text,text,text)`, which adds 30 days on a monthly renewal instead of replacing the entitlement.
- **Rollback readiness (done 2026-11-27, read-only capture):**
  - The live RPC is the comment-stripped `20261030182320` version (`md5(prosrc)` = `ca9f13a8…`). The repo file of that name has md5 `da9c7103…` because it keeps its comments, so it is **not** a valid rollback source.
  - `preserve_monthly_renewal_P.rollback.sql` embeds the exact `pg_get_functiondef` taken from live. The disposable test applies P and then this rollback, and gets `ca9f13a8…` back.
  - Dependants of `access_codes`: one view (`navigator_payment_summary`), which does not use the new column; no triggers; RLS on; table grants to `service_role` only.
  - The rollback refuses if D's index exists, if the RPC is not P's version, or if dropping the column would lose renewal links. A session setting is needed to accept that loss deliberately.
  - Tests: 7/7 on disposable PostgreSQL. Each of the three guards fails at least one test when removed.

## Execution sequence and owner approval checklist

Single owner approval covers the whole sequence; each step still stops on a failed check. Target: `nxfhvebzzobegubefcda` only.

| Step | Action | Gate (must be true to continue) | Rollback |
|---|---|---|---|
| 0 | Owner ratifies A/B as applied (owner 14:26: preserve; no rollback) | Claude's A/B integrity and authorization note; re-apply only `0888970` A, then B (#192) | forward repair only |
| 1 | Logical backup per `engineering/runbooks/` ([#196](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/196)): `supabase db dump` (schema, then `--data-only`) stored off-site. Procedure **PASS** on a disposable PostgreSQL 17 drill (`engineering/runbooks/DATABASE_BACKUP_RESTORE_EVIDENCE.md`). Supabase-managed backups/PITR on `nxfhvebzzobegubefcda`: **owner-confirmed** 2026-11-27 (owner attestation, not tool-verified; record the restore point before step 2) | Dump files exist, are non-empty and were taken after the last write | Last resort only: restore from the dump, then reconcile rows written after it **by stable key, not by timestamp** (the drill showed a late-committing payment is missed by timestamp), with downtime while restoring |
| 2 | One window, no gap: run G and P preflights (both read-only) first; only if both are `ok`, apply G (`payments_service_role_review_update.sql`), then P (`supabase/migrations/20261110004740_preserve_monthly_renewal.sql`), per [#200](https://github.com/bettertimesahead475-commits/ontario-parent-cyfsa-navigator1/pull/200). G must not be live without P (or the release-branch app): app `82dfe65` on a pre-P schema refunds activated orders with a 501 and leaves access | G preflight `ok`; `has_column_privilege('service_role','public.payments','status','UPDATE')` true; P preflight blocking rows `ok`; `preserve_monthly_renewal_P.postcheck.sql` all `ok` | If P fails or does not commit after G: G `.rollback.sql` straight away (P's rollback refuses when P never applied). After P committed: P rollback (#200), then G `.rollback.sql`; forward repair once customers have new P transactions. If P is re-applied, run `preserve_monthly_renewal_P.reapply_backfill.sql` straight after it |
| 3 | D preflight, then apply D | D preflight blocking rows `ok`; D brief postchecks | D `.rollback.sql`, then P's if needed |
| 4 | Apply C, with `PERSISTENT_RATE_LIMITS` unset | #174 brief checks | `rollback_navigator_rate_limit_hits.sql` |
| 5 | Apply F | F preflight `ok`; no sends (owner 14:26) | Forward-only repair per #193 runbook; `.down.sql` deletes pending rows and dedupe history, never on live (#211's `.down.sql` refuses while the outbox has rows) |
| 6 | Deploy the frozen RC commit to Cloudflare production (topology verified read-only on 2026-11-28; details below the table) | RELEASE_CHECKLIST smoke tests; one synthetic Quick and one synthetic Forensic job through the queue | Pages: roll back to `0cc59589` (commit `82dfe65`). Executor: roll back to version `d030585d` (deployment `8887f1f5`). Relay: unchanged |
| — | E is **not in this release** (it is a feature; owner 15:01: no additional features). When scheduled, after steps 2–3: pause top-up redemption, refund and manual-restore writes; take a verified recovery point; E preflight, apply E (`57f6fea9…`, #202 `8034750`); deploy the combined #200+#202 app; confirm all affected traffic is on it; then re-enable writes. This cutover is not rehearsed on Cloudflare. Supersedes #187's "deploy #181's handler first, then apply E": #181's handler ships inside the combined app, and the combined app on a pre-E schema is not qualified (only its restore failing closed is), while writes-paused E-then-app is | E preflight `ok`; Claude qualification of #181's handler at `d51dea0` or later (it calls `paid_refund_one_off_pack` only once `granted_credits` exists); no request served by `82dfe65` while writes are open; Claude qualification; owner approval | Forward repair only (#202 rollback refuses once refund receipts exist); never roll the app back to `82dfe65` after top-ups exist |

Step 6 topology and order:
- **Order.** Executor Worker `cyfsa-analyzer-queue-consumer` first, from `wrangler.staging-job-service.jsonc` (it sets `ANALYZER_FORENSIC_OUTPUT=compact`). Then a manual Pages production deployment of the same commit to `cyfsa-navigator-git-staging`.
- **Queue path.** Jobs are consumed by the relay `cyfsa-staging-analyzer-queue-consumer`, not by the executor. The relay is version `fe359bd3`, with batch 1, `max_retries` 5, `max_concurrency` 2, and DLQ `cyfsa-staging-analyzer-dead-letter`. It reaches the executor through the `ANALYZER_EXECUTOR` service binding. The relay is not redeployed.
- **Leave unset** in production until Stage 2 qualifies them: `ANALYZER_FORENSIC_REDFLAG_PARTS`, `ANALYZER_FORENSIC_CHRONOLOGY_PARTS`, `ANALYZER_FORENSIC_LIGHT_SECTIONS` and `FORENSIC_SECTION_CONCURRENCY`.
- **CPU limit.** The executor's `cpu_ms` (30000 in the repo config) could not be confirmed through the API. Check it in the dashboard before raising concurrency above 3.

Steps 2–6 are compatible with the code live today (`82dfe65`):
- P keeps the RPC's signature and its `activated`/`reused` statuses.
- D's new `ORDER_ALREADY_ACTIVATED` can only occur for a second code of one payment. Live has 0 access codes.
- G only adds a column grant.
- C and F only add objects.
- Exception: E is **not** compatible with `82dfe65`: at #202 `8034750` its stacked refunds fail loudly (502, sent to review) rather than refunding wrongly, but they still fail, so E needs the paused-writes cutover above.

So step 6 can roll back the app alone, without rolling back the database.

**Rollback order:** reverse order only: the Cloudflare deployment, then C, D, P, G; F is repaired forward, not dropped. Never run `free_scan_reservation_functions.down.sql` on this database.

Every step needs Claude's qualification of that entry. Before each step, record `select max(version) from supabase_migrations.schema_migrations`.
Apply through Supabase `apply_migration` so a history row is written. The recorded version will be the apply time, not the
repo filename, so note both in this register.

## Out of scope for this release

The other files in `supabase/migrations_pending_approval/` (matters, legal corpus, professional profiles, staged foundations, etc.)
belong to unreleased features and are not part of this register, except those listed under Staging line reconciliation: the staging app calls them, or the repo records them as applied.
