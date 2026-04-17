// Drive Chrome via puppeteer-core with the extension loaded from dist/,
// navigate to a real Bilibili video page, wait for the content scripts to
// inject the SideMenu, and capture a few screenshots for the README.
//
// Why puppeteer-core + system Chrome (not playwright/full puppeteer)?
// The extension needs MV3 behavior (offscreen documents, service worker),
// and the bundled Chromium Playwright/Puppeteer ship is fine for that,
// but the system Chrome is already present on this box and doesn't need
// a 300 MB download.

import puppeteer from 'puppeteer';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const distDir = resolve(repoRoot, 'dist');
const outDir = resolve(repoRoot, 'docs', 'screenshots');

mkdirSync(outDir, { recursive: true });

if (!existsSync(distDir)) throw new Error(`dist/ missing — run pnpm build first`);

// A short, popular Bilibili video — adjust if it goes offline.
const BILI_URL = process.env.BILI_URL || 'https://www.bilibili.com/video/BV1GJ411x7h7/';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await puppeteer.launch({
  // Use the Chrome for Testing that puppeteer downloads — more permissive
  // with --load-extension than the stable Google Chrome on this machine.
  headless: false, // MV3 extensions don't load well in headless
  defaultViewport: { width: 1440, height: 900 },
  // Puppeteer by default passes `--disable-extensions`, which silently
  // drops --load-extension. Also its `--enable-automation` surfaces
  // the "Chrome is being controlled…" infobar; harmless but ugly.
  ignoreDefaultArgs: ['--disable-extensions', '--enable-automation'],
  args: [
    `--disable-extensions-except=${distDir}`,
    `--load-extension=${distDir}`,
    `--user-data-dir=${resolve(repoRoot, '.keys', 'chrome-profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--lang=zh-CN',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
  ],
});

try {
  const page = (await browser.pages())[0] || (await browser.newPage());
  await page.setViewport({ width: 1440, height: 900 });

  // Quick check at chrome://extensions to confirm the extension is installed.
  const extPage = await browser.newPage();
  await extPage.goto('chrome://extensions/');
  await sleep(1500);
  const extInfo = await extPage.evaluate(() => {
    const mgr = document.querySelector('extensions-manager');
    if (!mgr || !mgr.shadowRoot) return 'no extensions-manager';
    const items = mgr.shadowRoot.querySelectorAll('extensions-item');
    return Array.from(items).map(it => {
      const name = it.shadowRoot?.querySelector('#name')?.textContent?.trim();
      const id = it.getAttribute('id');
      return { name, id };
    });
  }).catch(e => 'eval error: ' + e.message);
  console.log('  chrome://extensions ->', JSON.stringify(extInfo));
  await extPage.close();

  // Forward extension logs for debugging.
  page.on('console', m => {
    const text = m.text();
    if (text.includes('[下载助手]') || text.includes('SideMenu') || text.includes('Bilibili')) {
      console.log('  [page]', text);
    }
  });

  console.log('→ visiting', BILI_URL);
  await page.goto(BILI_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });

  // Give Bilibili time to hydrate + the content script time to mount the
  // shadow-DOM SideMenu (the interval check fires every ~3s).
  console.log('  waiting 20s for hydration + SideMenu mount …');
  await sleep(20_000);

  // Verify the host element is present — if not, the content script didn't run.
  const hostInfo = await page.evaluate(() => {
    const hosts = Array.from(document.querySelectorAll('div[data-ext="1"]'));
    return hosts.map(h => {
      const r = h.getBoundingClientRect();
      return { connected: h.isConnected, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, childCount: h.children.length };
    });
  });
  console.log('  host[data-ext="1"] info:', JSON.stringify(hostInfo));

  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(500);

  // The SideMenu host is a closed-shadow phantom at right:16/bottom:80
  // on top of Bilibili's recommendation sidebar. Move it above the video
  // so the screenshot is unobstructed. We use the drag-handle's pointer
  // events programmatically from page context, which the SideMenu's own
  // Pointer Capture listeners pick up like a real user drag.
  const vp = page.viewport();
  const targetRight = 420; // stays over the video area, not the right column
  const targetBottom = 320;
  await page.mouse.move(vp.width - 38, vp.height - 190); // over drag handle
  await page.mouse.down();
  await sleep(80);
  await page.mouse.move(vp.width - targetRight, vp.height - targetBottom, { steps: 12 });
  await sleep(80);
  await page.mouse.up();
  await sleep(400);

  const shot1 = resolve(outDir, '01-bilibili-full.png');
  await page.screenshot({ path: shot1, fullPage: false });
  console.log('✓', shot1);

  // Tight closeup of the menu after the drag.
  const shot1b = resolve(outDir, '02-sidebar-closeup.png');
  await page.screenshot({
    path: shot1b,
    clip: {
      x: Math.max(0, vp.width - targetRight - 80),
      y: Math.max(0, vp.height - targetBottom - 40),
      width: 240,
      height: 280,
    },
  });
  console.log('✓', shot1b);

  // Click the paste-link button (second of the two visible buttons) to
  // open the paste panel, then screenshot that.
  // Middle of the two buttons ≈ drag handle y + 44 + 6 (gap) + 22 (half btn).
  const btn2X = vp.width - targetRight + 22; // (container w 44)
  const btn2Y = vp.height - targetBottom + 26 + 8 + 22; // grip(26) + gap(8) + half
  await page.mouse.click(btn2X, btn2Y);
  await sleep(600);

  const shot1c = resolve(outDir, '03-paste-panel.png');
  await page.screenshot({
    path: shot1c,
    clip: {
      x: Math.max(0, vp.width - targetRight - 340),
      y: Math.max(0, vp.height - targetBottom - 60),
      width: 500,
      height: 360,
    },
  });
  console.log('✓', shot1c);

  // Find the extension ID from the service worker targets.
  const targets = browser.targets();
  const swTarget = targets.find(t => t.url().startsWith('chrome-extension://') && t.url().endsWith('/background.js'));
  const extId = swTarget ? new URL(swTarget.url()).hostname : null;
  console.log('  extension id:', extId);

  if (extId) {
    const popupPage = await browser.newPage();
    await popupPage.setViewport({ width: 360, height: 540 });
    await popupPage.goto(`chrome-extension://${extId}/popup/index.html`, { waitUntil: 'domcontentloaded' });
    await sleep(2000);
    const shot3 = resolve(outDir, '04-popup.png');
    await popupPage.screenshot({ path: shot3, fullPage: false });
    console.log('✓', shot3);
    await popupPage.close();

    // Also grab the options page.
    const optsPage = await browser.newPage();
    await optsPage.setViewport({ width: 800, height: 600 });
    await optsPage.goto(`chrome-extension://${extId}/options/index.html`, { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    const shot4 = resolve(outDir, '05-options.png');
    await optsPage.screenshot({ path: shot4, fullPage: false });
    console.log('✓', shot4);
    await optsPage.close();
  }

  console.log('\nDone. Screenshots in', outDir);
} finally {
  await browser.close();
}
