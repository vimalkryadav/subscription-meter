// Run with Playwright against the local portal. The test intercepts all portal API calls.
async (page, base = 'http://127.0.0.1:4178') => {
  const original = {
    id: 'original',
    label: 'Original',
    keyPrefix: 'test-old',
    profileName: 'Default',
    rpm: 120,
    concurrency: 10,
    active: true,
    legacy: true,
  };
  let laptop = {
    id: 'laptop',
    label: 'Work laptop',
    keyPrefix: 'test-new',
    profileName: 'Travel',
    rpm: null,
    concurrency: 3,
    active: true,
    legacy: false,
  };
  const extra = 'test-new-secret-fixture',
    replacement = 'test-rotated-secret-fixture';
  const csrf = 'fixture-csrf';
  let keys = [original];
  let pending;
  async function submitWithBack(name) {
    pending = Promise.withResolvers();
    const started = page.waitForRequest(r => r.method() === 'POST' && r.url().includes('/gateway-keys'));
    await page.getByRole('button', { name, exact: true }).click();
    await started;
    try {
      await page.evaluate(() => new Promise(resolve => {
        window.addEventListener('popstate', () => resolve(true), { once: true });
        history.back();
      }));
      if (!page.url().endsWith('#/keys')) throw new Error(name + ' lost its route on Back');
    } finally {
      pending.resolve();
    }
  }
  await page.route(`${base}/portal/api/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const respond = (json, status = 200) => route.fulfill({ json, status });
    if (method !== 'GET' && request.headers()['x-csrf-token'] !== csrf) throw new Error('Missing CSRF header');
    if (path.endsWith('/session'))
      return respond({
        user: { id: 'tester', username: 'tester', displayName: 'Test member', role: 'member' },
        csrfToken: csrf,
      });
    if (path.endsWith('/usage-overview'))
      return respond({
        own: [{ tier: 'codex', requests: 30, tokens: 310 }],
        leaderboard: [{ label: 'Tester', requests: 30, tokens: 310, you: true }],
      });
    if (path.endsWith('/connectors')) return respond([]);
    if (path.endsWith('/virtual-key-requests')) return respond({ state: 'none', request: null });
    if (path.endsWith('/access'))
      return respond({
        access: {
          state: 'active',
          token: 'test-original-fixture',
          member: { rpm: 60, concurrency: 4 },
          usage: [],
        },
      });
    if (path.endsWith('/gateway-keys') && method === 'GET') return respond({ keys, usage: [] });
    if (path.endsWith('/gateway-keys') && method === 'POST') {
      const { label, preferredDeployment } = request.postDataJSON();
      if (label !== laptop.label || preferredDeployment !== undefined)
        throw new Error('Unexpected create payload');
      await pending.promise;
      keys = [...keys, laptop];
      return respond({ gatewayKey: laptop, key: extra }, 201);
    }
    if (path.endsWith('/laptop') && method === 'PATCH') {
      const { label, preferredDeployment } = request.postDataJSON();
      if (label !== 'Renamed laptop' || preferredDeployment !== undefined)
        throw new Error('Unexpected update payload');
      laptop = { ...laptop, label };
      keys = [original, laptop];
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith('/laptop/rotate') && method === 'POST') {
      await pending.promise;
      laptop = { ...laptop, keyPrefix: 'test-rotated' };
      keys = [original, laptop];
      return respond({ gatewayKey: laptop, key: replacement });
    }
    if (path.endsWith('/laptop') && method === 'DELETE') {
      keys = [original, { ...laptop, active: false }];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });
  // A rejected lazy import must leave the member navigation usable.
  await page.route('**/UsageWorkspace-*.js', route => route.abort(), { times: 1 });
  await page.goto(base);
  await page.getByRole('heading', { name: 'This page could not load' }).waitFor();
  await page.getByRole('link', { name: 'Keys', exact: true }).click();
  await page.getByText('1 of 5 active', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.reload();
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await page.getByText('Codex subscription', { exact: true }).waitFor();
  const access = page.getByRole('link', { name: 'Keys', exact: true });
  await access.click();
  await page.getByText('1 of 5 active', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create key', exact: true }).click();
  await page.getByLabel('Label', { exact: true }).fill('Work laptop');
  if (await page.getByLabel('Preferred deployment').count()) throw new Error('Routing must be read-only');
  await submitWithBack('Create key');
  await page.getByText(extra, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByText(extra, { exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Edit Work laptop' }).click();
  await page.getByLabel('Label', { exact: true }).fill('Renamed laptop');
  await page.getByText('Travel', { exact: true }).waitFor();
  await page.getByText('No RPM limit · 3 concurrent', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('button', { name: 'Rotate Renamed laptop' }).click();
  await submitWithBack('Rotate key');
  await page.getByText(replacement, { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await access.click();
  await page.getByText('2 of 5 active', { exact: true }).waitFor();
  await page.getByText(replacement, { exact: true }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Revoke Renamed laptop' }).click();
  await page.getByRole('button', { name: 'Revoke key', exact: true }).click();
  await page.getByText('1 of 5 active', { exact: true }).waitFor();
  await page.getByRole('rowheader', { name: 'Renamed laptop · Revoked' }).waitFor();
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    await page.getByRole('rowheader', { name: 'Renamed laptop · Revoked' }).waitFor();
    if (!page.url().endsWith('#/keys')) throw new Error('Keys deep link lost');
    const check = async (tab) => {
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
        throw new Error(tab + ' overflow at ' + width);
    };
    await check('Keys');
    for (const [tab, ready] of [
      ['Overview', 'Codex subscription'],
      ['Setup', 'Connect Claude Code'],
      ['Connectors', 'No connectors are enabled.'],
      ['Leaderboard', 'Tester (You)'],
      ['Developer API', 'Request a virtual key'],
    ]) {
      await page.getByRole('link', { name: tab, exact: true }).click();
      await page.getByText(ready, { exact: true }).waitFor();
      await check(tab);
    }
    await access.click();
    await page.getByText('1 of 5 active', { exact: true }).waitFor();
  }
};
