import * as z from 'zod/v4';

// Project at every level. A future object in a scalar field must never pass through.
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]).optional();
function fields(names: string) {
  return Object.fromEntries(names.split(/\s+/).map(name => [name, scalar]));
}
const key = fields('id label keyPrefix active legacy rpm concurrency profileId profileName');
const usage = fields('createdAt lastUsedAt requests inputTokens outputTokens');
export const profile = z.object({
  ...fields('id name description rpm concurrency accountMode paidFallbackEnabled paidWeeklyBudgetUsd scriptDeployment archivedAt createdBy createdAt updatedBy updatedAt spentUsd'),
  allowedDeployments: z.array(z.string()),
  keys: z.array(z.object(fields('memberId keyId'))),
});
export const profileKeys = z.array(z.object({...key, ...usage, ...fields('memberId memberName')}));
export const memberKeys = z.array(z.object(key));
export const keyActivity = z.record(z.string(), z.array(z.object({...key, ...fields('lastUsedAt requests tokens')})));
export const managedKeys = z.array(z.object({
  ...fields('id name active'),
  accounts: z.array(z.object(fields('id username disabled admin'))),
  keys: z.array(z.object({...key, ...usage})),
}));
export const routing = z.object({
  ...fields('gptModelsEnabled fallbackEnabled strategy mapOpus mapSonnet mapHaiku memberWeeklyBudgetUsd allowedFails cooldownSeconds transientRetries firstByteTimeoutSeconds updatedAt updatedBy memberKeys'),
  deployments: z.array(z.object(fields('id name kind account priority weight enabled maxConcurrency contextWindowTokens seeded reservedFor reservedExclusive spareBelowPercent connected usedPercent inFlight firstByteMs errorRate cooldownUntil quotaBlockedUntil sessions'))),
  state: z.object(fields('sessionsOnClaude sessionsOnCodex sessionsOnBroker')),
  servedLast24h: z.array(z.object(fields('provider account requests'))),
});
const budget = fields('weeklyCapUsd weekStart weekEnd spentUsd remainingUsd');
export const broker = z.object({
  ...budget, ...fields('realKeyConfigured'),
  keys: z.array(z.object(fields('id name purpose memberId active weeklyBudgetUsd profileManaged rpm maxOutputTokens expiresAt spentUsd callsThisWeek'))),
});
export const calls = z.array(z.object(fields('id createdAt keyId keyName purpose memberId model streaming state statusCode reservedUsd costUsd inputTokens cachedInputTokens outputTokens durationMs errorType')));
export const summaryBudget = z.object({...budget, ...fields('keyConfigured summariesEnabled summaryModel inputUsdPerMTok cachedInputUsdPerMTok outputUsdPerMTok updatedAt')});
export const sessions = (content: boolean) => z.array(z.object(fields(
  'memberId memberName sessionId firstRequestAt lastRequestAt requestCount status category model costUsd summarizedThrough updatedAt' + (content ? ' summary' : '')
)));
export const connectors = z.array(z.object(fields('id name category description auth status enabled')));
const facets = z.array(z.object(fields('value requests')));
export const activity = z.object({
  ...fields('from to stepSeconds requests failed pending tokens averageDurationMs'),
  points: z.array(z.object(fields('time completed failed pending'))),
  states: facets, models: facets,
});
export const overview = z.object({
  own: z.array(z.object(fields('tier requests tokens'))),
  leaderboard: z.array(z.object({
    ...fields('label requests tokens you'),
    daily: z.array(z.object(fields('day requests tokens'))),
  })),
});
export const capacity = z.object({
  ...fields('generatedAt archiveObservedAt status stale'),
  rows: z.array(z.object(fields('id usedBytes limitBytes reserveBytes remainingBytes state'))),
});
export const recovery = z.object({
  ...fields('generatedAt status action stale'), failedChecks: z.array(z.string()),
});
