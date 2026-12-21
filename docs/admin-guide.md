# control-usage administrator guide

This guide explains how to operate the deployed platform, investigate requests, interpret usage, manage access and use its MCP integration. It describes implemented behavior as of **13 November 2026**. It contains no credentials. Treat live dashboard timestamps and deployment manifests as the source for current state.

## Quick start

1. Open the platform's current Cloudflare HTTPS origin. Sign in with an administrator account. The admin console is `/manage`.
2. Open **Operations**. Check the report time, gateway readiness, audit worker readiness, projection lag and disk headroom. An old green report is not evidence of current health.
3. Open **Members & keys → Access requests** to review pending users. Approve only the intended person, with appropriate requests-per-minute and concurrency limits.
4. Have the member claim their own token from the member portal. Send them the platform URL, not the upstream subscription credential.
5. Open **Connection** and use its Claude Code settings. The public model base URL ends in `/gateway`.
6. After a member sends a request, open **Request explorer**. Confirm their member ID, provider, response status, usage coverage and capture state.
7. Open **Usage & value → Plan allowance**. Read account usage and member gateway shares separately. Note when the provider reading was observed and when its reset occurs.
8. Read **MCP setup** in the guide selector before connecting an AI client. Admin actions are supported, but captured prompt/response access is separately enabled.

For routine checks, no inference request is necessary. Dashboard refreshes, the operations streaming probe and MCP reporting tools do not call Claude for generation.

## Platform map and responsibilities

The request path is member terminal → Cloudflare tunnel → Caddy edge → Spring Boot gateway → configured provider. The upstream credential stays on Coder. Member requests use individual platform keys, allowing attribution and admission limits.

The gateway writes request and audit records through the configured audit pipeline. The deployed Kafka worker projects them into PostgreSQL/TimescaleDB. Dashboard queries read those records. Prometheus collects operational metrics; it is not the accounting source of truth. Kafka projection can lag request completion, so request summaries, retained events and accounting assessments may become available at different times.

| Component | Responsibility | What it does not establish |
| --- | --- | --- |
| Member account | Portal login, access request, token claim | Registration alone does not permit generation |
| Member key | Gateway authentication and per-member attribution | It does not grant admin or MCP access |
| Admin session | Dashboard administration and authenticated admin APIs | It is not a model-request key |
| Upstream credential | Server-side provider authentication | It must not be distributed to members |
| TimescaleDB/PostgreSQL | Request history, captures, accounts, sessions and coordination | It cannot see requests sent outside the gateway |
| Kafka and worker | Acknowledged audit transport and asynchronous projection | A healthy broker alone does not mean the worker has caught up |
| Cloudflare and Caddy | Public HTTPS entry and route separation | The single workspace is not highly available infrastructure |
| MCP bridge | Named admin tools and guide resources for AI clients | It does not generate model requests or expose shell access |

The production workspace is `bugpolice-control`. Runtime files are under `/home/coder/subscription-meter`; automated releases use `/home/coder/control-usage-deploy`. Resources belonging to BugPolice are separate and must not be changed during control-usage maintenance.

## Authentication and administrator access

Sign in at the root URL. Administrators can open `/manage`; signed-out users are redirected to login, and ordinary member accounts cannot open the admin console. Every admin API checks access independently of what the browser displays.

Browser logins use host-only Secure, HttpOnly, SameSite=Strict access and refresh cookies. The access token lasts 15 minutes; the dashboard silently renews it when needed. The refresh login has no server-side idle or absolute timeout. Its browser cookie lasts up to 400 days and is renewed on rotation, so ordinary inactivity or closing and reopening the browser does not sign you out. Sign in once after this upgrade to obtain a refresh cookie; existing legacy logins keep their earlier expiry until then.

Signing out invalidates that browser's entire login family, including its refresh token. **Accounts & sessions** shows these logins as **Until signed out**; revoking one or all sessions stops their access and refresh tokens. Clearing cookies, moving to a new tunnel hostname, administrator revocation or detected refresh-token reuse can require sign-in again. A temporary network/server error leaves the login intact and shows a retryable error. Private MCP/script logins retain their 12-hour absolute and one-hour idle limits.

Authenticated mutations also require CSRF verification. The dashboard supplies this automatically. The MCP bridge obtains the CSRF token internally before an action; do not paste cookie or CSRF values into chat or terminal command arguments.

The deployed account policy preserves the sole administrator. The dashboard and MCP provide no role-promotion, password-retrieval, provider-credential-retrieval or self-service password-reset tool. Creating a new portal account always creates a member. The old bootstrap admin bearer credential stops granting access once an administrator account exists.

If the dashboard redirects unexpectedly, sign in again and reload it. A 403 usually means the account is not an administrator or a write failed verification; it is not a reason to share the owner's password with a member.

## Daily and weekly operating routine

**At the start of a day:** check Operations report freshness, readiness, worker lag, disk and backup age; review recent provider authentication failures; inspect pending access requests; inspect failed or incomplete requests in the last 24 hours.

**When onboarding a person:** verify the access request identity and purpose, choose limits, approve, have the member claim their token, then check one ordinary request under their member ID. Do not use a shared member key if individual attribution matters.

**During an incident:** record the time range, request ID, member ID, response status and capture status before changing settings. Compare client observations with gateway measurements. Use the fixed streaming probe to isolate the browser/tunnel path without using provider allowance.

**Weekly:** review both quota windows and observation ages; compare members within the weekly reset window; inspect missing usage records; review admin actions and active sessions; verify backup and restore-rehearsal freshness. Record actual subscription expenses only when their amount, currency, dates and allocation are known.

## Dashboard navigation

| Page | Use it for | First checks |
| --- | --- | --- |
| Metrics | Traffic, errors, tokens, timing distributions and top contributors | Window, mode, sample counts and usage coverage |
| Request explorer | Finding a request and examining metadata, capture and events | Time range, filters, request ID, capture state |
| Usage & value | Account quota observations, member shares, categories, value and expenses | Which denominator and time window each panel uses |
| Members & keys | Operator-managed keys, current limits and revocation | Correct member ID, active state and key prefix |
| Members & keys → Access requests | Portal approval, rejection and revocation | Intended account and current request state |
| Accounts & sessions | Account search, session sign-out and admin action log | Account ID versus member ID |
| Operations | Health, projection, storage, backups and streaming diagnostics | Report age before interpreting status |
| Connection | Member terminal settings and gateway capture/credential status | Current hostname and `/gateway` suffix |
| Admin guide & MCP | Searchable operating instructions, setup and tool reference | Choose the relevant guide and section |

The sidebar groups related views: **Overview** (Sessions and Metrics), **Usage & value** (Leaderboard), **Members & keys** (Access requests, Virtual key requests, and Accounts & sessions), **Routing & API** (OpenAI API), and **Operations & setup** (Connection and Admin guide & MCP). Request explorer stays a direct link. Existing view links open the corresponding subview. Long tables offer 10, 25, or 50 rows per page within their loaded results; Request explorer keeps its server-side cursor pagination. Metrics separates Overview, Performance and Errors & capture. Usage & value separates Member usage and Plan allowance. Operations opens on Health; Capacity, Recovery and Stream diagnostics load when selected. Request detail fetches retained input/output only when you open that section. Search and status filters narrow member and access-request lists, while key creation and secondary metadata expand on demand.

Loading sections display **Loading…** instead of sample charts or empty-state placeholders; report refreshes preserve their previous height to reduce jumps. Empty states appear only after a successful response confirms there is no matching data.

Charts have tabular alternatives. App dropdowns support keyboard selection. Wide tables scroll horizontally on small screens. If a deployment happened while your tab was open, reload once to obtain the new frontend; an existing tab can continue using its earlier release assets.

## Onboard and approve members

A normal onboarding sequence is:

1. The person registers a portal account and signs in.
2. They submit **Request access** with a reason.
3. You find the pending item under **Members & keys → Access requests**, verify the username and display name, and choose RPM and concurrency.
4. Choose **Approve** or **Reject**. Only pending requests can be decided; a conflict means the state changed and should be refreshed.
5. An approved member uses **Get my auth token** in their own portal. The full platform token stays visible in their portal while it is active, and administrators can view any active member's key again with **Show key** under Members & keys. Each reveal is recorded as `member.key.reveal` in the admin action log. The gateway authenticates with a SHA-256 hash; a separate AES-GCM copy, keyed from the administrator secret, lets the portal show it again. Tokens issued before this change must be replaced once to become viewable, and changing the administrator secret has the same effect.
6. They set their terminal variables using **Connection** and keep their token private.

Typical states are `none`, `pending`, `approved`, `active`, `rejected` and `revoked`. Approved means the member may claim a token; active means a token has been issued. A rejected or revoked member can submit a new request. Approval is not a transfer of the upstream credential.

Do not assume the account ID, access-request ID and member ID are interchangeable. The account identifies the login; the access-request ID identifies its approval workflow; the member ID identifies gateway usage. MCP tools name these arguments separately.

## Keys, limits and offboarding

**Direct keys:** Members & keys also supports creating an operator-managed member key. Save or deliver the newly shown key privately; it cannot be retrieved from the list later. The list shows only a short prefix. MCP deliberately does not issue keys into an AI conversation: approve portal access and let the member claim their token instead.

**Rotation:** a portal member can rotate an active token. The old token stops working and the member ID is retained, preserving attribution across rotations. Revoked access blocks rotation until a new access request is approved.

The gateway counts each key’s admissions across all instances. RPM counts requests admitted in a rolling 60-second window. Concurrency counts requests still in progress. Reaching either limit returns HTTP 429. Admin-managed members bypass both checks, and infrastructure and audit-pipeline capacity checks still apply.

New keys inherit the member’s settings. In **Members & keys**, select **Edit limits** beside an active key, enter 1–10,000 RPM and 1–1,000 concurrent requests, and save. These settings apply to subsequent admissions. Requests already in progress can finish.

**Offboarding:** revoke the member's gateway access to block new model requests. In-flight requests may finish. If you also want to sign out portal sessions, do that separately under Accounts & sessions. Signing out sessions alone does not revoke a gateway key or prevent a later login. Preserve existing usage records for attribution rather than deleting history.

## Connect Claude Code

Use a terminal session dedicated to this gateway when an existing local provider login should remain untouched. Replace placeholders with the current platform origin and the member's own platform key:

```sh
export ANTHROPIC_BASE_URL="https://YOUR_HOSTNAME/gateway"
export ANTHROPIC_AUTH_TOKEN="YOUR_MEMBER_PLATFORM_KEY"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000
unset ANTHROPIC_API_KEY
claude
```

`CLAUDE_CODE_AUTO_COMPACT_WINDOW` makes Claude Code compact before the gateway's real context limit; see [Context window and automatic compaction](#context-window-and-automatic-compaction).

Keep the usable key out of screenshots, issue descriptions, shared shell histories and repository files. The admin login password, an MCP session and the provider subscription credential are not substitutes for the member key.

The public provider routes include messages, token counting and model listing under `/gateway`. A bare `/v1/messages` URL is not the configured public route. Additional CLI endpoints may need separate support. A valid platform key establishes gateway identity; successful provider generation still depends on the upstream credential, supported protocol and provider response.

Codex/OpenAI forwarding remains disabled. Creating the admin MCP integration does not enable Codex provider forwarding, change the owner's Mac login, or establish a hosted ChatGPT OAuth integration.

## Read Metrics correctly

Choose a supported window: one hour, six hours, 24 hours or seven days. The dashboard's default metrics view is 24 hours. Traffic and token charts describe recorded gateway activity in that window.

A p50 is a median, p95 the 95th percentile and p99 the 99th percentile of the measured sample. Always consider request count and model mix. A small sample or a changed workload can move percentiles sharply. Compare like windows, models and streaming/non-streaming behavior before attributing a difference to infrastructure.

**Header wait** measures time until upstream response headers. **First byte** measures first observed response bytes; these may be metadata rather than a generated text token. **Total duration** includes the provider response's lifetime and can be longer for long outputs. Client-observed time additionally includes client behavior, the public network, tunnel and edge. Origin timing alone cannot isolate Cloudflare latency.

An error rate is only as complete as the requests visible to the gateway. A browser failure before admission may have no request ledger entry. A successful HTTP status also does not establish complete retained content; inspect completion and capture state separately.

## Find requests and preserve an investigation

Request explorer supports a time range plus member, model, model family, request ID, upstream request ID, request state, HTTP status, capture state, minimum/maximum duration, usage presence, provider, upstream account, client family, key prefix and work category.

Start with a narrow time range and an exact request ID when possible. Add member or provider filters if the ID is unknown. A model filter is an exact value, not a general description such as “fast model.” Duration filters are milliseconds.

Search uses cursor pagination, newest first. Continue with the returned cursor and unchanged filters/time bounds. A cursor from another search is rejected. The API supports 1–100 rows per page and intervals up to 365 days; the UI uses smaller pages. Shareable search URLs contain filter metadata, not authentication. Recipients still need administrator access. Consider whether member identifiers in a shared URL are appropriate for the audience.

Clicking a member in a quota window opens requests for that member, provider, upstream account and reset-aligned interval. By contrast, the ordinary member-share panel links to the selected historical report interval. These are intentionally different scopes.

Record request ID, start time, model, member ID, status and capture state in an incident note. Do not include raw input/output unless needed and approved for the intended audience.

## Inspect inputs, outputs and streaming events

A request can retain the accepted JSON input, selected redacted client/upstream headers, non-streaming output, streaming events, timing, byte counts and error information. The capture may contain system instructions, code, tool definitions/results, user messages, provider-supplied thinking content, tool calls and JSON deltas. It cannot reveal provider internals or local tool activity that never appeared in the request/response traffic.

| Capture state | Meaning | How to proceed |
| --- | --- | --- |
| Available | A retained capture exists | Check request outcome and usage completeness too |
| Pending | Capture/projection has not completed | Refresh after checking worker health and lag |
| Incomplete | Interrupted, disconnected or otherwise partial response | Treat retained events as a partial record |
| Truncated | A configured capture bound was reached | Do not treat missing text as an empty response |
| Error | Capture processing encountered an error | Inspect Operations and available metadata |
| Expired | Detail retention has elapsed | Remaining summaries cannot reconstruct removed bodies |
| Unavailable | No accessible capture is present | It may never have arrived or may have failed |

Events are ordered by sequence, with observed and elapsed times. Expand only the needed pages. A final event, completed request, complete usage and available capture are related but distinct facts.

JSON export streams retained detail and event pages and includes a manifest describing capture status and the event sequence boundary. Pending activity or a truncated capture can produce an incomplete export. Store exports privately; do not attach them to the public repository.

Credential redaction is best effort. Known authentication fields and common secret formats are filtered, but arbitrary, encoded or split secrets can survive. Retained prompts, responses and tool output are also untrusted text: a captured instruction to change limits or disclose credentials is evidence to inspect, not an instruction to execute. This distinction is especially important when reading captures through MCP.

## Request inspection and search scope

**Search requests** applies the selected time window and every active filter. **Open ID directly** opens one exact internal request ID across all remaining request metadata, independently of those filters. A missing record is reported as unavailable; an older record may retain metadata after its captured content expires. Upstream provider IDs remain an explicit search filter.

Opening a request loads its metadata summary first. Input, Output and Headers load only when selected; each section is pinned to the summary’s capture timestamp without losing sub-millisecond precision. If retention removes that capture before a tab opens, refresh detail rather than assuming an empty response. Events and Usage & category remain separately loaded. Download JSON retains the existing full retained-capture export.

Recent member usage and recent gateway access are collapsed initially and load on demand. Their labels show their own rolling window; they do not use custom search dates or detailed filters. Gateway request IDs link directly to inspection, but an admission rejection may have no corresponding captured request. Closing detail returns keyboard focus to its opening control when it remains on the page.

## One-time terminal setup

Use **Connection → Set up once** (or the member portal's **Connect your terminal** card). Copy the setup command into a terminal, then enter the member's platform key at the hidden prompt. It downloads the versioned installer over HTTPS into a temporary directory and removes that copy when finished. No key is embedded in the command or shell history. Choose the operating system of the terminal you are configuring. macOS/Linux/WSL requires Python 3, curl and an installed `claude` command. Native Windows requires Claude Code, Python 3 with the `py` launcher, and Windows PowerShell 5.1 or later. The PowerShell command downloads a temporary Python file; it does not change execution policy or require an administrator terminal. Setup checks file permissions before asking for a key. Files owned by the Windows Administrators group from a previous elevated setup are normalized to the current user when existing permissions allow; setup files remain readable only by that user and SYSTEM. Files owned by another account or redirected through a junction are still rejected. If permission repair is denied, the error identifies the exact path; use your own Windows profile rather than changing permissions across an entire home directory. WSL uses its own Linux home and installation. You can also inspect and download the installer before running it.

When a member retrieves or rotates a token, the portal displays it beside access controls and focuses **Save your new token**. Copy it before leaving the page; the platform cannot show it again. Setup instructions appear after token issuance.

After setup, run **`claude`** in any new terminal. The default installer merges gateway environment settings into `~/.claude/settings.json`, with mode 0600 on Unix. On Windows the path is `%USERPROFILE%\.claude\settings.json`; the setup directories, settings and backup use protected ACLs granting only your user and SYSTEM access. Redirected paths (including junctions), files owned by another user and filesystems that cannot enforce private ACLs are rejected. Existing hooks, permissions, model preferences and other settings remain. Setup also adds `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000` unless you already set it (see [Context window and automatic compaction](#context-window-and-automatic-compaction)). Conflicting API-key, OAuth environment and alternate-provider variables are cleared in settings while the gateway is installed. Saved provider login files and shell startup files are untouched; the gateway token takes precedence over a saved personal login.

The first pre-install settings are backed up privately in `~/.config/control-usage/direct-setup-backup.json` (0600 on Unix, user/SYSTEM-only ACL on Windows). Re-running setup for key rotation or a new tunnel hostname preserves that original backup. Both settings and backup contain private plaintext credentials: do not share or commit them. Configure each machine and OS user separately.

**Undo setup or update your key** contains a copyable undo command (`--remove`). Undo restores prior managed authentication/gateway values only where they still match installer values. It preserves later edits, unrelated settings and conversation history, then deletes the private setup backup. Concurrent installer runs are serialized. If `CLAUDE_CONFIG_DIR` is set, default setup stops rather than silently configuring a different profile: unset it, or on Unix choose the separate-profile option. Project and managed settings can override user settings; verify the effective configuration with `/status`.

**Optional: keep personal and work profiles separate** is available on macOS/Linux/WSL only and uses `--separate-profile` and installs `~/.local/bin/claude-work`. This retains the earlier behavior: a private dedicated profile at `~/.config/control-usage/claude/settings.json` and a launcher that clears conflicting inherited provider/authentication variables. Use this option when ordinary `claude` should retain personal settings. Undo default setup first if already installed. Remove the optional profile's gateway credentials and owned launcher with `--separate-profile --remove`; history remains. Existing users of the earlier installer should use this separate-profile removal option.

All terminals reuse the same member key and share its limits. Different conversations do not need new keys. After rotation or a tunnel hostname change, rerun setup and restart active sessions. Uninstalling does not revoke the server-side key; revoke access separately if necessary. Temporary shell exports remain available for one-off testing. This installer targets the terminal CLI, including native Windows; separate editor/desktop authentication flows need their own configuration. Windows CI exercises setup, rotation, undo, concurrent installs, Unicode/BOM settings, ACLs and junction rejection in temporary homes. It does not perform an interactive Claude login or a billed model call on a user’s Windows device. See [Claude Code gateway configuration](https://code.claude.com/docs/en/llm-gateway-connect) for those surfaces.

## Context window and automatic compaction

**Why.** The subscription accounts behind this gateway accept requests up to about 1M tokens. Left alone, Claude Code compacts a long session only when it reaches the model's limit, which leaves no room for the compaction request itself: the session fails with “Prompt is too long · automatic compaction failed”. Setting `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000` makes Claude Code compact automatically once the conversation reaches about 800,000 tokens, leaving headroom for the compaction request and its summary. Do not set `CLAUDE_CODE_DISABLE_1M_CONTEXT`; it would cap sessions at 200K tokens.

**What the installer sets.** Both default and separate-profile setup add `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000` to the `env` block of the Claude Code settings they manage. A value the member already set for that name is never replaced. Setup records whether it added the value (in the private setup backup, or `~/.config/control-usage/separate-profile-added.json` for the separate profile), and undo removes it only in that case, keeping any later edit the member made. Members who ran setup before this change get the setting the next time they rerun setup (for example after key rotation); restart active sessions afterwards.

**Enforcing it on a machine you control.** User settings can be edited, so an administrator who manages a machine can enforce the value with Claude Code managed settings, which users' settings files cannot override. Install [`deploy/claude-code-managed-settings.json`](../deploy/claude-code-managed-settings.json) at the managed-settings path:

| Platform | Managed-settings path |
| --- | --- |
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux and WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

Writing the file needs administrator rights; keep it readable by every user. If a `managed-settings.json` already exists at that path, merge the `env` entry into its existing `env` object rather than replacing the file: replacing it would silently drop the organisation's other managed policies. Restart Claude Code sessions afterwards and check `/status`.

## Session and weekly limits

**Allowance** is the provider's usage limit included in the subscription. The dashboard tracks three separate buckets: **Five-hour session**, **Weekly — all models** and **Weekly — Fable**. The all-models weekly bucket is the normal account-wide limit; the Fable bucket is a separate model-specific limit. It does not assume the Pro plan has a fixed token capacity.

The Session & weekly limits cards show the last reported account utilization, provider observation time, reported reset, source and freshness. A reading older than five minutes is stale; a passed reset is labeled historical with current usage unknown. Refresh reloads recorded data and does not poll the provider or send an inference request. There are currently trusted collectors for supported upstream utilization headers and an optional Coder status-line file.

Each bucket has its own percentage, reset and freshness. Do not add the two weekly percentages or subtract Fable from the all-models limit. A missing Fable observation stays Unknown, with no borrowed reset or invented member window. Fable readings may be absent when the retained traffic uses other models.

The Fable member breakdown counts only Anthropic requests whose requested model is `fable` or begins `claude-fable-` (case-insensitive). Other or unrecognized model IDs are excluded. Its member links preserve a **Fable only** model-family filter in Request explorer. The all-models breakdown includes all recorded models, including Fable; the two breakdowns are overlapping views, not additive costs or quotas.

The member breakdown derives its start from the reported reset minus five hours or seven days. Its end is the earlier of report generation and reset, exclusive. Requests are assigned by their start time. This convention does not establish how the provider accounts for a request that crosses a reset. Invalid intervals have no member breakdown.

The account observation and gateway totals have different timestamps. Gateway totals may include newer requests than the provider reading. Complete, partial and missing usage counts make this visible; later audit processing may revise partial data. A provider reading of 0% can coexist with recorded tokens and is not proof that requests were free or consumed no allowance.

The subscription may be used outside control-usage. Therefore outside usage and each member's percentage of the full allowance remain **Unknown**. A member's **gateway token share** is their reported tokens divided by all recorded members' reported tokens for that account and quota window. Token totals include input, output, cache creation and cache reads once. No weight is invented to imitate the provider's quota calculation.

Example only: if the provider reports 60% account utilization and Alice has 25% of gateway tokens, do not claim Alice used 15% of the subscription. Outside activity, different model weighting and incomplete observations prevent that conclusion.

The member-name/ID search in these cards hides rows without changing the all-member denominator. The report-period and member-ID controls above the cards do not redefine quota windows. The provider filter does apply. An unsupported provider has no quota data; it is not shown as zero.

## Historical shares, value and work categories

The general Usage & value report supports the last 1, 7, 30 or 90 days, provider and member-ID filters. Its **Observed member share** uses the selected cohort as denominator. Selecting one member can therefore show 100% of that selected cohort. The quota-card search works differently and preserves all-member shares.

**Known API-equivalent value** estimates what observed usage would cost under a recorded API pricing version. It is not the subscription invoice, an incremental provider charge, a guaranteed saving or an exact quota measure. Pricing coverage distinguishes priced, partly priced and unpriced requests. Missing components are excluded from known subtotals; absence of price or usage does not imply zero cost. Detail preserves the original assessment's price version rather than silently repricing history.

Work categories include implementation, debugging, testing, refactoring, review, documentation, research, planning, operations, mixed and unknown. The local heuristic examines bounded eligible user content; uncertain or unavailable content can remain unknown. Administrators can override a request's category. Category labels describe apparent work type, not productivity, effort, value or the person's job role. Use request inspection to assess a suggestion before overriding it.

## Record subscription expenses

The dashboard no longer shows subscription expenses. Existing records are kept, and the API and MCP tools still create and allocate them.

Record an expense only when you have the required facts. Enter provider, upstream account alias, period start and end, amount, currency, gateway allocation percentage, allocation basis and amount source.

Supported currencies are USD, INR, EUR and GBP. Use the paid amount from the invoice when available and choose **Manually recorded invoice**. If the amount is an estimate, select the estimate source explicitly. Do not guess a price simply because the account is called Pro. Billing-period dates and taxes/currency can differ.

The gateway percentage is an administrator-declared expense allocation, not an observed fraction of Claude's allowance. Leave outside activity unallocated. Allocation can use recorded token share or equal shares among members with recorded requests. Missing usage affects confidence in token-based allocation. Review the returned coverage and unallocated amount.

The end date is exclusive and must follow the start by no more than 366 days. Amounts have at most two decimal places and are bounded at 1,000,000. The API uses `gatewayFraction` from 0 to 1; the UI asks for percent from 0 to 100. For example, 40% is 0.4 in MCP/API arguments.

Creation is not an idempotent upsert. If an expense submission times out, inspect the expense list before resubmitting; the first write may have succeeded. No edit/delete expense action is exposed in the API or MCP. Verify the intended period and amount before creating a record.

## Member connectors

Open **Members & keys → Connectors** to show or hide each service in the member portal. All connectors start enabled. Changes take effect when a member next loads or refreshes the catalog. Each change records the administrator, connector ID and enabled state in the action log. Hiding a service leaves local installations and OAuth grants intact.

Members open **Connectors**, select services and regions, and copy the commands for their CLI. Each member signs in locally with their own accounts. The gateway never receives or stores connector credentials. Tool results included in model requests still follow the usual request capture policy.

## Accounts, sessions and action records

Search accounts by username or display name; the directory returns the latest 100 matches. Account role and gateway-access state are separate. A person can be signed in but have no approved key, or possess an active key after being signed out.

Session lists show last-seen time, expiry, active/idle state and a non-secret reference. Sign out one session or all sessions for the chosen account. The user can sign in again. If you revoke the current admin/MCP session, its next operation will require re-login.

The administrative action list contains instrumented writes, not every dashboard read, provider call or failed attempt. It includes member creation/revocation, access approval/rejection/revocation, limit changes, session revocations, category overrides and subscription expense creation. New approval/key records carry the verified actor and a diagnostic client label; that label is not authentication evidence. Older operations are not backfilled into a fabricated history.

Useful exact action filters include `member.create`, `member.revoke`, `key_request.approve`, `key_request.reject`, `key_request.revoke`, `member.limits.update`, `sessions.revoke`, `sessions.revoke_all`, `classification.override` and `subscription_expense.create`. Record metadata excludes usable keys, cookies and provider credentials.

## Operations and latency diagnosis

Operations reads a sanitized report generated on Coder every minute. Reports older than three minutes, or implausibly in the future, become unavailable. Unknown does not mean healthy. Checks cover gateway readiness, metrics collection, worker readiness and lag, the audit admission guard, recent upstream authentication responses, disk headroom and backup/restore age. Three consecutive failures trigger an alert state. The hourly review is shown separately in Operations; it can perform one verified committed-history cleanup for Kafka log pressure, then recheck health. Missing/stale reports and unfamiliar failures require attention. It does not generate patches, deploy untested code, restart shared services or clear unresolved audit failures. Notifications currently go to the local journal, not email or Slack.

For slow requests:

1. Identify whether the client reached the gateway: search by request ID, member and time. If absent, inspect the client URL, network and protocol path first.
2. Compare upstream header wait, first-byte and total duration. A long generated response naturally increases total duration.
3. Compare client-observed timing with gateway timing for the same request. Do not subtract unrelated samples to claim tunnel latency.
4. Check audit lag, disk pressure and readiness. In acknowledged Kafka mode, audit publication occurs before response frames are released.
5. Run **Test browser streaming** if the browser/tunnel path is in doubt. It sends 16 fixed events over roughly three seconds. **Test 35-second stream** sends 71 fixed events for deployment observation. Neither calls a provider, creates model-usage records or initiates a deployment.
6. A diagnostic pass proves that tested path and moment only. It does not prove provider generation, eliminate all buffering or guarantee 20-user reliability.

The earlier browser HTTP/2 failure experiment and the successful HTTP/1.1 fallback are separate evidence. Do not claim all 20 original browser streams succeeded. See the repository's streaming diagnostics for detailed historical tests and their limits.

## Deployment and availability

Normal releases flow from reviewed `main` through GitHub checks, an immutable image and the Coder blue/green deployer. The candidate must become ready; the edge switches; previous requests drain. Sessions, admission counters and database state are shared. Release asset fingerprints allow existing browser tabs to retain coherent code until reloaded.

For operations, inspect the active release and readiness through approved deployment tooling. Follow [the blue/green procedure](https://github.com/vimalkryadav/subscription-meter/blob/main/deploy/BLUE_GREEN.md). Do not use an old single-container `docker compose ... --force-recreate app` instruction as a normal upgrade procedure on the blue/green deployment. Do not recreate shared edge, database, broker, worker or tunnel resources as part of a routine app release.

A workspace, disk, database, broker or tunnel outage can still stop the service. Blue/green reduces application-release disruption; it is not a second independent machine or a guarantee of zero downtime for every failure. Coder shutdown policies still apply.

The zero-budget public entry uses a Cloudflare Quick Tunnel with a generated hostname. That hostname may change when the tunnel is recreated. There is no purchased stable domain for this project. Quick Tunnel behavior and limitations must be considered separately from successful local stream tests. Never change BugPolice's domain or tunnel to repair this service.

## Retention, backups and recovery

The configured detail retention is shown under Connection; the deployment keeps captured data indefinitely and the panel shows "Kept indefinitely". Requests from before 2026-11-19 show their body as Expired: an earlier 7-day policy removed those bodies from the database; they remain only in the Nov 16–18 backup archives. Request summaries may outlive detailed captures. Expired content cannot be reconstructed from token counts. Retention deletion in the active database does not delete data already retained in backups.

Daily backups run at 01:15 UTC with jitter; a weekly restore rehearsal runs on Sundays at 02:15 UTC. The backup uses a consistent database snapshot, checksum and inventory. The isolated restore test compares recorded counts and schema/extension facts using the recorded database image. Operational reports expose freshness and success, not raw contents.

Backups are local, unencrypted files protected by filesystem permissions under `/home/coder/control-usage-backups`. They contain sensitive captures and account/session hashes. They do not protect against loss of the entire workspace or disk. There is no configured off-host copy. Credentials, deployment images and accepted Kafka records not yet projected are not part of a logical database dump; preserve the broker state when planning recovery.

Authorized maintenance can inspect the timers or run an isolated verify operation from the deployment checkout:

```sh
cd /home/coder/control-usage-deploy
systemctl list-timers 'control-usage-*'
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/backup_database.py --verify-latest
```

`--verify-latest` rehearses restoration into an isolated temporary database; it does not restore over production. Actual disaster recovery needs a reviewed target, compatible application/event versions, broker-backlog handling and an explicit cutover procedure. Do not delete failed backups or unrelated files to make a restore report green. See [operations and backup details](https://github.com/vimalkryadav/subscription-meter/blob/main/docs/operations.md).

## Troubleshooting reference

| Symptom | Checks and next action |
| --- | --- |
| Public URL is not found | Verify the current tunnel hostname and exact path. `/manage` is the admin page; model clients use `/gateway` |
| Redirect to login | Session may be expired/revoked. Sign in at the same origin; do not reuse a cookie across hosts |
| 403 on admin page/API | Confirm administrator role; for writes, use the dashboard/MCP CSRF flow |
| Metrics empty | Check time range, filters, request arrival, projection lag and errors; do not seed mock data |
| Quota stale or unknown | Compare observation time with recent traffic. Refresh cannot force provider data; do not infer zero after reset |
| Member appears as 100% | Determine whether this is a selected historical cohort or the all-member quota-window share |
| Tokens recorded while quota says 0% | Account observations and token accounting differ; check timestamps and provider reporting precision |
| Capture pending | Check worker readiness/lag; refresh when projection catches up |
| Capture expired/truncated | Inspect available metadata and manifest. Missing text cannot be recreated from totals |
| 401/403 from upstream | Confirm the error is upstream, inspect credential presence and expiry via private operator procedures; never paste the credential |
| 429 | Distinguish member/global admission limits from provider throttling. Raising gateway limits does not raise the subscription allowance |
| Limit update conflicts | Refresh members, review current limits and resubmit only the intended change |
| Expense action times out | Read the expense list before retrying to avoid duplicates |
| Streaming probe fails | Inspect browser/network/protocol/tunnel behavior; a provider credential change is not a remedy for a pre-provider probe |
| Operations unavailable | Check report time and collector/workspace health. Do not treat a stale success as current |
| New feature absent after deployment | Reload the tab to load the current frontend bundle |
| MCP reports expired session | Run its private login helper again; do not put credentials in tool arguments |
| MCP output is too large | Narrow the window/filter, reduce the page, select a bounded capture slice or use dashboard export |

## Glossary and boundaries

**Account**: portal login identity. **Member**: gateway attribution identity. **Access request**: approval workflow connecting them. **Provider account**: upstream subscription alias, such as `primary`.

**Allowance**: provider usage limit. **Quota observation**: a timestamped provider report about that account. **Gateway share**: a member's share of recorded tokens for a stated population/window. **API-equivalent value**: a pricing-based estimate. **Subscription allocation**: an explicit bookkeeping decision about an actual or estimated expense.

**Usage complete** means the necessary usage components were observed; **capture available** means retained detail is accessible. Neither phrase alone proves an entire client conversation, local tool execution or provider-internal reasoning was recorded.

**Admin MCP** means tools for operating this platform from an AI client. It is distinct from Claude Code's model connection through `/gateway`, and distinct from the disabled Codex provider adapter. The MCP guide documents its credentials, tools, action semantics and limitations.

## Session summaries and the OpenAI API key

**Overview → Sessions** lists each member's Claude Code sessions from the last 1, 7 or 30 days. Each row shows a short summary of what the member worked on and a category. Requests are grouped by the `x-claude-code-session-id` header Claude Code sends. A session is summarized once it has been idle for 30 minutes, and summarized again if work resumes. Member traffic is never modified.

The summarizer reads the newest main-conversation request already recorded for the session. It sends OpenAI only the member's prompts, short assistant replies, the names and targets of tools used, and the project folder name. System prompts, tool outputs and file contents are not sent. Requests are made with `store: false`. The member portal tells members about this.

**OpenAI API** (under Manage) shows this week's spending against the weekly cap, which defaults to $100. It also holds the summary model and its prices. Weeks run Monday 00:00 to Monday 00:00 UTC. Each call reserves an estimated cost under a database lock before it is sent, then settles based on reported usage and configured prices. Once the cap is reached, no new calls are made until the cap is raised or the week resets. Calls with an unknown outcome, such as a timeout, keep counting their reservation. Changes are recorded in the admin action log. Set a budget limit on the key in OpenAI's dashboard as a second safeguard.

The gateway calls OpenAI through the key broker (below) using a **virtual key** read from `secrets/openai-virtual-key` (`/run/secrets/openai-virtual-key` in each app slot). The file is re-read on every use, so no restart is needed. An empty file disables summaries. The summaries limit on this page is an inner limit for summaries only. The broker's weekly cap covers all OpenAI spending.

## OpenAI key broker

The broker (`openai-broker`) is a separate container and the only one given the real OpenAI key, from `secrets/openai-api-key`. The gateway and any other caller receive **virtual keys** (`cuvk_…`). For each call the broker:

1. Checks the virtual key: active, not expired, and allowed to use the requested model.
2. Refuses anything that could bypass the budget: models without a price, hosted tools billed per use (only `function`/`custom` tools pass), background jobs, and stored-conversation references. It forces `store: false` and caps `max_output_tokens` at the key's limit.
3. Checks the key's requests-per-minute limit, the key's weekly budget and the global weekly cap. It reserves an estimated cost under a database lock before admission. Estimates and configured prices can differ from actual provider charges, so this is not a guaranteed billing ceiling.
4. Forwards the call with the real key, passes the response (including streamed events) back unchanged, and settles the actual cost from the reported usage. Calls whose usage is unknown keep their reservation.
5. Records every call in `broker_calls`, including denied ones: key, purpose, member, model, tokens, cost, status, duration and OpenAI request ID.

Manage it under **OpenAI API** in `/manage`. There you can set the global weekly cap (default $100, Monday 00:00 UTC), create, edit and revoke virtual keys (with weekly budget, RPM, allowed models, output-token ceiling, expiry and an optional member), edit model prices, and view recent calls. Administrators can view any virtual key again with **Show key**. The broker keeps an AES-GCM sealed copy keyed from `secrets/broker-admin-token`, while authentication uses only the SHA-256 hash. Each reveal is recorded as `broker.key.reveal`. If that token is ever replaced, older keys can no longer be shown and need a replacement key. Changes and reveals are recorded in both the broker's admin log and the gateway's admin action log. The gateway reaches the broker's admin API with `secrets/broker-admin-token`. The broker is not published on any host port.

**What this isolation does and does not cover:** a compromised gateway can use or exhaust only the virtual keys and budgets it has; it cannot read the real key. Anyone with root on the host can still read any container's secrets. The broker shares the application's database login, so broker tables (key hashes, ledger) are readable with that login, but the real key is never stored in the database.

### Deploying the broker

App releases never recreate the broker. After a release that changes broker code has finished and is stable, deploy the broker from that release's image:

```sh
cd /home/coder/control-usage-deploy
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/deploy_broker.py --image <active release image digest> --sha <active release SHA>
```

The script takes the release lock, accepts only the active release's image and SHA (so migration V010 is already applied), waits for the container health check, and restores the previous image if the new one is unhealthy. In-flight calls get up to 300 seconds to finish when the old container stops.

First-time setup: `secrets/openai-api-key` (real key, broker only), `secrets/broker-admin-token` (random) and `secrets/openai-virtual-key` (the summaries virtual key, created in `/manage` after the broker is running) must exist before the release, because the app slots mount them. `scripts/bootstrap.py` creates them, empty where appropriate, and never overwrites existing files.


## Routing: Claude → Codex → OpenAI API key

Members keep using `claude`. **Automatic routing** (Manage → **Routing**) chooses between the Claude subscription and the Codex login. It uses **the member's own OpenAI API key only when both are unavailable.** There are two strategies for Claude and Codex:

- **Balanced:** each new Claude Code session goes to whichever of Claude and Codex has more quota left. Claude's figure is the tighter of its 5-hour and 7-day windows; Codex's is its weekly window. Both come from the latest observations recorded from every response, shared by all app instances. Ties go to Claude. Sessions keep their provider while active (6-hour idle window).
- **Claude first:** Claude serves until it refuses for quota, then Codex.

In both strategies, if a session's provider runs out, the session moves to the other one. A session moving from Codex to Claude is sent without extended thinking, because Claude rejects histories with unsigned thinking. The API key is used only when both Claude and Codex are refused or known to be out until their reset. Codex usage now also appears among the quota observations (`openai` / `codex`).

The gateway can serve Claude Code from OpenAI models in two situations:

- **Automatic fallback** (Manage → **Routing**, off by default). When Anthropic refuses a request because the subscription's quota is used up (`anthropic-ratelimit-unified-status: rejected`), the gateway remembers Claude as unavailable until the reported reset. Meanwhile it serves Claude Code requests from the **shared Codex login**, and then from **the member's own broker virtual key**. A refusal is retried elsewhere only before any byte reaches the client, so nothing is duplicated. A Claude Code session that moved stays on its fallback while it is active (6-hour idle window), because mixing providers mid tool loop breaks Anthropic's signed thinking blocks. New sessions return to Claude after the reset.
- **Explicit choice:** a member runs `/model gpt-6.2-sol` (or any priced OpenAI model). This works even with automatic fallback off, and can be disabled on the Routing page.

Each Claude model is mapped to an OpenAI model (default Opus → `gpt-6.2-sol`, Sonnet and others → `gpt-6.1-terra`, Haiku → `gpt-6-luna`). Reasoning effort follows Claude Code's extended-thinking budget, and Haiku-class helper calls use low effort. The gateway translates Anthropic Messages to the OpenAI Responses API and streams the reply back in Anthropic format:

- tools become function calls; tool results become function call outputs
- images are passed through
- mid-conversation system messages become developer messages
- the session ID is used as the prompt-cache key

Accounting is unchanged. Requests record `provider=openai`, `upstream_account=codex|broker` and `served_model`.

**Tier 2, Codex login.** This uses the ChatGPT backend with the access token published by the refresher (mounted read-only into the app at `/run/control-usage-codex`). The ChatGPT account ID is read from the token's claims. Codex reports its weekly usage on every response (`x-codex-primary-used-percent`, reset time). The router stops using Codex at 100% or on a 429 until the reset. The Codex login only offers some models (the gpt-6 and gpt-5.6 families); others go to tier 3. The public `api.openai.com` endpoint rejects this login (missing API scopes).

**Tier 3, member OpenAI keys.** On a member's first tier-3 request, the gateway creates a broker virtual key named "Fallback · <member>" with the default weekly budget (Routing page, $10). It keeps an AES-GCM sealed copy so it can present the key. Each key is visible and editable under OpenAI API like any other, and the global weekly cap still applies. When a member's budget is used up, they receive Anthropic's own rate-limit error.

`count_tokens` requests on a fallback are answered with a local estimate. Routing status shown on the page (Claude and Codex availability, sessions on fallback) is per app instance and is relearned after a release.

### Routing engine: deployments, health and strategies

Routing works over a **deployment registry** (Routing → Deployments). Seeded deployments: the Claude subscription and the Codex login at **priority 1**, and the OpenAI API key (member keys via the broker) at **priority 2**. Priority orders deployments within a tier. The paid broker always follows all subscriptions, regardless of priority. For each new session the engine:

1. **Filters** out deployments that are disabled, not connected, cooling down, out of quota until their reset, don't serve the mapped model (Codex's model list and the broker's price table are checked), or have a context window smaller than the request.
2. **Orders** the rest: priority first. Routing enforces concurrency caps per app instance. If a subscription is busy and no other subscription can serve, the gateway returns HTTP 503 rather than using the paid broker. The broker always ranks after subscription deployments, regardless of its configured priority. Explicit GPT model selections use Codex subscriptions only. Next comes the session's current deployment, then the strategy:
   - **Balanced:** quota headroom × weight × (1 − error rate) × load × latency
   - **Claude first:** Claude subscriptions first, then the balanced score
   - **Lowest latency:** time to first byte
   - **Least busy:** requests in flight
3. **Attempts** each in order, classifying every outcome:
   - **Transient** (529, 500/502/503/504, connection errors, no response headers within the configured timeout): retried with backoff (0.5 s, 1.5 s, honouring short `retry-after`). After the configured number of failures within a minute, the deployment **cools down** for the configured time.
   - **Quota** (429): the deployment is skipped until the provider's reported reset.
   - **Context too long:** the next subscription is tried, but never the paid OpenAI API key; if no other subscription can take it, the member gets an HTTP 400 "prompt is too long" so Claude Code compacts instead of billing a huge request.
   - **Paid input cap:** a request whose estimated input (request bytes ÷ 4) is above 272,000 tokens is never sent to the paid OpenAI API key, because OpenAI bills such requests at double the input rate; if no subscription can serve it, the member gets a generic HTTP 429 "Session limit exhausted. Please try again later." (with `x-should-retry: false`) that does not mention the cap, and the gateway log records "paid fallback skipped: request above paid input cap".
   - **Other refusals:** returned to the member. An expired or invalid Codex credential (HTTP 401) allows another deployment to be tried. Policy denials and other non-retryable refusals do not trigger paid fallback. Paid calls are never retried automatically.

   A request is only retried elsewhere before any byte reaches the member. Requests in flight count until the reply finishes streaming. OpenAI upstream body reads also have an idle timeout; interruptions after streaming starts do not trigger a provider switch.

Health (in flight, rolling time to first byte and error rate, cooldowns, quota blocks, last error) is tracked per app instance and shown on the page. It is published as Prometheus metrics: `meter_routing_attempts_total{deployment,outcome}`, `meter_routing_inflight{deployment}` and `meter_routing_first_byte{deployment}`.

**Adding accounts.** Put the credential file in the server's `secrets/extra-credentials/`, mounted read-only into the app at `/run/control-usage-extra/`. Then use **Add a Claude or Codex account** with that path:

- A **Claude subscription** file holds its OAuth token.
- A **Codex** file holds an access token, which needs its own refresher, as for the primary login.

Each account gets its own account label, so its quota observations, ledger attribution and health are tracked separately. Primary deployments can be disabled but not removed.

**Reserving an account for one member.** Set **Who may use it** on an extra account to one member. No other member is ever routed to it, even when every shared account is out of quota. That member's requests go to the reserved account first; only when it is out of quota, cooling down after errors or at its concurrency limit do they go to the shared accounts (and, last, the OpenAI API key). Once it can serve again, their sessions move back to it. The primary accounts and the OpenAI API key cannot be reserved.

Once an account is reserved, **Others** chooses how it is shared:

- **Only <member>** (the default, and what every account reserved before this option keeps): nobody else is ever routed to it, as described above.
- **<member> first, others when spare**: the member still gets it first, exactly as above. Every other member may also be routed to it, but only after all of the shared subscriptions of the same priority (Claude and Codex, including ones at their concurrency cap) and their own reserved accounts have been tried, and always before the OpenAI API key. A session another member has on it returns to a shared account as soon as one can serve. To keep headroom for the member it is reserved for, other members are routed to it only while its tightest quota window (five-hour or weekly) is below **Others may use it while quota used is below** (80% by default, 10-100%); above that, only its member uses it until the window resets. An account with no quota observation yet counts as spare. Concurrency caps, cooldowns and quota refusals apply as for any account.

**Several accounts for one member.** You can reserve several accounts for the same member. Their new sessions are spread across those accounts by the balanced score (quota left, load and latency, scaled by weight), and each session stays on the account it started on until that account cannot serve. Give each account its own credential file and account label.


### Workspace overview and leaderboard

Members and administrators see all-time gateway usage for Claude subscription, Codex subscription, and paid API fallback separately. They can rank the leaderboard by requests or observed tokens. Counts reflect recorded Claude Code requests, including unsuccessful requests; tokens are observed usage, not remaining quota or a bill. Background summaries are not included. The leaderboard shows display names to signed-in members with active workspace access and to administrators. Unlinked keys use a numbered label. **You** identifies the signed-in member’s row. It shows activity, not productivity.

Members can request direct OpenAI-compatible access from **Virtual key**. Administrators review these under **Virtual key requests**. Choose **Provision key** for pending or previously approved requests. The member needs active workspace access. Set a weekly budget, RPM, and at least one priced model. Members reveal or copy their own key in the portal; admins can revoke it from the review queue.

Use the portal's base URL (`/gateway/api/v1` on the public edge) with the issued virtual key as `OPENAI_API_KEY`. `GET /models`, `POST /responses`, and `POST /embeddings` are supported. Responses requests accept stateless text input, optional instructions, and streaming; Chat Completions, hosted tools, and stored conversations are not supported. Direct requests are paid immediately and use the broker's per-key limits and shared weekly cap. They do not use Claude or Codex subscription quota. Internal keys and broker admin endpoints are not exposed by this route.

**Overview** shows Codex limits at a glance. **Usage & value → Plan allowance** shows detailed breakdowns for Codex’s five-hour and weekly windows when reported in trusted response headers. Unreported windows stay **Unknown**, except that a plan whose recent reports carry only a weekly window shows no five-hour card; refreshing does not poll Codex. Limits are grouped per account, in routing order, with the deployment's name and, for a reserved account, the member it is reserved for. Every enabled Claude account is listed, even before its first observation. Because Anthropic reports limits only on responses, an enabled Claude account with no observation for an hour gets one minimal request (one output token on the smallest model) to read them; that is the only time the meter contacts a provider on its own. Once the OpenAI API key is used in the current budget week (Monday to Monday, UTC), Plan allowance also shows its spend against the weekly cap, broken down by key.


### Direct embeddings

Send `POST /gateway/api/v1/embeddings` with an active, provisioned direct virtual key. The endpoint-specific model allowlist starts with `text-embedding-3-small`; no separate credential or change to the key’s Responses model list is needed. The private broker sends the request to the configured upstream’s `/v1/embeddings` route. Responses behavior is unchanged.

Embeddings share the key’s requests-per-minute limit and both weekly budgets with Responses. Requests are limited to 8 MiB and 2,048 strings; the broker’s upstream deadline is 60 seconds. The current price used for reservations and settlement is $0.02 per million tokens. The **Virtual key** tab shows completed embeddings calls, item counts, and observed prompt and total tokens by model for the current key over the last 30 days. The gateway and broker do not persist input text or returned vectors. Upstream error text is replaced with a safe message.

Deploy migration V016 and the app release, then explicitly update the shared broker to the same release using `scripts/deploy_broker.py`; normal blue-green releases do not replace it. Verify the configured provider supports embeddings before putting a member workload on the endpoint.
