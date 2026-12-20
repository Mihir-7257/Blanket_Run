# Blanket Run

**Get donated winter clothing to the night shelters that asked for it, without two volunteers grabbing the same bundle.**

Winter Hacks 2026 (WeMakeDevs × AWS Builder Center) · Idea track: *Blanket Run* · Team Akatsuki

| | |
|---|---|
| **Demo video** | https://youtu.be/zv7_oz5O6FU |
| **Live on AWS** | https://4ybvsvdqq4tx2lrhpzhpb5f6em0jvyfi.lambda-url.us-east-1.on.aws/ (Lambda + DynamoDB, read-only sandbox view, expires 21 Dec) |
| **Built with** | AWS Lambda · Amazon DynamoDB · Amazon API Gateway · Amazon EventBridge · AWS SAM |

---

## Who it's for

A volunteer coordinator in Delhi on a cold December night. Donated blankets, jackets, sweaters and caps are piling up at a gurudwara hall, a community centre and two RWA offices. Four night shelters have each asked for different things.

Today this runs on a WhatsApp group:

- Two volunteers both say "I'll take the Lajpat Nagar blankets". One of them drives there for nothing.
- One shelter gets 70 blankets while another gets none.
- A shelter's need drops mid-evening, and the runs already on the road still go there.

**Blanket Run replaces that thread with one shared, live board.**

## What it does

- **Shelters asking:** what each shelter needs, as a bar split into *delivered*, *on the way* and *still needed*.
- **Collection points:** what each point has right now. New donations are logged as they arrive.
- **Suggested runs:** nearby stock matched to open needs, shortest trips first. Two suggestions never promise the same stock.
- **My runs:** claim a run, mark it picked up, mark it delivered, or release it back.
- **When a need drops mid-route:** the run is flagged, and the volunteer can **split** it ("keep 4 here, send 6 on") or **redirect** all of it to the nearest shelter that still needs it, in one tap.
- **Forgotten claims fix themselves:** a run claimed but not picked up within 2 hours goes back to the pool automatically.
- **Tonight's map:** collection points, shelters and every active run as a live route.

Works on phones. Falling pixel snow settles on the cards.

### Try it in 60 seconds

1. Run `node local-server.mjs` and open http://localhost:3210.
2. Type your name at the top, then **Claim** a suggested run and press **I've picked it up**.
3. Click **Try a double claim**. Two volunteers claim the same bundle at the same moment, and exactly one gets it.
4. Press **edit** on the shelter you're heading to and lower its need. Your run turns amber. **Split** it or **redirect** it.

---

## The hard part, and how we solved it

The brief: *keep stock accurate when two volunteers claim the same bundle, or when a shelter's needs change mid-route.*

### 1. Two volunteers, one bundle

A claim is **one DynamoDB transaction** (`TransactWriteItems`) with three conditions. Either all three pass, or nothing changes:

| # | Item | Condition | Change |
|---|---|---|---|
| 1 | Stock at the collection point | still enough there (`qty >= :q`) | take it |
| 2 | The shelter's need | still needed (`open >= :q`) | mark it on the way |
| 3 | The claim | this request id is new (`attribute_not_exists`) | create it |

If 10 people tap **Claim** at once, exactly one transaction wins. The others are refused with a clear message ("Someone got there first: only 0 left"). They don't get an error, and stock is never double-booked.

- Condition 3 makes a retried request (bad network, double tap) safe. It can't take stock twice.
- Under heavy contention DynamoDB can cancel a transaction with `TransactionConflict`. Those are retried briefly with jitter, so real conflicts return `409` and never `500`.

**Measured against real DynamoDB (us-east-1):** 10 simultaneous claims gave **1 winner, 9 clean refusals, 0 errors**, and the stock and pledge counts matched afterwards.

### 2. A shelter's need changes mid-route

Every need keeps the rule **`open = needed − pledged − delivered`**, and no action may break it.

- **Need edits** use optimistic locking (`version = :v`) and retry on conflict.
- If `open` goes negative, the shelter is oversupplied. The newest runs headed there are flagged, just enough of them to cover the surplus.
- **Split** is a 4-item transaction: shrink the run, create a linked child run, give the surplus back to the first shelter, and pledge it to the new one (only if that shelter still needs it).
- **Redirect** is a 3-item transaction that moves the whole run.
- **Deliver, release, redirect and split** all check that the run's status, shelter and owner haven't changed underneath them. Two racing actions can't push the counts out of line.

### 3. Forgotten claims

An **EventBridge schedule** runs `SweepFunction` every 10 minutes. Runs still marked *claimed* after 2 hours (configurable) go back to stock. The release only succeeds if the run is still *claimed*, so a volunteer who picks up at the same moment never loses their run.

### 4. First load

Demo data loads only once. A `META / SEEDED` marker is written with `attribute_not_exists`, so two first visitors arriving together can't wipe live stock.

---

## Where AWS fits

```text
Browser ──► API Gateway (HTTP API) ──► AppFunction (Lambda, Node.js 22, arm64)
                                         serves the web app and /api/*
                                               │
                                               ▼
                                   Amazon DynamoDB (single table, on-demand, TTL on activity log)
                                               ▲
EventBridge (every 10 min) ──────────► SweepFunction (Lambda) ─┘
```

- The whole stack is one **AWS SAM** template, [`template.yaml`](template.yaml). It passes `sam validate --lint` and `sam build`, and fits in the free tier.
- **DynamoDB transactions and conditions** do all the conflict handling. There are no locks, queues or extra servers.

**What's live right now.** We built on the free 8-hour AWS Workshop Studio sandbox. It only allows Lambda read access to DynamoDB, and it blocks CloudFormation, API Gateway and EventBridge. So:

- The **live link** above is a real Lambda Function URL reading a real DynamoDB table (`blanket-run-table`, us-east-1). Writes there return a clear "read-only sandbox" message.
- **Every write test** (claims, split, redirect, release, deliver, and the 10-way race) ran against that same real DynamoDB table from our machine. The results are below.
- On a standard AWS account, `sam build` then `sam deploy --guided` deploys the full read/write stack, including API Gateway and EventBridge.

---

## Run it yourself

Needs Node.js 20 or later. There are no dependencies to install.

```powershell
node local-server.mjs
```

```powershell
node --test
```

The first starts the app at http://localhost:3210 with an in-memory store that applies the same rules as DynamoDB. The second runs 15 tests: 2-way and 10-way races, retries, over-pledging, split, redirect, release and deliver accounting, ownership, the stale-claim sweep, and HTTP routes.

To point the local server at a real DynamoDB table:

```powershell
$env:AWS_REGION = "us-east-1"; $env:TABLE_NAME = "blanket-run-table"; node local-server.mjs
```

Concurrency and end-to-end checks:

```powershell
node scripts/race.mjs http://localhost:3210
```

```powershell
node scripts/verify-live.mjs http://localhost:3210 dynamodb
```

**Recorded results against `blanket-run-table` (us-east-1):**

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

### Deploy the full stack (standard AWS account)

```powershell
sam build
```

```powershell
sam deploy --guided
```

Use stack name `blanket-run` and region `ap-south-1`. Set `AllowReset=false` for real use. Remove everything with `sam delete`.

---

## API

| Method | Path | Body |
|---|---|---|
| GET | `/api/health` | |
| GET | `/api/state` | |
| POST | `/api/claims` | `claimId, pointId, shelterId, category, qty, volunteer` |
| POST | `/api/claims/{id}/pickup` · `/deliver` · `/release` | `volunteer` |
| POST | `/api/claims/{id}/redirect` | `volunteer, shelterId` |
| POST | `/api/claims/{id}/split` | `splitId, volunteer, shelterId, qty` |
| PUT | `/api/shelters/{id}/needs/{category}` | `needed` |
| POST | `/api/points/{id}/stock` | `category, qty` |
| POST | `/api/reset` | |

Conflicts return `409` with a `code`: `STOCK_GONE`, `NEED_COVERED`, `STALE_CLAIM`, `NOT_YOURS`, `SAME_SHELTER`, `NO_SHELTER`, `NO_CLAIM`, `INVALID_SPLIT`, `BUSY`.

## Known limitations and what's next

- **No sign-in yet.** A volunteer is identified by the name they type. Next: Amazon Cognito.
- **The board polls every 4 seconds.** Next: API Gateway WebSockets for instant updates.
- **Suggestions use a greedy shortest-trip heuristic,** not a full route optimiser.
- **The stale-claim sweep scans claim rows.** That's fine at one night's volume. At larger scale it would use a sparse index on status.
- **Demo data** uses real Delhi neighbourhoods with approximate locations. The quantities are made up.

## Tools and credits

- **AI tools used:** Claude Code (Anthropic) for the initial build and UI; Antigravity (Google DeepMind) for the DynamoDB concurrency review, run splitting, EventBridge sweep, extra tests and sandbox deployment.
- **Libraries and fonts:** AWS SDK for JavaScript v3 (Apache 2.0, bundled in the Lambda Node.js 22 runtime); Unbounded, Inter and JetBrains Mono via Google Fonts (SIL Open Font License).
- The pixel snow effect is inspired by the Winter Hacks event page. The code is our own.
