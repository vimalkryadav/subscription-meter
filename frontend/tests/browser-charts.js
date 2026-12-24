// Run on the authenticated mock admin page in a Playwright context with hasTouch enabled.
async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL('/manage#/usage/sessions', page.url()).href);
  const chart = page.locator('.cu-chart').first();
  const grid = chart.locator('.recharts-cartesian-grid');
  await grid.scrollIntoViewIfNeeded();
  const box = await grid.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const tip = chart.locator('.chart-popup');
  await tip.waitFor();
  const series = chart.locator('.legend button');
  const names = await series.allTextContents();
  if (names.length < 2 || names.length > 6 || names.some((name) => !name))
    throw new Error('Unexpected mock series');
  const values = await tip.innerText();
  if (!names.every((name) => values.includes(name + ':'))) throw new Error('Incomplete tooltip');
  await series.first().tap();
  await tip.waitFor({ state: 'hidden' });
  if ((await series.first().getAttribute('aria-pressed')) !== 'false')
    throw new Error('Legend did not toggle');
  for (let i = 1; i < names.length; i++) await series.nth(i).tap();
  if ((await series.last().getAttribute('aria-pressed')) !== 'true') throw new Error('Last series hidden');
  await page.goto(new URL('/manage#/keys', page.url()).href);
  const flow = page.getByRole('region', { name: 'Subscription assignments', exact: true });
  const connection = flow.locator('.recharts-sankey-link').first();
  const popup = flow.locator('.chart-popup');
  const summary = page.locator('.chart').filter({ has: flow }).locator('summary');
  await summary.click();
  const row = page.locator('.chart-data tbody tr').filter({ hasText: 'Assigned' }).first();
  await row.waitFor();
  const [source, target, label] = await row.locator('td').allTextContents();
  await summary.click();
  const expected = `${source} → ${target} · ${label}`;
  async function checkConnection(width) {
    await page.setViewportSize({ width, height: 844 });
    await connection.scrollIntoViewIfNeeded();
    // The bounding-box center of a curved link can hit a different connection.
    const point = await connection.evaluate((path) => {
      for (const fraction of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const p = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(path.getScreenCTM());
        const x = Math.round(p.x), y = Math.round(p.y);
        if (document.elementFromPoint(x, y) === path) return { x, y };
      }
      throw new Error('No visible point on the first assignment');
    });
    if (width === 390) await page.touchscreen.tap(point.x, point.y);
    else await page.mouse.move(point.x, point.y);
    await popup.waitFor();
    if ((await popup.textContent()) !== expected) throw new Error(`${width}px: incorrect connection`);
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
      throw new Error(`${width}px: page overflow`);
    await page.mouse.move(0, 0);
    if (width === 390) {
      if ((await popup.textContent()) !== expected) throw new Error('Tap selection lost');
      await flow.press('Escape');
    }
    await popup.waitFor({ state: 'hidden' });
  }
  await checkConnection(1440);
  await flow.press('ArrowDown');
  if ((await popup.textContent()) !== expected) throw new Error('Keyboard inspection failed');
  await flow.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  await checkConnection(390);
};
