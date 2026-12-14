# Rival Royale web cutover

The branch is dormant. Its Vercel Git exclusions apply to codex/railway-web only.
Merging to main can trigger production deploys. Reconcile current main into the
branch first and check the diff against main. Keep the previous Vercel release
and DNS records available through verification.

## When ready to deploy

1. In protective-optimism, create a separate Railway Website using the repo
   root, this branch and custom config path /railway-web.toml. Use one warm
   replica in the model service region. Check the effective build, start and
   health settings against the TOML before release. Use Node 22 LTS. Leave
   the model, sync, migration and garbage collection services independent.
   Review any unrelated pending Railway changes before applying.
2. Configure variables before building. Copy values privately from the current
   web environment. Use the test HTTPS origin without trailing slash for
   NEXT_PUBLIC_SITE_URL and RIVALRY_PUBLIC_ORIGIN. Add its password reset
   callback to Supabase. Rebuild for every NEXT_PUBLIC_ change.
   - Build and runtime: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY,
     NEXT_PUBLIC_MODEL_TOOLS_ENABLED, NEXT_PUBLIC_POSTHOG_HOST,
     NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN and NEXT_PUBLIC_SITE_URL.
   - Server (also available during build for route initialization): SUPABASE_SERVICE_ROLE_KEY, CLASH_ROYALE_API_KEY, MATCH_HISTORY_ENABLED,
     MODEL_TOOLS_ENABLED, MODEL_SERVICE_TOKEN, MODEL_SERVICE_URL, RIVALRY_PUBLIC_ORIGIN,
     R2_HISTORY_ENABLED, R2_HISTORY_SHADOW_WRITE, R2_HISTORY_AUTO_ENROLL,
     R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.
     Preserve ELO_K_FACTOR if customized. Keep SYNC_JOB_MODE, MODEL_LOCAL_PREVIEW
     and Vercel variables unset. No web cron is needed. Keep ADSENSE_ENABLED
     off until approved. Preserve existing publisher and slot overrides if used.
   - Start with the working model URL. In the same Railway environment verify
     http://crl-head-to-head.railway.internal:8080/ready before switching
     MODEL_SERVICE_URL to that internal origin. Keep the shared token.
3. Use the Website CDN defaults for static assets. Verify cache hits for
   /_next/static files and bypass for authenticated pages, cookies, /api and
   /healthz. Check client attribution via X-Forwarded-For at the Railway edge.
   Confirm /healthz returns 200, /dashboard redirects to the public login URL,
   and test login, password reset, battle refresh, friend history, model search,
   share links, ads.txt, sitemap and PostHog with a dedicated test account.
   Compare mobile and desktop performance and inspect memory and egress.
4. For cutover, attach the production domains, follow Railway's DNS verification
   instructions and rebuild with the canonical https://rival-royale.com origin
   for both URL variables. Verify TLS, redirects, auth callbacks and the same
   smoke checks after DNS changes. Roll back by restoring the previous DNS
   records and Vercel release if checks fail. Retire temporary auth redirects
   and select the ongoing production branch only after verification.
