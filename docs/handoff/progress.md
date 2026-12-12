# AttendClear production build: progress log

Read `docs/handoff/production-handoff.md` first. Append one entry per milestone, plus QUESTION and GATE entries, using the formats in its section 7. Never rewrite earlier entries.

## Start, 2026-12-12
Handoff written by Claude (Opus). Baseline: `main` at v1.9.2 (handoff commit; app code unchanged since 16cef62) runs the live demo at attendclear.com. Build passes, lint has 3 pre-existing warnings, no tests exist. Next: M0.

## M0: Close the open doors on the live site, DONE, 2026-12-12
Commit: v1.9.3 on main (pushed: yes)
Built:
- Added D1 migration `migrations/0005_rate_limits.sql` creating `rate_limits` (`PRIMARY KEY (scope, bucket_key, window_start)`) and `idx_rate_limits_updated`. The table is untouched by demo resets.
- Added atomic D1 fixed-window rate limiter in `worker/lib/ratelimit.ts` using real wall-clock time (`Date.now()`) and SHA-256 hashed `CF-Connecting-IP` keys (no raw IPs stored, `X-Forwarded-For` ignored), plus 48-hour pruning in the daily `0 11 * * *` cron.
- Rate-limited `POST /api/demo/reset` (1 per IP per 10 minutes), `POST /api/scenarios` (5 per IP per UTC day checked first, plus 30 global per UTC day), `POST /api/signups` (15 per IP per hour), and `POST /api/early-testers` (10 per IP per hour) in `worker/index.ts`, returning HTTP 429 with `Retry-After` and plain English JSON error messages. Scheduled auto-reset calls `resetDemo` directly without rate limiting.
Proof:
- `npm run db:local`: applied all 5 migrations including `0005_rate_limits.sql`.
- `npx oxlint worker/index.ts worker/lib/ratelimit.ts`: 0 warnings, 0 errors. `npm run lint`: 0 errors, 32 pre-existing warnings under oxlint 1.89.0 (unchanged from baseline; 0 new warnings).
- `npm run build` (`tsc -b && vite build`): passed cleanly (worker 572.26 kB, client 447.64 kB).
- Local `wrangler dev` curl proof:
  - `POST /api/demo/reset` with `CF-Connecting-IP: 198.51.100.1`: 1st call returned `200 OK` (`{"ok":true,"ms":33,"seeded":{"kids":62,"families":38,"sessions":39,"attendance":485,"hours":212,"signups":71}}`); 2nd call returned `429 Too Many Requests` (`Retry-After: 198`, `"The demo was just reset. Try again in 4 minutes."`); IP `198.51.100.2` returned `200 OK`; IP `198.51.100.1` again still returned `429` (confirming per-IP isolation and that `resetDemo` preserves `rate_limits`).
  - `POST /api/scenarios` (`{"prompt":"test"}`): IP `198.51.100.10` calls 1 to 5 returned `400` (passed limiter to prompt validation), call 6 returned `429` (`Retry-After: 37982`, `"You have reached today's limit of 5 built datasets. Try again tomorrow."`); IPs `.11` through `.15` x 5 calls each filled all 30 global slots, and IP `198.51.100.16` returned `429` (`Retry-After: 37981`, `"Today's demo dataset limit has been reached. Try again tomorrow."`).
  - `POST /api/early-testers`: IP `198.51.100.20` calls 1 to 10 returned `200 OK`, call 11 returned `429` (`Retry-After: 1981`).
  - `POST /api/signups`: IP `198.51.100.21` calls 1 to 15 returned `200 OK`, call 16 returned `429` (`Retry-After: 1978`).
- Remote migration and live deploy: `npm run db:remote` applied `0005_rate_limits.sql` to `chiggitycheck` (`46e62918-6367-4bb4-9f4c-6c97ee86edd4`) in 0.55ms; `npm run deploy` deployed `attendclear` (Version ID `c85f74ee-5006-4d5c-8d0a-59aa99994e57`).
- Live domain checks: `https://attendclear.com` -> 200, `https://www.attendclear.com` -> 200, `https://check.micahberkley.com` -> 200, `https://chiggitycheck.micahberkley.com` -> 200, `https://attendclear.com/api/health` -> HTTP/2 200 `{"ok":true,"today":"2026-09-23"}`.
Not done / deferred:
- Turnstile on `/early-access` and `/signup` is deferred to M7 per the handoff (requires Turnstile widget and secrets across 4 domains). Per-IP D1 rate limits were added to both endpoints in M0 in the meantime.
Risks or surprises:
- Cloudflare Workers `ratelimits` binding only supports 10s/60s per-POP approximate windows, so D1 counters were used instead for accurate 10-minute/daily/global caps with zero `wrangler.jsonc` changes.
- Fresh `npm install` upgraded `oxlint` to 1.89.0, which surfaces 32 pre-existing React warnings in untouched `src/` files (vs 3 in the older version); all M0 worker files lint with 0 warnings and 0 errors.
Next: M1 (cut `production` branch from `main`, add `APP_MODE` and wrangler environments, create staging resources and test harness).

## M1: Foundations: environments, tests, staging, DONE, 2026-12-12
Commit: v2.0.0-alpha.1 on production (pushed: yes)
Built:
- Cut the long-lived `production` branch from `main` (`7c7c5ad`).
- Provisioned dedicated staging storage explicitly: D1 `attendclear-staging` (`9f2e1085-3d6a-430b-ae6f-ebd1e4dada2a`) and R2 bucket `attendclear-staging-photos`, applied all 5 migrations via `npm run db:staging`, and uploaded `OPENAI_API_KEY` secrets to both `staging` and `demo`.
- Configured `wrangler.jsonc` with `demo`, `staging`, and `production` environments, `APP_MODE` (`demo` vs `product`), explicit per-env bindings, `observability: { enabled: true, traces: { enabled: true } }`, and regenerated `worker-configuration.d.ts` via `npm run cf-typegen`. Production D1/R2 and `attendclear.com` routes remain untouched until the M8 launch GATE.
- Implemented fail-closed `APP_MODE` separation in `worker/lib/util.ts` (`isDemo(env)`), `worker/index.ts` (`createApp(mode)`), and `worker/lib/messaging.ts`: in `product` mode, demo middleware, `/api/demo/*`, `/api/scenarios`, `/api/sheets/samples*`, sandbox reply simulation, and the 5-minute auto-reset cron are not registered at all.
- Added frontend `__APP_MODE__` build-time gating (`vite.config.ts`, `src/vite-env.d.ts`, `src/mode.ts`, `src/App.tsx`, `src/components/Chrome.tsx`, `src/pages/SnapStart.tsx`) so product builds redirect `/` to `/today`, omit `/lab`, `/welcome`, `DemoBanner`, `LaunchPopup`, demo avatar menu links, and sample sheets (and skip `api.samples()`).
- Deployed `attendclear-staging` to `staging.attendclear.com` behind Cloudflare Access (`AttendClear Staging`, allowing only `micahberkley@gmail.com`) with `workers_dev: false`, and deployed `attendclear-demo` to `demo.attendclear.com` bound to `chiggitycheck` D1 + `chiggitycheck-photos` R2.
- Added Vitest 5.1 + `@cloudflare/vitest-plugin` 1.11 test harness (`vitest.config.ts`, `test/tsconfig.json`, `test/setup.ts`) capped at `maxWorkers: 2`, with 3 test suites (`test/matching.test.ts`, `test/report.test.ts`, `test/modes.test.ts`), npm scripts (`dev:product`, `typecheck`, `test`, `build:demo`, `build:staging`, `deploy:demo`, `deploy:staging`, `db:staging`), and `.github/workflows/ci.yml`.
Proof:
- `npm run lint`: 0 errors, 32 pre-existing warnings (0 warnings on all M1 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 3 test files passed, 8 tests passed in 5.99s (`matching.test.ts` 4, `report.test.ts` 1 verifying seeded Q1 FY2027 KPIs/attendance/hours math, `modes.test.ts` 3 verifying product-mode 404s, fail-closed default, and demo-mode 429 rate limits).
- Staging `workers.dev` pre-cutover smoke test: `GET /api/health` -> `200 {"ok":true,"mode":"product","today":"2026-09-23"}`; `POST /api/demo/reset`, `GET /api/demo/status`, `GET/POST /api/scenarios`, `GET /api/sheets/samples` -> all `404`.
- Staging Access-gated custom domain (`Version 83e0efbb-b96f-4b29-9b6d-2bf9bd12c792`): `curl -I https://staging.attendclear.com` -> `HTTP/2 302` to `https://theaimogul.cloudflareaccess.com/cdn-cgi/access/login/staging.attendclear.com...` (`www-authenticate: Cloudflare-Access`); `https://attendclear-staging.micahberkley.workers.dev/api/health` -> `HTTP 404` (disabled).
- Demo custom domain (`Version 149e09b1-065a-47e2-b017-ee3e97148dd9`): `GET https://demo.attendclear.com` -> `HTTP 200`; `GET https://demo.attendclear.com/api/health` -> `HTTP/2 200 {"ok":true,"mode":"demo","today":"2026-09-23"}`.
- Live demo untouched: `https://attendclear.com/api/health` -> `200 {"ok":true,"today":"2026-09-23"}`.
Not done / deferred:
- Automatic staging deploys from GitHub Actions require Micah to add two repository secrets (see QUESTION 1 below); CI checks run immediately and the deploy job skips cleanly until those secrets are added.
- `attendclear-prod` D1 and `attendclear-photos` R2 remain placeholders until the M8 launch GATE.
Risks or surprises:
- Cloudflare's newer `@cloudflare/vitest-plugin` replaces `@cloudflare/vitest-pool-workers` and pairs cleanly with Vite 8 and Vitest 5; setting `remoteBindings: false` prevents local test runs from opening remote AI proxy connections and avoids close timeouts.
Next: M2 (organizations, email link sign-in, multi-tenant org isolation across D1 and R2).

## QUESTION 1: Add GitHub Actions secrets for automatic staging deploys, 2026-12-12
Blocking: not blocking (staging deploys work directly via wrangler; CI `check` job runs on every push/PR and `deploy-staging` skips cleanly until secrets are set)
Context: `.github/workflows/ci.yml` runs lint, typecheck, and tests on `production`, then applies staging D1 migrations and deploys `attendclear-staging` when Cloudflare credentials are configured in GitHub repository secrets. Only a repo admin can add GitHub Actions secrets.
Options:
- A (recommended): In GitHub -> `TheAIMogul/AttendClear` -> **Settings** -> **Secrets and variables** -> **Actions** -> **New repository secret**, add:
  1. `CLOUDFLARE_API_TOKEN` = your Cloudflare API token (same token used for Wrangler deploys)
  2. `CLOUDFLARE_ACCOUNT_ID` = `a6a9f59cc2ed7f627d40af5d7eefae0f`
- B: Keep deploying staging manually with `npm run db:staging && npm run deploy:staging` and leave CI as check-only.
Meanwhile: Deploying staging directly from the build environment at each milestone and moving immediately into M2.

## M2: Organizations, sign-in, walls between nonprofits, DONE, 2026-12-12
Commit: v2.0.0-alpha.2 on production (pushed: yes)
Built:
- Added migration `migrations/0006_orgs_and_auth.sql` creating `organizations` (with id=1 seeded for demo), `users`, `memberships` (`owner | staff | mentor`), `sessions_auth`, `login_tokens`, and `invites`, plus adding `org_id INTEGER NOT NULL DEFAULT 1` and indexes across all 19 tenant tables. Rebuilt `sessions` (`UNIQUE (org_id, photo_sha256)`, preserving `scenario_id`/`title`) along with its FK children (`attendance`, `hours`) in child-first order, plus `aliases` (`UNIQUE (org_id, entity, entity_id, normalized)`) and `integrations` (`PRIMARY KEY (org_id, key)`). Left `early_testers`, `demo_state`, and `rate_limits` global.
- Configured Cloudflare Email Service `send_email` binding (`EMAIL`) and `EMAIL_FROM="hello@attendclear.com"` in `wrangler.jsonc` (top-level, `staging`, `production`) and regenerated `worker-configuration.d.ts`. Onboarded `attendclear.com` on Cloudflare Email Sending (subdomain tag `b1bbe3b9e5f7416a9e5346b3501c6d4e`, `dnsStatus: ready`) with DNS records published on `attendclear.com`:
  - `MX cf-bounce.attendclear.com` -> `route1.mx.cloudflare.net` (82), `route2.mx.cloudflare.net` (94), `route3.mx.cloudflare.net` (98)
  - `TXT cf-bounce.attendclear.com` -> `"v=spf1 include:_spf.mx.cloudflare.net ~all"`
  - `TXT cf-bounce._domainkey.attendclear.com` -> DKIM RSA public key (`v=DKIM1; h=sha256; k=rsa; ...`)
  - `TXT _dmarc.attendclear.com` -> `"v=DMARC1; p=reject;"`
- Implemented `worker/lib/auth.ts` with 32-byte random tokens stored only as SHA-256 hex, `ac_session` cookies (`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure` on https), 30-day sliding refresh (>= 1 hour), logout revocation, one-time atomic login link verification, generic non-enumerating sign-in link requests rate-limited by IP (10/15m) and email (5/15m), owner-only staff invites (20/org/hr, 7-day expiry, `403` for staff, `404` on cross-org revoke, atomic accept), HTML+text transactional emails from `hello@attendclear.com`, and `pruneAuth()` in the daily cron.
- Centralized server-side `orgId` enforcement in `worker/index.ts` and org-scoped every query, join, subquery, insert, update, and 404 check across all `worker/lib/*.ts` modules and the daily cron. Product mode requires an authenticated session (`401` signed out) on every `/api/*` route except the 9 public health, early-tester, auth, and invite-preview/accept routes. Demo mode keeps `orgId = 1` with no sign-in.
- Scoped uploaded R2 keys to `org/<orgId>/uploads/<sha>.<ext>` and gated `GET /api/photos/*` in product mode to require `key.startsWith("org/<orgId>/")`, reject path traversal before hitting R2 (`404`), and return `Cache-Control: private, no-store`.
- Built product-mode sign-in, verification, invite acceptance, and team management UI (`src/pages/SignIn.tsx`, `src/pages/AuthVerify.tsx`, `src/pages/AcceptInvite.tsx`, `src/pages/Team.tsx`), auth state + gated polling in `src/components/AppContext.tsx`, route guards in `src/App.tsx`, and user/org/team/sign-out account menu in `src/components/Chrome.tsx`.
Proof:
- `npm run lint`: 0 errors, 32 pre-existing warnings (0 warnings across all 28 new and modified M2 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 5 test files passed, 16 tests passed in 7.98s:
  - `test/isolation.test.ts` (4 tests): verified 16/16 signed-out routes return `401` (including Org B R2 photo); table-driven test walked all 21 Org B single-resource routes (kids, families, mentors, followups, sheets, attendance, session evidence, R2 photos, path traversal, invites) as Org A with spoofed `org_id` in query, body, and header and proved all 21 return `404`; verified all 16 list/search/aggregate/export routes return zero Org B data; verified Org B reads its own resources and private photo (`200`, `Cache-Control: private, no-store`).
  - `test/auth.test.ts` (4 tests): verified org signup, SHA-256-only token storage, one-time verify cookie attributes, replay `400`, sliding session cookie refresh, logout revocation (`401`), no email enumeration, email rate limit (`429`), owner invites, staff `403`, preview, accept, replay/revoked `400`, and signed-out demo mode (`200`).
  - `test/modes.test.ts` (3 tests), `test/report.test.ts` (1 test), `test/matching.test.ts` (4 tests): all passed.
- Staging migration and deploy: `npm run db:staging` applied `0006_orgs_and_auth.sql` (71 commands in 22.97ms, status ✅) to `attendclear-staging` (`9f2e1085-3d6a-430b-ae6f-ebd1e4dada2a`); `npm run deploy:staging` deployed `attendclear-staging` (Version ID `067dd493-599c-437c-b6d0-27be5bde6a3a`, `env.EMAIL` Send Email binding active).
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access (`theaimogul.cloudflareaccess.com`); `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- End-to-end browser click-through of sign-in email delivery on staging requires Micah's Cloudflare Access browser session (`micahberkley@gmail.com`); all auth, invite, and email sending paths are tested end-to-end in `test/auth.test.ts` and `env.EMAIL` is live and verified ready on `attendclear.com`.
Risks or surprises:
- Cloudflare D1 runs each migration file in a transaction where `PRAGMA foreign_keys=OFF` is a no-op and `DROP TABLE sessions` raises deferred FK errors if `attendance` and `hours` still reference `sessions`. Rebuilding `sessions` together with its two FK child tables (`attendance`, `hours`) in child-first order succeeded cleanly on both populated local D1 and remote staging D1 with `foreign_keys=ON`.
Next: M3 (real clock in org time zone, remove hard-coded Tidepath/Marisol strings in product mode, arbitrary report periods, and polished empty states with 1440/375 screenshots).

## M3: Real clock, no hard-coded org, any report period, DONE, 2026-12-12
Commit: v2.0.0-alpha.3 on production (pushed: yes)
Built:
- Implemented real org-timezone clock in `worker/lib/util.ts` (`todayISO`, `nowISO`, `localHour`) using `Intl.DateTimeFormat` while preserving frozen `DEMO_TODAY` (`2026-09-23`) in demo mode; added `worker/lib/org.ts` (`getOrg`) to load organization name, slug, time zone, fiscal year start month, and office phone from D1.
- Switched `staging` and `production` cron triggers in `wrangler.jsonc` to hourly (`0 * * * *`) so `scheduled()` in `worker/index.ts` prunes rate limits and auth tokens once daily at 11:00 UTC and runs `nudgeStale` + `refreshFollowups` for each org at 6:00 am in that org's own time zone.
- Removed hard-coded Tidepath / Marisol strings and schedules from product mode across `worker/index.ts`, `worker/lib/{views,followups,edits,messaging,sheets,signups,integrations}.ts`, `src/components/{AppContext,Chrome}.tsx`, and `src/pages/{Today,People,Calls,Report,Integrations,Signup}.tsx`: product greeting uses the signed-in user's name and org time zone, CSV filenames use `${org.slug}`, `.ics` calendar uses org metadata and real confirmed sessions, and demo-only `/lab` and `/signup` links are gated behind `IS_DEMO`.
- Implemented dynamic fiscal quarters and custom date ranges in `worker/lib/periods.ts` (`availableQuarters`, `resolveReportPeriod`, `quarterBounds`) based on each org's `fiscal_year_start_month`. Removed the `FY27Q1`-only guard and hard-coded `2026-07-01..2026-09-30` bounds across `views.ts`, `edits.ts`, and `worker/index.ts`; added dynamic quarter + custom date range pickers to `src/pages/Report.tsx` and `src/api.ts`.
- Added restrained, plain-English empty states with one clear next step per screen (`Today`, `Calls`, `People` tabs, `Report`, `Integrations`, `EmptyState` in `src/components/ui.tsx`) and fixed mobile 375px horizontal scrolling on `.rhead .segc` in `src/styles.css`.
Proof:
- `npm run lint`: 0 errors, 32 pre-existing warnings (0 new warnings across 75 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 6 test files passed, 19/19 tests passed in 11.33s, including new `test/clock-and-report.test.ts` verifying real org-TZ dates vs demo `2026-09-23`, 9 empty-org endpoints with zero `Tidepath`/`Marisol`/`NaN`, two fiscal quarters (`FY27Q1` and `FY27Q2`), custom date range (`2026-08-01..2026-10-31`), and `400` on invalid range.
- Screenshots captured at 1440px and 375px wide against local staging product build and visually verified:
  - `reports/checkpoints/M3/{signin,today,calls,people,report,snap}-{1440,375}.png` (12 screenshots total: all 12 passed automated zero-Tidepath, zero-Marisol, zero-NaN, zero-overflow, and zero-console-error checks).
- Staging deploy (`npm run deploy:staging`): deployed `attendclear-staging` Version ID `17d61d91-458c-459f-b8d8-e79f00565096` with `staging.attendclear.com` custom domain and hourly `0 * * * *` cron.
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access; `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- Organization settings editor (changing org name, time zone, fiscal year start month, sites, and programs from the UI) is scoped for M4.
Risks or surprises:
- Automated 375px viewport verification caught a 24px horizontal overflow and left-clipping on the 5-item Report period picker caused by mobile `.rhead .segc { justify-content: center }`; switching mobile `.rhead .segc` to `max-width: 100%; overflow-x: auto; justify-content: flex-start` resolved it completely.
Next: M4 (onboarding setup wizard, Settings, programs/sites/schedules, CSV column-matching import with duplicate preview and 24-hour undo, and roster add/edit/exit controls).

## M4: Setup: programs, sites, roster import, DONE, 2026-12-12
Commit: v2.0.0-alpha.4 on production (pushed: yes)
Built:
- Added migration `migrations/0007_programs_sites_imports.sql` adding `organizations.setup_completed_at`, `programs`, `sites`, `import_batches`, `import_batch_items`, Org 1 seeds, and an FK-safe child-first rebuild of `kids` and `sessions` removing the 3-value `CHECK (program IN ...)` constraint and backfilling `program_id` and `site_id`.
- Added data-driven `shared/languages.ts` (`SUPPORTED_LANGUAGES`), widened `Program` to `string` in `shared/types.ts`, and added org settings, programs/sites, CSV import preview/commit/list/undo, and roster CRUD types and methods in `shared/types.ts` and `src/api.ts`.
- Implemented org settings, setup completion, and custom programs/sites CRUD (`GET/PATCH /api/org/settings`, `POST/PATCH /api/org/programs(/:id)`, `POST/PATCH /api/org/sites(/:id)`) in `worker/lib/org.ts` with owner-only `403` enforcement, IANA time zone validation, cross-org `404`, and `setup_completed_at` exposed in `/api/auth/me`.
- Implemented RFC-4180 CSV roster import in `worker/lib/imports.ts` (`POST /api/imports/preview`, `POST /api/imports/commit`, `GET /api/imports`, `POST /api/imports/:id/undo`): auto-matches messy headers (`Parent / Guardian`, `Program Name`, `Site Location`, `Gr`, etc.), runs deterministic duplicate detection (zero OpenAI calls during preview, checks DB + in-batch families/kids via email, phone digits, `nameScore`, accents, nicknames, with a conflicting-contact guard preventing false family merges), flags missing guardian emails, auto-creates custom programs/sites, tracks imported records in `import_batch_items`, and supports FK-safe 24-hour undo.
- Implemented roster CRUD in `worker/lib/roster.ts` and `worker/lib/edits.ts` (`POST /api/kids`, `POST /api/kids/:id/exit`, extended `PATCH /api/kids/:id` with `program_id`/`site_id`/status history) keeping all soft-exit history in `kid_status_history` and filtering school-change views to actual school changes.
- Built M4 product-mode screens (`src/pages/Setup.tsx` 4-step owner setup wizard, `src/pages/Settings.tsx`, `src/pages/RosterImport.tsx` 4-step CSV wizard + 24h undo) and updated `People.tsx` (dynamic org program/site pills, Add a kid modal), `KidProfile.tsx` (edit & soft-exit modals), `FamilyDetail.tsx` (inline household/email/language editing), `App.tsx`, `AppContext.tsx`, `Chrome.tsx`, and `styles.css`.
Proof:
- `npm run lint`: 0 errors (36 warnings across 82 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 7 test files passed, 22/22 tests passed in 11.06s:
  - `test/setup-and-roster.test.ts` (3 tests): setup completion, org settings, custom programs/sites CRUD (`403` staff, `400` invalid TZ); 40-row messy CSV (mixed headers, quoted `"Ramírez, Mateo"`, accents, nicknames `Josh Molina` -> `Joshua Molina`, 6 sibling pairs, 4 duplicate kids, 6 missing emails) preview -> commit (36 kids, 30 families) -> 24-hour undo (removed all 36 kids & 30 families) -> replay undo `400`; add kid (`Robotics Club`) & soft-exit preserving `kid_status_history` with zero bogus school-change alerts.
  - `test/isolation.test.ts` (4 tests): expanded to 25 Org B single-resource routes -> `404` for Org A (including `PATCH /api/org/programs/:id`, `PATCH /api/org/sites/:id`, `POST /api/imports/:id/undo`, `POST /api/kids/:id/exit`).
  - `test/auth.test.ts` (4), `test/clock-and-report.test.ts` (3), `test/modes.test.ts` (3), `test/matching.test.ts` (4), `test/report.test.ts` (1): all passed.
- E2E + visual QA (`@qa-verifier`): 30 screenshots captured and visually verified at 1440px and 375px wide under `reports/checkpoints/M4/*-{1440,375}.png` (zero console/page errors, zero failed requests, zero horizontal overflow, zero Fraunces/Tidepath/Marisol/NaN; 5 defects caught in first pass and confirmed fixed on re-shoot).
- Staging migration and deploy: `npm run db:staging` applied `0007_programs_sites_imports.sql` (75 commands in 26.33ms, ✅) to `attendclear-staging` (`9f2e1085-3d6a-430b-ae6f-ebd1e4dada2a`); `npm run deploy:staging` deployed `attendclear-staging` Version ID `f3f1850f-f03b-497f-9f95-7124f0c3e4f5`.
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access; `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- Printable attendance sheets with QR codes, durable Cloudflare Workflows sheet-reading pipeline, blur/crop retake checks, and manual tap-to-take-attendance are scoped for M5.
Risks or surprises:
- Automated QA caught that `kid_status_history` exit rows (where `from_school === to_school`) surfaced as bogus school-change notices and that fuzzy guardian name matching could merge distinct guardians if conflicting emails/phones were not checked; both were fixed with regression tests in `test/setup-and-roster.test.ts`.
Next: M5 (Cloudflare Workflows sheet-read pipeline, printable sheets with QR codes, phone camera blur/retake UX, manual tap attendance, and PWA manifest).

## M5: Printed sheets, phone capture, reliable reading, DONE, 2026-12-12
Commit: v2.0.0-alpha.5 on production (pushed: yes)
Built:
- Added migration `migrations/0008_printed_sheets_and_workflows.sql` creating `printed_sheets` and adding `printed_sheet_id`, `qr_payload`, `workflow_id`, `workflow_status`, and `workflow_error` to `sessions`.
- Configured Cloudflare Workflows (`SHEET_READ_WORKFLOW` / `SheetReadWorkflow`) across top-level, `demo`, `staging` (`attendclear-sheet-read-staging`), and `production` (`attendclear-sheet-read-prod`) in `wrangler.jsonc`, and regenerated `worker-configuration.d.ts`.
- Implemented `worker/lib/printable.ts` (`AC1|o=<orgId>|sh=<sheetId>|p=<programId>|s=<siteId>|d=<YYYY-MM-DD>` QR codec, `POST/GET /api/sheets/printable(/:id)`, `GET /api/sessions/roster`, and `POST /api/sessions/manual` with strict org-ownership validation on every `kid_id`/`program_id`/`site_id`/`mentor_id`).
- Refactored `worker/lib/sheets.ts` into 5 JSON-serializable steps (`validatePhotoStep` -> `visionReadStep` [loads bytes from R2 inside step] -> `matchRosterStep` [trusts QR header with `confidence: 1.0` and resolves pre-printed `roster_json` rows at `0.99` before falling back to `candidatesFor` + `decide()` for walk-in rows] -> `scorePreviewStep` -> `saveReadStep`), enforced strict `parsed.orgId === orgId` tenant checks on QR uploads, and implemented `SheetReadWorkflow` (`worker/workflows/sheet-read.ts`) with step retries (`vision-read` limit 3 exponential, `match-roster` limit 2) plus `POST /api/sheets/:id/read-workflow` and `GET /api/sheets/:id/status`. Updated `views.week` to include Saturday/Sunday sessions in product mode.
- Built installable PWA (`public/manifest.webmanifest`, `public/icon-192.png`, `public/icon-512.png`, `index.html`), client-side blur/brightness/crop + `BarcodeDetector`/`jsQR` scanner (`src/lib/photoCheck.ts`), printable US-Letter sheet page with inline SVG QR (`src/pages/PrintSheet.tsx` `/snap/print`), thumb-friendly no-photo manual tap attendance (`src/pages/ManualAttendance.tsx` `/snap/manual`), and updated `SnapStart.tsx` (rear camera, retake card, QR detected badge) and `SnapReview.tsx` (Workflow polling + "Header verified by QR" badge; `IS_DEMO` untouched).
Proof:
- `npm run lint`: 0 errors (39 warnings across 88 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 8 test files passed, 25/25 tests passed:
  - `test/workflow-and-sheets.test.ts` (3 tests): printable sheet + QR codec + QR-first matching (`confidence: 1.0`, `0.99` pre-printed, walk-in fallback) + cross-org QR ignored; **forced-failure `SheetReadWorkflow` retry** via `introspectWorkflowInstance` (`disableRetryDelays`, `mockStepError` on `vision-read` attempt 1 -> automatic retry -> `waitForStatus('complete')` -> `/api/sheets/:id/status` returns `status: 'read'`, `qr_matched: true`); manual tap attendance + cross-org `kid_id` `404`.
  - `test/isolation.test.ts` (4 tests): expanded to 29 Org B single-resource routes -> `404` for Org A (including `GET /api/sheets/printable/:id`, `POST /api/sheets/:id/read-workflow`, `GET /api/sheets/:id/status`, and `POST /api/sessions/manual` with Org B `kid_id`).
  - All 6 prior test files (`auth`, `clock-and-report`, `setup-and-roster`, `modes`, `report`, `matching`) passed.
- E2E + visual QA (`@qa-verifier`): 16 screenshots captured and visually verified at 1440px, 375px, and US-Letter `@media print` under `reports/checkpoints/M5/*.png`:
  - Verified live browser QR decode (`jsQR`) of a printed sheet -> `qr_matched: true` -> `"Header verified by QR"` -> `SheetReadWorkflow` completion (`Read 6 names`), blur/crop retake card, PWA manifest/icons, US-Letter `@media print`, and manual tap attendance (`>= 44px` tap pills). Zero console/page errors, zero failed requests, zero horizontal overflow, zero Fraunces/Tidepath/Marisol/NaN.
- Staging migration and deploy: `npm run db:staging` applied `0008_printed_sheets_and_workflows.sql` (8 commands in 4.31ms, ✅) to `attendclear-staging` (`9f2e1085-3d6a-430b-ae6f-ebd1e4dada2a`); `npm run deploy:staging` deployed `attendclear-staging` Version ID `8119eb2b-8958-49c0-aea9-8bb400d4a98b` with active workflow `attendclear-sheet-read-staging`.
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access; `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- Real family email sending via Cloudflare Queues + Email Service, inbound email reply routing on `reply.attendclear.com`, and one-click unsubscribe/consent tracking are scoped for M6.
Risks or surprises:
- QA caught a false-positive "too dark or washed out" luminance warning on sharp white printed sheets (`>90%` white background pixels); fixed in `src/lib/photoCheck.ts` so high luminance only warns when `!qrPayload && lapVar < 80`. Also extended `views.week` to include Sat/Sun in product mode for weekend youth programs.
Next: M6 (Cloudflare Queues outbound pipeline, real family email via Cloudflare Email Service, inbound reply routing on `reply.attendclear.com`, unsubscribe/consent tracking, and Twilio A2P 10DLC checklist).

## M6: Email to families, DONE, 2026-12-12
Commit: v2.0.0-alpha.6 on production (pushed: yes)
Built:
- Created Cloudflare staging queues `attendclear-outbound-staging` and `attendclear-outbound-staging-dlq` and configured `OUTBOUND_QUEUE` producer/consumer (`max_batch_size: 10`, `max_retries: 3`, `retry_delay: 60`, dead-letter queue), `EMAIL_REPLY_DOMAIN: "reply.attendclear.com"`, and `"/unsubscribe/*"` in `assets.run_worker_first` in `wrangler.jsonc`. Regenerated `worker-configuration.d.ts` and installed `postal-mime`.
- Added migration `migrations/0009_email_messaging.sql` adding `email_consent_at`, `email_consent_method`, `email_consent_by`, `email_unsubscribed_at`, and `unsubscribe_token` to `families`, performing an FK-safe rebuild of `messages` and `message_events` widening `channel` to include `'email'` with delivery metadata (`to_email`, `subject`, `reply_token`, `error_code`, `error_message`), and creating `email_reply_routes`.
- Implemented `worker/lib/email-messaging.ts`: `enqueueFollowupEmail` (enforces email present, not unsubscribed, draft present), `processOutboundBatch` Queue consumer (re-checks unsubscribe right before sending; sends via Cloudflare Email Service `env.EMAIL.send` with `from: { email: 'hello@attendclear.com', name: org.name }`, tokenized `replyTo: f-<token>@reply.attendclear.com`, RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, both `text` and restrained `html`; retries transient `E_RATE_LIMIT_EXCEEDED`/`E_INTERNAL_SERVER_ERROR`/`E_EMAIL_SENDING_NOT_READY`; marks `E_RECIPIENT_SUPPRESSED` as `'bounced'`), public `GET/POST /unsubscribe/:token` (no auth required), org-scoped `POST /api/families/:id/consent`, and inbound `email()` handler (`PostalMime`, token & `In-Reply-To` lookup, quote stripping, rejects unknown recipients, never auto-sends).
- Updated `worker/lib/messaging.ts` (checks org ownership `404` before rejecting SMS/WhatsApp in product mode with `400 channel_coming_soon`; demo sandbox untouched), `worker/lib/followups.ts` (email wording in product mode), `worker/lib/views.ts` (exposes email metadata, consent, unsubscribe fields), and exported `queue` and `email` handlers in `worker/index.ts`.
- Updated product-mode UI (`src/pages/Calls.tsx`, `src/pages/Today.tsx`, `src/pages/FamilyDetail.tsx`, `src/styles.css`): `"Send email"` primary CTA, muted `"Text: coming soon"`, `"Call them"` and `"Unsubscribed"` badges/notices, email delivery status pills (`Queued`/`Sent`/`Bounced`/`Failed`/`Suppressed`/`Replied`), `"Email preferences and consent"` card on `FamilyDetail`, and inbound email replies in threads (`IS_DEMO` WhatsApp/SMS sandbox untouched).
- Enabled Cloudflare Email Routing on `reply.attendclear.com` (`tag: caa422073e994d8b970d1d225fe1bf6b`, `status: "ready"`):
  - `MX reply.attendclear.com` -> `route1.mx.cloudflare.net` (82), `route2.mx.cloudflare.net` (94), `route3.mx.cloudflare.net` (98)
  - `TXT reply.attendclear.com` -> `"v=spf1 include:_spf.mx.cloudflare.net ~all"`
  - `TXT attendclear.com` -> `"v=spf1 include:_spf.mx.cloudflare.net ~all"` (already present alongside M2 Email Sending SPF/DKIM/DMARC records)
Proof:
- `npm run lint`: 0 errors (39 warnings across 90 files).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 9 test files passed, 29/29 tests passed:
  - `test/email-messaging.test.ts` (4 tests): outbound email enqueue + Queue consumer (`createMessageBatch` + `getQueueResult`) verifying `from`, `replyTo`, RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post`, `text` + `html`, DB `sent`, and `400 channel_coming_soon` for SMS; transient `E_RATE_LIMIT_EXCEEDED` triggers `msg.retry()` and `E_RECIPIENT_SUPPRESSED` marks `'bounced'` + `ack()`; public `POST` and `GET /unsubscribe/:token` block both Queue delivery (`'suppressed'`, `EMAIL.send` never called) and API resend (`400 unsubscribed`), plus `POST /api/families/:id/consent`; inbound `worker.email()` parses RFC-5322 via `PostalMime`, strips quoted history, writes `messages`/`contacts`, flips `followups.status = 'replied'`, and rejects unknown token with `setReject('Unknown recipient')`.
  - `test/isolation.test.ts` (4 tests): expanded to 30 Org B single-resource routes -> `404` for Org A (including `POST /api/families/:id/consent` and ownership check before channel validation on `POST /api/followups/:id/send`).
  - All 7 prior test files passed.
- E2E + visual QA (`@qa-verifier`): 14 screenshots captured and visually verified at 1440px and 375px wide under `reports/checkpoints/M6/*-{1440,375}.png` (Calls all 4 states, Today `"Call them"` pills, FamilyDetail consent card, public `/unsubscribe/:token`; fixed 9px 375px overflow on standalone unsubscribe HTML with `*{box-sizing:border-box}`). Zero Fraunces/Tidepath/Marisol/NaN/dash punctuation.
- Staging migration and deploy: `npm run db:staging` applied `0009_email_messaging.sql` (21 commands in 10.40ms, ✅) to `attendclear-staging` (`9f2e1085-3d6a-430b-ae6f-ebd1e4dada2a`); `npm run deploy:staging` deployed `attendclear-staging` Version ID `7852b531-190d-4ab2-a30c-2f78afb4de49` with `OUTBOUND_QUEUE` producer/consumer and `email()` handler.
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access; `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- Binding `reply.attendclear.com` catch-all Email Routing rule to `attendclear-staging` via Cloudflare MCP is handed off immediately after this deploy; live SMS/WhatsApp sending remains deferred until Twilio A2P 10DLC approval (see QUESTION 2 below).
Risks or surprises:
- `test/isolation.test.ts` caught that rejecting `channel !== 'email'` (`400`) before checking `followups.org_id` (`404`) could leak existence of another org's follow-up ID; moved the org-ownership lookup before channel validation in `worker/lib/messaging.ts`.
Next: M7 (real PDF report export via `pdf-lib`, Cloudflare Turnstile on public forms, OpenAI `store: false` + AI payload trimming, nightly D1 R2 backup + verified restore, and held WAF GATE).

## QUESTION 2: Submit Twilio A2P 10DLC brand and campaign registration, 2026-12-12
Why this needs a human:
SMS carrier compliance (The Campaign Registry / Twilio A2P 10DLC) requires legal entity verification, EIN matching, and payment of carrier registration fees by the business owner. Lead time is 1 to 5 business days for Brand registration (longer for newly issued EINs) plus 1 to 3 weeks for Campaign vetting, so submitting now keeps SMS on track to launch right after the email pilot.
Fees (current Twilio / TCR schedule):
- Low-Volume Standard Brand (recommended if entity has an EIN, under 6,000 messages/day): $4.50 one-time Brand registration + $15 one-time Campaign vetting + $1.50/month (Low-Volume Mixed) or $3/month (501(c)(3) Charity) or $10/month (Standard).
- Standard Brand (EIN, over 6,000 messages/day): $46 one-time Brand registration (includes Secondary Vetting) + $15 Campaign vetting + monthly campaign fee.
- Sole Proprietor (only if no EIN exists; 1 phone number max; TCR forbids Sole Proprietor if an EIN exists): $4.50 Brand + $15 Campaign vetting + $2/month.
Exact details to prepare and submit in Twilio Console -> Trust Hub -> A2P 10DLC:
1. Legal business identity: exact legal business name matching IRS CP 575 or 147C letter (do not use W-9 formatting), legal structure, EIN (`00-0000000`), industry (`NOT_FOR_PROFIT` or `TECHNOLOGY`), business mailing address, and live public website (`https://attendclear.com` with no login wall; TCR screenshots it).
2. Authorized representative: full name, job title, email address, E.164 phone number (plus US/Canada mobile number for OTP if registering as Sole Proprietor).
3. Campaign registration fields:
   - Use case: `LOW_VOLUME` Mixed (or `ACCOUNT_NOTIFICATION` / `CUSTOMER_CARE`).
   - Campaign description: "Two-way attendance check-ins and family support follow-up messages from youth program staff to enrolled guardians."
   - Opt-in flow: point to the public sign-up / enrollment form showing an unchecked SMS consent checkbox, message frequency disclosure, "Message and data rates may apply", and links to `/privacy` (explicitly stating SMS opt-in data and phone numbers are never shared with third parties for marketing) and `/terms`.
   - Sample messages (2 to 5): include program/organization name and `"Reply STOP to opt out"` on each sample, plus configured `OPT-IN`, `STOP`, and `HELP` auto-replies.
Decision needed from Micah:
Once your business entity and EIN are finalized, submit this Brand + Campaign registration in Twilio Trust Hub and drop the approved Twilio credentials into Cloudflare Worker secrets when ready to enable SMS in post-pilot v2.1.

## M7: Report export and security basics, DONE, 2026-12-12
Commit: v2.0.0-alpha.7 on production (pushed: yes)
Built:
- Implemented real server-side report PDF export (`worker/lib/report-pdf.ts`, `GET /api/report/export.pdf`) using dynamically imported `pdf-lib` (`StandardFonts.Helvetica` / `HelveticaBold`, US Letter, code-split into a separate Worker asset chunk keeping startup at 6 ms). Renders org header, period/date range, all 4 KPIs, Program/Place/Language breakdowns, follow-ups/mentoring summaries, and Data Quality provenance (`Cache-Control: private, no-store`). Wired Blob download + spinner into `src/pages/Report.tsx`.
- Created managed Cloudflare Turnstile widget (`AttendClear`, site key `0x4AAAAAAGsXmcQ0JO_2nPpl`, `TURNSTILE_SECRET` uploaded directly to `attendclear-staging` Worker secrets), added `TURNSTILE_SITE_KEY` and `TURNSTILE_HOSTNAMES` (`staging.attendclear.com` on staging; `attendclear.com,www.attendclear.com` on production) in `wrangler.jsonc`, exposed public `GET /api/config/public`, implemented fail-closed `worker/lib/turnstile.ts` verifying token + action + hostname on `POST /api/early-testers`, `POST /api/signups`, and `POST /api/auth/request-link`, and built `src/components/Turnstile.tsx` wired into `SignIn`, `EarlyAccess`, and `Signup`.
- Hardened AI data minimization and verified provider data retention terms (verified 2026-12-12):
  - **OpenAI API Platform** (`https://developers.openai.com/api/docs/guides/your-data`, `https://openai.com/enterprise-privacy/` [updated Jan 8, 2026], `https://help.openai.com/en/articles/10306912-sharing-feedback-evaluation-and-fine-tuning-data-and-api-inputs-and-outputs-with-openai` [updated Dec 12, 2026]): API inputs/outputs on `/v1/responses` and `/v1/decisions` are not used to train models by default (org owner should verify all sharing toggles are Disabled under OpenAI `Settings -> Organization -> Data controls` and execute OpenAI's self-serve DPA before real family data). Abuse-monitoring retention is up to 30 days by default (Zero Data Retention eligible upon OpenAI approval). Fixed the `/v1/responses` `store` default (`true`) by explicitly setting **`store: false`** on every call in `worker/lib/ai.ts`.
  - **Cloudflare Workers AI** (`https://developers.cloudflare.com/workers-ai/platform/data-usage/`, updated Oct 16, 2026): zero data retention for standard inference and no model training on Customer Content. Live audit showed AI Gateway `attendclear` has `collect_logs: true`, so product mode now bypasses AI Gateway on Workers AI vision calls in `worker/lib/ai.ts` so sheet photos containing children's names are never logged to AI Gateway.
  - **Payload trimming** (`worker/lib/sheets.ts`): removed `school` and `grade` from `name_match` candidate JSON and removed child names from `mark_check` rows and prompt instructions.
- Implemented nightly per-org R2 JSON backups with SHA-256 checksums and FK-safe restore (`worker/lib/backup.ts`): exports all 20 org-scoped tables (excluding ephemeral `sessions_auth`, `login_tokens`, `invites`) to `backups/org/${orgId}/${utcDate}.json`, runs nightly in the `11:00 UTC` cron, exposes owner-only `GET /api/org/backups` and `POST /api/org/backup` (`403` for staff), and renders the owner-only `"Data backups"` card in `src/pages/Settings.tsx`.
- Bound `reply.attendclear.com` Email Routing catch-all rule (`02dbdfbd6a6e4227a85821745dc6a531`) on `attendclear.com` to Worker `attendclear-staging` (`enabled: true`).
Proof:
- `npm run lint`: 0 errors.
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 10 test files passed, 33/33 tests passed:
  - `test/security-and-backup.test.ts` (4 tests): valid downloadable PDF parsed back via `PDFDocument.load` across 2 periods + signed-out `401`; fail-closed Turnstile (`403` on missing/wrong-action/wrong-hostname/bot-fail, `200` on valid); intercepted `respond()` fetch confirms `body.store === false`; full R2 backup + staff `403` + tampered checksum rejected + verified FK-safe restore into fresh Org C matching 100% row counts & records.
  - `test/isolation.test.ts` (4 tests): expanded signed-out `401` checks to cover `/api/report/export.pdf` and `/api/org/backups`.
  - All 8 prior test files passed.
- E2E + visual + PDF QA (`@qa-verifier`): 8 screenshots + real 2-page PDF binary verified under `reports/checkpoints/M7/` (`report-screen-{1440,375}.png`, `sample-report.pdf`, `settings-backups-{1440,375}.png`, `signin-turnstile-{1440,375}.png`, `early-access-turnstile-{1440,375}.png`). Verified PDF matches on-screen report 100%, zero console/page errors, zero horizontal overflow, zero Fraunces/Tidepath/Marisol/NaN/dash punctuation.
- Staging deploy: `npm run deploy:staging` deployed `attendclear-staging` Version ID `4a43a346-852a-49d0-bc87-319128d303c6` (Worker startup time: 6 ms) with Turnstile, PDF export, AI data minimization, and nightly R2 backups.
- Live checks: `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access; `https://demo.attendclear.com` -> `200` untouched; `https://attendclear.com` -> `200` untouched.
Not done / deferred:
- Enabling Cloudflare WAF Managed Rulesets on `attendclear.com` is held at GATE 1 below for Micah's approval.
- OpenAI self-serve DPA signature and Zero Data Retention application (optional before pilot) require Micah's OpenAI organization owner login.
Risks or surprises:
- Live Cloudflare audit revealed two important operational facts: (1) AI Gateway `attendclear` had `collect_logs: true`, which we mitigated immediately by bypassing AI Gateway in product mode; (2) `attendclear.com` is currently on the Cloudflare Free plan, so OWASP Core Ruleset requires upgrading to Pro ($20/month) before real family data (documented in GATE 1).
Next: M8 (public product home page on `/`, plain-English DRAFT `/privacy`, `/terms`, `docs/legal/dpa.md`, Early Access confirmation + owner notification emails, 10-minute pilot checklist, `reports/checkpoints/pilot-readiness.html`, and held production launch GATE).

## GATE 1: Enable Cloudflare WAF managed rules on attendclear.com, 2026-12-12
Status: HELD (waiting for Micah's approval; live WAF rules were NOT modified)
Current zone state (read-only audit, 2026-12-12):
- Zone `attendclear.com` is currently on the **Cloudflare Free Website (`free`)** plan.
What is recommended before real family data:
1. **Available immediately on Free plan ($0/mo):**
   - Enable **Cloudflare Free Managed Ruleset** (`...dfb893ba`) on `attendclear.com`.
   - Add WAF Custom Rate-Limiting rules on `/api/auth/request-link`, `/api/signups`, and `/api/early-testers` (defense-in-depth alongside existing D1 rate limits + Cloudflare Turnstile).
2. **Recommended upgrade to Cloudflare Pro ($20/mo) before real family data:**
   - Enable **Cloudflare Managed Ruleset** (`...376e9aee`) for known exploits and zero-days.
   - Enable **Cloudflare OWASP Core Ruleset** (`...c25d2f1f`) at **Paranoia Level 1 (PL1)**, **Score Threshold: Medium (40)** (start in Log mode for 24 hours, then switch to Managed Challenge / Block).
   - **Required Skip Exception (MUST be placed before OWASP Core Ruleset):** Skip OWASP body inspection for `POST /api/sheets/upload` on `staging.attendclear.com` and `attendclear.com`, because 12 MB binary multipart attendance-sheet photo uploads trigger OWASP false positives and body-truncation alerts.
Rollback plan:
- Disable or switch the ruleset override to `Log` (or delete the WAF ruleset deployment entry in Cloudflare Dashboard -> Security -> WAF -> Managed rules). Takes effect globally within seconds with zero Worker redeploy.
Approval needed from Micah:
Reply with whether to enable Free Managed Ruleset now (option A) or upgrade `attendclear.com` to Pro ($20/mo) and deploy Managed + OWASP PL1 with the `/api/sheets/upload` Skip Exception (option B).

## M8: Home page, legal pages, launch cutover (staged; held at launch GATEs), DONE (staging), 2026-12-12
Commit: v2.0.0-rc.1 on production (pushed: yes)
Built:
- Built public product home page (`src/pages/Home.tsx` on `/` in product mode): calm top nav (`Live demo`, `Early access`, `Sign in` / `Open app`), youth-program hero (`Paper sign-in sheets in. Family calls and funder reports out.`), 3 restrained workflow steps (`Print or snap`, `Catch kids early`, `Prove every number`), built-in `#early-access` waitlist form with honeypot + Cloudflare Turnstile, and Draft legal footer (`hello@attendclear.com`).
- Built plain-English DRAFT legal pages (`src/pages/Legal.tsx` on `/privacy` and `/terms`, accessible signed-out in product mode) and committed the plain-English Nonprofit Data Processing Agreement (`docs/legal/dpa.md`), all clearly marked **DRAFT FOR LEGAL REVIEW (NOT LEGAL ADVICE)** with temporary name `AttendClear` / `[COMPANY NAME]`, covering COPPA, FERPA school-official terms, Cloudflare Workers AI (zero retention) and OpenAI (`store: false`, no training by default) subprocessors, retention, export, and deletion.
- Wired early-access owner alert emails in `worker/lib/testers.ts` and `wrangler.jsonc` (`EARLY_ACCESS_ALERT_EMAIL: "micahberkley@gmail.com"`): real (non-honeypot) sign-ups save to D1 and email `micahberkley@gmail.com` with applicant details and waitlist position (wrapped in `try/catch` so email errors never block sign-up).
- Updated `src/pages/EarlyAccess.tsx` (replaced stale `"Launching November 17"` hackathon copy with `"Pilot program"` copy in product mode), `src/pages/SignIn.tsx` (`Home · Privacy · Terms` footer), `src/App.tsx` (public `/`, `/privacy`, `/terms`), and `src/styles.css`. Kept `IS_DEMO` completely untouched.
- Assembled `reports/checkpoints/pilot-readiness.html` auditing all 33 Month 1 items from `reports/production-inventory/index.html` with concrete evidence (**27 Done**, **4 Partial / Held at GATEs 1 to 4**, **2 Human Actions**: Twilio A2P 10DLC in `QUESTION 2` and Miami Foundation intros).
Proof:
- `npm run lint`: 0 errors.
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: passed cleanly.
- `npm test` (`vitest run --maxWorkers=2`): 11 test files passed, **37/37 tests passed** in 20.99s, including new `test/m8-launch-readiness.test.ts` (4 tests: early-access D1 insert + alert email to `micahberkley@gmail.com`, honeypot blocks DB insert and email, email failure resilience still returns `200`, product and demo `/api/health`).
- E2E + visual QA (`@qa-verifier`): 10 M8 screenshots captured and verified at 1440px and 375px wide under `reports/checkpoints/M8/` (`home-{1440,375}.png`, `privacy-{1440,375}.png`, `terms-{1440,375}.png`, `early-access-{1440,375}.png`, `signin-{1440,375}.png`) — **90 verified checkpoint screenshots across M3 to M8**, zero console/page/HTTP errors, zero horizontal overflow, zero Fraunces/Tidepath/Marisol/November 17/NaN/dash punctuation.
- Staging deploy: `npm run deploy:staging` deployed `attendclear-staging` Version ID `e80f49c4-1eef-4ecc-b947-c1291c53d79e` (Worker startup time: 7 ms).
- Live domain checks (all production/demo sites untouched):
  - `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access (`theaimogul.cloudflareaccess.com`)
  - `https://attendclear.com` -> `HTTP 200` untouched
  - `https://www.attendclear.com` -> `HTTP 200` untouched
  - `https://check.micahberkley.com` -> `HTTP 200` untouched
  - `https://chiggitycheck.micahberkley.com` -> `HTTP 200` untouched
  - `https://demo.attendclear.com` -> `HTTP 200` untouched
Not done / deferred:
- Held at GATEs 1, 2, 3, and 4 below awaiting Micah's approval before touching live WAF, publishing the new home page to `attendclear.com`, finalizing legal entity name/counsel review, or provisioning `attendclear-prod` and cutting over `attendclear.com`.
Risks or surprises:
- None; all 8 milestones (M0 to M8) built, verified on `attendclear-staging`, and pushed to `origin/production` (`v2.0.0-rc.1`) with zero impact to live domains.
Next: Await Micah's review of `reports/checkpoints/pilot-readiness.html`, `staging.attendclear.com`, and approvals on GATEs 1 to 4 + QUESTION 2.

## GATE 2: Publish the product home page to attendclear.com, 2026-12-12
Status: HELD (live `attendclear.com` still serves the untouched demo)
What is staged for review:
- Screenshots: `reports/checkpoints/M8/home-1440.png` and `reports/checkpoints/M8/home-375.png` (also live behind Cloudflare Access at `https://staging.attendclear.com/`).
- What it changes when approved: replaces the demo landing screen on `attendclear.com` with the product home page (plain-English pitch, `Try the live demo` -> `https://demo.attendclear.com`, `Sign in`, built-in Early Access waitlist form with Turnstile + alert email to `micahberkley@gmail.com`, and links to `/privacy` and `/terms`).
Rollback plan:
- Re-point `attendclear.com` custom domain back to `attendclear-demo` (takes seconds, zero data loss).
Approval needed from Micah:
Review `reports/checkpoints/M8/home-1440.png` and `home-375.png` (or visit `https://staging.attendclear.com/`) and confirm you want this home page published on `attendclear.com` during launch cutover (GATE 4).

## GATE 3: Legal review of Privacy Policy, Terms of Service, and Nonprofit DPA, 2026-12-12
Status: HELD (clearly marked DRAFT; must be finalized before real family data enters production)
Files staged for attorney review:
- Public Privacy Policy draft: `/privacy` (`src/pages/Legal.tsx`, screenshots `reports/checkpoints/M8/privacy-{1440,375}.png`)
- Public Terms of Service draft: `/terms` (`src/pages/Legal.tsx`, screenshots `reports/checkpoints/M8/terms-{1440,375}.png`)
- Nonprofit Data Processing Agreement draft: `docs/legal/dpa.md`
Required before real family data:
1. Replace temporary entity placeholder `AttendClear` / `[COMPANY NAME]` and `[LEGAL ENTITY ADDRESS]` with your final legal entity details.
2. Have counsel review the COPPA, FERPA school-official, subprocessor (Cloudflare Workers AI + OpenAI API), and 30-day retention/export/deletion clauses.
3. Verify OpenAI `Settings -> Organization -> Data controls` has all sharing toggles Disabled and sign OpenAI's self-serve DPA.

## GATE 4: Production launch cutover, 2026-12-12
Status: HELD (no production D1/R2/Queues provisioned; `attendclear.com` and `check.micahberkley.com` untouched)
Pilot readiness scorecard:
- Open `reports/checkpoints/pilot-readiness.html` for the full 33-item Month 1 checklist, screenshot gallery across M3 to M8, and staging test guide.
Exact cutover plan once Micah approves GATEs 1 to 4:
1. Provision production Cloudflare resources (`CLOUDFLARE_ACCOUNT_ID=a6a9f59cc2ed7f627d40af5d7eefae0f`):
   - D1 database `attendclear-prod` (replace placeholder UUID in `wrangler.jsonc` `env.production.d1_databases[0].database_id`).
   - Private R2 bucket `attendclear-photos`.
   - Cloudflare Queues `attendclear-outbound-prod` and `attendclear-outbound-prod-dlq`.
2. Apply all migrations (`0001` through `0009`) to `attendclear-prod` (zero Tidepath seed rows).
3. Set production Worker secrets on `attendclear`: `OPENAI_API_KEY` and `TURNSTILE_SECRET` (`0x4AAAAAAGsXmcQ0JO_2nPpl` site key already configured for `attendclear.com,www.attendclear.com`).
4. Deploy `env.production` (`CLOUDFLARE_ENV=production vite build && wrangler deploy`), bind `reply.attendclear.com` catch-all Email Routing rule to `attendclear`, and confirm `GET /api/health` returns `{ ok: true, mode: "product" }`.
5. Cut over custom domains: attach `attendclear.com` and `www.attendclear.com` to `attendclear` (product), keep `demo.attendclear.com` on `attendclear-demo` (demo), and configure permanent `301` redirects from `check.micahberkley.com` and `chiggitycheck.micahberkley.com` to `https://demo.attendclear.com` (or `https://attendclear.com` per preference).
Rollback plan:
- Re-attach `attendclear.com` and `www.attendclear.com` back to `attendclear-demo` and re-bind `reply.attendclear.com` to `attendclear-staging` (zero data loss; takes under 60 seconds).
Approval needed from Micah:
Reply with explicit approval to execute GATE 4 (and confirm whether `check.micahberkley.com` / `chiggitycheck.micahberkley.com` should `301` redirect to `https://attendclear.com` or `https://demo.attendclear.com`).










## REVIEW 1: Claude review of M0 to M8, fixes required before GATE 4, 2026-12-12
From: Claude (Opus), for Micah. Micah approved adding this list.
Reviewed: `production` at `7a179f0`.
Verdict: M0 to M8 are confirmed as reported. Re-run on review: `vitest run --maxWorkers=2` 37/37 pass, `tsc -b` 0 errors, `oxlint` 0 errors. Live checks: attendclear.com, www, check., chiggitycheck. all `200` on v1.9.3; demo.attendclear.com `200` in demo mode; staging.attendclear.com `302` to Access; staging workers.dev `404`. Tenant isolation, magic link sign-in, invites and per-org photo keys hold up in code.
Status: GATE 4 stays HELD until fixes 1 to 8 below are done, each with a test, and logged as `## FIX <n>` entries in this file. Do these before anything else on the Month 1 list.

Fixes required (in this order):
1. **Cross-subdomain CSRF leading to owner takeover (high).** The session cookie is `SameSite=Lax` (`worker/lib/auth.ts:72`), there is no Origin check, and Hono `c.req.json()` parses any Content-Type. demo.attendclear.com is open, is same-site with staging and attendclear.com, and stores uploads with the client's `file.type` (`worker/lib/sheets.ts:92`, `:70`), then serves them as is from `/api/photos/*` (`worker/index.ts:238-255`). An uploaded HTML page can POST `/api/invites` with `role: owner` on behalf of a signed-in owner.
   Fix: reject every POST, PUT, PATCH and DELETE under `/api/` in product mode unless `Origin` (or `Sec-Fetch-Site: same-origin`) matches the request host; require `Content-Type: application/json` on JSON routes; accept uploads only when the bytes are a real JPEG, PNG or HEIC (check magic bytes) and store the content type you detected, never the client's; serve photos with `X-Content-Type-Options: nosniff` and `Content-Disposition: inline`.
   Proof: a test that a cross-origin POST to `/api/invites` gets `403`, and a test that an HTML upload is rejected.
2. **No way to remove a team member.** Only pending invites can be revoked (`worker/index.ts:169`). Sessions slide for 30 days on every use (`worker/lib/auth.ts:134-139`), so a removed staff member keeps access forever.
   Fix: owner-only `DELETE /api/members/:userId` that deletes the membership and revokes all of that user's sessions in the org; block removing the last owner; add it to Settings.
   Proof: test that a removed user's next request gets `401`.
3. **A bare `wrangler deploy` would replace production with an open demo.** The top-level config in `wrangler.jsonc` is named `attendclear` (same as `env.production`), runs `APP_MODE: demo` with no sign-in, binds EMAIL, and produces and consumes `attendclear-outbound-staging`.
   Fix: rename the top-level Worker to something that serves no route (for example `attendclear-local`), drop its queue consumer and EMAIL binding, and make every deploy script and the CI job pass `--env` explicitly.
   Proof: paste `wrangler deploy --dry-run` output for each env.
4. **Private programs are not private.** `programs.is_private` is stored but never read. Hiding is a hardcoded, case-sensitive `program != 'counseling'` (`worker/lib/views.ts:263, 356, 365`; `worker/lib/integrations.ts:38, 60`). A product program named "Counseling" shows in lists, search, kid detail, tracker.csv and audience.csv. `/api/report/evidence/session:<id>` (`worker/index.ts:422-430`) returns names for any session.
   Fix: filter on `is_private` through the programs table everywhere names leave the server, including evidence and every export.
   Proof: test with a private program named "Counseling" that its kids appear in none of those routes.
5. **Inbound family replies are not verified.** `worker/lib/email-messaging.ts:345-435` never compares `message.from` with the family's email on file, and the In-Reply-To fallback searches message ids across all orgs. A forwarded reply address lets anyone mark a follow-up `replied`, which drops the kid off the call list.
   Fix: accept a reply only when the sender matches the family's email (otherwise store it as unverified and leave the follow-up open), and scope the In-Reply-To lookup to the token's org.
   Proof: test that a reply from a different address leaves the follow-up open.
6. **CSV formula injection.** `worker/lib/integrations.ts:25` does not neutralize cells that start with `=`, `+`, `-`, `@`, tab or carriage return. Parent replies go into messages.csv; sheet text and family names go into tracker.csv and audience.csv.
   Fix: prefix those cells with a single quote in every CSV export.
   Proof: test that a cell starting with `=` exports with the quote.
7. **Unsubscribe on GET.** `GET /unsubscribe/:token` (`worker/index.ts:511-514`) changes data, so email link scanners will unsubscribe families silently.
   Fix: GET shows a confirm page with one button; only POST (the RFC 8058 one-click path and that button) unsubscribes.
   Proof: test that GET leaves consent unchanged.
8. **hello@attendclear.com cannot receive mail.** The apex has no MX record, so any reply to hello@ bounces, and DMARC is `p=reject`. The home page footer and family emails show hello@.
   Fix: this is a DNS change, so write it as a GATE with the exact records: an Email Routing rule forwarding hello@attendclear.com to micahberkley@gmail.com (the same destination as Micah's other zones). Do not change DNS until Micah approves.

Smaller items (do after 1 to 8, same session if time allows):
- Add security headers on every response: CSP, `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'`, `Referrer-Policy: strict-origin-when-cross-origin`.
- Turnstile fails open when `TURNSTILE_SECRET` is unset (`worker/lib/turnstile.ts:26`). In product mode, fail closed.
- The old `POST /api/import` (`worker/index.ts:364`) is still mounted in product and skips batch tracking and undo. Remove it in product mode.
- Staff (not only owners) can import, undo imports and export all personal data. Make imports and full exports owner only.
- Restore exists only as a function (`worker/lib/backup.ts:140`). Add an owner-only, staging-only restore path or a documented script, and prove one restore end to end.
- Every `org_id` column defaults to 1. Add a test or lint check that every INSERT into a tenant table names `org_id`.
- The live build status page on workers.dev is public at an unlisted URL and shows this log (account id, Micah's email). Put it behind Access or take it down after launch.

GATE notes from this review:
- GATE 1: Micah to decide. Free managed rules can go on now; Pro is a spending decision.
- GATE 2: copy is accurate. The hero's right half is empty, and there is a blank gap above "Request early access" (the Turnstile slot). Check it on staging before asking again.
- GATE 4: the cutover plan is fine as written. It stays held until fixes 1 to 8 are logged as done.
- QUESTION 1: use a Cloudflare token scoped to AttendClear's Workers, D1, R2 and Queues only, not the account-wide token.

Next: build agent starts FIX 1.

## FIX 1: Cross-subdomain CSRF, Content-Type enforcement, magic-byte photo validation, and safe photo serving, DONE, 2026-12-12
Built:
- Product-mode CSRF guard in `worker/index.ts` (`isSameOriginRequest`) running before auth and route handlers on every `POST`, `PUT`, `PATCH`, and `DELETE` under `/api/*`: requires `Origin` to match `new URL(c.req.url).origin` exactly, or `Sec-Fetch-Site: same-origin` when `Origin` is absent; otherwise returns `403` `csrf_blocked`.
- Product-mode strict `Content-Type` enforcement in `worker/index.ts`: `/api/sheets/upload` requires `multipart/form-data`, all other `POST`/`PUT`/`PATCH` routes under `/api/*` require `application/json`, `DELETE` allows absent or `application/json`, otherwise returns `415` `unsupported_media_type` (with removed `/api/import` exempted so it returns `404`).
- Magic-byte photo validation in `worker/lib/sheets.ts` (`detectImageMime`) for both `demo` and `product` modes: accepts only real JPEG (`FF D8 FF`), PNG (`89 50 4E 47 0D 0A 1A 0A`), or HEIC/HEIF (`ftyp` + HEIC brand, `length >= 12`); rejects HTML/scripts with `400` `invalid_photo`; stores ONLY the detected MIME type and matching `.jpg`/`.png`/`.heic` extension in R2 (never client `file.type`).
- Hardened `GET /api/photos/*` in `worker/index.ts` (both modes): allowlists `image/jpeg`, `image/png`, `image/heic` (returns `415` for any non-image R2 object) and always serves `X-Content-Type-Options: nosniff` and `Content-Disposition: inline`.
Proof:
- `test/review1-security.test.ts` (`FIX 1`): verifies `POST /api/invites` returns `403 csrf_blocked` for `Origin: https://demo.attendclear.com`, `https://evil.example`, `null`, `Sec-Fetch-Site: same-site`, and missing `Origin`; `415 unsupported_media_type` for `Content-Type: text/plain`; `400 invalid_photo` for HTML uploads disguised as `image/jpeg` in both product and demo modes; PNG disguised as `text/html` stored and served as `image/png` with `X-Content-Type-Options: nosniff` and `Content-Disposition: inline`; non-image R2 object rejected with `415`.

## FIX 2: Owner-only team member removal with immediate session revocation, DONE, 2026-12-12
Built:
- Added `removeMember` in `worker/lib/auth.ts` mounted at `DELETE /api/members/:userId` in `worker/index.ts` (product mode): owner-only (`403` for staff), org-scoped (`404` if not in org), blocks removing the last owner (`400 last_owner`), and atomically in `DB.batch` deletes the `memberships` row, revokes all active `sessions_auth` rows for `(org_id, user_id)`, and marks pending `login_tokens` for that user in the org as used.
- Added `api.removeMember` in `src/api.ts` and owner-only member list + `Remove` action with inline confirmation (`Confirm remove` / `Cancel`, hidden for the last owner) in both `src/pages/Settings.tsx` and `src/pages/Team.tsx`.
Proof:
- `test/review1-security.test.ts` (`FIX 2`): owner removes staff member -> `200`, removed staff member's immediate next request to `/api/week` returns `401` and `/api/auth/me` returns `{ authenticated: false }`; staff attempt returns `403`; removing last owner returns `400 last_owner`; cross-org user removal returns `404`.

## FIX 3: Safe top-level wrangler.jsonc and explicit --env on every deploy script and CI job, DONE, 2026-12-12
Built:
- Renamed top-level Worker in `wrangler.jsonc` from `attendclear` to `attendclear-local`, set `workers_dev: false` with no `routes`, removed top-level `send_email` and `queues` bindings, and renamed top-level workflow to `attendclear-sheet-read-local`.
- Updated `package.json`: `deploy` now exits `1` refusing bare deploys; `build:production`, `deploy:demo`, `deploy:staging`, and `deploy:production` all pass explicit `--env <env>`. Updated `.github/workflows/ci.yml` staging deploy step to run `npm run build:staging && npx wrangler deploy --env staging`. Regenerated `worker-configuration.d.ts` via `npm run cf-typegen`.
Proof (`wrangler deploy --dry-run` for bare, `demo`, `staging`, `production`):
- Bare (`npm run build && npx wrangler deploy --dry-run`):
  - Redirected config `dist/attendclear_local/wrangler.json`: `name: "attendclear-local"`, `workers_dev: false`, `routes: null`, `send_email: []`, `queues: { producers: [], consumers: [] }`.
  - Bindings: `SHEET_READ_WORKFLOW`, `DB (chiggitycheck)`, `PHOTOS (chiggitycheck-photos)`, `AI`, `ASSETS`, `APP_MODE ("demo")`. Zero `EMAIL`, zero `OUTBOUND_QUEUE`, zero `ALLOW_RESTORE`.
- `demo` (`npm run build:demo && npx wrangler deploy --env demo --dry-run`):
  - Redirected config: `name: "attendclear-demo"`, `workers_dev: true`, `routes: [{ pattern: "demo.attendclear.com", custom_domain: true }]`, `send_email: []`, `queues: { producers: [], consumers: [] }`.
  - Bindings: `SHEET_READ_WORKFLOW`, `DB (chiggitycheck)`, `PHOTOS (chiggitycheck-photos)`, `AI`, `ASSETS`, `APP_MODE ("demo")`. Total Upload: `1757.27 KiB / gzip: 454.30 KiB`.
- `staging` (`npm run build:staging && npx wrangler deploy --env staging --dry-run`):
  - Redirected config: `name: "attendclear-staging"`, `workers_dev: false`, `routes: [{ pattern: "staging.attendclear.com", custom_domain: true }]`, `send_email: [{ name: "EMAIL" }]`, `queues: attendclear-outbound-staging` (+ DLQ).
  - Bindings: `SHEET_READ_WORKFLOW`, `EMAIL`, `OUTBOUND_QUEUE (attendclear-outbound-staging)`, `DB (attendclear-staging)`, `PHOTOS (attendclear-staging-photos)`, `AI`, `ASSETS`, `APP_MODE ("product")`, `ALLOW_RESTORE ("true")`. Total Upload: `1757.27 KiB / gzip: 454.30 KiB`.
- `production` (`npm run build:production && npx wrangler deploy --env production --dry-run`):
  - Redirected config: `name: "attendclear"`, `workers_dev: false`, `routes: null`, `send_email: [{ name: "EMAIL" }]`, `queues: attendclear-outbound-prod` (+ DLQ).
  - Bindings: `SHEET_READ_WORKFLOW`, `EMAIL`, `OUTBOUND_QUEUE (attendclear-outbound-prod)`, `DB (attendclear-prod)`, `PHOTOS (attendclear-photos)`, `AI`, `ASSETS`, `APP_MODE ("product")` (NO `ALLOW_RESTORE`). Total Upload: `1757.27 KiB / gzip: 454.30 KiB`.

## FIX 4: Enforce programs.is_private everywhere names leave the server, DONE, 2026-12-12
Built:
- Created `worker/lib/privacy.ts` with canonical SQL predicates (`notPrivateKidSql`, `notPrivateSessionSql`, `notPrivateOnlyFamilySql`) and async helpers (`privateProgramKeys`, `isProgramPrivate`) checking `programs.is_private = 1` scoped by `org_id` via `program_id = _p.id` or case-insensitive slug/name match.
- Replaced every hardcoded `program != 'counseling'` check and closed every leak across `worker/lib/views.ts` (`kidList`, `kidDetail`, `familyList`, `familyDetail`, `search`, `mentorList`, `followupItems`, `signupList`, `week`, `report`, `evidence`), `worker/index.ts` (`/api/report/evidence/session:<id>`, `/api/calls` counts, `/api/about`, `scheduled()`), `worker/lib/integrations.ts` (`tracker.csv`, `audience.csv`, `messages.csv`, `calendar.ics`), `worker/lib/sheets.ts`, `worker/lib/printable.ts`, `worker/lib/signups.ts`, `worker/lib/edits.ts`, `worker/lib/followups.ts`, and `worker/lib/scenario.ts`.
Proof:
- `test/review1-security.test.ts` (`FIX 4`): creates a private program named `"Counseling"` (`is_private = 1`) with kid `"Secret Child"` (private-only family `"Shadow"` / `"Hidden Parent"`), confirmed session, attendance, followup, and message; verifies `404` on `/api/kids/:id` and `/api/families/:id`, zero leakage across all 16 list/search/calls/roster/evidence/CSV/ICS endpoints, aggregate-only redaction on `/api/report/evidence/session:<id>`, and `locked: true` on `GET /api/report`.

## FIX 5: Verify inbound family reply sender and scope In-Reply-To to token org, DONE, 2026-12-12
Built:
- Updated `worker/lib/email-messaging.ts` (`extractEmailAddress`, `handleInboundEmail`): requires a valid `f-<token>@...` match in `email_reply_routes` (immediately rejecting unknown recipients without cross-org `messages` lookup); scopes any `In-Reply-To`/`References` thread fallback strictly to `route.org_id`; compares normalized `message.from` against the family's `email` on file.
- Unverified senders are stored in `messages` and `message_events` with `status = 'unverified'` (`'unverified'` added to `MessageEvent['status']` in `shared/types.ts` and `src/pages/Calls.tsx`), leaving `followups.status` open/sent and writing no `contacts` row.
Proof:
- `test/review1-security.test.ts` (`FIX 5`) + `test/email-messaging.test.ts`: reply to valid token from a different address stores `status = 'unverified'`, leaves `followups.status = 'sent'`, writes 0 `contacts` rows; cross-org `In-Reply-To` without a valid org token calls `message.setReject('Unknown recipient')`; verified family sender marks `replied` normally.

## FIX 6: CSV formula injection neutralization across all exports, DONE, 2026-12-12
Built:
- Exported `csvCell` in `worker/lib/integrations.ts` prefixing any cell matching `/^[=+\-@\t\r]/` with a single quote (`'`) before RFC 4180 CSV quoting, used across all CSV exports (`tracker.csv`, `hours.csv`, `messages.csv`, `audience.csv`).
Proof:
- `test/review1-security.test.ts` (`FIX 6`): unit tests `csvCell` for `=`, `+`, `-`, `@`, `\t`, `\r` and integration tests `/api/export/messages.csv` and `/api/export/audience.csv` with `=CMD|'/C calc'!A0`, `=HYPERLINK(...)`, and `+Bad Guardian`.

## FIX 7: Unsubscribe strictly on POST (read-only GET confirmation page), DONE, 2026-12-12
Built:
- Added read-only `lookupUnsubscribeToken` and `renderUnsubscribeConfirmHtml` in `worker/lib/email-messaging.ts`, rendering a clean one-button `<form method="POST" action="/unsubscribe/:token">` page on `GET /unsubscribe/:token` without mutating D1.
- `POST /unsubscribe/:token` in `worker/index.ts` performs the unsubscribe, returning HTML when `Accept` includes `text/html` (human button) and JSON `{ ok: true }` otherwise (RFC 8058 one-click).
Proof:
- `test/review1-security.test.ts` (`FIX 7`) + `test/email-messaging.test.ts`: confirms `GET /unsubscribe/:token` leaves `families.email_unsubscribed_at` NULL and renders the POST form, while `POST` sets `email_unsubscribed_at` and suppresses subsequent sends.

## FIX 8: hello@attendclear.com inbound mail routing (staged as GATE 5; ZERO DNS changes), DONE, 2026-12-12
Built:
- Audited live DNS (no apex MX record; apex TXT `"v=spf1 include:_spf.mx.cloudflare.net ~all"`; `_dmarc` `"v=DMARC1; p=reject;"`; `reply.attendclear.com` Email Routing unchanged) and documented exact apex MX + Email Routing custom address rule in `## GATE 5` below. Zero DNS modifications made.

## GATE 5: Enable Cloudflare Email Routing for hello@attendclear.com -> micahberkley@gmail.com, 2026-12-12
Status: HELD (zero DNS changes made; awaiting Micah's explicit approval)
Current verified DNS on `attendclear.com`:
- Apex (`attendclear.com`): NO `MX` records (mail sent to `hello@attendclear.com` bounces).
- Apex `TXT`: `"v=spf1 include:_spf.mx.cloudflare.net ~all"` (already allows Cloudflare Email Routing).
- `_dmarc.attendclear.com` `TXT`: `"v=DMARC1; p=reject;"`.
- `reply.attendclear.com`: existing subdomain Email Routing MX records (`route1/2/3.mx.cloudflare.net`) bound to catch-all Worker for family replies (left completely untouched).
Exact DNS & Email Routing changes when approved:
1. Enable Cloudflare Email Routing on apex `attendclear.com`, which adds the 3 apex MX records:
   - `MX attendclear.com -> route1.mx.cloudflare.net` (priority `69` / Cloudflare assigned)
   - `MX attendclear.com -> route2.mx.cloudflare.net` (priority `34` / Cloudflare assigned)
   - `MX attendclear.com -> route3.mx.cloudflare.net` (priority `22` / Cloudflare assigned)
2. Add one Email Routing custom address rule on `attendclear.com`:
   - Custom address: `hello@attendclear.com`
   - Action: `Send to an email` -> `micahberkley@gmail.com` (verified destination address)
   - Catch-all on apex: keep `Drop` (do not forward arbitrary apex addresses).
   - Leave `reply.attendclear.com` catch-all Worker rule completely untouched.
Rollback plan:
- Disable or delete the `hello@attendclear.com` Email Routing rule and remove the 3 apex MX records in Cloudflare Dashboard -> Email -> Email Routing (takes seconds; `reply.attendclear.com` unaffected).
Approval needed from Micah:
Reply with explicit approval to enable apex Email Routing and forward `hello@attendclear.com` to `micahberkley@gmail.com`.

## HARDENING: All 7 smaller items from REVIEW 1 + GATE 2 Home page polish, DONE (staging), 2026-12-12
Built:
1. **Security headers on every response**: Added `applySecurityHeaders` global middleware + error wrapper in `worker/index.ts` and `public/_headers` for Cloudflare Static Assets (`Content-Security-Policy` with `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`).
2. **Turnstile fail-closed in product mode**: Updated `worker/lib/turnstile.ts` so unset `TURNSTILE_SECRET` throws `403 turnstile_failed` in product mode (only `demo` skips).
3. **Removed legacy `POST /api/import` in product mode**: Moved `POST /api/import` inside `if (mode === 'demo')` in `worker/index.ts` (returns `404` in product mode).
4. **Owner-only imports, undo, and full personal-data exports**: Enforced `requireOwner` (`403` for staff in product mode) on `POST /api/imports/preview`, `POST /api/imports/commit`, `GET /api/imports`, `POST /api/imports/:id/undo`, `GET /api/export/:name`, and `GET /api/calendar.ics`; hid `Import CSV` button for non-owners in `src/pages/Settings.tsx`.
5. **Owner-only, staging-only backup restore**: Added `POST /api/org/backups/restore` gated by `ALLOW_RESTORE === 'true'` (set ONLY in `env.staging.vars`; returns `404` in production/demo) and `owner` role (`403` for staff), hardened `restoreOrgBackup` in `worker/lib/backup.ts` against UNIQUE collisions on re-restore, and added documented CLI helper `scripts/restore-backup.mjs`.
6. **Static tenant `org_id` INSERT guard**: Added Vitest static scan across all `worker/**/*.ts` (excluding `worker/seed/`) in `test/review1-security.test.ts` confirming every `INSERT` into a tenant table explicitly names `org_id`.
7. **Live status board privacy**: Coordinator already scrubbed/secured the live status board so account IDs and personal emails are not publicly exposed.
8. **GATE 2 Home page polish**: Converted `.home-hero` in `src/pages/Home.tsx` + `src/styles.css` to a balanced 2-column desktop layout (`1.12fr / 0.88fr`, collapsing cleanly at `<= 960px`) with a restrained Apple/Airbnb product preview card (`Oakridge Youth`: sheet photo -> Spanish check-in draft -> `91%` quarter attendance linked to photos; zero Fraunces, zero dashes, zero Tidepath/Marisol names). Updated `src/components/Turnstile.tsx` (`appearance: 'interaction-only'`, `failed` collapse, `.turnstile-box:empty { display: none; }`) to eliminate the blank gap above "Request early access".
Proof:
- `npm run lint`: 0 errors.
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: 0 errors.
- `npm test` (`vitest run --maxWorkers=2`): 12 test files passed, **45/45 tests passed** in 33.46s (including all 8 tests in `test/review1-security.test.ts`).
- Visual & HTTP QA (`@qa-2` + `@architect-2`): updated screenshots captured and visually verified under `reports/checkpoints/M8/` (`home-1440.png`, `home-375.png`, `settings-members-1440.png`) — 0 console/page errors, 0px horizontal overflow, 14px textarea-to-button gap (`turnstileHeight: 0`), security headers confirmed on static assets, JSON API routes, and error responses.
- Staging deploy: `npm run deploy:staging` deployed `attendclear-staging` Version ID `60bea377-5376-4b72-abb3-e1001ad8b2c0` (Worker startup time: 8 ms, custom domain `staging.attendclear.com`).
- Live endpoint checks (production and demo untouched):
  - `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access (`theaimogul.cloudflareaccess.com`)
  - `https://attendclear.com` -> `HTTP/2 200` untouched
  - `https://www.attendclear.com` -> `HTTP/2 200` untouched
  - `https://check.micahberkley.com` -> `HTTP/2 200` untouched
  - `https://chiggitycheck.micahberkley.com` -> `HTTP/2 200` untouched
  - `https://demo.attendclear.com` -> `HTTP/2 200` untouched
Next: All `REVIEW 1` fixes (FIX 1 to FIX 8), hardening items, and GATE 2 polish are complete and staged (`v2.0.0-rc.2` on `production`). Await Micah's approval on GATEs 1 to 5 before production cutover or DNS changes.

## RC.3: Invite-only pilot gate (`ALLOW_SELF_SIGNUP`), DONE (staging), 2026-12-12
Commit: v2.0.0-rc.3 on production (pushed: yes)
Built:
- Configured `ALLOW_SELF_SIGNUP` in `wrangler.jsonc` (`"true"` in `env.staging.vars`, `"false"` in `env.production.vars`, omitted/fail-closed on top-level and `demo`), regenerated `worker-configuration.d.ts` via `npm run cf-typegen`, and typed `ALLOW_SELF_SIGNUP?: string` in `worker/lib/util.ts`.
- Exported fail-closed `isSelfSignupEnabled(env)` (`env.ALLOW_SELF_SIGNUP === 'true'`) in `worker/lib/auth.ts`, exposed `allow_self_signup` on `GET /api/config/public` (`shared/types.ts`, `worker/index.ts`), rejected non-empty `org_name` on `POST /api/auth/request-link` with `403 self_signup_disabled` before inserting `login_tokens` or sending email, and added defense-in-depth `403 self_signup_disabled` on `POST /api/auth/verify` for any token with `pending_org_name` before creating users or organizations. Returning member sign-in and `/api/invites/{preview,accept}` remain fully enabled when `ALLOW_SELF_SIGNUP=false`.
- Added shared cached `loadPublicConfig()` in `src/api.ts` (reused by `Turnstile.tsx`) and gated `src/pages/SignIn.tsx`: defaults fail-closed to sign-in only, hides the org-creation toggle when `allow_self_signup` is false, and links `"Setting up a new program?"` to `/early-access` (`"Request early access"`). Staging toggle remains unchanged when `allow_self_signup` is true.
- Added executable pilot provisioning CLI `scripts/provision-pilot-org.mjs` (`--env staging|production`, `--name`, `--owner-email`, `--time-zone`, `--fy-start`, `--host`, `--dry-run`) with input validation, single-quote SQL escaping, `execFileSync` Wrangler invocation (no shell interpolation), unique slug generation, and 32-byte random owner invite token stored ONLY as SHA-256 hex in `invites` (7-day expiry, `role='owner'`).
Proof:
- `npm run lint`: 0 errors (0 warnings on all new/modified code).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: 0 errors.
- `npm test` (`vitest run --maxWorkers=2`): 12 test files passed, **49/49 tests passed** in 24.38s (including fail-closed `ALLOW_SELF_SIGNUP` coverage for `'false'`, `undefined`, and `''`, defense-in-depth `/api/auth/verify` rejection, returning sign-in, provisioned owner invite acceptance, and `'true'` self-signup in `test/auth.test.ts`).
- `npm run build:staging`, `npm run build:production`, and `node scripts/provision-pilot-org.mjs --name "Miami Youth Pilot" --owner-email "director@example.org" --env production --dry-run`: all succeeded cleanly.
- Staging deploy: `npm run deploy:staging` deployed `attendclear-staging` Version ID `90c0a6a5-8b8c-471e-a5d9-52388ee2b0bd` (Worker startup time: 15 ms, `env.ALLOW_SELF_SIGNUP="true"`, custom domain `staging.attendclear.com`).
- Live endpoint checks (production and demo untouched):
  - `https://staging.attendclear.com` -> `HTTP/2 302` to Cloudflare Access (`theaimogul.cloudflareaccess.com`)
  - `https://attendclear.com` -> `HTTP/2 200` untouched
  - `https://www.attendclear.com` -> `HTTP/2 200` untouched
  - `https://check.micahberkley.com` -> `HTTP/2 200` untouched
  - `https://chiggitycheck.micahberkley.com` -> `HTTP/2 200` untouched
  - `https://demo.attendclear.com` -> `HTTP/2 200` untouched
Next: Production launch remains gated on Micah's approval of GATEs 1 to 5; pilot nonprofits can be provisioned via `scripts/provision-pilot-org.mjs` once production D1 is live.


## REVIEW 2: Claude re-review of FIX 1 to 8 and HARDENING, fixes required before GATE 4, 2026-12-12
From: Claude (Opus), for Micah. Micah approved adding this list.
Reviewed: `production` at `cf6978f` (v2.0.0-rc.2). `bd72857` (rc.3, ALLOW_SELF_SIGNUP) landed during the review and touches none of the code below except `worker/lib/auth.ts`; line numbers here are from `bd72857`.
Re-run on review: `vitest run --maxWorkers=2` 45/45 pass, `tsc -b` 0 errors, `oxlint` 0 errors. Staging `attendclear-staging` version `60bea377` live, `staging.attendclear.com` `302` to Access. attendclear.com, www, check., chiggitycheck., demo all `200`, last deployed before rc.2 (untouched).
Verdict: FIX 1, 3, 5, 6, 7 hold up. FIX 2 is partial. FIX 4 is broken. GATE 5 text misstates the live email routing.
Status: GATE 4 stays HELD until R2-1 to R2-5 are done, each with a test, and logged as `## FIX R2-<n>` entries in this file.

Fixes required (in this order):
1. **Private program names leak to staff through the sheet routes (high).** `GET /api/sheets/:id/image.svg` (`sheetSvg`, `worker/lib/scenario.ts:212`) draws every `attendance.raw_text` with no privacy filter. `GET /api/sheets/:id/status` (`getSheetStatus`, `worker/lib/sheets.ts:551`) and `POST /api/sheets/:id/read` return the stored read with names and `photo_url`, and `GET /api/photos/<key>` serves the photo of the paper sheet. Session ids are sequential and `/api/week` returns private session ids. Exploit: staff takes a counseling session id and GETs its `image.svg`.
   Fix: every sheet, read, status, evidence and photo route checks the session's program through `worker/lib/privacy.ts` and returns `404` when the caller may not see it.
   Proof: test that staff get `404` on image.svg, status, read and the photo for a session in a private program.
2. **Staff can move a kid in or out of a private program (high).** `PATCH /api/kids/:id` with `program_id` (`editKid`, `worker/lib/edits.ts:99`) has no role or privacy check. Staff can move a private kid into a public program and then read the full kid and family record, or hide a public kid.
   Fix: changing `program_id` (and the `program` text) is owner only, and a kid in a private program is `404` for anyone who may not see that program, for reads and edits alike.
   Proof: test that staff get `403` or `404` moving a private kid, and that the kid stays private.
3. **A removed member can come back, and invites can overwrite roles (medium).** `removeMember` (`worker/lib/auth.ts:421`) does not revoke pending invites for that email. `acceptInvite` (`worker/lib/auth.ts:467`, upsert at `:499`) overwrites the existing role, so an old owner invite turns staff into an owner.
   Fix: removing a member also revokes every pending invite for that email in the org. Accepting an invite never raises an existing member's role (or refuses if already a member).
   Proof: test that a second invite link fails after removal, and that a staff member accepting a stale owner invite stays staff.
4. **The last-owner check races (medium).** The owner count is read, then the delete runs as a separate step (`worker/lib/auth.ts:421-450`). Two owners removing each other at once both succeed and the org has no owner.
   Fix: make the membership DELETE itself conditional, for example `DELETE ... WHERE org_id=? AND user_id=? AND (role <> 'owner' OR (SELECT COUNT(*) FROM memberships WHERE org_id=? AND role='owner') > 1)`, and treat zero rows changed as `400 last_owner`.
   Proof: test that the conditional delete refuses the last owner.
5. **`/api/live` leaks private kids (medium).** `liveSummary` (`worker/lib/edits.ts:13-22`) returns the latest sign-up's kid and guardian names from `raw_json` with no privacy filter.
   Fix: skip rows whose kid or program is private for the caller.
   Proof: test that a private sign-up does not appear in `/api/live` for staff.
6. **QUESTION 2 for Micah, do not decide it yourself: who sees private programs?** Today no role can see them, owners included, and private kids are left off printed rosters (`worker/lib/sheets.ts:167`, `worker/lib/printable.ts:148, 224`), so a counseling sheet can never be matched to its kids. Claude's recommendation to Micah is owners only. Fixes 1, 2 and 5 apply whatever the answer is, because staff must not see private programs either way. Log the answer here when Micah gives it.

Smaller items (after 1 to 5):
- ICS injection: org, program and site names go into the calendar file unescaped (`worker/lib/integrations.ts:84, 91, 97`). Escape `\`, `;`, `,` and line breaks per RFC 5545 and fold long lines.
- `hours.csv` (`worker/lib/integrations.ts:52-54`) has no privacy filter, and mentor notes can name kids. Filter it like the other exports.
- Printed sheets keep roster names in `roster_json` after a program is made private (`worker/lib/printable.ts`). Filter on read.
- Restore is gated only by `ALLOW_RESTORE`. Add a hard refusal when `APP_MODE` is product and the env is production, and a test that reads `env.production` from `wrangler.jsonc` and fails if `ALLOW_RESTORE` is set. The backup checksum is a plain sha256 (`worker/lib/backup.ts`) and `photo_key` is restored as given, so a crafted payload can point at another org's photo: require `photo_key` to start with the target org's prefix.
- `extractEmailAddress` (`worker/lib/email-messaging.ts:385`) takes the first `<...>` it finds. It is safe only because it receives the envelope sender. Add a comment and a test so the From header is never passed to it.
- The org_id static test (`test/review1-security.test.ts:588-625`) checks only that INSERTs name `org_id`. Extend it to `REPLACE INTO`, INSERTs with no column list, and UPDATE and DELETE statements on tenant tables having `org_id` in the WHERE.
- Add `Strict-Transport-Security` and `Permissions-Policy` to the security headers and `public/_headers`.
- Home page at 1440: the early access card fills only the left two thirds. Make it full width or center it.

GATE notes:
- **GATE 2 (home page):** Claude recommends approval. Desktop and phone screenshots look right.
- **GATE 4 (launch):** still HELD. Besides R2-1 to R2-5, `env.production` in `wrangler.jsonc` has a placeholder `database_id`, and its name is `attendclear`, the Worker serving attendclear.com today in demo mode, so a production deploy replaces the live site. The GATE 4 plan must say that out loud, and list what moves where (attendclear.com, www, check.micahberkley.com, chiggitycheck.micahberkley.com, demo).
- **GATE 5 (hello@):** the write-up says "Catch-all on apex: keep Drop". That is wrong. The zone's Email Routing catch-all is enabled and sends all mail on attendclear.com to the `attendclear-staging` Worker, and that is how family replies on reply.attendclear.com arrive today (one rule "AttendClear inbound family replies (staging)" plus the catch-all, both to the staging Worker; routing status is `misconfigured` because the apex has no MX). Rewrite GATE 5: add the hello@attendclear.com literal rule to micahberkley@gmail.com and the apex MX records, and do NOT change the catch-all. Also add to GATE 4: at launch the reply routing must move from `attendclear-staging` to the production Worker.
- **Status board (HARDENING item 7):** it was taken down (`ac-live-89c3a15e.micahberkley.workers.dev` returns `404`), not scrubbed. The Worker `ac-live-89c3a15e` still exists. Say which one you meant, and delete the Worker only with Micah's OK.

## FIX R2-1: Close private-program leaks across sheet, photo, evidence, printable, and week routes, DONE, 2026-12-12
Built:
- Centralized private-program authorization in `worker/lib/privacy.ts` (`canSeePrivate(mode, role)`, `isSessionPrivate`, `isKidPrivate`, `isFamilyPrivateOnly`, `isFollowupPrivate`, `notPrivateHoursSql`) implementing Micah's confirmed **Owners only** policy (`mode === 'product' && role === 'owner'`; staff/non-owners and demo mode always get `false`).
- Enforced `404` when `!canSeePrivate(mode, role)` on every private session/sheet/photo/evidence route: `GET /api/sheets/:id/image.svg` (`worker/lib/scenario.ts`), `GET /api/sheets/:id/status`, `POST /api/sheets/:id/read`, `POST /api/sheets/:id/read-workflow` + `SheetReadWorkflow` (`worker/workflows/sheet-read.ts`), `POST /api/sheets/:id/confirm`, `GET /api/report/evidence/session:<id>`, and `GET /api/photos/*` (validates `sessions.photo_key` ownership and privacy BEFORE streaming from R2, rejecting private or unlinked session photos with `404`).
- Updated `GET /api/week` (`worker/lib/views.ts`) to omit private-program session IDs (and private activity feed links) for non-owners, and threaded `includePrivate` across `views.ts`, `sheets.ts`, `printable.ts`, `integrations.ts`, `org.ts`, `email-messaging.ts`, and `worker/index.ts` so product-mode owners CAN view, print rosters, match QR/walk-in sheets, edit, and export private programs while staff sees zero private-program data and demo redaction stays untouched.
Proof:
- `test/review2-security.test.ts` (`R2-1 & Item 6`) + `test/review1-security.test.ts` (`FIX 4`): proves staff gets `404` on `image.svg`, `status`, `read`, `read-workflow`, `confirm`, `evidence/session:<id>`, private R2 photo, unlinked R2 photo, and private printed sheet; staff gets `200` on public photo; `/api/week` omits private session ID for staff and includes it for owner; owner gets `200` on all private routes, prints a private-program roster containing `"Hidden Camper"`, and matches a QR-linked private sheet via `matchRosterStep(..., true)` at `0.99`; demo mode keeps `"Counseling"` locked (`locked: true`).

## FIX R2-2: Restrict program changes to owners and block staff edits/exits on private kids, DONE, 2026-12-12
Built:
- Updated `PATCH /api/kids/:id` (`editKid` in `worker/lib/edits.ts`): checks kid privacy first (`404` if kid is in a private program and caller cannot see private programs), rejects ANY `program_id` or `program` change by non-owners with `403 owner_only` (even between two public programs), and blocks non-owner assignment into a private program.
- Updated `POST /api/kids/:id/exit` and `POST /api/kids` (`worker/lib/roster.ts`): returns `404` when staff tries to exit a private kid or attach to a private-only family, and `403 owner_only` when staff tries to create a kid directly in a private program.
- Hardened `PATCH /api/attendance/:id`, `PATCH /api/sessions/:id/attendance`, `PATCH /api/families/:id`, `POST /api/families/:id/consent`, and all `/api/followups/:id/*` mutations to return `404` on private sessions/kids/families/followups for non-owners.
Proof:
- `test/review2-security.test.ts` (`R2-2`): proves staff gets `404` moving/editing/exiting a private kid or modifying private attendance/sessions, gets `403 owner_only` changing a public kid's `program_id` or `program` text (to private OR another public program) or creating a kid in a private program, verifies the private kid remains in `"Counseling"` (`active`) in D1, and confirms owners can move programs (`200`).

## FIX R2-3: Revoke pending invites on member removal and prevent stale invites from elevating roles, DONE, 2026-12-12
Built:
- Updated `removeMember` in `worker/lib/auth.ts` to revoke all pending unaccepted `invites` for that user's email in the org (`UPDATE invites SET revoked_at = ? WHERE org_id = ? AND lower(email) = lower(?) AND accepted_at IS NULL AND revoked_at IS NULL`) alongside `sessions_auth` and `login_tokens` in `DB.batch`.
- Updated `acceptInvite` in `worker/lib/auth.ts` from `ON CONFLICT(user_id, org_id) DO UPDATE SET role = excluded.role` to `ON CONFLICT(user_id, org_id) DO NOTHING`, then reads and returns the actual stored `memberships.role` so a stale owner invite can never elevate an existing staff member.
Proof:
- `test/review2-security.test.ts` (`R2-3 & R2-4`): proves (a) inviting the same email twice, accepting #1, removing the member, then attempting to accept #2 fails with `400`; (b) inviting the same email as both `owner` and `staff`, accepting `staff` first, then accepting the stale `owner` invite keeps `memberships.role === 'staff'` and returns `role: 'staff'`.

## FIX R2-4: Atomic conditional DELETE protecting the last organization owner, DONE, 2026-12-12
Built:
- Replaced the non-atomic read-then-delete last-owner check in `removeMember` (`worker/lib/auth.ts`) with a single conditional SQL statement: `DELETE FROM memberships WHERE org_id = ? AND user_id = ? AND (role <> 'owner' OR (SELECT COUNT(*) FROM memberships WHERE org_id = ? AND role = 'owner') > 1)`.
- When `changes === 0`, distinguishes `400 last_owner` (membership still present; zero sessions/tokens/invites revoked) from `404 not_found` (not a member).
Proof:
- `test/review2-security.test.ts` (`R2-3 & R2-4`) + `test/review1-security.test.ts` (`FIX 2`): proves removing the sole owner returns `400 last_owner` and leaves their membership and active session working (`200` on `/api/week`), while adding a second owner allows removing one (`200`) and then blocks removing the remaining owner (`400 last_owner`).

## FIX R2-5: Filter private-program sign-ups out of /api/live for non-owners, DONE, 2026-12-12
Built:
- Updated `liveSummary` in `worker/lib/edits.ts` to accept `includePrivate` (wired from `worker/index.ts` `GET /api/live` and all edit ripples). When `!includePrivate`, excludes sign-ups linked to private kids AND sign-ups whose `raw_json` `program_id` or `program` resolves to a private program from both `signups` count and `last_signup`.
Proof:
- `test/review2-security.test.ts` (`R2-5`): inserts an older public sign-up (`Public SignUp`) and a newer private-program sign-up (`Confidential Client`, `Counseling`); verifies staff calling `GET /api/live` receives `last_signup.kid === 'Public SignUp'`, `signups === 1`, and zero occurrences of `Confidential` / `Secret Guardian`, while owner receives `Confidential Client` and `signups === 2`.

## ANSWER TO REVIEW 2 ITEM 6: Private-program visibility policy confirmed, 2026-12-12
Decision from Micah (confirmed 2026-12-12):
- **Owners only.** In product mode, organization owners (`role === 'owner'`) can view, print rosters, match sheets, edit, and export private programs; `staff` and other non-owner roles cannot see private programs anywhere (`404` on single resources, filtered out of all lists, search, `/api/live`, `/api/week`, printed rosters, and exports).
- Public demo mode (`APP_MODE=demo`) keeps its existing redaction behavior untouched (`canSeePrivate('demo', ...) === false`, Counseling remains locked/hidden).
Proof:
- Implemented centrally in `worker/lib/privacy.ts` (`canSeePrivate`) and verified end-to-end for owner, staff, and demo roles in `test/review2-security.test.ts` (`R2-1 & Item 6`, `R2-2`, `R2-5`) and `test/review1-security.test.ts` (`FIX 4`).

## REVIEW 2 HARDENING: All 8 smaller items + Status Board clarification, DONE (staging), 2026-12-12
Built:
1. **ICS escaping & RFC 5545 line folding (`worker/lib/integrations.ts`)**: Added `icsEscape` (`\`, `;`, `,`, `\r\n`/`\n` -> `\\`, `\;`, `\,`, `\n`) across `PRODID`, `X-WR-CALNAME`, `X-WR-TIMEZONE`, `SUMMARY`, `LOCATION`, and `DESCRIPTION`, and `icsFoldLine` folding every content line to `<= 75` UTF-8 octets with CRLF + single-space continuation.
2. **`hours.csv` privacy filter (`worker/lib/integrations.ts`, `worker/lib/privacy.ts`)**: Added `notPrivateHoursSql` filtering out hours rows linked to private programs or private sessions whenever `!includePrivate`, keeping `GET /api/export/hours.csv` owner-only (`403` for staff) and filtering private hours in demo/non-private contexts.
3. **Printed sheets `roster_json` filtering on read (`worker/lib/printable.ts`)**: `listPrintableSheets` and `getPrintableSheet` now filter out sheets belonging to private programs (404 / omitted for staff) AND filter `roster_json` entries on read to strip any kid who has since been moved into a private program.
4. **Hard production restore refusal, `wrangler.jsonc` guard, and `photo_key` prefix validation (`wrangler.jsonc`, `worker/lib/util.ts`, `worker/index.ts`, `worker/lib/backup.ts`)**: Added `ENV_NAME` (`demo` / `staging` / `production`) to `wrangler.jsonc` (regenerated `worker-configuration.d.ts`); `POST /api/org/backups/restore` hard-refuses with `404` if `ALLOW_RESTORE !== 'true'`, `ENV_NAME === 'production'`, or hostname is `attendclear.com` / `www.attendclear.com`; `restoreOrgBackup` validates every session's `photo_key` (and `/api/photos/` URL) starts with `org/${targetOrgId}/` with no path traversal (`400 invalid_photo_key`) before writing any rows.
5. **`extractEmailAddress` envelope-only safety (`worker/lib/email-messaging.ts`)**: Documented both on `extractEmailAddress` and at the `handleInboundEmail` call site that ONLY the trusted SMTP envelope sender (`message.from`), never attacker-controlled `parsed.from`, may be passed; added spoofing regression test.
6. **Extended static `org_id` SQL guard (`test/review1-security.test.ts`, `worker/index.ts`, `worker/lib/auth.ts`)**: Extended `Hardening #6` with a balanced template-literal `.prepare(...)` scanner covering `INSERT`, `REPLACE INTO`, forbidding columnless inserts/replaces, and requiring `org_id` in the `WHERE` clause of every `UPDATE` and `DELETE` on tenant tables (also added `WHERE org_id = 1` to demo `DELETE FROM scenarios` in `worker/index.ts` and `AND org_id = ?` to `resolveSession` sliding update in `worker/lib/auth.ts`).
7. **Additional security headers (`worker/index.ts`, `public/_headers`)**: Added `Strict-Transport-Security: max-age=31536000; includeSubDomains` (on HTTPS responses + `public/_headers`) and `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=()`.
8. **Home page 1440px early access card (`src/pages/Home.tsx`, `src/styles.css`)**: Upgraded `.home-ea` to a full-width balanced 2-column grid matching the 1056px width of the cards above it (intro + 3 pilot benefits on the left, form on the right, stacking cleanly to 1 column at `<= 960px` with zero horizontal overflow).
9. **Status board (`ac-live-89c3a15e`) clarification**: The live build status Worker `ac-live-89c3a15e` still exists; its root `/` intentionally returns `404` while the unlisted `/v/<token>` route serves the scrubbed board (no account IDs or personal emails). Per Micah's decision, keep `ac-live-89c3a15e` running until GATE 4 launch cutover, then delete the Worker and its KV namespace.
Proof:
- `npm run lint`: 0 errors (40 pre-existing warnings; 0 new warnings).
- `npm run typecheck` (`tsc -b`) and `npx tsc -p test/tsconfig.json --noEmit`: 0 errors.
- `npm test` (`vitest run --maxWorkers=2`): 13 test files passed, **60/60 tests passed** (`test/review2-security.test.ts` 11 tests + `test/review1-security.test.ts` 8 tests + all 11 prior suites).
- `npm run build:staging` & `npm run deploy:staging`: succeeded cleanly (`attendclear-staging` Version ID `a8ba922b-7a33-425f-8b9a-2c6562ff52f9`). Updated Home screenshots captured and visually verified at 1440px and 375px (`reports/checkpoints/M8/home-1440.png`, `reports/checkpoints/M8/home-375.png` — `eaWidth === whoWidth === 1056` at 1440px, `overflow: 0` at both 1440px and 375px, zero console errors, zero Fraunces/Tidepath/Marisol/dash punctuation).
- Live endpoints verified untouched: `staging.attendclear.com/api/health` -> HTTP 302 (Cloudflare Access); `attendclear.com`, `www.attendclear.com`, `check.micahberkley.com`, `chiggitycheck.micahberkley.com`, `demo.attendclear.com/api/health` -> HTTP 200.
- Release: `v2.0.0-rc.4` on `production` (staging-only deploy; zero production deploys, zero DNS changes).

## GATE 4 (UPDATED): Production launch cutover, 2026-12-12
Status: HELD (no production D1/R2/Queues provisioned; live `attendclear.com` and `check.micahberkley.com` untouched)
Critical blast-radius disclosure:
- `env.production` in `wrangler.jsonc` is named **`attendclear`**, which is the **exact Worker name currently serving the live demo on `attendclear.com`**. Running `wrangler deploy --env production` will **replace the live demo Worker in place** with the product app (`APP_MODE: "product"`, `ALLOW_SELF_SIGNUP: "false"`, `ENV_NAME: "production"`).
- `env.production.d1_databases[0].database_id` is currently a placeholder (`00000000-0000-0000-0000-000000000000`) and MUST be replaced with the real `attendclear-prod` D1 UUID before deploying.
Exact domain, Worker, and Email Routing moves at cutover:
1. Provision production Cloudflare resources:
   - Create D1 database `attendclear-prod` and put its real `database_id` into `wrangler.jsonc` `env.production`.
   - Create private R2 bucket `attendclear-photos`.
   - Create Cloudflare Queues `attendclear-outbound-prod` and `attendclear-outbound-prod-dlq`.
   - Apply all migrations (`0001` through `0009`) to `attendclear-prod` (zero Tidepath demo rows).
   - Set production Worker secrets on `attendclear`: `OPENAI_API_KEY` and `TURNSTILE_SECRET`.
2. Deploy `attendclear` (`npm run deploy:production` -> `CLOUDFLARE_ENV=production vite build && wrangler deploy --env production`) and verify `GET /api/health` returns `{ ok: true, mode: "product" }`.
3. Domain mapping:
   - `attendclear.com` -> **`attendclear`** (product app + product home page; replaces live demo).
   - `www.attendclear.com` -> **`attendclear`** (product app + product home page).
   - `demo.attendclear.com` -> **`attendclear-demo`** (stays on live interactive demo; already live and bound to `chiggitycheck`).
   - `check.micahberkley.com` -> permanent `301` redirect to `https://demo.attendclear.com` (or `https://attendclear.com` per Micah's preference).
   - `chiggitycheck.micahberkley.com` -> permanent `301` redirect to `https://demo.attendclear.com` (or `https://attendclear.com` per Micah's preference).
   - `staging.attendclear.com` -> **`attendclear-staging`** (stays behind Cloudflare Access for staging).
4. Email Routing cutover:
   - Move the `attendclear.com` Email Routing catch-all and `"AttendClear inbound family replies (staging)"` rule from **`attendclear-staging`** to **`attendclear`** (production Worker) so live family replies on `f-<token>@reply.attendclear.com` route to production D1.
   - Keep the literal `hello@attendclear.com` -> `micahberkley@gmail.com` rule (from GATE 5) untouched.
5. Post-cutover cleanup:
   - Delete temporary build status Worker **`ac-live-89c3a15e`** and its KV namespace once launch cutover is verified healthy.
Rollback plan:
- Re-deploy `attendclear-demo` / re-attach `attendclear.com` & `www.attendclear.com` to the demo Worker, and re-bind Email Routing catch-all back to `attendclear-staging` (takes under 60 seconds, zero data loss).
Approval needed from Micah:
- Explicit approval to execute GATE 4 (and confirm `301` target for `check.micahberkley.com` and `chiggitycheck.micahberkley.com`).

## GATE 5 (UPDATED): Enable inbound email for hello@attendclear.com -> micahberkley@gmail.com, 2026-12-12
Status: HELD (zero DNS or Email Routing changes made; awaiting Micah's explicit approval)
Accurate current live Email Routing & DNS state on `attendclear.com`:
- The zone's Email Routing **catch-all rule is ENABLED** and sends unmatched mail to the **`attendclear-staging`** Worker (alongside the `"AttendClear inbound family replies (staging)"` rule, also targeting `attendclear-staging`). That is how inbound family replies on `reply.attendclear.com` currently arrive.
- Routing status currently reports `misconfigured` solely because the apex (`attendclear.com`) has no `MX` records yet (while apex `TXT` already has `"v=spf1 include:_spf.mx.cloudflare.net ~all"` and `_dmarc` has `"v=DMARC1; p=reject;"`).
Exact changes when approved:
1. Add the 3 apex MX records on `attendclear.com` (`route1.mx.cloudflare.net`, `route2.mx.cloudflare.net`, `route3.mx.cloudflare.net` with Cloudflare's assigned priorities) so apex Email Routing becomes active.
2. Add ONE literal custom address rule: `hello@attendclear.com` -> `Send to an email` -> `micahberkley@gmail.com` (verified destination).
3. **Do NOT change or disable the zone catch-all rule** (keep catch-all routing to `attendclear-staging` now, and move it to `attendclear` during GATE 4 launch cutover).
Rollback plan:
- Delete the `hello@attendclear.com` custom address rule and remove the 3 apex MX records in Cloudflare Dashboard -> Email -> Email Routing (takes seconds; `reply.attendclear.com` unaffected).
Approval needed from Micah:
- Explicit approval to add the 3 apex MX records and the literal `hello@attendclear.com` -> `micahberkley@gmail.com` forwarding rule while leaving the catch-all unchanged.
