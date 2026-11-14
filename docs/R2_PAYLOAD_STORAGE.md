# R2 match payload storage

Implementation branch: `codex/r2-history-testing`, based on online main
`f11dd6b5e5c564819022c07a206b743ca69dc3ca`.

Status: locally implemented; disabled by default; no hosted schema, credentials,
data, scheduler, or deployment has been changed. Do not enable or compact a
production cohort until the database contract and real R2 smoke tests pass.

## Who runs what

| Component | Responsibility |
| --- | --- |
| Browser | Existing pages and API calls; no R2 credential or direct private-bucket access |
| Vercel Node backend | Authenticated reads/manual sync; reconstructs full rows from SQL metadata plus R2 payloads; existing summaries and scores |
| Railway nightly worker | Existing schedule and ingestion; same storage module as Vercel |
| Railway model service | Existing deck inference; unchanged |
| Supabase | Authentication/ownership, compact match records, exact recent IDs, latest predictions, aggregate counters, R2 revision/pointer |
| R2 Standard | Private compressed snapshots containing newest 50 detailed matches |

R2 is object storage. Application logic stays in this Git repository and runs
on Vercel/Railway. It does not run inside R2.

## Deliberate first-release scope

Keep all existing SQL match rows and their unique constraints. After the mirror
window, clear only their large deck JSON values. The adapter restores those
values from a single immutable, compressed, scoped R2 snapshot. SQL remains
authoritative for outcomes, ordering, row IDs, and latest prediction fields.
Scoring writes therefore do not need to rewrite R2.

This is a smaller initial migration than moving entire tables. It does not
remove their indexes or metadata. Today's deck payload footprint was about
128 MB before physical-page effects; actual reclaimed database space must be
measured after compaction/maintenance. Do not promise the earlier 262 MB
whole-table saving for this implementation.

Deck-total maps remain in SQL in this first release. Moving them and any further
metadata is a subsequent milestone. This branch alone does not establish 20x
Supabase capacity. Permanent archives and unlimited old-match replay are also
outside this release.

## Safety and duplicate detection

- A source fingerprint skips unchanged scheduled logs as before.
- On change, exact match IDs are compared with retained SQL rows plus the last
  source-log ID set. A changed fingerprint never makes every row new.
- Only unseen IDs enter the new-match commit. Incoming repeats are deduplicated.
- PUT one merged snapshot, GET it to verify SHA-256/schema/scope, then publish
  the reference and SQL insert/counter changes in one transaction.
- The existing AFTER INSERT trigger remains the sole history/deck counter
  updater. The RPC does not increment those counters again.
- SQL revision checks reject competing commits. Retry starts from current
  durable rows and the winning snapshot, not the stale proposal.
- On a lost commit response, subsequent retry sees committed IDs and cannot
  recount them. An unreferenced upload remains in the object journal for cleanup.
- New row UUIDs are assigned before upload, preserving the SQL time/UUID
  retention tie-break in the snapshot.
- Prediction RPCs update existing SQL prediction fields only. They neither
  insert matches nor rewrite R2.
- A database guard rejects stale application writers that try to insert full
  history directly for an R2-backed subject.
- Unknown old records outside the retained coverage boundary fail visibly
  rather than blindly incrementing totals. Arbitrary historical replay needs
  a separate permanent seen-ID ledger.

The small `battles` table and existing rivalry/Elo path are unchanged. Their
existing processing is separate from the detailed history path.

## Files

- `lib/r2-objects.ts`: bounded gzip/JSON, SHA-256, narrow signed S3 object
  transport, private endpoint validation, request/byte metrics. Uses Node
  built-ins; no new package or worker runtime dependency.
- `lib/r2-history.ts`: payload validation/hydration, verified mirroring,
  merge/retention, exact-ID comparison and commit retries.
- `lib/history-storage.ts`: disabled-by-default routing and unchanged API row shape.
- `lib/history-insights.ts`: SQL prediction persistence through the adapter.
- `app/api/rivalry-shares/route.ts`: sharing uses the same payload-aware reader.
- `supabase/proposals/r2_history.sql`: reviewed additive schema/RPC proposal.
  It is intentionally not applied and not in the automatic migration list.
- `scripts/r2-history.cjs`: explicit operator actions, dry-run by default.
- `supabase/tests/r2_history_contract.sql` and workflow: disposable PostgreSQL
  contract tests; never point the fixture/bootstrap at production.

## Configuration

Create private test and production R2 Standard buckets. Public r2.dev access
and public custom domains must stay disabled. No domain/DNS migration,
Cloudflare Worker subscription, or Athena is needed.

Set only in server environments:

```dotenv
R2_HISTORY_ENABLED=0
R2_ENDPOINT=https://ACCOUNT_ID.r2.cloudflarestorage.com
R2_BUCKET=rival-royale-history-test
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
```

Use separate test/production bucket-scoped Object Read & Write credentials.
Do not put secrets in Git, browser variables, commands saved to shell history,
logs, or chat. The endpoint must match the bucket's jurisdiction.

All web and worker versions must understand routing before any subject is
activated. Turn on `R2_HISTORY_ENABLED=1` only after schema/credentials are
available. That flag alone enrolls nobody: subjects remain SQL-backed until
explicit activation.

Do not turn the flag off as rollback after compacting subjects: their SQL
payloads are empty. Restore those subjects first. A stale deployment cannot
safely read compacted payloads.

## Test and rollout runbook

1. Run the full Jest suite and typecheck. Compile both deployment targets.
2. Run the disposable Postgres contract workflow. It bootstraps the baseline
   migrations, applies the proposal, and tests activation, mirror retention,
   exact-once counter changes, stale revisions, predictions, compaction,
   restoration, ownership, grants, and deletion cleanup records.
3. Generate a versioned migration using the Supabase CLI once that test passes;
   carry this exact reviewed SQL into the generated file. Review actual hosted
   schema/advisors first and verify privileges/RLS after application.
4. Configure only the test bucket. Compile the worker graph and run the real
   upload/download/checksum/delete probe:

   ```sh
   node workers/nightly-sync/build.cjs
   node scripts/r2-history.cjs smoke --execute
   ```

5. Use disposable accounts and the test database, then SQL-backed production
   test accounts. `mirror` exports a verified snapshot but leaves SQL
   authoritative. Repeat it after new captures for fresh comparisons.
6. Verify exact rows, deck payloads, API responses, scores, share creation,
   friend/account deletion, manual refresh, and a scheduled run.
7. `activate` re-exports current SQL state and checks its database fingerprint
   under the same subject lock as ingestion before switching routing.
8. Keep full SQL mirrors current for at least 72 hours and three scheduled
   cycles. New R2 commits continue to write the ordinary SQL payloads during
   this window.
9. `compact` verifies the current R2 object, and its RPC checks the revision
   and 72-hour minimum. It clears only SQL deck payloads, retaining IDs,
   outcomes, predictions, and aggregates.
10. Recheck database bytes, page latency, job duration, memory and R2 metrics
    before widening the cohort. Plan physical space reclamation separately;
    do not blindly run VACUUM FULL against busy production.

Commands below default to no mutation without `--execute`:

```sh
node scripts/r2-history.cjs mirror USER_ID PLAYER_TAG FRIEND_ID
node scripts/r2-history.cjs activate USER_ID PLAYER_TAG FRIEND_ID
node scripts/r2-history.cjs inspect USER_ID PLAYER_TAG FRIEND_ID
node scripts/r2-history.cjs compact USER_ID PLAYER_TAG FRIEND_ID
node scripts/r2-history.cjs restore USER_ID PLAYER_TAG FRIEND_ID
node scripts/r2-history.cjs gc
```

Omit FRIEND_ID for the account owner's own history. Operator scope uses the
server-verified user ID; a game tag does not authorize another account.

Before compaction, `restore` can use the full current SQL mirror even during
an R2 outage. After compaction it downloads the committed snapshot and restores
decks with UPDATE, so history insert/counter triggers never replay. Concurrent
sync changes cause a revision refusal; retry from the current revision.

GC must be run regularly by an operator or an explicitly configured maintenance
job. It claims up to 200 unreferenced objects older than 72 hours, deletes them,
then acknowledges the SQL journal row. Current and prior manifest references
are protected. Delete/account cascades remove access immediately; physical R2
cleanup happens after the safety delay. No blanket age expiry is safe for
inactive users' current snapshots.

## Cost and capacity

Normal changed capture: one old-object GET + one PUT + one verification GET.
Prediction-only updates: no R2 write. Unchanged source captures: no R2 request.
Normal page requests: one R2 GET plus SQL metadata queries.
CAS retries, initial copies, GC, and any other account's R2 usage are additional.
Each abandoned upload is journaled before network I/O for eventual collection.

At 3,010 subjects all changing daily, normal 30-day capture traffic is 90,300
PUTs and 180,600 GETs. It fits the current R2 free operations allowances.
At 20x subjects all changing daily, normal PUTs reach 1,806,000 and the rounded
Class A overage is about $4.50, not a guaranteed $1-$2. Only 25% changing daily
would keep that example within the free operations allowance.

R2 bytes include current/previous snapshots plus approximately three days of
superseded snapshots awaiting GC. At all subjects changing daily this can mean
several snapshots per subject, not just one. Initial backfill and delayed
maintenance temporarily add bytes. Measure compression with real authorized
samples; do not assume that 10 GB automatically means 20x complete capacity.

Railway's sync logs include aggregate `r2` request/byte counters. They count
attempts and transfer bytes, not an invoice. SQL remains a shared-CPU resource,
and this initial adapter performs extra metadata requests for changed subjects.
Measure runtime/SQL load before large rollouts. Railway/Vercel compute and
bandwidth are separate from R2's free internet egress.

## Verification recorded locally

- Full JavaScript suite: 213 tests across 37 suites (including 14 new R2 tests).
- TypeScript check and standalone Railway sync compilation pass.
- Next production build passes with `--webpack` and placeholder build-only
  configuration. Default Turbopack cannot bind its internal port in this
  sandbox; no application setting was changed to work around that.
- The build exposed an existing invalid route export:
  `MAX_TRACKED_FRIENDS` in add-friend is now module-private; behavior unchanged.
- PostgreSQL contract execution and real R2/end-to-end tests are pending.
  Docker has no running daemon here, and new R2 credentials are not configured.
- No UI, model, existing scheduler, or production environment changes.

This is preparation for a tested rollout, not a report of a completed migration.
