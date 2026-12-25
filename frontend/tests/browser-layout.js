// Run with an authenticated admin page. Only read reporting and configuration data.
async (page) => {
  const nav = page.getByRole('navigation', { name: 'Admin navigation' });
  const link = (root, name) => root.getByRole('link', { name, exact: true });
  await link(nav, 'Settings').waitFor();
  await page.evaluate(() => {
    location.hash = '#view/connection';
  });
  await page.getByRole('heading', { name: 'Claude Code setup', exact: true }).waitFor();
  if (!page.url().endsWith('#/settings/claude-code')) throw new Error('Legacy redirect failed');
  const views = [
    ['Overview', '/admin/usage-overview'],
    ['Requests', '/admin/request-search?'],
    ['Usage', '/admin/usage-overview'],
    ['Usage', '/admin/usage-overview', 'Leaderboard'],
    ['Usage', '/admin/quota-usage?', 'Plan allowance'],
    ['Usage', '/admin/accounting?', 'Value & categories'],
    ['Usage', '/admin/sessions?', 'Sessions'],
    ['Usage', '/admin/metrics?', 'Metrics'],
    ['Members', '/admin/members'],
    ['Profiles', '/admin/api/profiles'],
    ['Settings', '/admin/key-requests'],
    ['Settings', '/admin/accounts?', 'Portal accounts & sessions'],
    ['Settings', '/admin/action-log?', 'Audit log'],
    ['Settings', '/admin/api/profiles', 'Profiles'],
    ['Settings', '/admin/members', 'Members & keys'],
    ['Settings', '/admin/api/managed-keys', 'Managed keys'],
    ['Settings', '/admin/virtual-key-requests?', 'Virtual keys'],
    ['Settings', '/admin/routing', 'Subscription accounts'],
    ['Settings', '/admin/routing', 'Routing rules'],
    ['Settings', '/admin/routing', 'Model mapping'],
    ['Settings', '/admin/broker/state', 'Budget & spend'],
    ['Settings', '/admin/broker/state', 'Model prices'],
    ['Settings', '/admin/openai-api', 'Session summaries'],
    ['Settings', '/admin/api/connectors', 'Connectors'],
    ['Settings', '/admin/status', 'Claude Code setup'],
    ['Settings', '/admin/operations', 'Health'],
    ['Settings', '/admin/backup-capacity', 'Backups & recovery'],
    ['Settings', null, 'Diagnostics'],
    ['Settings', '/admin/status', 'Gateway status'],
    ['Settings', null, 'Admin guide & MCP'],
  ];
  const titles = {
    Overview: 'Team usage by route',
    Requests: 'Request explorer',
    Usage: 'Usage leaderboard',
    Leaderboard: 'Usage leaderboard',
    Settings: 'Access requests',
  };
  const results = [];
  // Shared views can reuse a loaded resource. Check actual GETs once per width,
  // and wait for the destination's own content on every navigation.
  const responses = new Map();
  function record(response) {
    const url = new URL(response.url());
    if (response.request().method() !== 'GET') return;
    for (const [, path] of views) {
      if (!path || !(url.pathname + url.search).startsWith(path)) continue;
      if (!responses.has(path) || response.status() !== 200) responses.set(path, response.status());
    }
  }
  page.on('response', record);
  try {
    for (const width of [1440, 768, 390]) {
      responses.clear();
      await page.setViewportSize({ width, height: 900 });
      for (const [tab, path, section] of views) {
        const settings = tab === 'Settings';
        const root = !section
          ? nav
          : page.getByRole('navigation', { name: settings ? 'Settings sections' : 'Usage views' });
        const toggle = page.getByRole('button', { name: /^Settings section/ });
        if (section && settings && (await toggle.isVisible())) await toggle.click();
        const view = section || tab;
        const destination = link(root, view);
        const hash = !section && settings ? '#/settings/access-requests'
          : view === 'Usage' ? '#/usage/leaderboard' : await destination.getAttribute('href');
        await destination.click();
        await page.waitForURL((url) => url.hash === hash);
        await page.locator('main').getByRole('heading', {
          name: titles[view] ?? view,
          level: tab === 'Overview' || (tab === 'Usage' && (!section || section === 'Leaderboard')) ? 2 : 1,
          exact: true,
        }).waitFor();
        await page.locator('main .cu-loading, main [aria-busy="true"], main .ux-state[role="status"], main .cu-heading button:disabled:text-matches("^Refresh")')
          .first().waitFor({ state: 'detached' });
        await page.getByText('Loading trend…', { exact: true }).waitFor({ state: 'detached' });
        if (tab === 'Profiles' && !section) await page.locator('.flow-scroll .recharts-sankey-link').first().waitFor({ state: 'attached' });
        if (path && responses.get(path) !== 200)
          throw new Error(`${width}px ${view}: ${path} returned ${responses.get(path) ?? 'no response'}`);
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        const result = await page.evaluate(
          ({ width, view }) => ({
            width,
            view,
            overflow: document.documentElement.scrollWidth > innerWidth,
            bodyMargin: getComputedStyle(document.body).margin,
            routeFailed: !!document.querySelector('#route-error-heading, main .cu-error, main .ux-state[role="alert"]'),
            clippedLabels: [...document.querySelectorAll('.chart svg text')].filter((text) => {
              const box = text.getBBox(),
                svg = text.ownerSVGElement.viewBox.baseVal;
              return box.x < -1 || box.x + box.width > svg.width + 1;
            }).length,
            nativeSelects: document.querySelectorAll('main select:not(.workspace-pagination select)').length,
            unstacked:
              width <= 760 &&
              [...document.querySelectorAll('main tbody tr')].some(
                (row) => getComputedStyle(row).display === 'table-row',
              ),
          }),
          { width, view: section || tab },
        );
        if (
          result.overflow ||
          result.bodyMargin !== '0px' ||
          result.routeFailed ||
          result.clippedLabels ||
          result.nativeSelects ||
          result.unstacked
        )
          throw new Error('Layout regression: ' + JSON.stringify(result));
        results.push(result);
      }
    }
  } finally {
    page.off('response', record);
  }
  return { checked: results.length, results };
};
