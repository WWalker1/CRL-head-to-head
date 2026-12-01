# Rival Royale R2 production rollout

## Live state

Production read cutover is complete. All 3,361 current history subjects are R2-backed. Latest audit: zero shadow subjects, zero missing replicas, zero compacted subjects, and zero missing SQL deck payloads. SQL remains a complete rollback mirror until the cleanup gates pass.

- Reviewed code release: `8856ea79a0979a2e55c9eec2ea0e439de67a5548`.
- Initial migration: [PR #28](https://github.com/WWalker1/CRL-head-to-head/pull/28).
- Production card-name representation fix: [PR #29](https://github.com/WWalker1/CRL-head-to-head/pull/29).
- Production Vercel deployment: `dpl_3efTUKzW2qfHDUFkMpHY4hjZJoUP`, READY on rival-royale.com.
- Production Railway worker deployment: `690bb980-f192-4d2e-b65e-c0846a2adc1d`, SUCCESS, pinned to the reviewed release. Preserve the existing 02:00 UTC cron and normal start command.
- Both hosts: R2_HISTORY_ENABLED=1, R2_HISTORY_SHADOW_WRITE=1, R2_HISTORY_AUTO_ENROLL=1. Worker SYNC_JOB_MODE=run. Newly captured subjects use verified enrollment, retaining SQL mirrors.
- Supabase project: `tzttcfxdgcfaksfyqmit`.
- Private production bucket: `rival-royale-history-prod` in account `055eb60bed6fc1d145e0fddec35ebaef`. The separate test and Palate buckets were not repurposed.
- Database size at latest audit: 438,832,275 bytes. No payload space has been reclaimed yet.

## Verification

- 224 tests in 39 suites, TypeScript, production build, embedded PostgreSQL contracts/integration, and native PostgreSQL 17 CI passed. Fix CI run: 46577394913.
- Full retained-ID, checksum, ownership and SQL payload parity verification passed for all 3,361 subjects with the canonicalized reader.
- Signed-in deployed SQL/R2 API responses matched. Checks covered cross-user isolation, private RPC grants, sharing, new capture, 20 duplicate retries without counter replay, the 72-hour gate, SQL rollback, and friend deletion.
- All synthetic test/benchmark accounts and their R2 objects were cleaned up; latest fixture count was zero.
- Latest production smoke: home 200, model catalog 200, unauthenticated history 401.
- On the final worker release, a controlled sync completed at 2026-12-01T04:54:30Z: 1,981/1,981 accounts succeeded, zero failed/deferred accounts, 227,192 ms total job time. Two transient game-API failures were retried successfully. R2: 146 GETs, 73 PUTs, zero failed requests.
- The initial R2 sync also passed 1,981/1,981 accounts in 239,938 ms. The previous SQL nightly job took 333,158 ms for 1,979 accounts, but processed 748 new rivalry battles versus 85 in that initial R2 run. Different workloads mean this is not proof of a cron speedup.
- Current cron pacing is concurrency 8 and a 100 ms launch interval, unchanged by this migration. The older 51-second benchmark used a different configuration/workload and should not be used to attribute current runtime to R2.

### Representation regression

The live SQL trigger removed known card names, while newly captured R2 objects initially retained redundant names. No match IDs, outcomes, decks, levels, or counters were lost. The strict parity gate caught the representation difference before any purge.

The reviewed reader normalizes earlier objects, new uploads match SQL, and unknown-card names remain available as display fallbacks. The previously existing production trigger is now included in versioned migrations and exercised by PostgreSQL integration coverage.

Applied migration names: r2_history_payloads and history_deck_canonicalization. The latter only adopts the existing trigger; it rewrites no player rows. If later switching to CLI-based database deployment, reconcile Management-API migration history with local filenames before pushing; never blindly replay the legacy baseline.

## Measured website latency

40 alternating pairs of warmed authenticated history requests used the same isolated 50-match account. Responses were identical in every pair, with zero HTTP failures. The previous production deployment was compared with initial R2 release 10a235f. Subsequent release 8856ea7 only fixes card-name representation; the network request path is unchanged, but this measurement was not repeated after that small patch.

| Metric | Previous SQL | R2 | Difference |
| --- | ---: | ---: | ---: |
| History median | 399 ms | 492 ms | +93 ms |
| History 95th percentile | 515 ms | 700 ms | +185 ms |
| Homepage median, 52 requests each | 108 ms | 107 ms | -1 ms |

Median paired history overhead was 90 ms; mean paired overhead was 140 ms. The history path adds R2 retrieval and revision checks. Public home does not read R2 histories.

These are full test-client request timings through the managed network proxy, including download/JSON handling, not isolated server execution times or a guarantee for every visitor. Homepage tails contained multi-second stalls in both versions, so its unchanged median is more useful than attributing those outliers to storage. The benchmark used warm requests and does not establish cold-start behavior.

Private raw samples and the reproducible benchmark are in ignored .local/r2-latency-benchmark.json and .local/latency-benchmark.cjs on the original Mac. They contain no retained production dataset.

## Authorized cleanup

WWren explicitly authorized purging redundant production Supabase payloads after cutover and verification. An enabled one-time cleanup task is scheduled for Friday December 4, 2026 at approximately 1:24 a.m. America/New_York (2026-12-04T06:23:56Z).

Before compaction, require at least 72 hours after activation AND three distinct successful scheduled 02:00 UTC sync cycles after the relevant activation times. Manual runs and check/preflight mode do not satisfy that scheduled-cycle requirement.

For each eligible subject, freshly verify checksum, exact IDs, ownership and SQL deck parity, then invoke the reviewed r2_history_compact RPC with the verified revision. Keep routing enabled. Clear only duplicated player_deck/friend_deck/opponent_deck payloads; retain SQL match rows, outcomes, predictions, counters, ratings, auth and deck totals. Verify hydrated reads and counter preservation after compaction. Stop on any discrepancy.

Use reviewed GC claims only for unreferenced old objects. Current and previous snapshots are protected. Ordinary safe VACUUM/ANALYZE may help reuse or reclaim space; do not run VACUUM FULL or take the site offline. Distinguish logical payload removal from physical file-size reduction.

### Operator access and recovery

Original Mac checkout: /Users/wwren/Documents/Codex/2026-11-14/new-chat/work/rival-royale. Fetch origin before continuing, because the status receipt was updated through GitHub after local execution disconnected. Server keys remain in ignored .local/r2-prod.env; never print, upload or commit them.

.local/with-r2-env.cjs supplies server credentials and configured proxy support. The reviewed scripts/r2-history.cjs provides verify, compact, restore and gc operations. .local/rollout.cjs has resumable replication/activation/verification checkpoints. Activation re-reads routing on retries, since another verified enrollment may already have completed.

The existing Railway image also ships the reviewed Supabase/S3 SDKs and dist/lib/r2-history.js functions, with its server credentials already configured. If the Mac is unavailable, maintenance can use a bounded one-shot pre-deploy command on that same image: first a verify-only dry run, then the same verified library calls plus revision-checked r2_history_compact. This requires the cleanup gates above. Preserve cron/start command, use explicit service/environment IDs, observe terminal results, and restore the normal R2 pre-deploy probe afterward. Do not start another collector or alter model/other-project services.

Railway project 2bf3af82-e5f7-4266-8606-5cc411ae6d54; production environment 30987d1c-2d64-4a27-a32a-a5db0c4b1a4b; nightly worker 8f305b20-25cd-4787-8881-b46d63950b39. Current pre-deploy probe performs a synthetic R2 upload/read/checksum/delete and prints no secrets.

If access or safety gates fail, keep payloads intact and resume later. After compaction, restore the SQL payloads before disabling routing or deploying pre-R2 readers.
