export const usage = [
  ['usage/by-route', 'By route'],
  ['usage/leaderboard', 'Leaderboard'],
  ['usage/plan-allowance', 'Plan allowance'],
  ['usage/value', 'Value & categories'],
  ['usage/sessions', 'Sessions'],
  ['usage/metrics', 'Metrics'],
] as const;
export const groups = [
  [
    'Access',
    [
      ['settings/access-requests', 'Access requests'],
      ['settings/accounts', 'Portal accounts & sessions'],
      ['settings/audit-log', 'Audit log'],
    ],
  ],
  [
    'Keys & policy',
    [
      ['settings/profiles', 'Profiles'],
      ['settings/virtual-keys', 'Virtual keys'],
    ],
  ],
  [
    'Routing',
    [
      ['settings/subscription-accounts', 'Subscription accounts'],
      ['settings/routing-rules', 'Routing rules'],
      ['settings/model-mapping', 'Model mapping'],
    ],
  ],
  [
    'Paid API',
    [
      ['settings/budget', 'Budget & spend'],
      ['settings/model-prices', 'Model prices'],
      ['settings/session-summaries', 'Session summaries'],
    ],
  ],
  [
    'Integrations',
    [
      ['settings/connectors', 'Connectors'],
      ['settings/claude-code', 'Claude Code setup'],
    ],
  ],
  [
    'System',
    [
      ['settings/health', 'Health'],
      ['settings/backups', 'Backups & recovery'],
      ['settings/diagnostics', 'Diagnostics'],
      ['settings/gateway-status', 'Gateway status'],
    ],
  ],
  ['Help', [['settings/guide', 'Admin guide & MCP']]],
] as const;
export const tabs = [
  ['overview', 'Overview'],
  ['requests', 'Requests'],
  ['usage', 'Usage'],
  ['members', 'Members'],
  ['keys', 'Profiles'],
  ['settings', 'Settings'],
] as const;
export const destinations = [...tabs, ...usage, ...groups.flatMap(([, links]) => [...links])];
export type Page = (typeof destinations)[number][0];
const aliases = new Map<string, Page>(
  Object.entries({
    usage: 'usage/by-route',
    settings: 'settings/access-requests',
    activity: 'requests',
    accounting: 'usage/value',
    leaderboard: 'usage/leaderboard',
    metrics: 'usage/metrics',
    sessions: 'usage/sessions',
    'my-keys': 'keys',
    approvals: 'settings/access-requests',
    accounts: 'settings/accounts',
    profiles: 'settings/profiles',
    'virtual-keys': 'settings/virtual-keys',
    routing: 'settings/subscription-accounts',
    openai: 'settings/budget',
    connectors: 'settings/connectors',
    operations: 'settings/health',
    connection: 'settings/claude-code',
    guide: 'settings/guide',
  } as const),
);
export function resolvePage(hash: string): Page {
  const id = hash.replace(/^#(?:view\/|\/)?/, '');
  return aliases.get(id) ?? destinations.find(([path]) => path === id)?.[0] ?? 'overview';
}
