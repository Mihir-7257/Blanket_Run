# Blanket Run: plan to finish and submit

**Hackathon:** Winter Hacks (WeMakeDevs × AWS Builder Center), idea track *Blanket Run*
**Hard deadline:** **Sunday 20 Dec 2026, midnight IST.** The form closes then, with no exceptions.
**Our target:** submitted by **23:00 IST**, which leaves an hour for things to go wrong.

This file is the handover. Do the steps in order. Every step says what "done" looks like. If you are short on time, do only the **MUST** steps. They are enough for a complete, competitive entry.

---

## 0. Where things stand

### Done and verified (local)
| Area | State |
|---|---|
| Web app | Snow effect, live map, animated board, works on phones. Served by the Lambda handler. |
| API | Claim / pick up / deliver / release / redirect / set need / add stock / reset |
| Concurrency logic | Conditional transactions. In the "Try a double claim" demo exactly one volunteer wins. |
| In-memory store | Same rules as DynamoDB. Used by `npm start` and the tests. |
| Tests | `npm test`: 7 of 7 pass |
| README | Problem, hard part, architecture, deploy, API, demo plan, credits, AI tools |

### Written but **never run against real AWS**
- `src/store-dynamo.mjs`: the DynamoDB store. It has been syntax-checked and reviewed (attribute names and values are all used, reserved words aliased), but it has **never talked to a real table.** Step 2 is where we find out.
- `template.yaml`: the SAM stack (DynamoDB table, Lambda, HTTP API). Not deployed yet.

### Not done
- No git repo or GitHub repo yet. **Repo history must fall inside 17–20 Dec**, so commit today.
- No AWS deployment, no demo video, no writeup on the form.

### File map
```
blanket-run/
  template.yaml          SAM: DynamoDB table (pk/sk, on-demand, TTL), Lambda nodejs22.x arm64, HTTP API
  local-server.mjs       runs the Lambda handler on http://localhost:3210 with the in-memory store
  package.json           npm start / npm test / npm run deploy
  src/handler.mjs        router: static files + /api/*. Uses DynamoDB when TABLE_NAME is set, else memory
  src/logic.mjs          seed data, validation, suggestions (nearest-pair greedy), at-risk detection
  src/store-memory.mjs   local store (atomic in-process, mirrors the DynamoDB conditions)
  src/store-dynamo.mjs   DynamoDB store (TransactWriteItems + condition expressions)
  src/public/            index.html, styles.css, app.js (UI), snow.js (pixel snow engine)
  test/claims.test.mjs   race, idempotency, over-pledge, redirect, release/deliver accounting, ownership
```

---

## 1. MUST: Put it on GitHub now (15 min)

Do this **first**, before deploying. The rules disqualify a repo whose history doesn't match the event dates, and an early commit protects us.

1. Install Git if needed: `winget install Git.Git`
2. In `blanket-run`:
   ```powershell
   git init
   ```
   ```powershell
   git add .
   ```
   ```powershell
   git commit -m "Blanket Run: winter clothing runs for Delhi night shelters"
   ```
3. Create a **public** repo on GitHub named `blanket-run`. Leave "add README" unticked. Then:
   ```powershell
   git remote add origin https://github.com/<your-user>/blanket-run.git
   ```
   ```powershell
   git branch -M main
   ```
   ```powershell
   git push -u origin main
   ```
4. Commit and push again after every step below, with small honest commit messages.

`.gitignore` already excludes `node_modules/`, `.aws-sam/` and `samconfig.toml`. **Never commit AWS keys.**

**Done when:** the repo opens in a signed-out browser window.

---

## 2. MUST: Deploy to AWS (45–60 min)

### 2.1 Install tools
```powershell
winget install Amazon.AWSCLI
```
```powershell
winget install Amazon.SAM-CLI
```
Close and reopen the terminal, then check:
```powershell
aws --version
```
```powershell
sam --version
```
Docker is **not** needed. We don't use `--use-container` or `sam local`.

### 2.2 AWS account and credentials
- Use an AWS account you own. A new account gets the free tier plus up to $200 in credits. **Warning: a brand-new account can take minutes to hours to activate.** If it isn't active within 20 minutes, use the fallback in 2.7.
- Create credentials. The simplest way for a hackathon:
  1. In the console, go to **IAM → Users → Create user**, for example `blanket-run-deployer`.
  2. Attach the policy `AdministratorAccess`. Delete this user after the event.
  3. **Security credentials → Create access key → CLI.**
  4. Run this and type the keys yourself:
     ```powershell
     aws configure
     ```
     Use region **`ap-south-1`** (Mumbai) and output `json`.
- Check it works:
  ```powershell
  aws sts get-caller-identity
  ```

### 2.3 One fix before building
`sam build` for Node usually expects a `package.json` inside the function folder (`CodeUri: src/`). Create `src/package.json`:
```json
{ "name": "blanket-run-fn", "version": "1.0.0", "private": true }
```
This has no dependencies. The AWS SDK v3 already ships in the `nodejs22.x` runtime.

If `sam build` still complains, skip it. `sam deploy` can package `src/` directly.

### 2.4 Build and deploy
In `blanket-run`:
```powershell
sam build
```
```powershell
sam deploy --guided
```
Answers:
| Prompt | Answer |
|---|---|
| Stack Name | `blanket-run` |
| AWS Region | `ap-south-1` |
| Parameter AllowReset | `true` (needed for the demo) |
| Confirm changes before deploy | `N` |
| Allow SAM CLI IAM role creation | `Y` |
| Disable rollback | `N` |
| AppFunction has no authentication. Is this okay? | `y` (it's a public demo) |
| Save arguments to configuration file | `Y` |

When it finishes, copy the **AppUrl** output, for example `https://abc123.execute-api.ap-south-1.amazonaws.com/`. Later deploys are just `sam build` then `sam deploy`.

### 2.5 Verify the live app (do every check)
Open the AppUrl.
1. The header badge reads **"Live on AWS · DynamoDB"**. If it says "Local · in-memory", `TABLE_NAME` isn't reaching the function: check the template's `Environment` block.
2. The board fills with demo data. The first load seeds the table, so it can take 1–2 seconds.
3. Type a name, claim a run, mark it picked up, then delivered. The bars and stats move.
4. Click **Try a double claim**. One green toast and one red "Someone got there first".
5. Edit a shelter's need below what's on the way. The run turns amber with redirect buttons. Redirect it.
6. Release a run. The stock goes back up.
7. Log a donation. The stock chip flashes.
8. Open it on a phone too.
9. AWS console → DynamoDB → table `blanket-run-BlanketTable-…` → **Explore items**. You should see `POINT#`, `SHELTER#`, `CLAIM#` and `LOG` rows. This is a shot for the video.

### 2.6 If something breaks
- Logs:
  ```powershell
  sam logs -n AppFunction --stack-name blanket-run --tail
  ```
- **500 on a claim**: look in the log for `ValidationException`. It usually means an expression mistake in `store-dynamo.mjs`. The error names the attribute. Fix it, then run `sam build` and `sam deploy`.
- **A double claim gives two winners**: this must never happen. Check that the `ConditionExpression` on the stock update is `qty >= :q`.
- **"Body must be JSON" errors**: API Gateway sometimes base64-encodes bodies. The handler already handles `isBase64Encoded`.
- **Stale UI after a deploy**: hard-refresh with Ctrl+F5.

### 2.7 Fallback if no AWS account works in time
The event page offers **free 8-hour AWS sandboxes, no account needed** (builder.aws.com → workshops). Start one, copy its temporary credentials into the terminal (`aws configure`, plus `aws configure set aws_session_token …`), then deploy as above. The sandbox expires after 8 hours, so **record the video while it's up.**

**Done when:** every check in 2.5 passes on the AppUrl. Commit and push.

---

## 3. SHOULD: Prove the concurrency at scale (30 min, high value for the demo)

The judges' main question about the hard part is whether it really holds under load. Add `scripts/race.mjs`: 10 "phones" try to claim the same bundle at the same instant against the live URL.

```js
// node scripts/race.mjs https://<AppUrl>/
const base = process.argv[2].replace(/\/$/, '');
await fetch(`${base}/api/reset`, { method: 'POST' });
const { suggestions } = await (await fetch(`${base}/api/state`)).json();
const g = suggestions[0];
console.log(`10 volunteers grab "${g.qty} ${g.category}" at once…`);
const tries = Array.from({ length: 10 }, (_, i) => fetch(`${base}/api/claims`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ claimId: crypto.randomUUID(), pointId: g.pointId, shelterId: g.shelterId,
    category: g.category, qty: g.qty, volunteer: `Volunteer ${i + 1}` }),
}).then(async (r) => ({ i: i + 1, status: r.status, body: await r.json() })));
for (const r of await Promise.all(tries)) console.log(`Volunteer ${r.i}: ${r.status === 201 ? 'GOT IT' : r.body.error}`);
```
**Expected:** exactly **1** success and 9 refusals ("only 0 … left"). Run it on camera in the video next to the DynamoDB console. Add a line to the README's "Run it locally" section. Commit.

---

## 4. MUST: Demo video (60 min including editing)

**Rules:** under **3:00**, uploaded to YouTube as **unlisted** (or public), and the link must open in a **signed-out** browser. **No live demo happens.** If it isn't in the video, it doesn't count, and that includes AWS.

**Recording:** Windows Game Bar (Win+Alt+R) or OBS. 1080p, browser zoom 100%, close other tabs, quiet room, microphone close. Use Clipchamp (built into Windows) to trim. Speak plainly. Start from a fresh board: **Reset demo** in the Activity card.

| Time | Screen | Say (roughly) |
|---|---|---|
| 0:00–0:20 | Hero with snow falling | "Every winter, Delhi's night shelters run short of blankets while donations pile up across the city. Volunteers coordinate on WhatsApp, two people grab the same bundle, and one shelter gets 70 blankets while another gets none. Blanket Run fixes that." |
| 0:20–0:45 | Board: shelters, points, map | "Shelters post what they need. Collection points log donations. Blanket Run suggests runs, shortest trips first, and never promises the same stock twice." |
| 0:45–1:15 | Type a name, claim, watch the map route appear, pick up | "I claim 10 jackets from Lajpat Nagar to Nizamuddin. The stock drops, the bar turns amber, and my route shows on the map." |
| 1:15–1:45 | **Try a double claim**, then `race.mjs` in a terminal | "Hard part one: two volunteers tap Claim at the same moment. One wins, and the other is told right away. Here are 10 at once against the live AWS backend: exactly one succeeds." |
| 1:45–2:15 | Lower Nizamuddin's jacket need, amber warning, redirect | "Hard part two: needs change mid-route. Nizamuddin got jackets from elsewhere, so my run is flagged and I'm offered the nearest shelter that still needs them. One tap redirects it, and the numbers rebalance." |
| 2:15–2:45 | `template.yaml`, CloudFormation outputs, DynamoDB items, badge "Live on AWS" | "It runs on AWS: API Gateway and one Lambda serve the app, and DynamoDB transactions with condition expressions guarantee no double claims. It's all one SAM template, inside the free tier." |
| 2:45–2:58 | Deliver, green snow burst, stats | "Delivered. Someone sleeps warmer tonight. That's Blanket Run." |

Upload, set to **Unlisted**, open the link in an InPrivate window to confirm it plays, and paste the link into the README under the title.

---

## 5. MUST: Writeup (20 min)

Paste this into the form and adjust it to taste. Keep it truthful: **features that appear only in the writeup don't count.**

> **Blanket Run: get donated warmth to the shelters that asked for it**
>
> **Problem.** In Delhi's winter, volunteer groups collect blankets and jackets at gurudwaras, community centres and RWA offices, while night shelters each need different things. Coordination happens in WhatsApp groups, so two volunteers claim the same bundle, one shelter is oversupplied while another gets nothing, and when a shelter's needs change mid-evening, runs already on the road go to the wrong place.
>
> **What we built.** One shared live board. Shelters post needs, collection points log stock, and the app suggests runs (shortest trips first, never promising the same stock twice). Volunteers claim, pick up and deliver. A live map shows every run. If a shelter's need drops below what's already on the way, the affected runs are flagged and offered the nearest shelter that still needs them, with one-tap redirect.
>
> **The hard part.** Claims are a single DynamoDB `TransactWriteItems` call with three conditions: the stock is still there (`qty >= q`), the shelter still needs it (`open >= q`), and the claim id is new (idempotent retries). Two simultaneous claims can never both win: the loser gets a clear message. Need changes use optimistic locking, and redirects and releases are guarded transactions, so the invariant `open = needed − pledged − delivered` always holds. We tested 10 simultaneous claims against the live backend: exactly one succeeds.
>
> **Where AWS fits.** API Gateway (HTTP API) → AWS Lambda (Node.js 22, arm64) → Amazon DynamoDB (single table, on-demand, TTL on the activity log), all defined in one AWS SAM template and deployed with the SAM CLI in ap-south-1, inside the free tier.
>
> **AI tools used.** Claude Code (Anthropic).
>
> **Repo:** <link> · **Live app:** <AppUrl> · **Video:** <YouTube link>

---

## 6. MUST: Submission checklist (15 min, finish by 23:00 IST)
- [ ] Every team member has **registered for the tour with their own account**. A captain can't register others.
- [ ] Every member's **student status is verified on AWS Builder Center**. It's mandatory, but can be done after submitting. Add a profile picture and bio, and join the WeMakeDevs space.
- [ ] Repo is **public**, history dated 20 Dec, no secrets in it (search the repo for `AKIA` before the final push).
- [ ] README has the live AppUrl and the video link at the top.
- [ ] Video is under 3:00, unlisted or public, and **plays signed out**.
- [ ] The video **shows AWS** (console, template, live badge), not just mentions it.
- [ ] One submission per team, on the Winter Hacks form.
- [ ] Keep the AWS stack running until judging ends. It costs ~₹0 on the free tier. Afterwards: `sam delete`, and delete the IAM user.

---

## 7. NICE TO HAVE: only if everything above is done before ~22:00 IST

Pick at most one. Each one must be **in the video** to count. Re-run `npm test` and the Step 2.5 checks after any change.

1. **Auto-release stale claims (EventBridge + Lambda, ~45 min).** A run claimed but not picked up within 2 hours goes back to the pool. Add a second function on a `Schedule` event (`rate(10 minutes)`) that scans `CLAIM#` items with `status = claimed` and `createdAt` older than 2 hours, and calls the same release transaction (reuse `store.release` with the claim's own volunteer). Add a matching test with a fake clock in the memory store. This shows another AWS service doing real work.
2. **Split a run (~40 min, UX win).** When a shelter needs only part of an at-risk run, offer "Drop 4 here, take 6 on". Implement it as a transaction: lower the claim's qty, create a second claim for the rest pointed at the new shelter, and adjust both need rows. Needed in `logic.mjs` (`decorate` → offer a split option), both stores, `handler.mjs` (`POST /api/claims/{id}/split`) and `app.js` (button in the risk card).
3. **SMS alert when a run becomes at risk (Amazon SNS, ~40 min).** The SNS SMS sandbox needs verified phone numbers, so test this early or skip it.

Do **not** start Cognito sign-in tonight. It touches every screen and every route. Keep it in "What's next".

---

## 8. Risks and how to handle them
| Risk | What to do |
|---|---|
| New AWS account not activated | Use the 8-hour sandbox (2.7). Record the video while it's live. |
| DynamoDB store bug shows up live | `sam logs … --tail`, fix, redeploy. The in-memory tests describe the expected behaviour exactly. |
| Running out of time | Skip 3 and 7. Steps 1, 2, 4, 5 and 6 alone make a complete, strong entry. Never miss the form deadline for polish. |
| Video over 3:00 | Cut the intro, never the double claim or the AWS shots. |
| Someone on the internet uses "Reset demo" | Only matters during judging. After recording, redeploy with `AllowReset=false`: `sam deploy --parameter-overrides AllowReset=false`. Also remove the reset step from `scripts/race.mjs` if you do this. |

## 9. Honest limitations (write these in the README; judges respect it)
- There's no sign-in. A volunteer is identified by the name they type. Next step: Cognito.
- Demo data uses real Delhi neighbourhoods with made-up quantities.
- Suggestions are a greedy nearest-pair heuristic, not an optimal route plan.
- The board polls every 4 seconds rather than pushing updates. Next step: API Gateway WebSockets.

## 10. How it maps to the judging criteria
| Criterion | What covers it |
|---|---|
| Idea and impact | A real winter problem (night shelters, donations), a specific person (volunteer coordinator), a specific night |
| Built on AWS | Lambda + API Gateway + DynamoDB transactions + SAM, deployed live; the 10-way race against the live backend |
| Design and usability | Snow and map visuals, "Start here" onboarding, 3-step strip, clear conflict messages, works on phones |
| Execution | One flow that works end to end, 7 tests, live URL |
| Demo video | The script in Step 4 hits every criterion in under 3 minutes |
