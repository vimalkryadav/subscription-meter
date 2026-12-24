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
    ['Keys', '/admin/api/managed-keys'],
    ['Settings', '/admin/key-requests'],
    ['Settings', '/admin/accounts?', 'Portal accounts & sessions'],
    ['Settings', '/admin/action-log?', 'Audit log'],
    ['Settings', '/admin/api/profiles', 'Profiles'],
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
  ];
  const results = [];
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [tab, path, section] of views) {
      const settings = tab === 'Settings';
      const root = !section
        ? nav
        : page.getByRole('navigation', { name: settings ? 'Settings sections' : 'Usage views' });
      if (section && settings && width <= 900)
        await page.getByRole('button', { name: /^Settings section/ }).click();
      const response =
        path &&
        page.waitForResponse((r) => {
          const url = new URL(r.url());
          return (url.pathname + url.search).startsWith(path) && r.request().method() === 'GET';
        });
      await link(root, section || tab).click();
      if (response) {
        const result = await response;
        if (result.status() !== 200) throw new Error((section || tab) + ' reporting API failed');
        await result.finished();
      } else await page.getByRole('heading', { name: 'Diagnostics', exact: true }).waitFor();
      await page.locator('main .cu-loading').first().waitFor({ state: 'hidden' });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const result = await page.evaluate(
        ({ width, view }) => ({
          width,
          view,
          overflow: document.documentElement.scrollWidth > innerWidth,
          bodyMargin: getComputedStyle(document.body).margin,
          routeFailed: !!document.querySelector('#route-error-heading'),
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
  return { checked: results.length, results };
};
