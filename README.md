# Blanket Run

Winter Hacks 2026 (WeMakeDevs x AWS Builder Center) | Team Akatsuki

Live Lambda URL (read-only sandbox view, `us-east-1`): https://4ybvsvdqq4tx2lrhpzhpb5f6em0jvyfi.lambda-url.us-east-1.on.aws/
Demo video: *(add YouTube link before submitting)*

## Problem

On a cold night in Delhi, donated blankets, jackets, sweaters, and caps get dropped off across collection points (gurudwaras, community centres, RWA offices, schools), while night shelters each ask for different quantities. When teams coordinate over WhatsApp, two volunteers claim the same bundle, one shelter ends up with extras while another stays short, and when a shelter's need drops mid-trip nobody notices in time.

## What Blanket Run does

- Shows live stock at each collection point and logs new donations.
- Shows what each shelter needs, split into delivered, on the way, and still needed.
- Suggests runs shortest-trip first without promising the same stock or open need twice.
- Lets volunteers claim a run, mark it picked up, mark it delivered, release it back, redirect all of it, or split part of it to another shelter if a need drops mid-route.
- Plots collection points, shelters, and active routes on a map.

## Concurrency & data integrity

The backend keeps stock and shelter counts consistent under concurrent updates without locks or a separate queue.

### 1. Claiming a bundle (atomic transaction)

`POST /api/claims` runs a single DynamoDB `TransactWriteItems` call with three conditional operations:

| # | Key | Condition | Update |
|---|---|---|---|
| 1 | `POINT#<id>` / `STOCK#<cat>` | `qty >= :q` | `qty = qty - :q` |
| 2 | `SHELTER#<id>` / `NEED#<cat>` | `open >= :q` | `open -= :q, pledged += :q, version += 1` |
| 3 | `CLAIM#<uuid>` / `META` | `attribute_not_exists(pk)` | insert claim |

All three succeed or none do.

- Under parallel load, DynamoDB can cancel requests with `TransactionConflict` instead of `ConditionalCheckFailed`. `runTx()` retries those briefly with jitter (up to 4 attempts) so requests that still have stock go through and real conflicts return `409` instead of `500`.
- Checking `attribute_not_exists(pk)` on the client-generated `claimId` makes retries idempotent, so a flaky network or double tap cannot subtract stock twice.

### 2. Mid-route need changes (optimistic lock + split + redirect)

Every shelter need tracks `open = needed - pledged - delivered`.

- Need updates (`PUT /api/shelters/{id}/needs/{category}`) check `version = :v` and retry on conflict.
- When `open` drops below `0`, the newest active runs covering the surplus are flagged.
  - **Split run** (`POST /api/claims/{id}/split`): a 4-item `TransactWriteItems` call that lowers the original claim (`qty = :orig`), creates a linked child claim (`splitFrom`, guarded by `attribute_not_exists(pk)`), restores the surplus to the original shelter (`pledged >= :m`), and pledges it to another shelter (`open >= :m`).
  - **Redirect all** (`POST /api/claims/{id}/redirect`): moves the full claim from one shelter to another in a 3-item transaction.
- `deliver`, `release`, `redirect`, and `split` all guard `status`, `shelterId`, `volunteer`, and `pledged >= :q` so racing actions cannot drive counts negative.

### 3. Stale unpicked claims (EventBridge + Lambda)

`src/sweep.mjs` (`SweepFunction` in `template.yaml`) runs every 10 minutes via an EventBridge Schedule. Any claim still in `status = 'claimed'` older than `StaleMinutes` (default `120`) is returned to stock and reopened via a transaction whose condition strictly checks `#st = :claimed`, so a volunteer picking up at the same moment never loses their run.

### 4. First-load seeding guard

On an empty table, `ensureSeeded()` writes a `META / SEEDED` item with `attribute_not_exists(pk)` before writing demo data, so simultaneous first visits cannot race and reset live stock.

## Architecture

```text
Browser
  |
  v
API Gateway (HTTP API) ---> AppFunction (Lambda, Node.js 22, arm64)
                              serves static UI + /api/* routes
                                   |
                                   v
                            Amazon DynamoDB (single table: pk/sk, on-demand, TTL on logs)
                                   ^
EventBridge (rate 10 min) ---> SweepFunction (Lambda, Node.js 22, arm64)
```

Everything is declared in [`template.yaml`](template.yaml) (AWS SAM) and fits in the free tier.

### Sandbox deployment note

The full stack above passes `sam validate --lint` and `sam build`. Because the free AWS Workshop Studio sandbox limits Lambda execution roles via `WorkshopLambdaBoundary` to read-only DynamoDB access and blocks CloudFormation writes, API Gateway, and EventBridge rule creation:

- [`scripts/deploy-sandbox.ps1`](scripts/deploy-sandbox.ps1) deployed the live **`blanket-run-table`** DynamoDB table (`us-east-1`, `PAY_PER_REQUEST`, TTL on `expiresAt`) and **`blanket-run-app`** Lambda Function URL (`nodejs22.x`, `arm64`, `READ_ONLY=true`) using the permitted `WorkshopLambdaBoundary`.
- All write, split, redirect, release, deliver, and 10-way race tests ran against that real `us-east-1` DynamoDB table under the sandbox's `WSParticipantRole`.
- On a standard AWS account, `sam build && sam deploy --guided` deploys the full read/write stack including API Gateway and EventBridge.

## Running locally

Requires Node.js 20+ (zero runtime dependencies):

```powershell
node local-server.mjs   # starts at http://localhost:3210 with in-memory store
node --test             # runs all 15 unit + handler tests
```

*(On Windows PowerShell where `npm.ps1` is blocked by execution policy, use `node` directly or `npm.cmd start`.)*

To run the local server directly against a real DynamoDB table:

```powershell
$env:AWS_REGION = "us-east-1"
$env:TABLE_NAME = "blanket-run-table"
node local-server.mjs
```

### Verification scripts

```powershell
node scripts/race.mjs http://localhost:3210
node scripts/verify-live.mjs http://localhost:3210 dynamodb
```

Results recorded against **`blanket-run-table` (`us-east-1`)**:

```text
1. Health OK (store=dynamodb, staleMinutes=120)
2. Reset + initial invariants OK (4 points, 4 shelters)
3. Idempotent claim retry OK
4. Ownership + pickup OK
5. Atomic split + idempotent retry OK (kept 4, moved 6 -> yamunapushta)
6. Deliver, double-deliver guard, redirect, release, addStock OK
7. 10-way concurrent claim race OK (1 win, 9 clean 409s, 0 errors)

Firing 10 simultaneous claims for "20 blankets" (lajpat -> nizamuddin)...
  Volunteer  1: [201 GOT IT]
  Volunteer  2..10: [409 NEED_COVERED] Nizamuddin shelter only needs 0 more blankets.
Finished in 1751 ms -> winners: 1, clean 409 refusals: 9, 500 errors: 0
Invariant check PASSED: stock 40 -> 20, shelter pledged=20, open=0
```

## Deploying with AWS SAM

```powershell
sam build
sam deploy --guided   # stack: blanket-run, region: ap-south-1
```

Set `AllowReset=false` for real use. Clean up with `sam delete`.

## API routes

| Method | Path | Body |
|---|---|---|
| GET | `/api/health` | - |
| GET | `/api/state` | - |
| POST | `/api/claims` | `claimId, pointId, shelterId, category, qty, volunteer` |
| POST | `/api/claims/{id}/pickup` | `volunteer` |
| POST | `/api/claims/{id}/deliver` | `volunteer` |
| POST | `/api/claims/{id}/release` | `volunteer` |
| POST | `/api/claims/{id}/redirect` | `volunteer, shelterId` |
| POST | `/api/claims/{id}/split` | `splitId, volunteer, shelterId, qty` |
| PUT | `/api/shelters/{id}/needs/{category}` | `needed` |
| POST | `/api/points/{id}/stock` | `category, qty` |
| POST | `/api/reset` | - |

Conflicts return `409` with `code`: `STOCK_GONE`, `NEED_COVERED`, `STALE_CLAIM`, `NOT_YOURS`, `SAME_SHELTER`, `NO_SHELTER`, `NO_CLAIM`, `INVALID_SPLIT`, `BUSY`.

## Known limitations

- No auth yet; volunteers identify themselves by name (planned: Amazon Cognito).
- Demo data uses real Delhi neighbourhoods with approximate coordinates and sample quantities.
- Suggestions use a greedy nearest-pair heuristic rather than a global routing solver.
- Frontend polls every 4 seconds (planned: API Gateway WebSockets).
- Stale-claim sweep scans `CLAIM#` rows; fine at nightly volunteer scale, would use a sparse GSI on `status` for larger traffic.

## Tools and credits

- **AI tools used:** Claude Code (Anthropic) for the initial scaffold and UI/store draft; Antigravity (Google DeepMind) for DynamoDB concurrency review, atomic split implementation, EventBridge sweep, test suite expansion, and sandbox deployment.
- **Libraries & fonts:** AWS SDK for JavaScript v3 (Apache 2.0, bundled in Lambda Node.js 22 runtime); Unbounded, Inter, and JetBrains Mono via Google Fonts (SIL OFL).
