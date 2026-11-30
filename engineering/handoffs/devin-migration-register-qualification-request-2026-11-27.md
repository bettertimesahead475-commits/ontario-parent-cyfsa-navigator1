# Devin: request for independent Claude qualification (migration register, 2026-11-27)

Requested by: Devin register session (Devin Boards "Consolidate migration register"). Owner instruction 2026-11-27 16:32 EST:
obtain independent Claude qualification before final integration.

## What to qualify

- Register: `engineering/MIGRATION_RELEASE_REGISTER.md` on PR #195 (documentation only).
- Artifacts, one verdict each, at the commits named in the register:
  - A/B: #199 (audited matcher restored); live A came from `0888970`.
  - G, P, D: #200 (with #187's P package).
  - C: #198. Free counters: #192. Backup/restore: #196.
  - F: #193 + #211 at `bfbf5a0` (Chief of Staff independent report: #216 at `d5c8967`). F's refund notices read amounts from H's
    ledger, so F's verdict depends on H's.
  - E: #200 + #202 at `8034750` (apply `57f6fea9…`, preflight `a6e7a78a…`, rollback `74aa1be7…`; deferred; not for production
    activation in this release).
  - H (partial refunds): #217 at `6fcf48d`, on top of E from #202 (E files byte-identical). Apply `ae9c5bcc…`, preflight
    `4e5ab672…`, rollback `b0533a9f…`, verify `3d8265e4…` (7 rows). Evidence: `e217-evidence-r5.tgz` (sha256 `ff0462c3…`,
    271/271 on disposable PG 16.16 + PostgREST 12.2.3), held by the #217 session.

## Questions to answer

1. Does every SHA-256 in the register match the file at the PR head it names?
2. Is the execution order (register "Execution sequence") correct, including: G and P in one window with both preflights first;
   D only after P's postcheck; E's paused-writes cutover; F forward repair only; and repair after H as E then H then
   `payment_partial_refunds.verify.sql` (never E alone after H)?
3. Is each rollback safe after new customer transactions, or correctly marked forward repair only?
4. Is every PASS backed by reproducible disposable-PostgreSQL evidence, and is every FAIL/BLOCKED reason accurate?
5. H residual risk: a database owner can disable H's guard trigger; verify/preflight reject that state. Is that control
   sufficient, and are H's `service_role` grants on `navigator_paid_session_refunds` (SELECT only after H; rollback restores
   E's SELECT+INSERT) correct?
6. Anything that should change a status before the owner approves steps 2–6.

## Constraints

No live migration, restore, production deployment or paid inference. Disposable PostgreSQL only.

## Acceptance

Please report per entry: verdict (qualified / not qualified), findings with file:line, and commands run. The register session
records the verdicts in the "Claude qualification" column.
