# Blanket Run

**Winter Hacks 2026 (WeMakeDevs × AWS Builder Center) · Track: Blanket Run**

> **Live App:** *(add AppUrl after AWS deploy)* · **Demo Video:** *(add YouTube link)*

On a Delhi winter night, a volunteer group has donated blankets, jackets, sweaters, and caps spread across a gurudwara hall, a community centre, an RWA office, and a school. Four night shelters have asked for different items. When this runs on WhatsApp, two volunteers claim the same bundle, one shelter gets 70 blankets while another gets none, and mid-route need changes leave deliveries heading to the wrong place.

**Blanket Run** is one shared live board for that night:

- **Shelters asking**: what each shelter needs — split into delivered, on the way, and still needed.
- **Collection points**: live stock at each point; donations are logged as they arrive.
- **Suggested runs**: nearby stock matched to open needs, shortest trips first. Two suggestions never promise the same stock or need twice.
- **My runs**: claim, mark picked up, mark delivered, release, redirect all, or **atomically split** a run mid-route.

## The hard part, and how it's guaranteed

> *Keeping stock accurate when two volunteers claim the same bundle, or when a shelter's needs change mid-route.*

### 1. Two volunteers, one bundle (`TransactWriteItems`)

A claim is a **single atomic DynamoDB `TransactWriteItems` call** with three conditional writes:

| # | Item | Condition | Change |
|---|------|-----------|--------|
| 1 | `POINT#lajpat / STOCK#blankets` | `qty >= :q` | `qty = qty - :q` |
| 2 | `SHELTER#x / NEED#blankets` | `open >= :q` | `open -= :q, pledged += :q, version += 1` |
| 3 | `CLAIM#<client uuid> / META` | `attribute_not_exists(pk)` | create claim |

Either all three succeed or none do. Under simultaneous load, DynamoDB `TransactionConflict` cancellations are retried briefly with jitter so legitimate requests still succeed and losing requests receive a clean **`409 Conflict`** (*"Someone got there first: only 10 blankets left"*), never a silent double-booking or HTTP `500`. Condition 3 makes retries idempotent (double taps / flaky mobile data never subtract stock twice).

### 2. Needs change mid-route (optimistic lock + redirect + **atomic split**)

Every need row enforces the invariant `open = needed - pledged - delivered`.

- Need edits use an **optimistic lock** (`version = :v`, re-read and retry on conflict).
- If `open` goes negative, the app flags the newest active runs covering the surplus and offers:
  1. **Atomic Split ("Keep 4 here, send 6 on")** — a **4-item DynamoDB `TransactWriteItems` call** that shrinks the original claim, creates a linked child claim (`splitFrom`), releases surplus from the first shelter, and pledges it to the nearest shelter that still needs it (guarded by `#o >= :m`, `pledged >= :m`, `qty = :orig`, and `attribute_not_exists(pk)` for idempotent retries).
  2. **Redirect all** — a 3-item transaction moving the full claim to another shelter.
- Release and deliver guard `shelterId`, `volunteer`, `status`, and `pledged >= :q` so concurrent redirects, splits, and deliveries can never corrupt counts.

### 3. Stale unpicked claims auto-release (Amazon EventBridge + Lambda)

A second Lambda (`SweepFunction`, `src/sweep.mjs`) runs on an **EventBridge Schedule (`rate(10 minutes)`)**. Claims left in `status = 'claimed'` (never picked up) past `StaleMinutes` (default `120`) are atomically returned to collection-point stock and shelter needs. Its condition strictly checks `#st = :claimed`, so even if a volunteer taps **I've picked it up** at the exact same millisecond, a picked-up bundle is never released.

### 4. Cold-start seeding safety

First load writes a `META / SEEDED` sentinel with `attribute_not_exists(pk)` before seeding demo items, so concurrent visitors opening a brand-new table can never race and reset live stock.

## AWS architecture

```text
Browser ──HTTPS──► API Gateway (HTTP API) ──► AppFunction (Lambda, Node.js 22, arm64)
                                                 │  serves web UI + /api/* routes
                                                 ▼
                                           Amazon DynamoDB (single table, pk/sk, on-demand, TTL)
                                                 ▲
Amazon EventBridge (rate 10 min) ──► SweepFunction (Lambda, Node.js 22, arm64)
```

Everything is defined in [`template.yaml`](template.yaml) using **AWS SAM** and fits inside the AWS Free Tier.

## Run locally

Requires Node.js 20+ (no dependencies to install):

```powershell
npm start
```

Open `http://localhost:3210`, enter your name at the top, and claim a run. Click **Try a double claim** to fire two simultaneous claims for the same bundle.

### Tests & live concurrency proof

```powershell
npm test
```

Runs **15 automated tests**: 2-way & 10-way concurrent claim races, idempotent retries, over-pledge prevention, mid-route need drops & redirect, atomic split & split idempotency, split validation, concurrent split vs. deliver race, release/deliver accounting, ownership guards, EventBridge stale-claim sweep (including pickup-vs-sweep race), suggestion over-promise checks, and full HTTP handler tests (favicon, health, base64 JSON, `ALLOW_RESET=false`).

```powershell
# Prove 10 simultaneous claims against local or live AWS (1 wins, 9 clean 409s, 0 errors)
node scripts/race.mjs https://<AppUrl>/

# Full end-to-end verification (health, idempotency, ownership, split, redirect, release, race)
node scripts/verify-live.mjs https://<AppUrl>/ dynamodb
```

## Deploy to AWS

Requires the AWS CLI and AWS SAM CLI configured with credentials (or an AWS Builder Center 8-hour sandbox):

```powershell
sam build
sam deploy --guided
```

Accept defaults (stack name `blanket-run`, region `ap-south-1`). Open the **AppUrl** output; the top badge reads **Live on AWS · DynamoDB**. For real use, deploy with `AllowReset=false`.

Remove everything afterwards:

```powershell
sam delete
```

## API

| Method | Path | Body |
|--------|------|------|
| GET | `/api/health` | — |
| GET | `/api/state` | — |
| POST | `/api/claims` | `claimId, pointId, shelterId, category, qty, volunteer` |
| POST | `/api/claims/{id}/pickup` · `/deliver` · `/release` | `volunteer` |
| POST | `/api/claims/{id}/redirect` | `volunteer, shelterId` |
| POST | `/api/claims/{id}/split` | `splitId, volunteer, shelterId, qty` |
| PUT | `/api/shelters/{id}/needs/{category}` | `needed` |
| POST | `/api/points/{id}/stock` | `category, qty` |
| POST | `/api/reset` | — |

Conflicts return `409` with `code`: `STOCK_GONE`, `NEED_COVERED`, `STALE_CLAIM`, `NOT_YOURS`, `SAME_SHELTER`, `NO_SHELTER`, `NO_CLAIM`, `INVALID_SPLIT`, `BUSY`.

## Honest limitations

- No user sign-in yet — volunteers are identified by the name they type. Next step: **Amazon Cognito**.
- Demo data uses real Delhi neighbourhoods with approximate coordinates and illustrative quantities.
- Suggestions use a greedy nearest-pair heuristic rather than a global route solver.
- The board polls every 4 seconds. Next step: **API Gateway WebSockets**.
- EventBridge sweep checks `claimed` items via table scan; fine for city-scale nightly runs, next step: sparse GSI on `status`.

## AI tools & credits

- **AI coding tools:** Claude Code (Anthropic) helped build the initial version; Antigravity (Google DeepMind) audited DynamoDB concurrency edge cases, added atomic run splitting, EventBridge stale-claim auto-release, the live verification scripts, and expanded tests.
- **Fonts:** [Unbounded](https://fonts.google.com/specimen/Unbounded), [Inter](https://fonts.google.com/specimen/Inter), and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono) via Google Fonts (SIL Open Font License).
- **AWS SDK for JavaScript v3** (Apache 2.0), bundled in the Lambda Node.js runtime.
- Pixel snow effect is inspired by the Winter Hacks event page; code here is our own.

## What's next

- **Amazon Cognito** sign-in so volunteer identities are authenticated.
- **Amazon SNS** alerts when a volunteer's active run becomes at-risk.
- **API Gateway WebSockets** for instant push updates instead of 4-second polling.
