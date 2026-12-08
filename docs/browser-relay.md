# Browser relay: your agents in your own Chrome

The browser relay lets your own agents (Claude Code, Codex, or any MCP client) use tabs you share in
your Chrome, on any of your laptops. It works with whichever model your session runs on, because the
browser tools are ordinary MCP tools served by the platform.

```
Laptop A Chrome ─┐  extension, outbound WebSocket, your member key
Laptop B Chrome ─┼──► relay (/browser on the platform) ◄── MCP over HTTP ── Claude Code / Codex / any client
                 ┘    browser_list · browser_select · Playwright browser tools
```

## What agents can and cannot reach

- **Only the green “Agent” tab group.** The extension refuses every command for any other tab, even
  if the relay asked. Put a tab in the group to share it (popup: **Share this tab**); drag it out to
  take it back. Tabs an agent opens, and pop-ups a shared page opens itself, join the group.
- **Only your own browsers.** Browsers and agent sessions are tied to the member key; another member
  never sees yours.
- **Nothing on the server.** Tools that would run code or read files on the relay
  (`browser_run_code_unsafe`, `browser_file_upload`) and `browser_close` are not offered.
- Chrome shows its “is debugging this browser” bar while an agent is attached. That is expected.

## Install the extension (each laptop)

1. Download `https://YOUR_PLATFORM_HOST/browser/extension.zip` and unzip it. The download already
   names your relay.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the
   unzipped `control-usage-browser` folder.
3. Open the extension’s **Settings**, paste your member key (the key Claude Code uses with the gateway),
   name this browser (for example “Work laptop”), and save. The popup shows **Connected**.

Repeat on the other laptop with a different name.

## Connect your agent

The MCP endpoint is `https://YOUR_PLATFORM_HOST/browser/mcp`, with your member key as a bearer token.

**Claude Code**

```sh
claude mcp add --transport http browser https://YOUR_PLATFORM_HOST/browser/mcp \
  --header "Authorization: Bearer $CONTROL_USAGE_KEY"
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.browser]
url = "https://YOUR_PLATFORM_HOST/browser/mcp"
bearer_token_env_var = "CONTROL_USAGE_KEY"
```

## Choosing a laptop

With one browser connected, tools use it. With several, the agent lists them (`browser_list`), asks
you which one, and selects it (`browser_select`) for the rest of the session. Saying “use the work
laptop” works too. If the selected browser disconnects, the agent says so instead of switching.

## Tools

`browser_list`, `browser_select`, and the Playwright MCP browser tools: navigate and go back,
snapshot (an accessibility tree with element references, returned in the reply), click, type, fill
forms, select options, hover, drag, press keys, wait, tabs, screenshots, console messages, network
requests, dialogs, evaluate JavaScript in the page, resize and media emulation.

## Audit

Every connection, disconnection and agent action is recorded in `browser_events` (member, browser,
tool, target, outcome, duration). Typed text, form values and page content are never stored. Like
the rest of the audit trail, these records are kept.

## Operations

The relay runs as the `browser-relay` service from the release image. After each release,
`scripts/deploy_browser_relay.py` restarts it only if `browser-relay/`, `browser-extension/` or the
Dockerfile changed, so ordinary releases do not disconnect browsers. Extensions reconnect on their
own (1 s backoff, up to 30 s). Agent sessions live in memory; after a relay restart, clients start a
new session. Health: `GET /browser/healthz`.

The quick tunnel hostname changes when the tunnel restarts; update the relay address in each
extension’s Settings and in your MCP client configuration when it does.

Tests: `npm test --prefix browser-relay` (after `npx playwright install chromium` there) runs unit
tests and end-to-end tests that load the real extension into Chromium.
