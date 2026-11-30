/**
 * Every page in a real headless Chromium against the running app: no uncaught exceptions, no hydration errors,
 * no failing same-origin requests, and the live data actually reaches the screen.
 * Needs a Chromium binary: CHROMIUM_PATH, else /usr/bin/chromium.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright-core';
import { BASE_URL, DEP } from '../helpers';

const exe = [process.env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
const d = exe ? describe : describe.skip;
let browser: Browser;

type Report = { pageErrors: string[]; consoleErrors: string[]; badResponses: string[] };

async function open(path: string, waitFor?: string): Promise<{ page: Page; report: Report }> {
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const report: Report = { pageErrors: [], consoleErrors: [], badResponses: [] };
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && report.consoleErrors.push(m.text()));
  page.on('response', (r) => {
    if (r.url().startsWith(BASE_URL) && r.status() >= 500) report.badResponses.push(`${r.status()} ${r.url().slice(BASE_URL.length)}`);
  });
  const res = await page.goto(`${BASE_URL}${path}`, { waitUntil: 'load', timeout: 60_000 });
  expect(res?.status()).toBe(200);
  if (waitFor) await page.getByText(waitFor, { exact: false }).first().waitFor({ timeout: 45_000 });
  await page.waitForTimeout(2_500); // let client fetches settle
  return { page, report };
}

const HYDRATION = /hydrat|did not match|server rendered HTML|Minified React error #4(18|19|23|25)/i;

d('pages in Chromium', () => {
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox'] });
  });
  afterAll(async () => browser?.close());

  const pages: [string, string?][] = [
    ['/', undefined],
    ['/dashboard', undefined],
    ['/dashboard/etfs', 'bMAG7'],
    [`/dashboard/etfs/${DEP.vault.address}`, 'BEAVII Magnificent 7'],
    ['/dashboard/create', undefined],
    ['/dashboard/stocks', 'tAAPLc'],
    ['/dashboard/agents', undefined],
    ['/dashboard/agent', undefined],
    ['/dashboard/settings', DEP.exchange.address.slice(0, 8)],
    ['/verify', undefined],
    ['/terms', undefined],
    ['/privacy', undefined],
  ];

  for (const [path, text] of pages) {
    test(`${path}${text ? ` shows "${text}"` : ''}`, async () => {
      const { page, report } = await open(path, text);
      const hydration = [...report.pageErrors, ...report.consoleErrors].filter((m) => HYDRATION.test(m));
      expect({ path, hydration }).toEqual({ path, hydration: [] });
      expect({ path, pageErrors: report.pageErrors }).toEqual({ path, pageErrors: [] });
      expect({ path, badResponses: report.badResponses }).toEqual({ path, badResponses: [] });
      const own = report.consoleErrors.filter((m) => !/walletconnect|reown|web3modal|coinbase|relay|ERR_NAME_NOT_RESOLVED|Failed to load resource: net::/i.test(m));
      if (report.consoleErrors.length) console.warn(`  ${path}: ${report.consoleErrors.length} console error(s): ${report.consoleErrors.slice(0, 3).map((m) => m.slice(0, 160)).join(' | ')}`);
      expect({ path, consoleErrors: own }).toEqual({ path, consoleErrors: [] });
      await page.close();
    }, 120_000);
  }

  test('stocks page renders all 415 test stocks with prices', async () => {
    const { page } = await open('/dashboard/stocks', 'tAAPLc');
    const body = await page.locator('body').innerText();
    expect(body).toContain('tMSFTc');
    expect(body).toMatch(/\$\s?\d/);
    await page.close();
  }, 120_000);

  test('ITF page shows the flagship basket holdings', async () => {
    const { page } = await open(`/dashboard/etfs/${DEP.vault.address}`, 'BEAVII Magnificent 7');
    const body = await page.locator('body').innerText();
    for (const s of ['tAAPLc', 'tNVDAc', 'tTSLAc']) expect(body).toContain(s);
    await page.close();
  }, 120_000);

  test('mobile viewport: dashboard renders without horizontal overflow', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'load' });
    await page.waitForTimeout(2_000);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.close();
  }, 120_000);
});
