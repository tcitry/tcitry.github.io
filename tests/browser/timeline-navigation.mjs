import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';

const base = process.env.BLOG_TEST_URL ?? 'http://127.0.0.1:4321';
const content = JSON.parse(await readFile('.generated/content.json', 'utf8'));
const years = content.pages
  .filter((page) => page.kind === 'page' && page.type === 'timeline' && /^timeline\//.test(page.source) && page.date >= '2000')
  .sort((a, b) => b.date.localeCompare(a.date));
assert.ok(years.length > 0, 'The content fixture must contain a published timeline year');

const pagesByYear = new Map(years.map((page) => [Number(page.date.slice(0, 4)), page]));
const currentYear = Number(new Intl.DateTimeFormat('en', {timeZone: 'Asia/Shanghai', year: 'numeric'}).format(new Date()));
const currentYearPage = pagesByYear.get(currentYear);
assert.ok(currentYearPage, `A Timeline page exists for Shanghai year ${currentYear}`);
const olderYearPage = years.find((page) => Number(page.date.slice(0, 4)) < currentYear);
assert.ok(olderYearPage, 'A historical Timeline year is required to test Today navigation');

const currentResponse = await fetch(new URL(currentYearPage.url, base));
assert.ok(currentResponse.ok, `Unable to load ${currentYearPage.url} (${currentResponse.status})`);
const currentHtml = await currentResponse.text();
const focusDate = /data-agenda-date="(\d{4}-\d{2}-\d{2})"/.exec(currentHtml)?.[1];
assert.ok(focusDate, 'The current-year route exposes its initial Agenda date');
const focusMonth = Number(focusDate.slice(5, 7));
const shanghaiMonth = focusMonth === 1 ? 2 : 1;
const shanghaiDate = `${currentYear}-${String(shanghaiMonth).padStart(2, '0')}-01`;
const frozenTime = new Date(`${shanghaiDate}T00:30:00.000Z`);
assert.notEqual(shanghaiMonth, focusMonth, 'The frozen Shanghai month differs from the year focus month');

const browser = await chromium.launch({headless: true});
try {
  const context = await browser.newContext({
    timezoneId: 'America/Los_Angeles',
    viewport: {width: 1440, height: 1000},
    reducedMotion: 'reduce',
  });
  await context.route(/https:\/\/(?:giscus\.app|www\.googletagmanager\.com|pagead\.googlesyndication\.com)\//, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.clock.install({time: frozenTime});

  const browserDate = await page.evaluate(() => {
    const now = new Date();
    return {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      date: [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-'),
    };
  });
  assert.equal(browserDate.timezone, 'America/Los_Angeles');
  assert.notEqual(browserDate.date, shanghaiDate, 'The browser local date differs from the frozen Shanghai date');

  const waitForAgendaDate = (date) => page.waitForFunction((expected) => document.querySelector('[data-timeline-agenda]')?.getAttribute('data-agenda-date') === expected, date);
  const waitForCleanUrl = () => page.waitForFunction(() => !new URL(location.href).searchParams.has('timelineDate'));
  const openAgendaAtDate = async (yearPage, date) => {
    const url = new URL(yearPage.url, base);
    url.searchParams.set('timelineDate', date);
    await page.goto(url.href);
    await waitForAgendaDate(date);
    await waitForCleanUrl();
  };

  await page.goto(new URL('/timeline/', base).href);
  const labels = page.locator('[data-timeline-agenda] [data-date] .timeline-agenda__event-label');
  await labels.first().waitFor();
  const visibleDays = await labels.evaluateAll((nodes) => nodes.map((node) => ({
    date: node.closest('[data-date]').dataset.date,
    title: node.textContent.trim(),
  })));
  assert.ok(visibleDays.length > 0);
  for (const {date, title} of visibleDays) {
    const topic = page.locator(`.book-toc [data-timeline-toc] a[href="#${date}"] span`);
    assert.equal(title, await topic.textContent(), `Calendar matches the TOC on ${date}`);
  }
  await page.setViewportSize({width: 320, height: 900});
  const clipped = await labels.evaluateAll((nodes) => nodes.filter((node) => {
    const box = node.getBoundingClientRect();
    const cell = node.closest('[data-date]').getBoundingClientRect();
    return node.scrollWidth > node.clientWidth + 1 || box.bottom > cell.bottom + 1;
  }).map((node) => node.textContent));
  assert.deepEqual(clipped, [], 'Short topics fit within narrow calendar cells');
  await page.setViewportSize({width: 1440, height: 1000});
  await labels.first().click();
  await page.waitForURL((url) => url.hash === `#${visibleDays[0].date}`);

  await page.goto(new URL(olderYearPage.url, base).href);
  await page.getByRole('button', {name: '今天', exact: true}).click();
  await waitForAgendaDate(shanghaiDate);
  await waitForCleanUrl();
  assert.equal(new URL(page.url()).pathname, new URL(currentYearPage.url, base).pathname);
  assert.equal(await page.locator('[data-timeline-year-select]').inputValue(), currentYearPage.url);
  assert.equal(await page.locator('[data-slot="agenda-heading"]').textContent(), `${currentYear}年${shanghaiMonth}月`);
  assert.ok(await page.locator('[data-content-collection="timeline"] .timeline__item').count() > 0, 'Today destination keeps the Timeline record list populated');

  await page.locator('[data-timeline-year-select]').selectOption(olderYearPage.url);
  await page.waitForURL(new URL(olderYearPage.url, base).href);
  assert.equal(await page.locator('[data-timeline-year-select]').inputValue(), olderYearPage.url, 'The year selector navigates to its selected year');

  await page.goto(new URL(currentYearPage.url, base).href);
  await page.getByRole('button', {name: '今天', exact: true}).click();
  await waitForAgendaDate(shanghaiDate);
  assert.equal(new URL(page.url()).pathname, new URL(currentYearPage.url, base).pathname);

  const invalidDateUrl = new URL(currentYearPage.url, base);
  invalidDateUrl.searchParams.set('timelineDate', `${currentYear}-02-30`);
  await page.goto(invalidDateUrl.href);
  await waitForCleanUrl();
  assert.equal(await page.locator('[data-timeline-agenda]').getAttribute('data-agenda-date'), focusDate, 'Invalid dates are rejected instead of clamped');

  const yearNumbers = [...pagesByYear.keys()].sort((a, b) => a - b);
  const adjacentYear = yearNumbers.find((year) => pagesByYear.has(year + 1));
  assert.ok(adjacentYear, 'Timeline content includes adjacent years');
  await openAgendaAtDate(pagesByYear.get(adjacentYear), `${adjacentYear}-12-15`);
  await page.locator('[data-slot="agenda-navigation"] button').nth(2).click();
  await waitForAgendaDate(`${adjacentYear + 1}-01-15`);
  await waitForCleanUrl();
  assert.equal(new URL(page.url()).pathname, new URL(pagesByYear.get(adjacentYear + 1).url, base).pathname);

  await openAgendaAtDate(pagesByYear.get(adjacentYear + 1), `${adjacentYear + 1}-01-15`);
  await page.locator('[data-slot="agenda-navigation"] button').nth(0).click();
  await waitForAgendaDate(`${adjacentYear}-12-15`);
  await waitForCleanUrl();
  assert.equal(new URL(page.url()).pathname, new URL(pagesByYear.get(adjacentYear).url, base).pathname);

  const earliestYear = yearNumbers[0];
  const earliestDate = `${earliestYear}-01-15`;
  await openAgendaAtDate(pagesByYear.get(earliestYear), earliestDate);
  const earliestPath = new URL(page.url()).pathname;
  await page.locator('[data-slot="agenda-navigation"] button').nth(0).click();
  assert.equal(new URL(page.url()).pathname, earliestPath);
  assert.equal(await page.locator('[data-timeline-agenda]').getAttribute('data-agenda-date'), earliestDate);

  const latestYear = yearNumbers.at(-1);
  const latestDate = `${latestYear}-12-15`;
  await openAgendaAtDate(pagesByYear.get(latestYear), latestDate);
  const latestPath = new URL(page.url()).pathname;
  await page.locator('[data-slot="agenda-navigation"] button').nth(2).click();
  assert.equal(new URL(page.url()).pathname, latestPath);
  assert.equal(await page.locator('[data-timeline-agenda]').getAttribute('data-agenda-date'), latestDate);

  assert.deepEqual(errors, [], 'Timeline navigation produced no browser errors');
  console.log(`Timeline navigation passed: frozen Shanghai ${shanghaiDate} differs from focus ${focusDate}; browser timezone ${browserDate.timezone}; Today, adjacent months, strict dates, and year boundaries.`);
  await context.close();
} finally {
  await browser.close();
}
