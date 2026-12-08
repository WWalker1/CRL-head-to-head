# R2 match payload storage

Updated November 15, 2026.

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

- `lib/r2-objects.ts`: bounded gzip/JSON, SHA-256, the pinned official AWS S3 SDK
  transport, private endpoint validation, request/byte metrics. The web and
  standalone worker lockfiles both include the SDK.
- `lib/r2-history.ts`: payload validation/hydration, verified mirroring,
  merge/retention, exact-ID comparison and commit retries.
- `lib/history-storage.ts`: disabled-by-default routing and unchanged API row shape.
- `lib/history-insights.ts`: SQL prediction persistence through the adapter.
- `app/api/rivalry-shares/route.ts`: sharing uses the same payload-aware reader.
- `supabase/proposals/r2_history.sql`: reviewed additive schema/RPC proposal, tested against embedded PostgreSQL.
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
R2_HISTORY_SHADOW_WRITE=0
R2_HISTORY_AUTO_ENROLL=0
R2_ENDPOINT=https://ACCOUNT_ID.r2.cloudflarestorage.com
R2_BUCKET=rival-royale-history-test
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
```

Use separate test/production bucket-scoped Object Read & Write credentials.
Do not put secrets in Git, browser variables, commands saved to shell history,
logs, or chat. The endpoint must match the bucket's jurisdiction.

The R2 SDK honors standard HTTP(S) proxy variables and `NO_PROXY`. Managed
execution environments can require that proxy even when direct DNS resolution
fails. Do not change the Mac's system DNS or disable TLS verification to work
around it. The smoke command preserves the original upload/read error if
cleanup also fails, and reports allowlisted network error codes without secrets.

All web and worker versions must understand routing before any subject is
activated. Turn on `R2_HISTORY_ENABLED=1` only after schema/credentials are
available. That flag alone enrolls nobody: subjects remain SQL-backed until
explicit activation.

Do not turn the flag off as rollback after compacting subjects: their SQL
payloads are empty. Restore those subjects first. A stale deployment cannot
safely read compacted payloads.

## Test and rollout runbook

1. Run the full Jest suite and typecheck. Compile both deployment targets.
2. Run `npm run test:r2:database` and `npm run test:r2:integration` locally,
   then the disposable Postgres contract workflow. It bootstraps the baseline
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

Bulk replication is available before any activation:

```sh
# Omit --execute for a no-change dry run.
node scripts/r2-history.cjs replicate-all --limit 200 --execute
node scripts/r2-history.cjs verify-all --limit 200
```

Each command saves a private checkpoint under ignored `.local/`, advances only
following a verified subject, and resumes the next batch from that cursor.
A failed subject stops the run without skipping it. Use `--restart` for a fresh
full pass after completion. A checkpoint is bound to its database, bucket and
operation. Completed passes prove per-subject comparisons at their observation
times, not a global instantaneous snapshot of a changing database.

Set `R2_HISTORY_SHADOW_WRITE=1` alongside `R2_HISTORY_ENABLED=1` after installing
the schema and credentials to copy new SQL captures automatically. SQL remains
authoritative for every shadow subject. The source digest avoids unchanged
scheduled captures; repeated bulk copies verify and reuse unchanged snapshots.
Replication errors leave SQL data intact, surface sync failure, and retry later.
Neither `replicate-all` nor `verify-all` can activate or compact a subject.

After all web and scheduled writers have passed deployment checks, setting
`R2_HISTORY_AUTO_ENROLL=1` with both flags above enabled routes newly captured
subjects through the same verified export/publish operation. The SQL capture
commits first; failed upload or fingerprint verification leaves SQL authoritative.
It retains full SQL payloads and never compacts them. This keeps new accounts
and newly tracked friends on R2 after the initial operator backfill.

Use `verify USER_ID PLAYER_TAG FRIEND_ID` to check a specific replica. Before
compaction it compares full SQL payloads and exact IDs; after compaction it can
check checksums and retained-ID coverage, not comparison with removed SQL decks.

## Cloudflare MCP connection

The account-management connection and runtime object-storage credentials are
separate. Cloudflare's official endpoint is `https://mcp.cloudflare.com/mcp`.
It supports OAuth for selecting the account/permissions. A ready-to-copy Codex
configuration is in `docs/cloudflare-mcp.example.toml`; it is not automatically
loaded and no account is connected by this branch.

After the account is available, connect through the MCP client's OAuth flow and
verify the account and bucket names. Use that connection for setup/inspection;
the deployed app continues to use the S3 SDK directly. It never depends on an
agent or MCP server being online. Bucket-scoped R2 S3 keys belong only in server
secrets; they are not the OAuth token for the MCP connection.

Sources: https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/
and https://developers.cloudflare.com/r2/api/tokens/ .

## Cleanup operations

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

- Full JavaScript suite: 219 tests across 38 suites (including replication tests).
- TypeScript check and standalone Railway sync compilation pass.
- Real embedded PostgreSQL schema/contract checks pass. These detected and
  corrected a join ambiguity and a trigger-variable qualification error that
  the original mocks did not detect.
- The combined PostgreSQL/object test passes bulk copy, exact payload parity,
  changed-source detection, deduplication through 20 repeated syncs, the 72-hour
  mirror gate, ingestion after compaction, scoring without R2 rewrites,
  garbage-collection protection, restoration without replaying counters, and
  isolation of two accounts tracking the same friend.
- Local PostgreSQL is PGlite 18.6. Its harness substitutes built-in v4 UUID
  generation for optional uuid-ossp loading; feature SQL is unchanged. The
  workflow additionally exercises native Postgres 17.6 when run on GitHub.
- Next production build is verified with `--webpack` and placeholder build-only
  configuration. No real provider or game API is contacted during that build.
- Cloudflare infrastructure was provisioned on 2026-11-16 in account
  `055eb60bed6fc1d145e0fddec35ebaef`: `rival-royale-history-test` and
  `rival-royale-history-prod` (Standard, ENAM). Both have r2.dev disabled and
  no custom public domains. The existing `palate-photos` bucket was untouched.
- A synthetic text object was uploaded, downloaded with exact content
  verification, and deleted in the test bucket through the Cloudflare plugin.
  This verifies the plugin's object access, not the application's S3 credentials.
- The plugin's OAuth connection cannot create runtime API tokens (Cloudflare
  returned HTTP 403: no OAuth scope covers token management). In the R2
  dashboard, create separate Object Read & Write API tokens scoped to the test
  and production buckets respectively. Store their Access Key ID and Secret
  Access Key in server secrets; never commit or print them. The S3 endpoint is
  `https://055eb60bed6fc1d145e0fddec35ebaef.r2.cloudflarestorage.com`.
- Both runtime key pairs are now saved in ignored local credential files. The
  real S3 SDK smoke command passed upload, checksum-verified readback, and
  deletion in both buckets after configuring proxy-aware transport. Direct
  networking had failed with ENOTFOUND because the SDK ignored the execution
  environment's required HTTP proxy. No credentials are recorded in this file.
- Deployed end-to-end checks and production data replication remain pending.
  A successful synthetic probe does not establish production history parity.
- No UI, model, existing scheduler, production schema, or production environment
  changes have been made. Both runtime R2 flags remain off by default.

This is preparation for a tested rollout, not a report of a completed migration.

### Automated archive garbage collection

Railway service history-archive-gc uses the nightly worker Dockerfile with
`node workers/nightly-sync/gc.cjs` at 04:15 and 16:15 UTC. It references the
nightly service's Supabase and R2 variables. Keep this start command separate
from battle sync. Test with `node --test workers/nightly-sync/gc.test.cjs`.

The database claims up to 200 unreferenced objects older than 72 hours at a
time, excluding current and previous versions. The worker caps each run at
15 batches or 15 minutes. It only acknowledges successful R2 deletions.
An interrupted batch can be reclaimed after one hour. Look for
history_gc_complete and its deleted count. On failure, inspect the aggregate
stage and check credentials and service availability before the next cron.
