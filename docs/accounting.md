# Accounting and estimation

The ledger has one authoritative layer and two estimate layers:

- **Measured usage** from the provider (`TokenUsage`) anchors every token total.
- **Content-source splits** are character-weight estimates normalized to that measured prompt.
- **Costs** are computed from the configured price table, and **Web API counts** are host-observed tool-call counters priced at configured rates.

None of the cost numbers is a provider bill.

## Usage anchors

`TokenUsage` carries four disjoint buckets: `inputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`. `reasoningTokens` is a subset of output and is never added on top.

- `promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens`
- `outputTokens = outputTokens`
- `totalTokens = promptTokens + outputTokens`

A record is **measured** when the stream produced a usage chunk with at least one non-zero bucket. When the stream ends without usage, or reports all four buckets as zero, the record stores `usage:null`, `usageEstimated:true`, an estimate-filled `promptTokens`, and `outputTokens:0`. `max-tokens` finishes count as successful attempts; `error`/`aborted`/`unknown` are marked on the attempt.

Each record keeps `estimatedPromptTokens`, `estimateScale`, and `estimatorVersion:'char-v1'` so estimator error is auditable. Records have no provider request id; the id is `sha1(sessionId|ts|counter|purpose)`.

## Content-source estimation

The `char-v1` estimator mirrors the host token meter's structure:

- ASCII text: **0.275 tokens/char**; non-ASCII text: **0.9 tokens/char**;
- **+4** structural overhead per content block; **+4** role overhead per non-system message;
- system text is priced by text density plus one role overhead (no per-block overhead);
- tool declarations are priced as one serialized JSON array plus one block overhead;
- image blocks use `ctx.llm.imageRequestPricing` when the route provides it (visual tokens plus the model-visible placeholder text); otherwise a structural JSON estimate is used. Files use `ctx.llm.fileRequestText` when available, otherwise the structural estimate.

Raw category estimates are then normalized per call so the integer categories sum **exactly** to the measured `promptTokens`: each category is scaled and rounded, and the rounding residual is applied to the largest category. An extreme rounding case can fall back into the `unknown` category (labelled *Unattributed* in the UI), but the invariant check still holds.

### Categories and groups

Raw categories name the model-visible source: `user`, `assistant-text`, `assistant-other`, `reasoning-replay`, `tool-call-args`, `tool-result:<tool>`, `tools:<group>`, `injected:*`, `system:<section>`, `developer-message`, `unknown`, and so on. `summary.byCategory` keeps every raw key.

`summary.byCategoryGroup` folds them into `user`, `assistant`, `developer`, `reasoning`, `tool-call`, `tool-result`, `tool-decl`, `memory`, `skill`, `agent-teams`, `history`, `injected`, `auto-review`, `system`, `other`. Memory/skill absorb their tool declarations (`tools:memory`, `tools:skill`), their tool results, and their injected context (`injected:memory*`, `injected:skill*`); `system:mnemon*` also joins memory. Since M2.10, `injected:auto-review` maps to its own `auto-review` group and never folds into `user`. Every group with tokens is shown — there is no top-N fold.

Auto-review re-sends the synthetic user-role transcript on every review call. Counting that repeated transcript as `user` made the group describe model-generated review input rather than the human's turn; the raw category is now `injected:auto-review` and the group is **自动审查 / Auto review**. The category detail table labels it **自动审查输入 / Auto-review input**, and other `injected:*` keys keep the raw-key fallback. Only the category key and the normalized token count are stored — never the transcript text. The Host migrates records whose request detail is still retained (`retainRequestDays`, default 30 days), so those older ranges report the same split instead of leaving the tokens under `user`; daily-only days beyond the detail window keep their historical `user` attribution. In the M2.10 live sample auto-review accounted for ~96% of the old user-category tokens (211M of 220M).

`summary.byToolGroup` aggregates prompt tokens by tool group and **has existed since M1a**; the Sources tab renders it rather than deriving it from categories.

### Tool declarations

Declarations are attributed using the `projectToolUpdates` semantics, not a naive `options.tools + additions` sum:

- `history.tools + updates[].additions`, with `deferLoading` applied;
- for `addition-only`, filter by the active tool names from `options.tools`;
- when the request prefix omits developer updates, fall back to `options.tools`;
- when the route's `toolUpdate` mode cannot be resolved synchronously, fall back to `options.tools`.

Developer messages are attributed only when that projection keeps them in the request; routes that strip developer messages in mid-conversation updates do not count them.

### Purposes

Purpose comes from `GenerateOptions.purpose`: unset means main chat (`chat`); declared values include `auto-review`, `compaction`, `session-title`, and `timeline-report`. Purpose is read from the request, never guessed from text. Auto-review calls are captured because the Host observes `llm/stream` directly, including calls that never reach a session log. Each auto-review call re-sends the transcript; M2.10 attributes that synthetic input to `injected:auto-review` (group `auto-review`) rather than `user`.

## Cost

Cost is computed per request from the configured `pricing` table:

```
amount = Σ tokens(bucket) × price(bucket, tier) / 1,000,000
```

`tier` comes from the request timestamp in Asia/Shanghai: peak on weekdays `[09:00,12:00)` and `[14:00,18:00)`, off-peak otherwise (nights, lunch, weekends, listed holiday dates). Off-peak uses the `offPeak` override for each field, falling back to peak when absent. The record stores `{amount, priced, currency, priceVersion, tier}`.

- No matching price entry, or `usage:null`, means `priced:false` and `amount:0`.
- Estimate-filled records (`usageEstimated:true`) are never priced.
- Amounts are rounded to six decimals.
- Config changes to `pricing` or `pricingOffPeakDays` trigger one reprice of retained detail rows on the next Host start; days without detail keep the previously recorded cost. An empty table stops pricing new calls but does not erase recorded amounts.
- When the configured table spans currencies, totals are **not summed across currencies**: `cost.currency` becomes `mixed`, `cost.amount` is `0`, and the amounts live in `totals.costByCurrency` and each `byDay[].costByCurrency`. The UI marks this as `Mixed` / `混币`.

All amounts remain configured-price estimates, not a provider bill.

The token tables split input tokens into **uncached input** (`prompt − cacheRead − cacheWrite`), **cached input** (`cacheRead + cacheWrite`), and **output**. The three columns use distinct theme colors, and the daily trend chart stacks the same three series. Daily model entries carry the same cache buckets since this change; retained daily files are backfilled from detail once (`meta.modelCacheVersion`), while rows without measured cache buckets keep the prompt total in the uncached column and render the cached column as `—` rather than inventing a split.

Unpriced requests are counted separately and are never assigned a fabricated cost. Since M4, `summary.unpricedReasons` splits the count by cause: `aborted`, `transport`, `no-usage`, `no-price`, and `other`; a legacy daily file without the reason map contributes an `unknown` remainder. The cost card renders this breakdown, and the Details tab can filter to unpriced rows and shows the per-request reason. A request is `no-price` when the Host has measured usage but no matching price entry, and `no-usage` when the provider returned no usage (aborted/transport failures take precedence).

## Web API counts and estimates

The Host observes the outcome of every `web_search` and `web_fetch` dispatch through the global `tools/result` hook and records it in a separate per-day file, `webapi/<YYYY-MM-DD>.json`, using the host-local day bucket (the same one as `requests/` and `daily/`). These counters are deliberately outside the request JSONL and daily aggregates, so detail rebuilds and cost repricing never touch them; `retainDailyDays` prunes them.

Each tool counter carries both observed calls (`ok` / `failed`) and a **billable** request count. The billable count follows the DeepSeek Search/Fetch billing rules:

- **Search**: billable only when the call succeeded and the result contains at least one source. In `countMode:'query'` (default), one billable unit is recorded per distinct query in the `web_search` call (DSH sends one Search API request per query); `countMode:'call'` keeps the legacy one-unit-per-tool-call estimate. Empty results are not billable.
- **Fetch**: billable only for HTTP 200 with a non-empty decoded body. DSH treats a non-2xx response as a successful tool result, so `isError` alone would overcount.
- **Modes**: `webApiBilling.search:'server'` (native server-side search) and `webApiBilling.fetch:'http'` (direct HTTP fetch) record zero billable units, because neither incurs a per-request DeepSeek Search/Fetch API charge. The observed call counts remain visible.

```
amount = search.billable / 1000 × searchPerThousand
       + fetch.billable / 1000 × fetchPerThousand
```

The currency comes from `webApiPricing.currency`. `cost.priced` is true only when at least one billable unit exists; a range with only failures, empty results, or free-mode calls reports `0` and `priced:false`. Observed failed calls are counted but never billed. The card also lists the billable count and, for `server` / `http` modes, says that no separate DeepSeek web API charge applies.

The Web API amount is **recomputed at read time** from the current `webApiPricing`, unlike token cost, which is stored per request. Editing the rates therefore restates the estimate for every historical range too. Daily files written before billable units existed fall back to their observed `ok` count, preserving the previous estimate.

### Known limits

- The Host still cannot see the provider's own bill. A multi-query call's merged `sources` cannot tell which individual queries were non-empty, so `query` mode is an estimate; a batch that fails may still have produced billable successful queries, and those are not recoverable.
- A fetch result without an exposed body is judged by HTTP 200; an empty-body 200 is only excluded when the body is available.
- Native server-side search runs an auxiliary model turn; its Search API charge is zero, but the extra model tokens may not be captured by this ledger's `llm/stream` accounting.
- A provider may bundle search into a model turn; the Host cannot see those searches at all.
- Free quotas, rounding, and price changes are unknown to the Host.
- Treat the card as an observability estimate and reconcile against the provider console when it matters.

### Amount and balance (M7)

`summary.byDay` carries model requests and the token-cost estimate; since M7 `summary.webApi.byDay` carries the per-day billable counters and Web API estimate. The Amount chart sums the token and Web API estimates in the selected currency for the "estimate" series, and plots model requests from `summary.byDay.requests`.

The balance monitor calls the configured DeepSeek account-balance endpoint (default `https://api.deepseek.com/user/balance`) hourly and on panel refresh, using the re-resolved `DEEPSEEK_API_KEY` credential. One local-day file stores the first and last snapshot; only the last snapshot of the preceding day and the current day are needed for the "actual" series:

```
actual(day) = previous day last total - current day last total
```

A positive value means the balance fell. It is account-wide and includes top-ups, grants, and other clients; it is not DSH-only spend. Daily snapshots are retained with the same 365-day retention as daily aggregates. A missing credential, HTTP error, or network failure only changes the monitor status and never affects token accounting; the API key is never persisted by this plugin.

### Per-session attribution

Since M2.5 the observer records the agent session attached to each counted call (`exec.agent`, preferring `agent.id` then `agent.session.id`). A call whose session cannot be resolved goes to the reserved `unknown` bucket.

- Each day file holds at most **500 session buckets**: 499 named sessions plus `unknown`. A new session beyond the cap is folded into `unknown` (one diagnostic per day), so day totals always equal the sum of the buckets.
- `summary.webApi.bySession` returns at most the **top 100** sessions per range, sorted by calls, then search count, then session id. The table folds to 10 rows and can expand to those 100.
- A session whose calls all failed still appears, with an em-dash cost (only successes are billable).
- Malformed day files and malformed buckets are tolerated per day; missing counters default to zero.

### Session drill-down

The Sessions tab calls the Host's `sessionDetail` RPC with `{range, sessionId, includeDescendants}`. The Host resolves the session plus descendants from the full-range `bySession` rows, then rebuilds the scoped summary from retained request detail: totals, purpose, models, content sources, tool groups, daily rows, cache, and cost are all filtered to that session set. The response also carries the selected session row, its direct children, `sessionIds`, a session-scoped Web API block, and `detailAvailable` / `detailPartial` / `detailReason`.

- Detail aggregation uses the request-detail retention window (default 30 days), which covers the panel's `today` / `7d` / `30d` ranges. There is no per-session 365-day aggregate.
- If detail rows are missing, the cards are synthesized from the aggregated `bySession` row and breakdowns are empty with `detailAvailable:false`; partial detail is reported rather than silently presented as complete.
- Session-scoped search/fetch counters are read directly from the Web API session buckets, not from the range's capped `bySession` list, so a session beyond the 100-row display cap still reports its calls.
- The embedded request table calls `requests` with `sessionIds` (1–500 ids) in subtree mode, or `sessionId` in single-session mode; totals are computed before pagination.
- There is no per-session dedicated export or URL route in v1; the global range export and Details filters are unchanged.

### Unattributed rows (pre-M2.5 history)

M2.4 day files carried only daily totals and no `sessions` map. Those calls cannot be attributed to a conversation, so the Host exposes `summary.webApi.unattributed`: the exact remainder

```
totals − Σ(per-session buckets)
```

with the same `search`/`fetch`/`calls` counters and cost shape as a session row. It is computed from the complete session map **before** the 100-row cap, so a row dropped by the cap never inflates it. Overflowed sessions are already in `unknown` and therefore count as attributed, not unattributed. The remainder is zero on a range whose session map covers every counted call.

On the panel, the **搜索 / 抓取会话 / Search & fetch sessions** tables render this remainder as a synthetic **unattributed** reconciliation row (not a session and never linked to one) when it is non-zero. On the Overview Top 5 it is appended to the hint as an extra count instead of a row (the compact summary is only rendered when at least one session row exists). This explains why the Web API card can exceed the sum of visible per-session rows after upgrading, and the history ages out with the daily retention.

## Privacy and what is stored

The ledger stores only:

- token counts, cost numbers, category/group names, counts, timestamps;
- `sessionId` / `parentSessionId`, delegation depth, origin, preset, purpose, provider, model, reasoning effort;
- hashes (record id, pricing fingerprint, system-section match hashes);
- `attribution_error: {name}` — never the exception message, which could embed prompt text.

It stores **no** prompt text, system-prompt text, tool arguments, tool results, or session titles. Structured system messages are attributed from their `source.sections` names and indexes; section text itself stays in memory. Legacy whole-prompt messages are matched against `system-prompt/assemble` snapshots kept only in memory (a bounded per-session ring buffer).

Attribution follows the same privacy rule for auto-review: its synthetic user-role transcript is counted under raw category `injected:auto-review` and the **自动审查 / Auto review** group, never under 用户 / User. Only the category key and the normalized token count are persisted; the transcript itself is never written to the ledger or sent over RPC. The Host migrates records whose request detail is still retained (default 30 days); daily-only older days keep their historical `user` bucket.

Session titles are resolved at render time from the live client `useSessions` store (`displayTitle`, then `title`, then the short id). They are never written to the ledger, sent over RPC, or included in an export.

RPC data endpoints are read-only; `config.set` writes only this plugin's own Config through the host `configEditor`. To delete the data: stop DSH, delete `<DSH_HOME>/token-attribution/` (or the configured `dataDir`), then uninstall the bundle.
