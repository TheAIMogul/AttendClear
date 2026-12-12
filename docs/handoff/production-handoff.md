# AttendClear: production build handoff

**For:** Fable (build agent) · **From:** Claude (Opus), for Micah Berkley · **Written:** 2026-12-12
**Goal:** take AttendClear from a hackathon demo to a product that 1 to 3 real youth-program nonprofits use with real families, with the first pilot live by about **2027-01-12**, then carry on to the point where AttendClear can charge.

This is a long-running job. Work through the milestones in order, log every milestone in `docs/handoff/progress.md`, and keep going without waiting for a reply unless a step is marked **GATE**. Claude will review each milestone from the progress log and the commits.

---

## 0. Read these first (in this order)

1. This file, all of it.
2. `reports/production-inventory/index.html`: the full inventory, the settled decisions and the Month 1 list. It is the source of truth for scope. Strip the tags to read it if needed.
3. `reports/infrastructure/attendclear-production-infrastructure.html`: the Nov 10 Cloudflare architecture and security plan. Follow it unless this file says otherwise.
4. `README.md`: what the app does and how it is wired.
5. `briefs/chiggitycheck-prd.txt` in `/Users/theaimogul/dev/hackathon - community/briefs/`: the original product requirements (the app was called ChiggityCheck then). Useful for the persona, the data model's intent and the design system.
6. `tasks/lessons.md`: one rule about the home screen (daily use only; nothing quarterly on the first screen).

---

## 1. Rules you must follow (non-negotiable)

These come from Micah's standing instructions. Breaking one is worse than shipping late.

**Scope and safety**
- Work only inside `~/dev/AttendClear`. Never touch `/Users/theaimogul/dev/hackathon - community/tidewatch` or any other project.
- Never print, log or commit a secret. Read keys by path at call time only:
  - Cloudflare API token: `~/.config/cloudflare/claude-api-token`, account ID in `~/.config/cloudflare/account-id`. Use `export CLOUDFLARE_API_TOKEN=$(cat ~/.config/cloudflare/claude-api-token)` for wrangler.
  - OpenAI key: `~/.config/openai/api-key`. Into Workers with `tr -d '\n' < ~/.config/openai/api-key | npx wrangler secret put OPENAI_API_KEY --env <env>`. Locally it lives in `.dev.vars` (gitignored, already present).
  - Never use `~/.config/openai/chiggitycheck-image-key` for app code; it is for image-generation scripts only.
- This Mac has kernel-panicked twice from parallel heavy jobs. One heavy job at a time. Test runners capped at 2 workers (`--maxWorkers=2` / `--runInBand` / vitest `maxWorkers: 2`). No loops that background jobs with `&`. A hook (`~/.claude/hooks/resource-guard.py`) enforces this; if it blocks a command, redesign the command, never route around it.
- Never use the Cloudflare AI Gateway or any paid API for ad hoc work on the laptop (drafting copy, test data). The app's own runtime model calls are fine.
- No Zapier, no TinyFish, ever.
- Never invent an email address. Any address you need (sender, support, Micah's notifications) must come from Micah. Catch-all forwarding on Micah's zones goes to `micahberkley@gmail.com`; read the live rule before relying on it.
- Research before using any API you are not certain of (Cloudflare Email Service, Workflows, Turnstile, Twilio, Stripe, OpenAI). Check current docs and `--help`. Do not guess config schemas.

**Git**
- `main` is what the live demo at attendclear.com runs. Do not commit feature work to `main`.
- Do all milestone work on a long-lived branch named `production`, cut from `main`. Commit at least once per milestone, push the branch to `origin` (github.com/TheAIMogul/AttendClear) after each milestone.
- Commit message style: `vX.Y.Z: <short summary>` (current version is v1.9.2; the production branch starts at v2.0.0-alpha.N, bump N per milestone). End every commit message with:
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`
- Never commit `.dev.vars`, keys, or anything under `reports/real-sheets/`. The untracked folders already in the repo (`reports/*` mockups, `tasks/`, `scripts/.shoot-week.mjs`) are Micah's; leave them untracked unless a milestone says otherwise.

**Design**
- The Fraunces typeface is banned everywhere, forever. No soft-serif italic "editorial" headlines either.
- Restraint, like Apple or Airbnb: one accent color, hairlines instead of boxes, generous whitespace, 8px rhythm, no rainbow cards. Reuse the existing design system in `src/styles.css` and `src/components/ui.tsx`; don't start a second one.
- Plain English in all UI copy: short sentences, no jargon, no dashes as punctuation.
- Before you call any screen done: screenshot it section by section at 1440 and 375 wide (puppeteer-core and Chrome are installed; see `scripts/` for existing shoot scripts), zoom in on controls and labels, fix what looks off. Save shots under `reports/checkpoints/M<n>/`.

**Deploys (see GATEs)**
- You may deploy freely to the staging environment you create in M1.
- You may not deploy to `attendclear.com` or `demo.attendclear.com`, or change DNS, without a GATE approval from Micah. The one exception is M0, described below.

---

## 2. Settled decisions (do not re-ask)

| Topic | Decision |
|---|---|
| First customer | Youth programs: mentoring, after-school, tutoring, sports. Messages go to a parent or guardian. |
| Sign-in sheets | AttendClear prints each session's sheet, roster names pre-filled, with a code for program, site and date. Reading a nonprofit's own sheet layouts is out of scope. |
| Messages to families | Email at pilot. Texts show as "coming soon" in the UI. Text (Twilio, A2P 10DLC) comes after the pilot starts. |
| Brand | AttendClear on its own at attendclear.com. Not under a "Lifeguard" umbrella; no shared account with Tidewatch. |
| Pricing | Per program or site. |
| Who pays | Nonprofits directly, and funders sponsoring their grantees. |
| Pilots | Found through the Miami Foundation (Micah handles the introductions). |
| Timeline | First pilot with real families within a month. |

## 3. Open questions (assume, build, flag)

Build on the assumption in the right column, and keep the work easy to change. Ask Micah through the progress log (a **QUESTION** entry) only when a milestone is actually blocked.

| Question | Assume |
|---|---|
| What happens to today's public demo? | It moves to `demo.attendclear.com` with its own deployment; the product takes over `attendclear.com` at launch. |
| Staff only, or staff and mentors in the pilot? | Staff only (roles: owner, staff). Design the role model so a `mentor` role drops in later. |
| Which company legally owns AttendClear? | Unknown. Draft legal documents with a `[COMPANY NAME]` placeholder. This blocks the pilot's real data (GATE in M8). |

---

## 4. What the code is today (facts you will need)

- Stack: one Cloudflare Worker (Hono, `worker/index.ts`) serving a React 19 + Vite 8 app (`src/`). D1 for data, R2 for photos, Workers AI for vision, OpenAI for decisions and drafting. Config in `wrangler.jsonc`.
- Cloudflare resources: Worker `attendclear`; D1 database named `chiggitycheck` (id `46e62918-6367-4bb4-9f4c-6c97ee86edd4`), R2 bucket `chiggitycheck-photos`, AI Gateway `attendclear`. The D1 and R2 names cannot be renamed; leave them for the demo. New environments get properly named resources.
- Domains on the `attendclear` Worker: attendclear.com, www.attendclear.com, check.micahberkley.com, chiggitycheck.micahberkley.com.
- The Cloudflare token can't read account memberships, and wrangler warned it couldn't check R2 bucket existence. Create R2 buckets and D1 databases explicitly (`wrangler r2 bucket create`, `wrangler d1 create`) instead of relying on auto-provisioning.
- **No sign-in, no organizations.** Every table is single-tenant (`migrations/0001_init.sql`).
- **Frozen clock:** `nowISO()` in `worker/lib/util.ts:6` stamps every timestamp with `DEMO_TODAY` (2026-09-23). `DEMO_TODAY`, `DEMO_NOW`, `ORG_NAME`, `OFFICE_PHONE`, `STAFF_NAME` are Worker vars and are used across `worker/lib/*.ts` and a few `src/` files (grep for them).
- **Hard-coded lookups:** `LANG_NAME`, `SITE_SHORT`, `PROGRAM_LABEL` in `worker/lib/util.ts:116-118`.
- **Enums in the schema:** `kids.program` and `sessions.program` are `CHECK (program IN ('mentoring','counseling','workshop'))`; `families.language` is `CHECK (language IN ('en','es','ht'))`. SQLite can't alter a CHECK: changing these means a table-rebuild migration (create new table, copy, drop, rename) inside one migration file.
- **Report:** `worker/lib/views.ts` around lines 380-410 hard-codes quarter `FY27Q1` / "Q1 FY2027" and the period `Q`.
- **Open routes:** `POST /api/demo/reset` (`worker/index.ts:186`) wipes and reseeds everything; `POST /api/scenarios` (`:183`) asks gpt-5.5 to generate a dataset (spends credit); `GET /api/photos/*` (`:55`) streams any R2 object with no check. A cron every 5 minutes auto-resets demo data an hour after any change (`scheduled()` near line 206).
- **Sheet reader:** vision prompt in `worker/lib/ai.ts` (~lines 100-120) expects numbered rows, a "HERE" check column, and a header with Program, Site, Date, Mentor/Facilitator. Read/match/confirm logic in `worker/lib/sheets.ts`. Duplicate photos are caught by `photo_sha256`.
- **Messaging:** `worker/lib/messaging.ts` is a sandbox imitating WhatsApp/SMS, including AI-written parent replies. `worker/lib/integrations.ts` sandboxes Mailchimp, QuickBooks, a donor CRM. Nothing real is sent.
- **Live refresh:** `src/components/AppContext.tsx:57` polls every 5 seconds.
- **Pages:** `/` is the hackathon explainer (`src/pages/Stage.tsx`), `/welcome`, `/signup` (public family sign-up), `/early-access` (saves to `early_testers`; 0 sign-ups so far; nobody notified), then the app: `/today`, `/snap`, `/calls`, `/people`, `/report`, `/integrations`, `/lab` (dataset builder).
- **Tests:** none. `npm run lint` passes with 3 pre-existing warnings in `src/pages/SnapReview.tsx`. `npm run build` passes.
- Local dev: `npm run dev` (port 5173), then `POST /api/demo/reset` once to seed. `.claude/launch.json` has a launch config.

---

## 5. Target architecture

One codebase, three deployments, chosen by wrangler environments in `wrangler.jsonc` and an `APP_MODE` var (`demo` or `product`):

| Deployment | Worker | Domain | Data | Mode |
|---|---|---|---|---|
| Demo | `attendclear-demo` | demo.attendclear.com | existing D1 `chiggitycheck` + R2 `chiggitycheck-photos` | `demo`: Tidepath data, reset, Lab, explainer, sandbox messaging, frozen clock |
| Staging | `attendclear-staging` | staging.attendclear.com, behind Cloudflare Access (Micah only) | new D1 `attendclear-staging`, R2 `attendclear-staging-photos` | `product` |
| Production | `attendclear` (re-pointed at launch) | attendclear.com, www | new D1 `attendclear-prod`, R2 `attendclear-photos` | `product` |

- In `product` mode the demo routes (`/api/demo/*`, `/api/scenarios`, the Lab page, the Stage explainer, sandbox reply simulation, the auto-reset cron) must not exist at all: don't register them. Not hidden; absent.
- In `demo` mode the app behaves exactly as today.
- Until the launch GATE, attendclear.com keeps serving today's demo from `main`. At launch, attendclear.com moves to the product and the demo lives at demo.attendclear.com.
- Follow the infrastructure plan for everything else: organization ID on every row for now (Durable Object per nonprofit is later), Workflows for sheet reading, Queues for outgoing messages, Email Service for email, Cron for scheduled jobs, Workers Logs for monitoring.

---

## 6. Milestones

Each milestone lists what to build and how to prove it is done. Do them in order. After each one, write the progress entry (section 7), commit, push `production`, then start the next.

### M0. Close the open doors on the live site (do first, today)
The only milestone that touches `main` and the live demo, and the only production deploy you may make without a GATE, because it changes nothing a visitor sees.
- On `main`: rate-limit `POST /api/demo/reset` (e.g. one reset per IP per 10 minutes, via Cloudflare rate limiting binding or a D1 counter) and `POST /api/scenarios` (e.g. 5 per IP per day plus a global daily cap). Add Turnstile to `/early-access` and `/signup` if it can be done invisibly; otherwise leave Turnstile for M7 and note it.
- Never weaken the demo: the banner's Reset button must still work for a normal visitor.
- Done when: build passes, the routes return 429 past the limit (show curl output), the demo still resets once, deployed with `npm run deploy`, live check of all four domains returns 200. Commit `v1.9.3: rate-limit the demo reset and dataset builder`.

### M1. Foundations: environments, tests, staging
- Create the `production` branch from `main`.
- Add `APP_MODE` and wrangler environments (`demo`, `staging`, `production`) per section 5. Default local dev to `demo` so today's experience is unchanged; add `npm run dev:product`.
- Create the staging D1 and R2 explicitly, apply migrations to staging, deploy the staging Worker to `staging.attendclear.com` behind Cloudflare Access allowing only Micah's address (ask Micah which address to allow; don't guess it).
- Create the demo Worker `attendclear-demo` bound to the existing `chiggitycheck` D1 and R2, on `demo.attendclear.com`. **GATE:** ask before attaching the domain; you may deploy it to its workers.dev address first and test there.
- Test harness: vitest with `@cloudflare/vitest-pool-workers` (research the current setup), `maxWorkers: 2`. First tests: the existing name-matching normalization and alias logic, and one report-math test against seeded data.
- CI: GitHub Actions on `production`: lint, typecheck, test, then deploy to staging. Secrets for CI go in GitHub repo secrets; Micah must add the Cloudflare token there himself (QUESTION entry with exact steps).
- Done when: `npm test` passes with 2 workers, staging serves the product-mode app, demo-mode routes return 404 on staging, the demo Worker serves today's demo on workers.dev.

### M2. Organizations, sign-in, walls between nonprofits
- New tables: `organizations` (name, time zone, fiscal year start month, created), `users`, `memberships` (user, org, role: `owner` | `staff`, designed to accept `mentor` later), `sessions_auth` (named so it never collides with the existing `sessions` table for program sessions), `invites`, `login_tokens`.
- Add `org_id` to every data table with a table-rebuild migration where needed. Every query takes `org_id` from the signed-in session on the server; no route ever accepts an org ID from the browser. Centralize this (a Hono middleware that puts `orgId` on the context, and query helpers that require it) so a forgotten filter is hard to write.
- Sign-in by emailed one-time link (Email Service; research the current Workers API). HttpOnly, Secure, SameSite=Lax cookie; 30-day sliding session; sign-out revokes it. Rate-limit link requests.
- Owner invites staff by email. Accepting an invite creates the membership.
- R2 keys become `org/<orgId>/...`; `/api/photos/*` checks membership before streaming.
- Product-mode app shows a sign-in page to anyone signed out. Demo mode keeps working without sign-in.
- Done when: tests prove a user of org A gets 404 on every org-B resource across all API routes (write this as one table-driven test that walks the route list), sign-in and invite work end to end on staging, and photos are unreachable signed out. This is the most important milestone; take the time.

### M3. Real clock, no hard-coded org, any report period
- `nowISO()` uses real time in the org's time zone in product mode; demo mode keeps `DEMO_TODAY`. Same for every "today" / "this week" calculation and the daily cron (it must run per org at 6am in that org's time zone).
- Move `ORG_NAME`, `STAFF_NAME`, `OFFICE_PHONE`, `SITE_SHORT`, `PROGRAM_LABEL` into org settings and tables. Grep for `Tidepath` and `Marisol`: none may remain in product mode.
- Report takes any period: quarter picker based on the org's fiscal year start, plus a custom date range. Remove `FY27Q1`.
- Empty states for every screen: a new org with no data must look intentional, with one clear next step per screen.
- Done when: a fresh org on staging shows correct dates for today, empty screens look finished (screenshots at 1440 and 375), and the report works for two different periods.

### M4. Setup: programs, sites, roster import
- Setup flow after the first owner signs in: org name, time zone, fiscal year start, programs (free text names, with youth-program suggestions), sites, invite staff. Must also be editable later in Settings.
- Replace the program enum with a `programs` table (and `sites` table) per org; migrate kids and sessions to IDs. Languages: keep en, es, ht for the pilot but drive them from a list so more can be added (setting comes later).
- Roster import: upload CSV, a column-matching screen (kid name, guardian name, guardian email, guardian phone, language, program, site, school, grade), a preview with duplicate detection using the existing matching logic, then save, with an "undo this import" for 24 hours. Guardian email is required for messaging; show how many families have none.
- Basic roster changes: add a kid, exit a kid, fix a name or contact, with history kept.
- Done when: importing a 40-row messy CSV on staging produces the right families and kids, duplicates are flagged, and undo works. Screenshots of every setup step.

### M5. Printed sheets, phone capture, reliable reading
- Printable sheet per session: pick program, site, date; get a letter-size PDF or print-ready page with the org name, the session details, a QR code that encodes the session (so the header never has to be read), numbered rows with the roster's names pre-printed, blank rows for walk-ins, and the HERE column the reader expects. Research a Worker-friendly PDF approach, or print from a print-styled HTML page.
- Update the reader to use the QR code for program/site/date when present and to match pre-printed names first. Keep the existing fallback path.
- Make the app installable (web manifest, icons) and make Snap open the camera directly on phones.
- Reading as a Cloudflare Workflow: upload → read → match → score → save, each step retried. Blurry or cropped photos get a "retake" prompt before reading.
- No-photo path: take attendance by tapping names on the session's roster.
- Done when: print a sheet, fill it by hand (Micah can do this; or generate a realistic filled sample with the existing scripts), photograph it on a phone, and it reads correctly on staging with the QR header. Test a forced failure in one Workflow step and show the retry.

### M6. Email to families
- Send the drafted follow-up by email through Cloudflare Email Service from a sender on attendclear.com, with the nonprofit's name as the display name and a reply-to that routes back. The sender address and reply domain come from Micah (QUESTION); don't invent them.
- Set SPF, DKIM and DMARC records for attendclear.com through the Cloudflare API (DNS changes on a live zone: **GATE**, show the exact records first).
- Replies: route inbound mail (Email Routing to a Worker) back onto the family's record and the follow-up thread.
- Every email has an unsubscribe link that works instantly; record consent (when, how, by whom) per family; never email an unsubscribed family.
- Outgoing email goes through a Queue with retries; delivery, bounce and failure show on the message.
- Texts: show "Text: coming soon" where the sandbox SMS/WhatsApp buttons were. Families without email show "Call them" on the list.
- Draft messages keep the current fact-checked drafting (gpt-5.5) in the family's language.
- Done when: on staging, a follow-up emailed to a test inbox Micah provides arrives in the inbox (not spam), a reply lands on the record, and unsubscribe works. **GATE** before any email goes to an address that isn't a test inbox Micah named.

### M7. Report export and security basics
- PDF export of the report for any period.
- Turnstile and rate limits on every public form and on sign-in link requests (if not done in M0). WAF managed rules on the zone (zone setting change: **GATE**, list what you'll enable).
- Check OpenAI's current data terms for API use (no training, retention) and write the finding in the progress log. Trim each model call to only the fields that step needs; no full rosters where one kid's facts will do.
- Nightly backup: export each org's data to R2 as JSON; restore it into staging once and confirm it matches.
- Done when: the PDF matches the on-screen report, the restore test passes, and public forms reject bots.

### M8. Home page, early access, legal drafts, pilot readiness
- Product home page for youth programs at `/` in product mode: what it does in three steps, who it's for, "See the demo" (to demo.attendclear.com), "Get early access". Restrained design per section 1; screenshots at 1440 and 375. **GATE:** send Micah full-page previews and wait for approval before it goes live.
- Early access: notify Micah of each sign-up (ask him which address or channel; QUESTION) and send the person a short welcome email.
- Legal drafts: privacy policy, terms of service, and a data processing agreement for nonprofits, written in plain English with `[COMPANY NAME]` placeholders, covering children's data, FERPA when working with schools, AI providers as subprocessors, retention, export and deletion. Put them at `/privacy`, `/terms`, and `docs/legal/dpa.md`. Mark them DRAFT, not legal advice. **GATE:** a lawyer review and the company name before real families' data goes in.
- Pilot readiness review: walk the Month 1 list in `reports/production-inventory/index.html` item by item and mark each done, partial or missing, with evidence (test name, screenshot, curl). Write it as `reports/checkpoints/pilot-readiness.html`.
- **GATE: launch.** Ask Micah to approve moving attendclear.com to the product and the demo to demo.attendclear.com. Only after approval: create the production D1 and R2, apply migrations, deploy, move the domains, verify every domain, and confirm the demo still works on its new address.

### After the pilot starts: "Before charging"
Continue with these in this order, same progress protocol. Each is described in the inventory report under "Before charging".
1. Texts through Twilio (once Micah has finished A2P 10DLC registration; prepare the registration details for him in M6 as a QUESTION entry, because the fees and the brand registration are his to submit).
2. Mentor accounts (if Micah has said yes).
3. Audit trail of views, edits and exports of children's records.
4. Export everything / delete everything per org; photo retention setting.
5. Session schedule (recurring sessions, sheets printed in advance, missing-sheet alerts).
6. Funders and grants, chosen report metrics, read-only funder evidence links.
7. Funder accounts and sponsorship.
8. Stripe: price per program or site, invoices, sponsorship invoices, cost caps. **GATE** before any live Stripe mode or real charge.
9. Admin console, alerts, model fallbacks, support.

---

## 7. Progress protocol (how Claude checks your work)

Keep `docs/handoff/progress.md` current. Append, never rewrite history. One entry per milestone, plus QUESTION and GATE entries whenever they come up:

```
## M<n>: <name>, <DONE | PARTIAL | BLOCKED>, <date>
Commit: <sha> on production (pushed: yes/no)
Built: <bullets, plain English>
Proof: <tests run and results, curl output, screenshot paths under reports/checkpoints/M<n>/>
Not done / deferred: <bullets, with why>
Risks or surprises: <bullets>
Next: <what you're starting>
```

```
## QUESTION <n>: <one line>, <date>
Blocking: <milestone and item, or "not blocking">
Context: <two or three sentences>
Options: <A / B / C, with your recommendation first>
Meanwhile: <what you're doing instead>
```

```
## GATE <n>: <what needs approval>, <date>
Exactly what will change: <domains, DNS records, live data, money>
How to undo it: <steps>
Evidence it's ready: <links, screenshots>
```

Rules for the log:
- Report facts, not intentions. "Tests pass" must name the command and the count. "Works on staging" must name what you clicked or called and what came back.
- If something failed, say so, with the error. Never mark a milestone DONE with a known failing test.
- When blocked on a GATE or QUESTION, move to the next item you can do without it, and say so in "Next".
- Keep the inventory report's Month 1 list as your checklist; don't add scope that isn't in it. Ideas go under "Risks or surprises" for Micah to decide.

---

## 8. When you finish or get stuck

- Stuck for more than an hour on one problem: write a PARTIAL entry with what you tried, then move to the next item.
- Never fix a blocker by weakening security (skipping the org check, opening a route, disabling the resource-guard hook) or by deleting data or resources you didn't create. Ask instead.
- When the Month 1 list is complete and the launch GATE is approved and done, write a final entry summarizing what's live, what's left on the "Before charging" list, and anything Micah has to do himself (registrations, legal, billing accounts).
