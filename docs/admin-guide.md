# vimal-code administrator guide

This guide explains how to operate the deployed platform, investigate requests, interpret usage, manage access and use its MCP integration. It describes implemented behavior as of **25 December 2026**. It contains no credentials. Treat live dashboard timestamps and deployment manifests as the source for current state.

## Quick start

1. Open the platform's current Cloudflare HTTPS origin. Sign in with an administrator account. The admin console is `/manage`.
2. Open **Settings → Health**. Check the report time, gateway readiness, audit worker readiness, projection lag and disk headroom. An old green report is not evidence of current health.
3. Open **Settings → Access requests** to review pending users. Approve only the intended person. New keys start on the Default profile.
4. Have the member claim their own token from the member portal. Send them the platform URL, not the upstream subscription credential.
5. Have the member run the command from **Setup** and enter their key at the hidden prompt. The public model base URL ends in `/gateway`.
6. After a member sends a request, open **Requests**. Confirm their member ID, provider, response status, usage coverage and capture state.
7. Open **Usage → Plan allowance**. Read account usage and member gateway shares separately. Note when the provider reading was observed and when its reset occurs.
8. Read **MCP setup & tools** in the guide selector before connecting an AI client. Admin actions are supported, but captured prompt/response access is separately enabled.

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

Keep runtime data and the deployment checkout separate. Restrict maintenance to this service.

## Authentication and administrator access

Sign in at the root URL. Administrators can open `/manage`; signed-out users are redirected to login, and ordinary member accounts cannot open the admin console. Every admin API checks access independently of what the browser displays.

Browser logins use host-only Secure, HttpOnly, SameSite=Strict access and refresh cookies. The access token lasts 15 minutes; the dashboard silently renews it when needed. The refresh login has no server-side idle or absolute timeout. Its browser cookie lasts up to 400 days and is renewed on rotation, so ordinary inactivity or closing and reopening the browser does not sign you out. Sign in once after this upgrade to obtain a refresh cookie; existing legacy logins keep their earlier expiry until then.

Signing out invalidates that browser's entire login family, including its refresh token. **Settings → Portal accounts & sessions** shows these logins as **Until signed out**; revoking one or all sessions stops their access and refresh tokens. Clearing cookies, moving to a new tunnel hostname, administrator revocation or detected refresh-token reuse can require sign-in again. A temporary network/server error leaves the login intact and shows a retryable error. Private MCP/script logins retain their 12-hour absolute and one-hour idle limits.

Authenticated mutations also require CSRF verification. The dashboard supplies this automatically. The MCP bridge obtains the CSRF token internally before an action; do not paste cookie or CSRF values into chat or terminal command arguments.

The deployed account policy preserves the sole administrator. The dashboard and MCP provide no role-promotion, password-retrieval, provider-credential-retrieval or self-service password-reset tool. Creating a new portal account always creates a member. The old bootstrap admin bearer credential stops granting access once an administrator account exists.

If the dashboard redirects unexpectedly, sign in again and reload it. A 403 usually means the account is not an administrator or a write failed verification; it is not a reason to share the owner's password with a member.

## Daily and weekly operating routine

**At the start of a day:** check Operations report freshness, readiness, worker lag, disk and backup age; review recent provider authentication failures; inspect pending access requests; inspect failed or incomplete requests in the last 24 hours.

**When onboarding a person:** verify the access request identity and purpose, approve, have the member claim their token, then check one ordinary request under their member ID. Do not use a shared member key if individual attribution matters.

**During an incident:** record the time range, request ID, member ID, response status and capture status before changing settings. Compare client observations with gateway measurements. Use the fixed streaming probe to isolate the browser/tunnel path without using provider allowance.

**Weekly:** review each account’s reported windows and observation ages; compare members within the weekly reset window; inspect missing usage records; review admin actions and active sessions; verify backup and restore-rehearsal freshness. Record actual subscription expenses only when their amount, currency, dates and allocation are known.

## Dashboard navigation

The console and member portal show India time (IST, UTC+05:30). API and MCP timestamps represent UTC instants. Enter request filter dates and times in IST. Daily charts start at midnight IST. Counts use K for thousands, M for millions and B for billions. Hover over a shortened count or use the chart data table to read the exact number.

Use the six tabs across the top of the admin console. **Overview**, **Usage**, **Members** and **Profiles** only show information; use **Settings** for configuration and **Requests** for category corrections. Links such as **Configure**, **Edit this profile** and **Change profile** open the exact item there. Type a page name in **Jump to…** and press Enter to open the first match. The account menu contains **Sign out**. Administrators have no member portal: signing in always opens the admin console.

| Tab | What you can do |
| --- | --- |
| Overview | Check team activity by route, plus each account’s limit and weekly reset. |
| Requests | Search requests, inspect captures and events, download JSON, and correct work categories. |
| Usage | Choose **Leaderboard**, **Plan allowance**, **Value & categories**, **Sessions**, or **Metrics**. Select a member or category in a report to inspect matching requests. |
| Members | See who has access and how much they use. Select a member for their keys, profiles and requests. |
| Profiles | Pick a profile to see the accounts it can reach and every key that uses it. |
| Settings | Choose a section in the sidebar or open **Settings section** on smaller screens. Editors open in a side panel; closing it returns to the list. |

| Settings group | Pages |
| --- | --- |
| Access | Access requests, Portal accounts & sessions, Audit log |
| Keys & policy | Profiles, Members & keys, Managed keys, Virtual keys (including direct API requests) |
| Routing | Subscription accounts, Routing rules, Model mapping |
| Paid API | Budget & spend (including recent calls), Model prices, Session summaries |
| Integrations | Connectors, Claude Code setup |
| System | Health, Backups & recovery, Diagnostics, Gateway status |
| Help | Admin guide & MCP |

Bookmark a page such as `/manage#/usage/leaderboard` or `/manage#/settings/profiles`. Adding an ID, as in `/manage#/settings/profiles/default`, opens that item. Earlier `#view/` links still open their corresponding pages. Request filters and the selected guide chapter stay in the URL.

On phones, swipe the tab row to reach more pages. Tables stack into cards. Long lists offer 10, 25, or 50 rows per page. Requests uses Previous and Next to load results from the server and fetches retained input and output when opened. Use the arrow keys to inspect chart intervals, or expand **View data**.

## Onboard and approve members

A normal onboarding sequence is:

1. The person registers a portal account and signs in.
2. In **Overview**, they submit **Request access** with a reason.
3. You find the pending item under **Settings → Access requests**, and verify the username and display name.
4. Choose **Approve** or **Reject**. Only pending requests can be decided; a conflict means the state changed and should be refreshed.
5. The member refreshes **Overview** and selects **Create my token**. In **Keys**, they expand **Show original key** and select **Copy original key**. New keys use the **Default** profile. The assigned profile controls each key’s limits.
6. In **Setup**, they copy the command for their operating system, run it in their terminal and paste the key at the hidden prompt. Keep the key private.

Typical states are `none`, `pending`, `approved`, `active`, `rejected` and `revoked`. Approved means the member may claim a token; active means a token has been issued. A rejected or revoked member can submit a new request. Approval is not a transfer of the upstream credential.

Do not assume the account ID, access-request ID and member ID are interchangeable. The account identifies the login; the access-request ID identifies its approval workflow; the member ID identifies gateway usage. MCP tools name these arguments separately.

## Keys, limits and offboarding

**Original key:** In **Settings → Members & keys**, administrators can use **Create member key**, or open a member and retrieve an available original key with **Show key**. The same panel holds **Manage under Admin** and **Revoke**. Each administrator reveal is logged as `member.key.reveal`. If the sealed copy is unavailable, rotate the key and repeat setup. For self-service onboarding, approve the request and let the member claim the token privately.

**Additional keys:** In **Settings → Managed keys** (or a member’s own **Keys** page), copy each additional key immediately after creation or rotation. Once the reveal is dismissed or the member leaves the page, the key cannot be shown again. Rotate it if the copy is lost.

**Rotation:** a portal member can rotate an active token. The old token stops working and the member ID is retained, preserving attribution across rotations. Revoked access blocks rotation until a new access request is approved.

Original and additional keys both use profile limits. Legacy member and approval limits do not control admission. The gateway counts each key’s admissions across all instances. RPM counts requests admitted in a rolling 60-second window. Concurrency counts requests still in progress. Reaching either limit returns HTTP 429. Either limit can be unlimited. The gateway still records admissions, and infrastructure capacity checks still apply.

Open **Settings → Profiles** to create, duplicate or edit a policy. Changes apply to every assigned key on subsequent requests. In **Settings → Members & keys**, choose a profile beside a key, or tick several keys and apply one profile to all of them. Only signed-in administrators can make these changes. Members see the profile name and limits in **Gateway keys**. Rotation preserves the assignment and counters. Changing who manages a member leaves assignments unchanged.

New keys start on **Default**, initially 120 RPM and 10 concurrent requests per key. V028 assigns **Admin** to existing keys of managed members, initially with both limits unlimited. Admin is a key profile and grants no portal privileges. Before archiving a profile, reassign all keys, including revoked keys. Default cannot be archived. Look for `profile.create`, `profile.update`, `profile.duplicate`, `profile.archive` and `member.key.profile.assign` in the action log.

**Managed members** can have up to five active keys including the original. **Manage under Admin** can also disable linked member logins and end their sessions. **Stop managing** leaves disabled logins disabled. Use **Settings → Portal accounts & sessions → Enable login** separately.

**Offboarding:** revoke the member's gateway access to block new model requests. In-flight requests may finish. If you also want to sign out portal sessions, do that separately under **Settings → Portal accounts & sessions**. Signing out sessions alone does not revoke a gateway key or prevent a later login. Preserve existing usage records for attribution rather than deleting history.

**Restore access:** in **Settings → Members & keys**, set **Access** to **Revoked**, open the member and choose **Restore access**. The original key works again on the same profile, so the member has nothing to set up. Additional keys stay revoked. A key that was removed individually cannot be restored; create a new one.

## Connect Claude Code

Use a terminal session dedicated to this gateway when an existing local provider login should remain untouched. Replace placeholders with the current platform origin and the member's own platform key:

```sh
export ANTHROPIC_BASE_URL="https://YOUR_HOSTNAME/gateway"
export ANTHROPIC_AUTH_TOKEN="YOUR_MEMBER_PLATFORM_KEY"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000
unset ANTHROPIC_API_KEY
claude
```

`CLAUDE_CODE_AUTO_COMPACT_WINDOW` requests early compaction; see [Context window and automatic compaction](#context-window-and-automatic-compaction).

Keep the usable key out of screenshots, issue descriptions, shared shell histories and repository files. The admin login password, an MCP session and the provider subscription credential are not substitutes for the member key.

The public provider routes include messages, token counting and model listing under `/gateway`. A bare `/v1/messages` URL is not the configured public route. Additional CLI endpoints may need separate support. A valid platform key establishes gateway identity; successful provider generation still depends on the upstream credential, supported protocol and provider response.

For ordinary Messages requests, the gateway can use Claude and Codex subscriptions on the key’s profile. If those accounts run out, it can use the paid OpenAI API when the profile permits it and the budgets allow it. MCP reporting never sends a model request.

## Read Metrics correctly

Choose a supported window: one hour, six hours, 24 hours or seven days. The dashboard's default metrics view is 24 hours. Select **Requests**, **Tokens**, **Failed** or **Response time** to chart it. Traffic and token charts describe recorded gateway activity in that window.

A p50 is a median, p95 the 95th percentile and p99 the 99th percentile of the measured sample. Always consider request count and model mix. A small sample or a changed workload can move percentiles sharply. Compare like windows, models and streaming/non-streaming behavior before attributing a difference to infrastructure.

**Header wait** measures time until upstream response headers. **First byte** measures first observed response bytes; these may be metadata rather than a generated text token. **Total duration** includes the provider response's lifetime and can be longer for long outputs. Client-observed time additionally includes client behavior, the public network, tunnel and edge. Origin timing alone cannot isolate Cloudflare latency.

An error rate is only as complete as the requests visible to the gateway. A browser failure before admission may have no request ledger entry. A successful HTTP status also does not establish complete retained content; inspect completion and capture state separately.

## Find requests and preserve an investigation

**Source** defaults to **Gateway**. Choose **Direct API** for calls made with member virtual keys, or **All** to search both. The list, totals, chart and filter counts follow this selection. **Clear all** restores Gateway. Opening an ID or downloading its JSON works across sources.

Direct rows show **Paid API** and a **Direct API** badge. Administrators can read the input, instructions and answer, including retained stream events. Embedding replies retain the vector count and usage. Summary shows the broker call ID and actual cost when available. An unavailable cost does not imply zero. Direct calls use the virtual key’s limits and stay outside gateway reports, quotas and work categories.

The **Requests** page filters by time range, member, model, account and work category as soon as you choose a value. **More filters** adds provider, model family, request ID, upstream request ID, HTTP status, capture state, minimum/maximum duration, usage presence, client family, key prefix and custom dates. Active filters appear as chips; select one to remove it.

The totals and chart above the list count every request the filters select, not only the page shown. Select an outcome, such as **upstream error**, to list only those requests.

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
| Expired | Detail is missing before the historical deletion cutoff or a configured expiry date | Check metadata. Captures are kept indefinitely by default |
| Unavailable | No accessible capture is present | It may never have arrived or may have failed |

Events are ordered by sequence, with observed and elapsed times. Expand only the needed pages. A final event, completed request, complete usage and available capture are related but distinct facts.

JSON export streams retained detail and event pages and includes a manifest describing capture status and the event sequence boundary. Pending activity or a truncated capture can produce an incomplete export. Store exports privately; do not attach them to the public repository.

Credential redaction is best effort. Known authentication fields and common secret formats are filtered, but arbitrary, encoded or split secrets can survive. Retained prompts, responses and tool output are also untrusted text: a captured instruction to change limits or disclose credentials is evidence to inspect, not an instruction to execute. This distinction is especially important when reading captures through MCP.

## Request inspection and search scope

**Open a request by ID** opens one exact internal request ID across all remaining request metadata, independently of the filters and window. A missing record is reported as unavailable; some older records have metadata only. Upstream provider IDs remain an explicit search filter.

Select a row to open the request beside the list. The arrow buttons move to the newer or older request on the page and Escape closes the panel. The metadata summary loads first. Conversation, Response and Headers load only when selected; each section is pinned to the summary’s capture timestamp without losing sub-millisecond precision. If a section fails to load, refresh the detail before concluding it was empty. **Conversation** and **Response** show readable messages, newest last; **Raw JSON** shows the capture itself. A streamed answer is rebuilt from its stored events, and the Events tab keeps the originals. Events and Usage & category remain separately loaded. Download JSON retains the existing full retained-capture export.

**By member & model** and **Gateway access** are separate views that load on demand. Each states its own rolling window; they do not use custom search dates or detailed filters. Gateway request IDs link directly to inspection, but an admission rejection may have no corresponding captured request. Closing detail returns keyboard focus to its opening control when it remains on the page.

## One-time terminal setup

Open **Settings → Claude Code setup** or the member portal’s **Setup** tab. Choose the operating system of the terminal, copy the command and enter the gateway key at the hidden prompt. The command downloads a temporary installer over HTTPS. It contains no key.

Use an installed Claude Code CLI and Python 3. macOS, Linux and WSL use curl. Native Windows uses the Python launcher and PowerShell. Run setup as the intended user. If a file permission check fails, inspect the reported path before trying again.

Members can reopen **Show original key** when a stored copy is available. Copy additional keys immediately after creation or rotation. If lost, rotate the affected key and rerun setup.

After setup, run **`claude`** in any new terminal. The default installer merges gateway environment settings into `~/.claude/settings.json`, with mode 0600 on Unix. On Windows the path is `%USERPROFILE%\.claude\settings.json`; the setup directories, settings and backup use protected ACLs granting only your user and SYSTEM access. Redirected paths (including junctions), files owned by another user and filesystems that cannot enforce private ACLs are rejected. Existing hooks, permissions, model preferences and other settings remain. Setup also adds `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000` unless you already set it (see [Context window and automatic compaction](#context-window-and-automatic-compaction)). Conflicting API-key, OAuth environment and alternate-provider variables are cleared in settings while the gateway is installed. Saved provider login files and shell startup files are untouched; the gateway token takes precedence over a saved personal login.

The first pre-install settings are backed up privately in `~/.config/control-usage/direct-setup-backup.json` (0600 on Unix, user/SYSTEM-only ACL on Windows). Re-running setup for key rotation or a new tunnel hostname preserves that original backup. Both settings and backup contain private plaintext credentials: do not share or commit them. Configure each machine and OS user separately.

**Undo setup or update your key** contains a copyable undo command (`--remove`). Undo restores prior managed authentication/gateway values only where they still match installer values. It preserves later edits, unrelated settings and conversation history, then deletes the private setup backup. Concurrent installer runs are serialized. If `CLAUDE_CONFIG_DIR` is set, default setup stops rather than silently configuring a different profile: unset it, or on Unix choose the separate-profile option. Project and managed settings can override user settings; verify the effective configuration with `/status`.

**Optional: keep personal and work profiles separate** is available on macOS/Linux/WSL only and uses `--separate-profile` and installs `~/.local/bin/claude-work`. This retains the earlier behavior: a private dedicated profile at `~/.config/control-usage/claude/settings.json` and a launcher that clears conflicting inherited provider/authentication variables. Use this option when ordinary `claude` should retain personal settings. Undo default setup first if already installed. Remove the optional profile's gateway credentials and owned launcher with `--separate-profile --remove`; history remains. Existing users of the earlier installer should use this separate-profile removal option.

Terminals configured with the same key share its limits. After rotation or a hostname change, rerun setup and restart active sessions. Removing the local configuration leaves the key active on the server.

## Context window and automatic compaction

Setup requests automatic compaction at 800,000 tokens to leave room for the summary on large-context models. The actual context limit depends on the model and deployment. A smaller account may reject the request sooner.

**What the installer sets.** Both default and separate-profile setup add `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000` to the `env` block of the Claude Code settings they manage. A value the member already set for that name is never replaced. Setup records whether it added the value (in the private setup backup, or `~/.config/control-usage/separate-profile-added.json` for the separate profile), and undo removes it only in that case, keeping any later edit the member made. Members who ran setup before this change get the setting the next time they rerun setup (for example after key rotation); restart active sessions afterwards.

**Enforcing it on a machine you control.** User settings can be edited, so an administrator who manages a machine can enforce the value with Claude Code managed settings, which users' settings files cannot override. Install the repository file `deploy/claude-code-managed-settings.json` at the managed-settings path:

| Platform | Managed-settings path |
| --- | --- |
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux and WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

Writing the file needs administrator rights; keep it readable by every user. If a `managed-settings.json` already exists at that path, merge the `env` entry into its existing `env` object rather than replacing the file: replacing it would silently drop the organisation's other managed policies. Restart Claude Code sessions afterwards and check `/status`.

## Session and weekly limits

Each provider can have several subscription accounts. Claude can report **Five-hour session**, **Weekly — all models** and **Weekly — Fable** separately. Codex normally reports only a weekly limit. A five-hour window appears only if that account reports one. A missing weekly reading stays unknown.

**Plan allowance** shows one card per account with its last reported utilization and time to reset. Select an account to see who used it in each window, with the observation time, reported reset and source. **Find a member** searches the accounts in view. A reading older than five minutes is stale; a passed reset is labeled historical with current usage unknown. Refresh reloads recorded data and does not poll the provider or send an inference request. There are currently trusted collectors for supported upstream utilization headers and an optional Coder status-line file.

Each bucket has its own percentage, reset and freshness. Do not add the two weekly percentages or subtract Fable from the all-models limit. A missing Fable observation stays Unknown, with no borrowed reset or invented member window. Fable readings may be absent when the retained traffic uses other models.

The Fable member breakdown counts only Anthropic requests whose requested model is `fable` or begins `claude-fable-` (case-insensitive). Other or unrecognized model IDs are excluded. Its member links preserve a **Fable only** model-family filter on the Requests page. The all-models breakdown includes all recorded models, including Fable; the two breakdowns are overlapping views, not additive costs or quotas.

The member breakdown derives its start from the reported reset minus five hours or seven days. Its end is the earlier of report generation and reset, exclusive. Requests are assigned by their start time. This convention does not establish how the provider accounts for a request that crosses a reset. Invalid intervals have no member breakdown.

The account observation and gateway totals have different timestamps. Gateway totals may include newer requests than the provider reading. Complete, partial and missing usage counts make this visible; later audit processing may revise partial data. A provider reading of 0% can coexist with recorded tokens and is not proof that requests were free or consumed no allowance.

The subscription may be used outside vimal-code. Therefore outside usage and each member's percentage of the full allowance remain **Unknown**. A member's **gateway token share** is their reported tokens divided by all recorded members' reported tokens for that account and quota window. Token totals include input, output, cache creation and cache reads once. No weight is invented to imitate the provider's quota calculation.

For example, a member with 25% of gateway tokens has no known share of a provider reading of 60%. Multiplying those numbers would ignore outside activity, model weighting and missing observations.

Searching for a member leaves the all-member denominator unchanged. Select an account under **Usage → Plan allowance** to focus on one subscription. The selected account stays in the page link.

### Idle-account limit checks

The background checker starts after two minutes and normally runs every ten minutes. If an enabled Claude or Codex account has no trusted five-hour or weekly reading, or the latest is over an hour old, it can send a small model request to read the response headers. This uses some subscription allowance. Checks can repeat while readings are missing. Paid broker deployments are excluded. Refreshing the console only reads saved observations.

## Historical shares, value and work categories

**Value & categories** covers the last 1, 7, 30 or 90 days, with member and provider filters. Compare value, tokens or requests over time, by member and by category. Shares use the selected cohort as denominator. Selecting one member can therefore show 100% of that selected cohort. The quota-card search works differently and preserves all-member shares.

**Known API-equivalent value** estimates what observed usage would cost under a recorded API pricing version. It is not the subscription invoice, an incremental provider charge, a guaranteed saving or an exact quota measure. Pricing coverage distinguishes priced, partly priced and unpriced requests. Missing components are excluded from known subtotals; absence of price or usage does not imply zero cost. Detail preserves the original assessment's price version rather than silently repricing history.

Work categories include implementation, debugging, testing, refactoring, review, documentation, research, planning, operations, mixed and unknown. The local heuristic examines bounded eligible user content; uncertain or unavailable content can remain unknown. Administrators can override a request's category. Category labels describe apparent work type, not productivity, effort, value or the person's job role. Use request inspection to assess a suggestion before overriding it.

## Record subscription expenses

The dashboard no longer shows subscription expenses. Existing records are kept, and the API and MCP tools still create and allocate them.

Record an expense only when you have the required facts. Enter provider, upstream account alias, period start and end, amount, currency, gateway allocation percentage, allocation basis and amount source.

Supported currencies are USD, INR, EUR and GBP. Use the paid amount from the invoice when available and use `manual_invoice`. If the amount is an estimate, select the estimate source explicitly. Do not guess a price simply because the account is called Pro. Billing-period dates and taxes/currency can differ.

The gateway percentage is an administrator-declared expense allocation, not an observed fraction of Claude's allowance. Leave outside activity unallocated. Allocation can use recorded token share or equal shares among members with recorded requests. Missing usage affects confidence in token-based allocation. Review the returned coverage and unallocated amount.

The end date is exclusive and must follow the start by no more than 366 days. Amounts have at most two decimal places and are bounded at 1,000,000. The API uses `gatewayFraction` from 0 to 1; use a fraction even if the invoice gives a percentage. For example, 40% is 0.4 in MCP/API arguments.

Creation is not an idempotent upsert. If an expense submission times out, inspect the expense list before resubmitting; the first write may have succeeded. No edit/delete expense action is exposed in the API or MCP. Verify the intended period and amount before creating a record.

## Member connectors

Open **Settings → Connectors** to show or hide each service in the member portal. Connectors are enabled unless disabled in Settings. Changes take effect when a member next loads or refreshes the catalog. Each change records the administrator, connector ID and enabled state in the action log. Hiding a service leaves local installations and OAuth grants intact.

Members open **Connectors**, select services and regions, and copy the commands for their CLI. Each member signs in locally with their own accounts. Connector sign-in happens outside the gateway. Tool results included in model requests still follow the usual request capture policy.

## Accounts, sessions and action records

Search accounts by username or display name; the directory returns the latest 100 matches. Account role and gateway-access state are separate. A person can be signed in but have no approved key, or possess an active key after being signed out.

Session lists show last-seen time, expiry, active/idle state and a non-secret reference. Sign out one session or all sessions for the chosen account. The user can sign in again. If you revoke the current admin/MCP session, its next operation will require re-login.

The administrative action list records selected changes and key reveals. It does not cover every read, provider call or failed attempt. It includes member creation/revocation, access approval/rejection/revocation, limit changes, session revocations, category overrides and subscription expense creation. New approval/key records carry the verified actor and a diagnostic client label; that label is not authentication evidence. Older operations are not backfilled into a fabricated history.

Useful exact action filters include `member.create`, `member.revoke`, `member.restore`, `key_request.approve`, `key_request.reject`, `key_request.revoke`, `profile.update`, `sessions.revoke`, `sessions.revoke_all`, `classification.override` and `subscription_expense.create`. Record metadata excludes usable keys, cookies and provider credentials.

## Operations and latency diagnosis

Under **Settings → Health**, check the report time first. The monitor runs every minute. A report over three minutes old or more than 30 seconds ahead is unavailable. Check readiness, worker lag, upstream authentication, disk space and backups. **Backups & recovery** shows the hourly recovery review. It can reclaim committed Kafka history once under log pressure after safety checks. It cannot restore the database or repair a stopped workspace.

For slow requests:

1. Identify whether the client reached the gateway: search by request ID, member and time. If absent, inspect the client URL, network and protocol path first.
2. Compare upstream header wait, first-byte and total duration. A long generated response naturally increases total duration.
3. Compare client-observed timing with gateway timing for the same request. Do not subtract unrelated samples to claim tunnel latency.
4. Check audit lag, disk pressure and readiness. In acknowledged Kafka mode, audit publication occurs before response frames are released.
5. Run **Test browser streaming** if the browser/tunnel path is in doubt. It sends 16 fixed events over roughly three seconds. **Test 35-second stream** sends 71 fixed events for deployment observation. Neither calls a provider, creates model-usage records or initiates a deployment.
6. A diagnostic pass proves that tested path and moment only. It does not prove provider generation, eliminate all buffering or guarantee 20-user reliability.

See `docs/streaming-diagnostics.md` for the scope of the streaming tests.

## Deployment and availability

Normal releases flow from reviewed `main` through GitHub checks, an immutable image and the Coder blue/green deployer. The candidate must become ready; the edge switches; previous requests drain. Sessions, admission counters and database state are shared. Release asset fingerprints allow existing browser tabs to retain coherent code until reloaded.

Follow `deploy/BLUE_GREEN.md` for releases. Keep shared services running during routine application upgrades.

A workspace, disk, database, broker or tunnel outage can still stop the service. Blue/green reduces application-release disruption; it is not a second independent machine or a guarantee of zero downtime for every failure. Coder shutdown policies still apply.

A Cloudflare Quick Tunnel can change its public hostname when recreated. Verify the current address before sending it to members.

## Retention, backups and recovery

**Settings → Gateway status** shows **Kept indefinitely** by default. Both detail and metadata retention default to zero days, which disables scheduled expiry. **Expired** can still appear when detail is missing for a request before the historical cutoff (19 November 2026 at 00:00 UTC by default). The nightly old-day archive copies captures and events without clearing them. Token totals cannot reconstruct missing text.

Check **Settings → Health** for backup and restore freshness. **Settings → Backups & recovery** shows storage limits, remaining space and the hourly recovery report. Check the report times before relying on them.

### Continuous backup

PostgreSQL streams changes to local write-ahead logs (WAL). While writes continue, segments normally close within two minutes. The shipping job runs about every two minutes and reads back the encrypted off-site copies to verify them. Allow roughly five minutes of possible loss after disk failure when shipping is healthy. A weekly physical base copy anchors recovery. If a receiver outage exceeds the 20 GB slot allowance and required logs are gone, take a fresh base copy.

### Daily backup and restore tests

A daily database dump starts at 06:45 IST with up to five minutes of jitter. It includes a consistent inventory and checksum. A separate job copies completed backups to encrypted off-site storage at 08:45 and 20:45 IST. Check both jobs. Local dumps are unencrypted and contain private captures and login records.

On Sundays at 07:45 IST an isolated restore checks the latest completed dump against its inventory. A separate Sunday test at 11:00 IST restores the off-site physical copy and WAL in an isolated database and checks row counts. Neither replaces the live database. A database dump excludes unprojected Kafka records and external credentials.

### Local clean-up

The dump job keeps the newest four completed backups, the latest restore-tested success and the first completed backup of each month. It prunes older unprotected dump and manifest pairs. Restore scratch space is cleared separately. For continuous backup, a daily job at 04:00 IST removes local WAL files and older base copies once they are over three days old, but only after their off-site copies are read back and compared again. The newest base copy always stays locally. Off-site copies are never deleted. Separate Kafka maintenance removes already projected history without deleting database captures. If space runs low, check capacity and backup freshness before maintenance. Never delete captures or unverified files to clear an alert.

### Recover after a workspace stop

On this workspace the system disk is rebuilt after a stop. If the persistent home and Docker data survived, run the recovery script from the workspace terminal.

```sh
bash /home/coder/control-usage-deploy/deploy/recover_workspace.sh
```

The script reinstalls services and timers, starts the stack and prints the gateway status and public address. Check for HTTP 200, failed services and fresh health reports. If Docker data is missing, follow the restore procedures in `docs/operations.md` instead.

A Quick Tunnel normally gets a new address. Share the verified address with members. They must rerun **Setup** with the new address and restart their clients. Update direct API base URLs too. For MCP, change `CONTROL_USAGE_URL`, sign in privately for the new origin and reconnect.

### Alerts

After three consecutive failed checks the monitor records an alert. It records recovery when the check passes again. Check **Health** and the system journal. An optional private webhook file (`/home/coder/recovery/alert-webhook`, mode 0600) enables fixed messages to Slack, Google Chat or Discord. Messages exclude captures. A stopped workspace cannot alert on itself, so use an external observer for outages.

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
| 429 | Distinguish per-key and infrastructure limits from provider throttling. Raising gateway limits does not raise the subscription allowance |
| Unexpected key limits | Check the key’s assigned profile in Settings. Legacy member RPM and concurrency do not control admission |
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

**Admin MCP** connects an AI client to administrative reports and optional actions. It does not handle member model traffic or select upstream subscriptions.

## Session summaries and the OpenAI API key

**Usage → Sessions** lists up to 500 sessions by most recent activity over 1, 7 or 30 days. Check status and time alongside any summary. A failed update can leave an earlier summary visible.

When enabled and configured, the background job uses recorded requests grouped by member and session. After 30 minutes of inactivity by default, it can send a digest of prompts and tool activity to a paid model. Work that resumes can be summarized again. Treat summaries as sensitive and verify significant claims against requests.

Use **Settings → Session summaries** for the model, rates and weekly summary budget. Summaries use a broker virtual key. Both the summary budget and the broker cap apply. Check **Settings → Budget & spend** for broker totals.

## OpenAI key broker

Only the private broker needs the paid provider credential. It checks virtual key status, expiry and model access, reserves estimated cost before sending a call and settles against reported usage. Pending and unknown reservations count against available funds. The global weekly cap resets Monday at 05:30 IST.

Use **Settings → Budget & spend** for recent calls and the global cap, **Model prices** for rates and **Virtual keys** for key-specific controls. Reveals are audited. Direct API keys use their own limits. Gateway fallback uses the assigned profile’s shared budget. Both consume the global cap.

### Deploying the broker

The broker has a separate release process. Follow `docs/operations.md` and the deployment instructions for `scripts/deploy_broker.py`. Coordinate profile changes across gateway and broker versions. Keep paid routing disabled during a mixed-version profile migration.

## Routing with key profiles

Open **Profiles** to see which subscriptions and keys belong to each profile. Configure accounts in **Settings → Subscription accounts**, then add them to the appropriate profiles in **Settings → Profiles**. New accounts do not join existing profiles automatically. A key cannot borrow subscriptions from another profile.

### Routing engine: deployments, health and strategies

For ordinary Messages requests the gateway checks the profile’s Claude and Codex accounts. It skips missing or disabled accounts, unsupported models, contexts that will not fit, cooldowns, exhausted quotas and full concurrency slots. Account health and in-flight counts are local to the serving app instance.

The gateway prefers the session’s current subscription while it remains eligible. For the other candidates it uses the profile’s mode.

- **In order** follows the list from top to bottom.
- **Rotate** ranks accounts by quota headroom, load, response time, errors and weight. Ties are randomized. This is not round robin.

Global priority, strategy and reservations do not override the profile order. **Settings → Model mapping** determines which OpenAI model handles a Claude model request on an OpenAI route. Explicit GPT selections require the global GPT option and use eligible Codex subscriptions only.

A provider 429 with limit headers blocks that account until its reset. Claude also answers 429, without those headers, to single requests it won't serve on a subscription, such as plain API calls that don't come from Claude Code. Such a request moves to the profile's next account and never blocks others; see **Script calls** below. Repeated transient failures can put it into cooldown. The router can try another account before streaming starts. It does not switch accounts halfway through a reply. Token counting can use a local estimate.

### Script calls

Claude subscriptions refuse API calls that don't come from Claude Code, such as Python scripts and plain SDK calls. **Script calls** on a profile names a Codex account that answers those calls, so members change nothing. The reply uses Claude's format but comes from the mapped OpenAI model, and it counts against that Codex account.

The gateway tries the profile's Claude accounts first. It uses the script account only after Claude refuses the call, and only when the request does not come from Claude Code, so Claude Code work stays on the profile's own accounts. It is not used when Claude's real limit is reached. Choose **Off** to leave such calls refused.

### When the profile runs out of accounts

For ordinary requests, paid fallback comes last, even when subscriptions are busy. It requires an enabled paid route, permission on the profile and enough budget for the reservation. All keys on the profile share one weekly paid budget. **No cap** removes only the profile ceiling. The broker’s global cap still applies. Previous spend stays with the original profile after reassignment.

When no eligible route remains because of limits, the gateway returns HTTP 429 with `x-should-retry: false` and “Usage limit reached for your key. Please try again later.” Check the profile, account health, reset times and both budgets before retrying. Other provider errors can pass through.

A subscription refusal for excessive context prevents paid fallback. If no subscription can handle that prompt, expect a context error. Estimated input above 272,000 tokens also rules out the paid route and can produce “Session limit exhausted.” Reduce the context before retrying.

### Workspace overview and leaderboard

**Usage → Leaderboard** counts recorded `/v1/messages` requests, including failed attempts, and observed tokens. The overview separates Claude, Codex, paid API and other traffic. Managed members are grouped under their managing account. Background summaries and direct API calls are outside these totals. Administrators can compare daily activity in IST. Members with active access see team totals only.

**Usage → Plan allowance** also shows broker spend by key once there is paid API activity in the current budget week.

### Direct API access

Members can request direct OpenAI-compatible access from **Developer API**. Administrators review these under **Settings → Virtual keys**. Choose **Provision key** for pending or previously approved requests. The member needs active workspace access. Set a weekly budget, RPM, and at least one priced model. Members reveal or copy their own key in the portal; admins can revoke it from the review queue.

Use the portal's base URL (`/gateway/api/v1` on the public edge) with the issued virtual key as `OPENAI_API_KEY`. `GET /models`, `POST /responses`, and `POST /embeddings` are supported. Responses requests accept stateless text input, optional instructions, and streaming; Chat Completions, hosted tools, and stored conversations are not supported. Direct requests are paid immediately and use the broker's per-key limits and shared weekly cap. They do not use Claude or Codex subscription quota. Internal keys and broker admin endpoints are not exposed by this route.

### Direct embeddings

Send `POST /gateway/api/v1/embeddings` with an active, provisioned direct virtual key. The endpoint-specific model allowlist starts with `text-embedding-3-small`; no separate credential or change to the key’s Responses model list is needed. The private broker sends the request to the configured upstream’s `/v1/embeddings` route. Responses behavior is unchanged.

Embeddings share the key’s requests-per-minute limit and both weekly budgets with Responses. Requests are limited to 8 MiB and 2,048 strings; the broker’s upstream deadline is 60 seconds. The current price used for reservations and settlement is $0.02 per million tokens. The **Developer API** tab shows completed embeddings calls, item counts, and observed prompt and total tokens by model for the current key over the last 30 days. Administrators can inspect recorded input text under **Requests → Source → Direct API**. The capture includes usage and the number of vectors. It omits vector values. Upstream error text is replaced with a safe message.
