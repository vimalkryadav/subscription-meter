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
  await page.locator('.flow-scroll .recharts-sankey-link').first().hover();
  await page.locator('.flow-scroll .chart-popup').waitFor();
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
    throw new Error('Page overflow');
};
