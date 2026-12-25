# vimal-code admin MCP

See the [setup and complete tool reference](../docs/mcp-guide.md) and
[administrator guide](../docs/admin-guide.md). Both guides are also available in the dashboard.

```sh
npm ci --prefix mcp --ignore-scripts
npm run build --prefix mcp
python3 mcp/login.py https://YOUR_CURRENT_PLATFORM_HOST
```

Adapt [client-config.example.json](client-config.example.json) to your trusted client's stdio
configuration. Use absolute paths. The private session file is an expiring administrator
credential bound to one HTTPS origin; never paste its contents into configuration or chat.

The default process exposes 31 read/documentation tools. `CONTROL_USAGE_MCP_WRITES=true`
adds six named administrative actions. `CONTROL_USAGE_MCP_CONTENT=true` separately adds
two sensitive capture tools and enables summary text in `list_sessions` (39 tools with both switches). No provider inference, key issuance or generic command tool is exposed.

Run `npm test --prefix mcp` for isolated protocol, schema and transport tests. The bridge is
local to the client and is updated separately from the website. There is no public `/mcp` URL.


Reports cover profiles and keys, routing health, request activity, the leaderboard,
sessions, broker spend, backups, recovery and connectors. Times are UTC instants.
The console shows IST. Change admission limits through profiles in Settings.
The legacy member limits do not control admissions. Key reveal, issue and rotation
routes are excluded. See the guide for the exact exclusions and tool inputs.
