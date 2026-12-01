# R2 rollout status

The rollout is paused before production cutover because the connected Mac execution environment went offline during verification. Fetch origin before continuing: this status commit was made through the GitHub connector after local execution disconnected.

## Confirmed state

- Pull request: https://github.com/WWalker1/CRL-head-to-head/pull/28 . Main was not merged or deployed by this rollout.
- Reviewed application commit: 215aeeee100b496334c71433ad684d56675329df. CI run 46565441651 completed successfully, including native PostgreSQL 17, 221 application tests, TypeScript, integration tests, and production build.
- Production Supabase project: tzttcfxdgcfaksfyqmit. Additive migration r2_history_payloads was applied successfully from supabase/migrations/20261201025734_r2_history_payloads.sql. New R2 tables have RLS; anonymous/authenticated roles cannot execute any r2_history RPC.
- Latest database verification: 2,061 shadow manifests, zero active R2 manifests, zero compacted manifests, and zero missing player/friend deck payloads. This includes a synthetic canary subject. Every real user still uses SQL.
- Baseline before synthetic tests: 3,357 history subjects, 72,404 owner rows, 59,108 friend rows, 593,877 cumulative matches. Maximum retained history was 50. Counts can naturally change with normal sync.
- Both private buckets and both runtime key pairs passed real SDK upload/checksum/readback/delete probes. Required execution proxy support was fixed; do not change system DNS or disable TLS verification.
- Branch-scoped Vercel Preview variables use the production bucket to test disposable subjects in the shared Supabase project. Preview R2_HISTORY_ENABLED=1, SHADOW_WRITE=0, AUTO_ENROLL=0. No Production R2 variables were written by this rollout.
- Verified Preview deployment: dpl_3QJz3e2DNgkDDei6tLpxb6FBuwLT, https://crl-head-to-head-mzkehjtlg-wwrens-projects-9530f2aa.vercel.app . State READY, exact reviewed commit above.
- Railway nightly worker remains pinned to e342095bd207c82c53ea8a1975d5af2076dbc6b0, cron 0 2 * * *, and has no R2 variables. Do not activate real subjects until both web and worker use the reviewed new writer.

## Resume on the original Mac

Repository: /Users/wwren/Documents/Codex/2026-11-14/new-chat/work/rival-royale . Credentials remain in ignored .local/r2-test.env and .local/r2-prod.env. Never print or commit them.

Ignored operator files are .local/with-r2-env.cjs, .local/rollout.cjs, and .local/canary.cjs. The launcher supplies local server credentials and uses the configured HTTP proxy for Supabase requests. The rollout script processes a bounded page with 16 concurrent subjects and saves the cursor only after the full page verifies. An interrupted page can safely be replayed.

Resume replication:

    node .local/with-r2-env.cjs prod .local/rollout.cjs replicate

Checkpoint: .local/rollout-rival-royale-history-prod-replicate.json . Last completed page was approximately 1,960 subjects; database objects beyond the checkpoint are safe to verify/reuse. Both replication processes had exited before the workspace disconnected. Do not launch duplicate operators.

Then run a separate full verify pass. No real subject has been activated. The signed-in preview canary reached SQL rollback testing, but network proxy rejection interrupted the test and cleanup, so treat deployed end-to-end acceptance as incomplete and rerun it.

## Canary cleanup still required

Two synthetic users remain; their exact IDs are recorded in ignored .local/canary-users.json. They use random r2-migration-...@example.com emails and player tag #R2CANARY. Delete only those known fixtures through the Auth admin API once local access returns, then delete their R2 objects and journal entries. A connector SQL deletion confirmation expired; it did not delete either account. The one remaining active canary manifest was explicitly restored to shadow using the intact SQL mirror; latest verification confirmed zero active R2 manifests.

Do not include account IDs, tokens, player data, or secret-bearing logs in public status output. No current R2 objects for real users should be deleted during fixture cleanup.

## Remaining release gates

1. Finish resumable replication and independent full parity verification.
2. Complete signed-in deployed API parity, write/deduplication, prediction, sharing, ownership, deletion, and SQL rollback checks; clean fixtures.
3. Configure production server credentials and routing flags, release reviewed code to Vercel and the existing Railway worker, and verify successful deployments plus a controlled single sync. Preserve the cron schedule and avoid duplicate collectors.
4. Activate real subjects only after all readers/writers are ready; refresh/verify during activation and verify full coverage afterward. AUTO_ENROLL can then keep new subjects on the same verified path.
5. Keep full SQL mirrors at least 72 hours and three successful scheduled cycles. Compaction is a later operation; no database space has been reclaimed yet. Never disable R2 routing after compaction without restoring the SQL payloads first.
