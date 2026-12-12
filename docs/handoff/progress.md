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

