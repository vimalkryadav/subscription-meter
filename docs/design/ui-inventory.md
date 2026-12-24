# Web UI inventory: subscription-meter / control-usage (branch `main`, HEAD 3d21beb)

## 0. Overall shape

- There are two separate React 19 single-page apps, both built by Vite 8. Config is `/Users/vimalkumaryadav/subscription-meter/frontend/vite.config.ts`, with two rolldown inputs.
  - **Member portal**: `frontend/index.html` loads `src/portal.tsx`, which renders `ErrorBoundary > PortalApp`. Title: "control-usage · Member portal". It is served at `/` as `static/index.html`.
  - **Admin console**: `frontend/manage.html` loads `src/admin.tsx`, which renders `ErrorBoundary > AdminApp`. Title: "control-usage · Admin console".
    - It is served only by `/Users/vimalkumaryadav/subscription-meter/src/main/java/dev/subscriptionmeter/web/AdminPageController.java` at `GET /manage` and `/manage/`.
    - It reads the classpath file `admin/manage.html`.
    - With no valid session cookie it returns 303 to `/`. A user who is not an admin gets 403. Responses are `Cache-Control: no-store`.
    - When `meter.release` is a 40-hex SHA, `/assets/` is rewritten to `/assets/releases/<sha>/`.
- Packaging: `frontend/scripts/package.mjs` copies the build to `target/frontend-resources/static/index.html`, `admin/manage.html` and `static/assets/react/*`.
- Other static resources: `src/main/resources/static/assets/control-usage.svg` (favicon and portal logo) and `src/main/resources/connectors.json` (connector catalog).
- Runtime dependencies are only react, react-dom, react-markdown and remark-gfm. There is no router library, no UI kit and no charting library. Charts are hand-written SVG.
- Dev proxy: `/portal` and `/admin` go to `127.0.0.1:8080`.

---

## (1) Admin views: `frontend/src/admin/*`, shell in `AdminApp.tsx`

**Who sees it:** admins only.
- `AdminApp` calls `GET /portal/api/session` on mount.
  - If `role !== 'admin'`, or the call returns 401/403, it runs `location.replace('/')`.
  - Any other error shows "Retry session check" and a link to the "Member portal".

**Shell**
- Skip link: "Skip to content", targeting `#admin-content`.
- Top bar:
  - Brand: an inline SVG logo plus "control-usage", linking to `/manage`.
  - "Menu" / "Close menu" toggle (mobile only; `aria-expanded`, `aria-controls="admin-navigation"`).
  - Account area: "Admin workspace" role chip, `@username`, and a "Sign out" button (`POST /portal/api/logout`, then `location.replace('/')`).
- Sidebar (`<nav aria-label="Admin navigation">`) has three groups:
  - **Monitor**: Overview (◇), Request explorer (⌕), Usage & value (◈)
  - **Manage**: Members & keys (⚿), "Routing & API" (⇄)
  - **Workspace**: "Operations & setup" (◉)
  - Footer link: "Member portal ↗".
- Above each section's content, a sub-view bar (`<nav aria-label="<section> views">`, links styled as buttons with `aria-current="page"`) lists that section's views:
  - overview: Overview, Sessions, Metrics
  - accounting: Usage & value, Leaderboard
  - members: Members & keys, My keys, Connectors, Access requests, Virtual key requests, Accounts & sessions
  - routing: Routing, OpenAI API
  - operations: Operations, Connection, Admin guide & MCP
  - activity (Request explorer) has no sub-views.
- Routing is by hash: `#view/<id>` (also accepts `#<id>`). Unknown ids fall back to `overview`.
  - On `hashchange` / `popstate` the app focuses `#admin-content`, scrolls to the top and closes the menu.
  - `document.title` becomes "<label> · control-usage".
- Each route is a `React.lazy` chunk inside a per-page `RouteErrorBoundary` ("This page could not load" plus a "Reload page" button). The Suspense fallback is `Loading…`.
- Listens for the `control-usage:session-expired` window event, then redirects to `/`.
- The page `id` → label list also includes icons for every view.

### 1.1 Overview (`#view/overview`; `Overview` in AdminApp.tsx)
- **`UsageWorkspace admin`** (shared, see 4.1): "Team usage by route", with tier cards for Claude subscription, Codex subscription, Paid API fallback, and Other/unattributed (shown only if non-zero).
  - Each card shows Requests and Observed tokens, compact with exact value on hover.
  - "Refresh" button.
  - Endpoint: `GET /admin/usage-overview`.
- **"Refresh Codex limits"** button, which bumps the revision of:
- **`QuotaUsage provider="openai" compact`**: panel "Codex session & weekly limits". See 1.6 for details. Compact mode hides the member tables, search and API key spend.
  - Endpoint: `GET /admin/quota-usage?provider=openai&refresh=<n>`.

### 1.2 Sessions (`#view/sessions`; `Sessions.tsx` → `Sessions`)
- Heading "Sessions", subtitle about summaries made 30 minutes after a session goes idle. "Refresh" button.
- Notices:
  - No summaries virtual key configured: link to `#view/openai`.
  - Summaries are turned off: link to `#view/openai`.
- Filters:
  - Period segments: 24 hours / 7 days / 30 days.
  - Member select, built client-side from the data.
  - Category select (11 categories).
  - "Search summaries" free text (summary, member, session id).
- Panel "Sessions by category": horizontal bars with counts.
- Table "Sessions": Member; Last active plus "started …"; Requests; Category badge; Summary plus truncated "session xxxxxxxx" (full id in `title`); Status plus lastError.
  - Status labels: Summarized, Waiting for idle, Summarizing, No prompts, Failed, Weekly cap reached.
  - Client-side pagination.
- Endpoints: `GET /admin/sessions?days=` and `GET /admin/openai-api`.

### 1.3 Metrics (`#view/metrics`; `Metrics.tsx` + `Charts.tsx`)
- Heading "Metrics" with a "Refresh metrics" button.
- Time-window segments: 1 h / 6 h / 24 h / 7 d.
- Percentile segments (p50/p95/p99), shown only in Performance.
- Live text: "Updated … · N min intervals".
- View segments: Overview / Performance / Errors & capture.
- Stat tiles:
  - Requests (complete · pending)
  - Observed tokens
  - Failed / incomplete, with %
  - Request duration · pXX
- Empty notice "No recorded requests…", with a "View last 7 days" button.
- **Overview view**
  - Charts: "Requests per interval" and "Tokens per interval".
  - "Who used the gateway": tables Top members / keys and Top models (Requests, Tokens).
  - Each label is a link button that drills into Request explorer (`openRequestScope`).
- **Performance view**
  - Multi-series charts by model: "Request duration · pXX" and "First response byte · pXX".
  - Note about what first byte measures.
- **Errors & capture view**
  - Chart "Failed / incomplete per interval".
  - Table "Errors and incomplete requests" (HTTP status, Outcome, Requests).
  - Panel "Capture coverage": usage reported X/Y, truncated captures, metadata only.
- Charts (`Charts.tsx`, see 4.6): SVG with keyboard inspection, hover readout, legend, and a "View chart data" details table.
- Endpoint: `GET /admin/metrics?hours=`.

### 1.4 Request explorer (`#view/activity`; `RequestExplorer.tsx`, `search.ts`)
- Heading "Request explorer" with a "Refresh activity" button. Rolling presets advance on refresh; custom bounds stay pinned.
- Panel "Recorded requests" form:
  - Primary fields: Request ID (max 36); Activity window select (Last 24h / 7d / 30d; label becomes "Window · custom dates" when from/to are set); Request outcome select (complete, pending, partial, disconnected, stream_error, upstream_error, gateway_error, interrupted).
  - Buttons: "Search requests"; "Open ID directly" (enabled when the id matches `[A-Za-z0-9_-]{1,36}`); "Clear"; "Advanced filters (N) +/−" (`aria-expanded`).
  - Advanced fields:
    - Selects: Provider, Model family (All / Fable only), Work category, Capture (captureMessages keys), Usage reporting (Any / reported / missing).
    - Text inputs: Upstream account, Client family, Member key prefix, Member ID, Model, Upstream request ID, HTTP status (100–599), Min/Max duration (ms).
    - From / Until as `datetime-local` (your timezone).
  - Validation message: "Choose a start before the end…".
- **Filter state lives in the URL query** as `rq_*` params, plus `rq_detail` for the open detail. Changes go through `history.pushState` plus a synthetic popstate. Back/forward restores state. Other views deep-link via `openRequestScope(fields, from, to)`, which sets the hash to `view/activity`.
- Results:
  - Summary line: "N requests on this page", with the window range.
  - Table (not client-paginated): Started/member, Model, Status·state, Duration, Capture badge, "Inspect" button (aria-label "Inspect request <id>").
  - **Cursor pagination**: Previous/Next, "Page N · X requests". 25 per page; opaque cursor.
- Toggle buttons:
  - "Show/Hide recent member usage": table "Usage by member" with Member/model, State, Requests, Input, Output, Cache write, Cache read. Endpoint: `GET /admin/analytics?days=`.
  - "Show/Hide recent gateway access": latest 50 attempts with Time, Request ID (button that opens detail), Method/path, Status, Duration. Endpoint: `GET /admin/access?days=`.
- **Request detail** (section that receives focus on open; focus returns to the trigger on close):
  - Buttons: "Refresh detail", "Download JSON", "Close detail".
    - Download JSON first calls `getSession`, then clicks an anchor to `/admin/requests/{id}/export`.
  - Shows the id in monospace and the capture-status notice (7 captureMessages).
  - Tabs (Segments): Summary / Input / Output / Events / Headers / "Usage & category".
    - **Summary**: facts list (Member, Started, Requested model, Routed model, Provider/account, Outcome, Duration, First response byte, Input/Output/Cache write/Cache read tokens), error notice, and an "All request metadata" JSON details.
    - **Input / Output / Headers**: lazy fetch of `GET /admin/request-search/{id}/content?startedAt=<capture_version>&section=input|output|headers`. Pretty-printed JSON. Headers show REQUEST and RESPONSE. Streaming output shows "inspect Events".
    - **Events**: `GET /admin/requests/{id}/events?after=<seq>&limit=100`. Each event is a `<details>`: "#seq · type · elapsed · incomplete frame". Buttons "Previous events" / "Next events"; shows the reported stored count.
    - **Usage & category**: `GET /admin/requests/{id}/accounting` shows the API-equivalent value and status, plus a "Value calculation details" JSON. A "Work category" select and "Save manual category" button call `PATCH /admin/requests/{id}/classification` with `{category}`, then show "Category saved." (audited).
- Endpoints: `GET /admin/request-search?from&to&limit=25&<filters>&cursor` and `GET /admin/request-search/{id}/summary`.

### 1.5 Usage & value (`#view/accounting`; `Accounting.tsx`)
- Heading "Usage & value". "Refresh" reloads both the report and the quota.
- View segments: "Member usage" / "Plan allowance".
- Filter form:
  - Provider select (All / Anthropic / OpenAI).
  - Member usage only: Report window (24h / 7d / 30d / 90d); "Member ID" text input; "Apply member" submit.
  - "Updated …" text.
- **Member usage view**
  - Stats: Recorded requests (report usage · complete); Known API-equivalent value; Pricing coverage (priced / partial / unpriced); Account quota source.
  - Panel "Observed member share": table with Member (drill-down link), Requests, Tokens, Observed share %, Known value.
  - Panel "Work categories": bars, each a drill-down link, plus a "Category totals" details table (Category, Requests, Tokens, Known value).
- **Plan allowance view**
  - Full `QuotaUsage` (1.6).
  - Collapsible `<details>` "Provider observations & sources" containing panel "Quota observations":
    - Explanatory notice.
    - Table: Provider/account, Window, Last observed usage, Observed at plus age, Reported reset, Freshness (computed client-side: reset passed / older than 5 min / recent / unavailable), Source.
    - "Observation metadata" JSON details.
    - A list of server notes.
- Endpoints: `GET /admin/accounting?days&provider&memberId` and `GET /admin/quota-usage?provider&refresh`.

### 1.6 QuotaUsage / Plan allowance (`QuotaUsage.tsx`; embedded in Overview and Usage & value)
- Panel "Session & weekly limits" (full) or "Codex session & weekly limits" (compact).
- Full mode adds:
  - Explanatory text and a notice that outside usage is unknown.
  - A note that the all-models and Fable weekly limits are independent.
  - "Find a member in quota windows" search (name or member ID; filtering keeps the denominator).
- Grouped by account, in routing order:
  - Account name, "Codex/Claude · account", and a reservation badge ("Only for X" or "X first, others when spare").
- Window cards (`QuotaWindow`):
  - Label: Five-hour session, Weekly — all models, Weekly — Fable, or "Weekly" for OpenAI.
  - Badge "Codex/Claude / account".
  - Large %: "last reported account usage", with a meter (`role="meter"`).
  - Freshness text: reset passed / stale / recent / unavailable / invalid.
  - Facts: Provider observation, Reported reset, Source (Codex response headers / Upstream response headers / Trusted Coder status line).
  - Full mode also has "Members in this window":
    - Window explanation, requests and reported tokens, complete/partial/without-usage counts, Fable scope note.
    - Table: Member (drill-down link to Request explorer, carrying provider, account and Fable family), Tokens/requests (complete/incomplete), Gateway token share % with bar, Full allowance used %.
- **ApiKeySpend** card (full only): "OpenAI API key · this week"; "Pay per use" badge.
  - $ spent of the weekly cap, with a meter.
  - Budget week dates, calls and failed counts.
  - Table: Key (name plus member), Used for (Fallback for member traffic / Direct API access / Session summaries), Calls/failed, Spent/weekly budget, Last call.
- Footer: "Gateway totals read at …".

### 1.7 Leaderboard (`#view/leaderboard`; shared `UsageWorkspace admin view="leaderboard"`)
- See 4.1. Endpoint: `GET /admin/usage-overview`.

### 1.8 Members & keys (`#view/members`; `Management.tsx` → `Members`)
- Heading "Members & keys" with buttons "Refresh" and "Create member key" / "Close creation" (`aria-expanded`).
- **Create panel**:
  - Fields: Name (max 100), Requests / minute (1–600, default 120), Concurrent requests (1–20, default 10). Submit: "Create member key".
  - Endpoint: `POST /admin/members` `{name, rpm, concurrency}`.
  - The new key is shown in a `.cu-secret` box with "Copy key" and "Hide key" buttons and a copy status message.
- **Show key** (row action):
  - Endpoint: `GET /admin/members/{id}/key`.
  - Reveals "<name>'s current key. This view was recorded in the admin action log", with Copy key and Hide key.
  - A 409 shows "current key is unavailable. Rotate…".
- **Manage under Admin**:
  - Row button opens panel "Manage X under Admin" with a checkbox "Disable this member's portal login" (default on), "Manage under Admin" and "Cancel".
    - Endpoint: `POST /admin/api/managed-members/{id}` `{disableLogin}`.
  - "Stop managing" row button. Endpoint: `DELETE /admin/api/managed-members/{id}`.
- Filters: "Search members" (name or key prefix); Access select (Active / Revoked / All members).
- Table:
  - Name.
  - "Gateway keys & limits": per-member nested load from `GET /admin/api/members/{memberId}/keys`. Each key shows label, prefix, revoked, and "No limit" (managed or unlimited) or "N RPM · N concurrent".
    - "Edit limits" opens an inline form: RPM 1–10000, Concurrent 1–1000, "Save limits", "Cancel".
    - Endpoint: `PATCH /admin/api/members/{memberId}/keys/{keyId}/limits` `{rpm, concurrency}`.
  - Status badges: Active/Revoked, "Managed by Admin", "Login disabled".
  - Actions: Show key, Stop managing / Manage under Admin, Revoke.
- **Revoke** uses a Confirm dialog ("Revoke access for X?") → `DELETE /admin/members/{id}`.
- Endpoint: `GET /admin/members`.

### 1.9 My keys (`#view/my-keys`; `MyKeys.tsx`)
- For admin-managed members. Heading "My keys" with "Refresh".
- When there are none: panel "No managed members" with a link to `#view/members`.
- One panel per member:
  - Badge Active/Revoked member; linked portal logins ("@user · Login disabled/enabled") or "No linked portal login".
  - "N of 5 keys active".
  - "Create key" button (disabled at 5).
  - Create/edit form: Key label (max 100); "Preferred deployment" **native `<select>`** (Default routing, the member's deployments, "(unavailable)" option); "Create key" / "Save changes"; "Cancel".
  - Table: Key (label, "Original ·", Active/Revoked), Prefix, Request limits ("No limit"), Preferred deployment, Created, Last used, Requests (7d), Input tokens (7d), Output tokens (7d), Actions (Edit, Rotate, Revoke).
  - Rotate and Revoke use Confirm dialogs.
  - New or rotated keys are revealed once in a `.cu-secret` region ("New key · label", autofocused "Copy key", "Done").
- Endpoints:
  - `GET /admin/api/managed-keys`
  - `POST /admin/api/managed-keys/{memberId}` `{label, preferredDeployment}`
  - `PATCH .../{memberId}/{keyId}`
  - `POST .../{memberId}/{keyId}/rotate`
  - `DELETE .../{memberId}/{keyId}`

### 1.10 Connectors (admin) (`#view/connectors`; `admin/Connectors.tsx`)
- Heading "Connectors": "Choose which setup commands members can see…". "Refresh" button.
- Table (no pagination): Connector (name links to docsUrl in a new tab), Category, Status (Beta/GA), Enabled checkbox (aria-label "Enable <name>").
- Endpoints: `GET /admin/api/connectors` and `PUT /admin/api/connectors/{id}` `{enabled}`.

### 1.11 Access requests (`#view/approvals`; `Management.tsx` → `Approvals`)
- Heading "Access requests" with "Refresh requests".
- Search (name, username, reason). Status select: Pending approval / Reviewed / All requests.
- Table: User (display name and @username), Request reason plus date, Status, RPM/concurrency, Actions.
  - RPM/concurrency are editable inline inputs for pending rows (RPM 1–600, concurrency 1–20).
  - Actions: Approve (disabled if invalid), Reject, and for active/approved rows Revoke with a Confirm dialog. Errors show per row.
- Endpoints:
  - `GET /admin/key-requests`
  - `POST /admin/key-requests/{id}/decision` `{approve, rpm, concurrency}`
  - `POST /admin/key-requests/{id}/revoke`

### 1.12 Virtual key requests (`#view/virtual-keys`; `VirtualKeyReviews.tsx`)
- Panel "Direct OpenAI virtual key requests", with explanatory text.
- State segments: Pending review / Approved — awaiting provisioning / Active / Revoked / Rejected. "Refresh requests" button.
- Shows "Showing … 50" when the list is capped, and a per-state empty message.
- Table: Account, Requested, Use case, Decided (non-pending only), Actions.
- Actions:
  - "Provision key" opens the ProvisionForm:
    - Weekly budget USD (0.01–100) and Requests per minute (1–120).
    - Allowed models: MultiSelect of broker-priced models, or a comma-separated text field when no prices exist.
    - "Provision key" / "Cancel".
  - "Reject".
  - For active rows, "Revoke key" with a Confirm dialog.
  - All buttons have aria-labels.
- Endpoints:
  - `GET /admin/virtual-key-requests?state=`
  - `POST /admin/virtual-key-requests/{id}/provision` `{weeklyBudgetUsd, rpm, allowedModels}`
  - `POST .../{id}/decision` `{approve:false}`
  - `POST .../{id}/revoke`
  - `GET /admin/broker/state` (for prices)

### 1.13 Accounts & sessions (`#view/accounts`; `Management.tsx` → `Accounts`, `Sessions`)
- Heading "Accounts & sessions" with "Refresh". View segments: Accounts / Admin activity.
- **Account directory**
  - Search form "Username or display name" with a "Search" submit (latest 100).
  - Table: Account (display name and @user), Role plus "Login disabled" badge, Gateway access (Revoked / access_state / No key request), Member key prefix.
  - Actions:
    - "View sessions" (`aria-expanded`).
    - "Enable login" / "Disable login" (not for admins), with a Confirm dialog. Endpoint: `POST /admin/api/portal-accounts/{id}/disable|enable`.
- **Sessions sub-panel** (focus moves to it; focus returns on close): "Sessions · @user".
  - Buttons: "Sign out all sessions", "Refresh sessions", "Close sessions".
  - Table: Last seen; Expires ("Until signed out"); State (Active or Expired/idle); "Sign out session".
  - Confirm dialogs for both sign-out actions.
  - Endpoints: `GET /admin/accounts/{id}/sessions`, `DELETE /admin/accounts/{id}/sessions` (all), `DELETE /admin/accounts/{id}/sessions/{ref}`.
- **Admin activity**
  - "Exact action" filter (e.g. member.limits.update) with a "Filter actions" submit.
  - Table (latest 50): Time, Actor, Action, Target, Change ("View change" details with JSON).
  - Endpoint: `GET /admin/action-log?limit=50&action=`.
- Endpoint: `GET /admin/accounts?search=`.

### 1.14 Routing (`#view/routing`; `Routing.tsx`)
- Heading "Routing" with "Refresh". Success notices: "Deployment saved…" and "Routing saved…".
- Stats:
  - Automatic routing On/Off (with strategy label).
  - Active sessions (Claude · Codex · API key).
  - Healthy deployments (x / y).
  - Member API keys (count, $/week each).
- **Deployments panel**
  - Explanatory text.
  - Table: Deployment (name; kind label Claude subscription / Codex login / OpenAI API key; account; "own credentials"; reservation badge); Priority/weight (cap, ≤context tokens); Status (Serving badge or Disabled / Not connected / Out of quota until… / Cooling down until…, plus last error); Quota used % ("budget-capped" for broker); Sessions/in flight; Response headers (first byte, in s); Error rate; actions "Edit" and "Remove" (Remove only for non-seeded rows, with **no confirmation**).
  - "Add a Claude or Codex account" button opens DeploymentForm:
    - Id (pattern `[a-z0-9-]{3,40}`, new only), Name, Kind (new only: Claude subscription / Codex login), Account label (new only), Enabled, Priority 1–9, Weight 1–1000, Concurrency cap (optional), Context window tokens (optional), Credential file (pattern `/run/control-usage-extra/...`).
    - "Who may use it": Everyone, or "Reserved for <member>".
    - "Others": Only X, or X first, others when spare.
    - "Others may use it while quota used is below (%)" (10–100).
    - Help text about `secrets/extra-credentials/`.
- Panel "Who served Claude Code requests (last 24 hours)": table Served by / Requests.
- **Settings form**:
  - Automatic routing on/off.
  - Strategy: balanced / claude_first / latency / least_busy.
  - "Members may choose GPT models on Codex".
  - Model mapping selects populated from broker prices: Opus / Sonnet / Haiku "served by".
  - New member key budget USD/week; Retries on transient errors (0–3); Failures within a minute before cooldown (1–20); Cooldown seconds (5–3600); Response header timeout for streams (10–600).
  - "Save routing" (enabled only when the form is dirty) and "Discard changes".
  - Footer: "Changed by X · date".
- Endpoints:
  - `GET /admin/routing`, `PUT /admin/routing`
  - `POST|PUT|DELETE /admin/routing/deployments/{id}`
  - `GET /admin/broker/state`, `GET /admin/members`

### 1.15 OpenAI API, i.e. Broker plus session summaries (`#view/openai`; `Sessions.tsx` → `OpenAIApi`, which embeds lazy `Broker.tsx`)
- Heading "OpenAI API" with "Refresh".
- **Broker** (`Broker.tsx`):
  - If `/admin/broker/state` fails: panel "Key broker" with the error, a deploy hint (`scripts/deploy_broker.py`) and "Retry".
  - Missing-real-key notice.
  - Stats: Spent this week (all keys); Weekly cap (changed by); Remaining (bar); Real OpenAI key Configured/Missing (upstream host).
  - Panel "Weekly cap": number input with "Save cap". Endpoint: `PUT /admin/broker/settings` `{weeklyCapUsd}`.
  - Panel "Virtual keys":
    - "Create virtual key" / "Close" opens KeyForm:
      - Name; Purpose (Session summaries / Member fallback / Other); Member (optional); Weekly budget (optional); RPM (optional).
      - Allowed models: MultiSelect, empty means "Any priced model".
      - Max output tokens (default 16384, max 128000); Expires (date).
      - "Create key" / "Save key", "Cancel".
    - The issued key is revealed in `.cu-secret` with Copy and Hide, plus a hint to write it to `secrets/openai-virtual-key`.
    - "Show key" (only if viewable) → `GET /admin/broker/keys/{id}/secret`. A 409 means "cannot be shown again". The reveal box says the view was recorded in the admin logs.
    - Table: Name (created date and by); Purpose/member; Prefix…; This week ($ and calls); Budget; Limits (RPM, models, ≤ output tokens, expires); Status; actions Show key, Edit, Revoke.
    - Revoke uses a Confirm dialog → `PATCH /admin/broker/keys/{id}` with `active:false`.
    - Edit → `PATCH /admin/broker/keys/{id}` with `{..., active:true}`.
    - Create → `POST /admin/broker/keys`.
  - Panel "Model prices":
    - Table: Model, Input, Cached input, Output, Long context (threshold: in/out), actions Edit and Remove. Remove has **no confirm** and calls `DELETE /admin/broker/prices/{model}`.
    - "Add model price" form: Model, Input / Cached input / Output $ per 1M, "Save price", "Cancel". Endpoint: `PUT /admin/broker/prices`.
  - Panel "Recent calls":
    - "Key" filter select and "Refresh calls".
    - Table: Time; Key plus purpose; Model (· stream); Result (state, HTTP code, error type); Tokens in/out; Cost (settled, or reserved); Duration.
    - Endpoint: `GET /admin/broker/calls?limit=100&keyId=`.
- **Session summaries** section:
  - Missing-virtual-key notice.
  - Stats: Summary spend this week; Summary limit (changed by); Remaining (bar); Virtual key Configured/Missing ("never shown").
  - Panel "Summary settings" form:
    - Weekly limit USD; Session summaries On/Off.
    - Summary model: a Select from broker prices that auto-fills prices, or a text input if no prices exist.
    - Input / Cached input / Output $ per 1M.
    - "Save settings" (enabled only when dirty) and "Discard changes".
  - Panel "Recent summary calls": Time, Purpose, Model, Result, Tokens in/out, Cost (reserved).
- Endpoints: `GET|PUT /admin/openai-api`, `GET /admin/broker/state`, `GET /admin/members`.

### 1.16 Operations (`#view/operations`; `Operations.tsx`, `StreamProbe.tsx`, `streamProbeProtocol.ts`)
- Heading "Operations". View segments: Health / Backup capacity / Recovery / Stream diagnostics.
- **Health** (`GET /admin/operations`, **auto-refreshes every 60 s**):
  - "Updates every minute · Last collected …" and a "Refresh health" button.
  - Overall notice: stale (older than 180 s, or flagged), all healthy, alert, or needs attention.
  - Cards, sorted so failing checks come first: label; state chip (Healthy / Unknown / Alert / Needs attention / Stale); value plus unit; consecutive-failures count; "Check details" with an explanation.
    - Check ids with explanations: gateway, prometheus, worker_ready, worker_lag, offsite_archive, worker_backlog, audit_guard, upstream_auth, disk, backup, backup_capacity, restore, body_integrity, growth_runway, offsite_backup.
  - "Monitoring scope and alerts" details.
- **Backup capacity** (`GET /admin/backup-capacity`):
  - "Refresh capacity"; status notice; Collected / Last archive observed.
  - Raw table: Budget (Last archive / Source database / Backup store / Backup filesystem restore space / Docker filesystem restore space), Observed/required MiB, Ceiling/available, Archive reserve, Remaining, State.
  - "How capacity is measured" details.
- **Recovery** (`GET /admin/recovery`):
  - "Refresh report"; panel "Hourly health review" with a status notice; Reviewed, Action, Failed checks.
  - "Automatic recovery scope" details.
- **Stream diagnostics**: panel "Browser streaming test".
  - Buttons: "Test browser streaming" (quick: 16 events / 3 s), "Test 35-second stream" (deployment: 71 events), "Cancel test".
  - Live "x / N events received".
  - Result notice: incremental / buffered / batched.
  - Facts: First event, Completed in, Event delivery span; "Serving release" short SHA.
  - Endpoint: `POST /admin/operations/stream-probe?profile=quick|deployment`. This uses raw `fetch` with SSE parsing, not `api()`. It reads the session first for CSRF. A 429 means "Other streaming tests are running".

### 1.17 Connection (`#view/connection`; `Connection` in `AdminApp.tsx`)
- Heading "Connection" with "Refresh status".
- Notice when there are no active member keys, linking to `#view/members`.
- Panel "Claude Code settings":
  - Shared `ConnectionSetup` (4.2) with gateway = origin + `/gateway` on https.
  - Details "Temporary setup · this terminal only": export commands for ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000, then `unset ANTHROPIC_API_KEY` and `claude`.
- Panel "Gateway status":
  - Subscription compatibility; Upstream credential configured; Audit readiness; Capture policy; Detail retention (0 shows "Kept indefinitely"); Runtime (Java version · threads).
  - "All status metadata" JSON details.
- Endpoints: `GET /admin/status` and `GET /admin/members`.

### 1.18 Admin guide & MCP (`#view/guide`; `AdminGuide.tsx`, `guide.ts`, `guide.css`)
- Content: `docs/admin-guide.md` and `docs/mcp-guide.md` are imported `?raw` at build time and split on `## ` into sections.
- Heading "Admin guide & MCP" with a "Download this guide" button (Blob download as `admin-guide.md` or `mcp-guide.md`).
- Toolbar:
  - "Guide" Select: Administrator guide / MCP setup & tools.
  - "Search guide" searchbox (all words must match).
  - Live "N of M sections".
  - "Clear search".
- Layout: TOC `<nav aria-label="Guide sections">` of buttons with `aria-current`, plus an `<article>` (labelled by section title, focus target).
  - The article shows an eyebrow "Guide · i / n", Markdown rendered with GFM (`skipHtml`, external links open in a new tab, tables wrapped in a scroll region), and "Previous section" / "Next section" buttons.
  - Empty search notice: "No sections match this search. Try fewer words or choose the other guide."
- **Deep link** via query params `?guide=mcp&chapter=<slug>` (uses `history.replaceState`).
- No backend calls.
- Note: the admin guide's "## Dashboard navigation" section (lines 61–80 of `docs/admin-guide.md`) describes the current nav groups, sub-views, pagination and loading behaviour. It must be rewritten with the redesign.

### 1.19 Admin endpoints not used by any UI (API/MCP only)
- `/admin/subscription-invoices` (GET, POST, `/{id}/allocation`). The guide says the dashboard "no longer shows subscription expenses".
- `GET /admin/requests`, `GET /admin/requests/{id}`, `GET /admin/request-search/{id}`
- `PATCH /admin/members/{id}/limits`
- `GET /admin/broker/log`
- `POST /portal/api/token/rotate`

---

## (2) Member views: `frontend/src/portal/*`, shell in `PortalApp.tsx`

**Shell**
- Skip link "Skip to content" (`#main`).
- Header: logo `<img src="/assets/control-usage.svg">` plus "control-usage" (link to `/`), and a "Sign out" button (`POST /portal/api/logout`).
- Global error `div.error[role=alert]`.
- Footer "control-usage · Team access to Claude Code".
- Width is capped at 1040 px. Admins who reach the portal are sent to `/manage` via `location.replace`.

**Signed-in workspace**
- Heading: eyebrow "Member workspace", display name, @username, and a "Refresh" button that re-fetches `GET /portal/api/access`.
- Navigation: `<nav aria-label="Workspace sections">` with **button tabs using `aria-pressed`**: Overview, Access & keys, Connectors, Leaderboard, Virtual key. View state is plain React state, with **no URL/hash routing**.
  - The tabs are disabled while GatewayKeys is busy.
- Data: `GET /portal/api/access` returns `{state, token?, request{rpm,concurrency}, member{rpm,concurrency}, usage[]}`.

### 2.1 Overview tab
- If access is active: `UsageWorkspace` "Your usage by route" (tier cards). Endpoint: `GET /portal/api/usage-overview`.
- If not active: the Access & keys content is shown instead (2.2).

### 2.2 Access & keys tab
- **Access card**:
  - Title by state: Request access / Awaiting approval / Get your token / Your access / Request access again.
  - State pill: "Not requested" or the state name.
  - Description text by state.
  - In approved state: "N requests/minute · N concurrent requests".
  - For none / rejected / revoked: a request form with "What will you use this access for?" textarea (max 500) and a "Request access" button. Endpoint: `POST /portal/api/key-requests` `{reason}`.
  - For approved: a "Create my token" button. Endpoint: `POST /portal/api/token`. It then switches to the Access tab.
  - Disclosure `<details>` "Requests and responses are recorded and sessions are summarized": privacy text about capture and OpenAI summaries.
- **Gateway keys card** (`GatewayKeys.tsx`, active only):
  - "N of 5 active". Text: "Use a separate key for each device or project."
  - Status and error regions.
  - **Reveal-once new key** section, which receives focus: "New key: label", "won't be shown again", key in `<pre>`, "Copy key", "Done".
  - Table: Label (· Original / · Revoked), Key prefix, Request limits ("No limit" or "N RPM · N concurrent"), Preferred deployment, Requests (30 days), Actions.
    - Actions: "Edit <label>", "Rotate <label>", "Revoke <label>" (via aria-labels).
    - Cells carry `data-label` for the mobile card layout.
  - Unattributed-requests note.
  - "Show original key" `<details>`: the legacy token from `/access` with "Copy original key", or "Your original key can't be revealed. Rotate it…".
  - "Create key" button, or "Revoke an active key before creating another" at 5.
  - Form (fieldset/legend "Create gateway key" or "Edit gateway key"):
    - Label (placeholder "e.g. Work laptop").
    - Preferred deployment **native select** (Default routing, deployments, unavailable option).
    - Explanatory text.
    - "Create key" / "Save changes", "Cancel".
  - **Inline confirmation**, not a dialog: heading "Rotate/Revoke <label>?" with "Cancel" and "Rotate key" / "Revoke key".
  - Errors: a 409 on create shows "you may already have five active keys".
  - Endpoints:
    - `GET /portal/api/gateway-keys` returns `{keys, deployments, usage}`
    - `POST /portal/api/gateway-keys`
    - `PATCH /portal/api/gateway-keys/{id}`
    - `POST /portal/api/gateway-keys/{id}/rotate`
    - `DELETE /portal/api/gateway-keys/{id}`
- **"Connect Claude Code" card** (active only): `ConnectionSetup` (4.2).
- **"Your usage" card** (Access tab, when usage exists): "Last 30 days".
  - Totals: Requests, Input tokens, Output tokens.
  - "Usage by model and result" details table: Model, Result, Requests, Input, Output, Cache write, Cache read.
  - Disclaimer text.

### 2.3 Connectors tab (`portal/Connectors.tsx`)
- Card "Connectors" with an intro: connectors run locally and credentials are never seen by the gateway.
- States: loading, error ("Use Refresh"), or none enabled.
- "Select all (x of y)" checkbox.
- Connectors are grouped by category `<h3>`. Each one has a checkbox, the name, a "beta" pill and a description.
- Optional **region select** per connector (native select, aria-label "<name> region").
- Google own-OAuth-client help text, with a link to create your own Google Cloud OAuth client.
- "Setup commands":
  - "Claude Code" block: `claude mcp add --scope user --transport http [--client-id YOUR_CLIENT_ID --client-secret] id 'url'`, with a Copy button.
  - Hint "Run `/mcp` inside Claude Code".
  - "Codex" block: `codex mcp add id --url 'url'` followed by `codex mcp login id`, with a Copy button.
- Commands come from `shared/connectors.ts`.
- Re-fetched when the portal Refresh is pressed.
- Endpoint: `GET /portal/api/connectors`.

### 2.4 Leaderboard tab
- If active: `UsageWorkspace view="leaderboard"` (4.1). Endpoint: `GET /portal/api/usage-overview`.
- If not active: card "Activate your workspace access…" with a "Go to access" button.

### 2.5 Virtual key tab (`portal/VirtualKeyRequest.tsx`)
- Card "Direct OpenAI virtual key" with "Refresh status" and explanatory text.
- Status line: Not requested / Pending review / Approved — awaiting provisioning / Rejected / Active / Revoked. Shows "Your request: <reason>".
- For none / rejected / revoked: form with a textarea (max 500) and help text ("Do not include API keys…"). Submit is "Request a virtual key" or "Submit a new request". A 409 shows "A request already exists".
- **Active** state:
  - Base URL text: `<origin>/gateway/api/v1`.
  - "Reveal key" / "Hide key" (key in `<pre>` with `user-select: all`) and "Copy key". Both fetch the key on demand.
  - "Embeddings usage · last 30 days" table: Model, Requests, Items, Prompt tokens, Total tokens.
- Revoked state: "This virtual key no longer works."
- Endpoints:
  - `GET|POST /portal/api/virtual-key-requests`
  - `GET /portal/api/virtual-key-requests/key`
  - `GET /portal/api/virtual-key-requests/embedding-usage`

---

## (3) Unauthenticated and auth flows

- **Portal landing** (`PortalApp`, signed out):
  - Intro: eyebrow "Claude Code for your team", h1 "One workspace. Three routes.", explanatory copy.
  - Auth card with toggle buttons (`aria-pressed`): "Sign in" / "Create account".
  - **Register**: Your name (max 55), Username (3–40, pattern `[A-Za-z0-9][A-Za-z0-9_.\-]{2,39}`), Password (min 12, help text). Endpoint: `POST /portal/api/register` `{username, password, displayName}`. A 409 shows "That username is unavailable. Choose another."
  - **Login**: Username and Password. Endpoint: `POST /portal/api/login`.
  - The form is a fieldset disabled while busy; the submit label shows "Loading…".
- **Session check** (`GET /portal/api/session`):
  - On error other than 401, shows card "Couldn't load your account" with "Try again".
  - A loading state is shown while checking.
- **Session refresh** (`shared/api.ts`):
  - On a 401, `renew()` re-checks `/portal/api/session`; if that is also 401 it calls `POST /portal/api/refresh`.
  - Renewal is single-flight, using a `navigator.locks` lock "control-usage-login-refresh" shared across tabs. The original request is retried once.
  - A definitive 401 clears CSRF and fires `control-usage:session-expired`.
    - Portal: signs out and shows "Please sign in again to continue."
    - Admin: redirects to `/`.
  - Logout clears CSRF.
- **Auth model**: HttpOnly cookies. CSRF comes from the session JSON and is sent as `X-CSRF-Token`, together with `X-Portal-Request: 1` and `X-Portal-Persistent: 1`. Requests use `cache: no-store` and same-origin credentials only; paths are validated.
- **Disabled login**:
  - No portal UI exists for it. The backend filters `disabled_at IS NULL` on login, sessions and refresh, so a disabled user just gets the generic 401 message ("Sign in failed or your login was revoked…").
  - The admin toggles it in Accounts (1.13), or via the checkbox in "Manage under Admin" (1.8).
- **Key request and approval flow**:
  - Member submits a reason (2.2). Admin approves with RPM/concurrency or rejects (1.11). Member sees "approved" and uses "Create my token" (2.2). Admin can revoke.
  - Virtual key flow: member requests (2.5); admin provisions, rejects or revokes (1.12); member reveals or copies the key.
- **Generic error messages** (`api.ts`): 400 / 401 / 403 / 404 / 409 / 413 / 429 map to fixed friendly strings. Others show "Request failed (N)". Error bodies are never shown.

---

## (4) Shared components: `frontend/src/shared/*` and admin `ui.tsx`

1. **`UsageWorkspace.tsx`** (+ `workspace.css`, `--ux-*` tokens), used by admin and portal.
   - Usage mode: kicker "Routing activity", tier cards.
   - Leaderboard mode: kicker "Team activity", h2 "Usage leaderboard", "Usage is not a measure of productivity".
     - "Rank by" segments: Requests / Tokens.
     - Table: Rank (ties share a rank), User with "(You)" row highlight, Requests, Observed tokens, with `aria-sort`.
     - Pagination.
   - "Refresh" button and a footnote ("All-time gateway activity…").
   - Endpoint: `/admin/usage-overview` or `/portal/api/usage-overview`.
2. **`ConnectionSetup.tsx`** (+ `connection.css`, `setup-command.ts`, `frontend/setup/setup-claude.py` bundled with `?url`). Used by admin Connection and the portal.
   - OS toggle: "macOS / Linux / WSL" vs "Windows PowerShell" (auto-detected from the UA).
   - Three numbered steps:
     - Copy setup command (`--url <origin>`).
     - Paste the member key at the hidden prompt.
     - Run `claude` and `/status`.
   - Details sections:
     - "Requirements and existing settings": py launcher and PS 5.1 for Windows; Python 3 and curl for Unix; backups; CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000; CLAUDE_CONFIG_DIR caveat.
     - "Update your key or undo setup": "Copy undo command" (`--remove`).
     - "Keep personal and work profiles separate" (Unix only): `--separate-profile --url`, `~/.local/bin/claude-work`, and the removal command.
     - "Inspect or download the installer": a "Download terminal setup" link (`download="control-usage-setup.py"`) and a manual run command.
   - The `Command` component has a copy button, a status live region, and a "View command" details that auto-opens if the clipboard fails.
   - The Windows installer is the PowerShell `& { Invoke-WebRequest … py -3 … }` wrapper in `setupCommand`. There is no separate .exe/.msi.
3. **`Pagination.tsx`** + `pageWindow.ts` + `pagination.css`.
   - Client-side; rows-per-page 10/25/50 as a **native select**; Previous/Next.
   - Text "a–b of N · Page x of y".
   - `nav aria-label="<label> pagination"`. Hidden when there are 10 rows or fewer.
4. **`api.ts`**: see section 3.
5. **`connectors.ts`**: Connector type and `connectorCommands` (validates id and https URL).
6. **`ErrorBoundary.tsx`**: top-level "Something went wrong" with "Reload page" and a "Member portal" link.
7. **Admin `ui.tsx` primitives**:
   - Formatters: `text`, `count`, `date` (from `format.ts`), `duration`, `money`, `pretty`.
   - Lists: `categories` (implementation, debugging, testing, refactoring, review, documentation, research, planning, operations, mixed, unknown) and `providers`.
   - Hooks:
     - `useResource(path)`: abortable; ignores stale responses; adds "Previously loaded data may be stale." to errors; implemented on `resource.ts`.
     - `useMutation()`: busy, error, `run`, `clearError`.
   - Components:
     - `Notice`: `role=alert` or `status`.
     - `Loading`: "Loading…", `role=status`.
     - `Heading`: h1, subtitle, actions.
     - `Panel`: section with h2.
     - `Table`: scroll region; tabindex; "Scroll horizontally…" hint when there are 5+ columns; built-in Pagination; empty row "No matching records."; blank heading becomes "Actions".
     - `Stat`.
     - `Segments`: `aria-pressed` button group.
     - `MultiSelect`: searchable checkbox popover with Clear; Escape and click-away close it.
     - `Select`: **custom listbox** with arrow / Home / End / typeahead / Escape / Tab and focus restore. Native selects are avoided in admin; a layout test enforces this.
     - `Confirm`: native `<dialog>` with `showModal`; Cancel is autofocused; "Confirm" (danger) shows "Saving…".
8. **`InvestigationRegion.tsx`**: keeps the previous height while loading (`aria-busy`) so content does not jump or flash old data.
9. **`Charts.tsx`**: SVG line chart.
   - Up to 6 series colours. Y axis has 3 gridlines (compact numbers). Start and end time labels.
   - Gaps where samples are missing; a single point is drawn as a circle.
   - Interaction: pointer hover, and keyboard focus with ← → Home End. Dashed cursor line. `aria-live` readout.
   - `<title>`/`<desc>` with `role=img`. Legend. "View chart data" details table.
   - ResizeObserver width with a minimum of 220.
10. **`quota.ts`** (bucket labels) and **`search.ts`** (filter URL state, `openRequestScope` deep links, captureMessages).

---

## (5) Cross-cutting notes

- **Navigation**:
  - Admin: hash routes `#view/<id>`, grouped sidebar plus a per-section sub-view link bar.
  - Request explorer state lives in `?rq_*`; guide state lives in `?guide=&chapter=`.
  - Portal: in-memory tab state with no deep links.
  - Cross-view links: `#view/members`, `#view/openai`. Drill-downs from Metrics, Accounting and QuotaUsage go to Request explorer.
- **Styling**: hand-written, mostly minified CSS files, all **dark theme only** (`color-scheme: dark`). No CSS framework or CSS modules.
  - Admin: `admin/admin.css` (18 KB; tokens `--cu-bg/panel/border/text/muted/accent` on `.cu-admin`, `cu-*` class prefix) plus `admin-redesign.css` (overrides; adds `--ux-ink/line/muted/paper/wash`), `guide.css`, `operations.css`, `investigation.css`.
  - Portal: `portal/portal.css` (global element styles, hard-coded hex values, no tokens) plus `portal-redesign.css`. Classes are unprefixed: `.card`, `.row`, `.pill`, `.muted`, `.error`, `.token-reveal`, `.member-nav`, etc.
  - Shared: `workspace.css` (`ux-*`), `connection.css` (`setup-*`), `pagination.css` (`workspace-pagination`).
  - Font: Inter with a system fallback.
  - Charts hard-code hex colours inline (`#79c8fa`, `#aa99ff`, `#56d5ab`, `#efb365`, `#ef8fa7`, `#a8ca65`; grid `#293644`; text `#a9b8c7`).
  - Brand accent `#6a9fff`; meta theme-color `#0d131a`.
- **Loading and errors**:
  - Admin: `Loading…` (`role=status`); `Notice error` (`role=alert`) at the top of each view; per-row mutation errors; success via `Notice` (status) such as "Routing saved…".
  - `InvestigationRegion` keeps the old height during reloads.
  - The portal uses `p.error[role=alert]`, `role=status` paragraphs, and "Loading…" labels on buttons.
  - Empty states only appear after a successful response.
- **Responsive**:
  - Admin breakpoints: 1250 / 1150 / 1100 / 1000 / 900 / 760 / 600 px.
    - At ≤760 the sidebar becomes a static, horizontally scrolling bar toggled by "Menu" (`.cu-sidebar.is-open`), and the top bar wraps.
    - Tables scroll horizontally, with a hint.
  - Portal breakpoints: 760 (welcome grid becomes one column; tables become cards via `data-label` in `portal-redesign.css`) and 380.
  - `prefers-reduced-motion` is handled in admin and portal CSS.
  - The minimum body width is 320 px.
- **Accessibility patterns**:
  - Skip links; focus management on route change, detail open/close, reveal and confirmation.
  - `aria-current` on nav; `aria-pressed` on toggles; `aria-expanded`/`aria-controls` on disclosures.
  - Every scrollable table is a `role=region` with tabindex and a label. `role=meter` on quota bars. Charts are keyboard-accessible and have table alternatives.
  - Native `<dialog>` confirms; live regions for copy status; descriptive aria-labels on row buttons.
  - The admin custom Select is a keyboard listbox.
- **Secrets UX**: reveal-once or re-showable keys appear in `.cu-secret` boxes (admin) or `.token-reveal` (portal), always with Copy and Hide/Done.
  - Every clipboard failure has a manual-copy fallback message.
  - Admin "Show key" views are audit-logged, and the UI says so.
- **Confirmations**: a `Confirm` dialog guards member revoke, access-request revoke, MyKeys rotate/revoke, broker key revoke, VK revoke, login enable/disable, and session sign-outs.
  - No confirmation: deployment Remove, model price Remove, VK Reject, access-request Reject.
- **Polling**: only Operations → Health (60 s). Everything else refreshes manually.
- **Browser relay / extension**: **there is no UI in the web app**; nothing in `frontend/src` references the relay or extension.
  - The extension has its own tiny UI in `/Users/vimalkumaryadav/subscription-meter/browser-extension/` (`popup.html`: state, detail, member, tabs, buttons Share/Unshare/Reconnect/Options; `options.html`: relayUrl, key, name, deviceId).
  - The relay server lives in `browser-relay/`, documented in `docs/browser-relay.md`. Its extension zip is served at `/browser/extension.zip`, and no portal or admin page links to it.
- **Other static/doc content bundled into the UI**: `docs/admin-guide.md`, `docs/mcp-guide.md`, `frontend/setup/setup-claude.py`.

---

## (6) UI tests a redesign must update (all in `/Users/vimalkumaryadav/subscription-meter/frontend/tests/`)

**Browser/Playwright scripts** (run manually through a Playwright page executor). These are tightly coupled to DOM structure, text and roles:

- **`browser-layout.js`** (admin, signed in, widths 1440/768/390)
  - Expects `navigation` named "Admin navigation" with links named exactly "Overview", "Request explorer", "Usage & value", "Members & keys", "Operations & setup".
  - Clicks the "Menu" button when it is visible.
  - Expects in-`main` sub-view links "Metrics", "Sessions", "Leaderboard", "Access requests", "Accounts & sessions", "Connection".
  - Navigates via `location.hash='#view/connection'` and waits for heading "Connection".
  - Waits for GET responses on these API paths: `/admin/usage-overview`, `/admin/metrics`, `/admin/sessions`, `/admin/request-search?`, `/admin/accounting?`, `/admin/members`, `/admin/key-requests`, `/admin/accounts?`, `/admin/operations`, `/admin/status`.
  - Asserts:
    - no horizontal overflow and body margin 0;
    - `.cu-topbar` bottom aligns with `.cu-sidebar` top above 760 px;
    - no clipped `.cu-chart svg text`;
    - **zero native `<select>` in `main`**, except `.workspace-pagination select`.
- **`browser-guide.js`** (admin guide)
  - Uses the nav link "Admin guide & MCP", heading "Admin guide & MCP", and `.cu-select-field` filtered by "Guide" plus `role=option` names "Administrator guide" / "MCP setup & tools".
  - Uses `navigation` "Guide sections" buttons (at least 15) and `article` named by the section title.
  - Asserts no overflow and zero native selects.
  - Uses searchbox "Search guide" with "CSRF", then the exact empty text "No sections match this search. Try fewer words or choose the other guide.", then the "Clear search" button.
  - Checks the deep link survives a reload ("Configure the MCP client").
  - Clicks "Download this guide" and expects filename `mcp-guide.md`.
- **`browser-gateway-keys.js`** (portal, mocked `/portal/api/**`, 390 px)
  - Uses the button "Access & keys", text "1 of 5 active" / "2 of 5 active", and button "Create key".
  - Uses `getByLabel('Label')` and `getByLabel('Preferred deployment')` with `.selectOption` (**requires a native select**).
  - Clicks buttons "Done", "Edit Work laptop", "Save changes", "Rotate Renamed laptop", "Rotate key", "Overview", "Revoke Renamed laptop", "Revoke key".
  - Expects rowheader "Renamed laptop · Revoked".
  - Expects the revealed secret text to detach after Done and after a tab switch. Asserts no overflow.
  - Asserts that the CSRF header is present on mutations.

**node:test unit tests** (`npm test` runs `tests/*.test.mjs`). These import source modules by **file path**, so moving or renaming these files breaks them:

- `admin.test.mjs`: `src/admin/resource.ts`, `src/admin/search.ts` (`emptyFilters`, `presetWindow`, `readFilters`, `searchWindow`, `searchParams`, `captureMessages`; the `rq_` URL params; `limit=25`; cursor), `src/admin/format.ts`, `src/shared/pageWindow.ts`.
- `guide.test.mjs`: `src/admin/guide.ts`, `docs/*-guide.md` (at least 15 unique sections; "quota"/"CSRF" searchable), `src/admin/quota.ts` (exact labels "Weekly — all models" and "Weekly — Fable"), `search.ts` (modelFamily).
- `api.test.mjs`: `src/shared/api.ts`, covering CSRF, refresh single-flight, the session-expired event and logout semantics.
- `stream-probe.test.mjs`: `src/admin/streamProbeProtocol.ts`.
- `connectors.test.mjs`: `src/shared/connectors.ts` plus `src/main/resources/connectors.json`, with exact command strings.
- `setup-command.test.mjs`: `src/shared/setup-command.ts`, with bash syntax checks and a PowerShell harness on Windows.
- `bundle.test.mjs`: build output `target/frontend-resources/static/index.html` and `admin/manage.html`.
  - Each needs `id="root"`, no `/src/` refs, at least 2 `/assets/react/` assets, and `static/manage.html` must not exist.
  - This is tied to the `vite.config.ts` inputs, `assetsDir`, and `scripts/package.mjs`.

**Docs that describe the UI** and would need updating: `docs/admin-guide.md` (especially "Dashboard navigation" and step-by-step references to button and page names throughout) and `docs/mcp-guide.md` ("Member setup for third-party connectors").
