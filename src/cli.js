#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const { chromium } = require('playwright');
const { parseCookieJson, selectInstagramFollowTask, computeWait, readState, writeState, sleep, targetFromTask } = require('./core');

const HOME = path.join(os.homedir(), '.pr-social-cli');
const STORAGE = path.join(HOME, 'storage-state.json');
const STATE = path.join(HOME, 'worker-state.json');
const BASE = 'https://pr.social';
const DELAY = 2000;

function usage() {
  console.log(`Usage:
  node src/cli.js login
  node src/cli.js login --cookie-file <storage-state.json|cookies.json>
  node src/cli.js worker [--delay-ms 2000] [--verification-delay-ms 5000]
  node src/cli.js worker --cdp http://127.0.0.1:9222 [--delay-ms 2000] [--verification-delay-ms 5000]

Default login opens browser and asks username/password, then saves session only.
Cookie file mode accepts Playwright storageState JSON, or a JSON array of cookies.
CDP mode attaches to Chrome you opened and logged into manually; no cookie file is used.
Worker uses visible website UI only. It does not bypass CAPTCHA, challenges, or rate limits.`);
}
function ensureHome() { fs.mkdirSync(HOME, { recursive: true }); }
function savePrivate(file, data) {
  ensureHome();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}
function loadStorage(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return { cookies: parseCookieJson(raw), origins: [] };
  if (!parsed || !Array.isArray(parsed.cookies)) throw new Error('Cookie file must be cookie array or Playwright storageState');
  return parsed;
}
function getArg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
async function promptCredentials() {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const username = (await rl.question('PR.SOCIAL username/email: ')).trim();
  const password = await rl.question('PR.SOCIAL password (visible): ');
  rl.close();
  return { username, password };
}

async function login() {
  const file = getArg('--cookie-file');
  if (file) {
    savePrivate(STORAGE, loadStorage(path.resolve(file)));
    console.log(`Saved session cookies: ${STORAGE}`);
    return;
  }
  const { username, password } = await promptCredentials();
  if (!username || !password) throw new Error('Username and password required');
  const context = await chromium.launch({ headless: false });
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    const inputs = page.locator('input');
    await inputs.nth(0).fill(username);
    await inputs.nth(1).fill(password);
    console.log('Browser opened with credentials filled. Complete robot check if shown, click Sign in, then press Enter here.');
    await new Promise(resolve => {
      const waitRl = readline.createInterface({ input: stdin, output: stdout });
      waitRl.question('After dashboard opens, press Enter: ', () => { waitRl.close(); resolve(); });
    });
    await page.waitForTimeout(1000);
    const bodyText = await page.locator('body').innerText().catch(() => '');
    const stillLogin = page.url().includes('/login') || /Email or name on the site|Sign in/i.test(bodyText);
    if (stillLogin) {
      const debugDir = path.join(HOME, 'debug');
      fs.mkdirSync(debugDir, { recursive: true });
      await page.screenshot({ path: path.join(debugDir, 'login-failed.png'), fullPage: true }).catch(() => {});
      fs.writeFileSync(path.join(debugDir, 'login-failed.txt'), `URL: ${page.url()}\\n\\n${bodyText}`, { mode: 0o600 });
      throw new Error(`Login not confirmed. URL: ${page.url()}. Debug: ${debugDir}`);
    }
    savePrivate(STORAGE, await context.storageState());
    console.log(`Login successful. Session saved: ${STORAGE}`);
  } finally {
    await context.close();
  }
}
async function waitVisible(page, selectors, timeout = 8000) {
  for (const selector of selectors) {
    const el = page.locator(selector).first();
    if (await el.count() && await el.isVisible({ timeout }).catch(() => false)) return el;
  }
  return null;
}
async function getTasks(page) {
  await page.goto(`${BASE}/tasks?net=instagram`, { waitUntil: 'domcontentloaded' });
  if (/login/i.test(page.url())) throw new Error('PR.SOCIAL session cookie expired or invalid');
  await page.locator('button.trow').first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  const rows = await page.locator('button.trow, [data-task-id], [data-task], .task, article').evaluateAll(els => {
    const seen = new Set();
    return els.map(e => {
      const text = e.innerText || '';
      const username = e.querySelector('bdi')?.textContent?.trim() || text.match(/@[A-Za-z0-9._-]+/)?.[0] || '';
      const id = e.dataset.row || e.dataset.taskId || e.dataset.task || e.id || username;
      const row = {
        id,
        network: e.dataset.network || e.dataset.net || (/(Instagram|Ikuti di Instagram)/i.test(text) ? 'instagram' : ''),
        action: e.dataset.action || e.dataset.kind || (/Ikuti di Instagram|\\bfollow\\b/i.test(text) ? 'follow' : ''),
        target: e.dataset.url || e.querySelector('a[href*="instagram.com"]')?.href || username,
        text
      };
      if (seen.has(id)) return null;
      seen.add(id);
      return row;
    }).filter(Boolean).filter(r => r.target || r.id);
  });
  return rows;
}
async function hasVisibleControlText(page, pattern) {
  return page.locator('button, [role="button"]').evaluateAll((elements, source) => {
    const regex = new RegExp(source, 'i');
    return elements.some(element => {
      const style = window.getComputedStyle(element);
      const text = (element.innerText || element.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getBoundingClientRect().width > 0 && regex.test(text);
    });
  }, pattern.source);
}

async function completeFollow(prPage, context, task, verificationDelay) {
  const target = targetFromTask(task);
  if (!target) throw new Error('Instagram follow task has no target URL');
  const username = String(target).replace(/^@/, '').replace(/\/$/, '');
  const url = /^https?:\/\//i.test(target) ? target : `https://www.instagram.com/${username}/`;

  // PR.SOCIAL requires starting task before its target link becomes active.
  const row = prPage.locator(`button.trow[data-row="${String(task.id).replace(/"/g, '')}"]`).first();
  if (!(await row.count())) throw new Error(`Task row not found: ${task.id}`);
  await row.click();
  const start = prPage.getByRole('button', { name: /^Mulai/i }).first();
  if (await start.isVisible().catch(() => false)) await start.click();
  await prPage.waitForTimeout(500);

  let igPage = context.pages().find(p => new RegExp(`instagram\\.com/${username}/?`, 'i').test(p.url()));
  if (!igPage) {
    igPage = await context.newPage();
    await igPage.goto(url, { waitUntil: 'domcontentloaded' });
  }
  console.log(`Opening Instagram target: ${igPage.url()}`);
  await igPage.bringToFront();
  await igPage.waitForTimeout(1200);
  if (/accounts\/login|challenge|checkpoint/i.test(igPage.url())) throw new Error('Instagram session expired or challenge required');

  const followingPattern = /^(Following|Requested|Mengikuti|Diminta|Diikuti)$/i;
  const followPattern = /^(Follow|Ikuti)$/i;
  const alreadyFollowing = await hasVisibleControlText(igPage, followingPattern);
  if (!alreadyFollowing) {
    const follow = igPage.locator('button, [role="button"]').filter({ hasText: followPattern }).first();
    if (!(await follow.isVisible().catch(() => false))) {
      const controls = await igPage.locator('button, [role="button"]').evaluateAll(elements => elements
        .map(e => (e.innerText || e.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 30));
      throw new Error(`Instagram Follow button not found; URL: ${igPage.url()}; controls: ${controls.join(' | ')}`);
    }
    await follow.click();
    await igPage.waitForTimeout(1200);
    const confirmed = await hasVisibleControlText(igPage, followingPattern);
    if (!confirmed) {
      const currentControls = await igPage.locator('button, [role="button"]').evaluateAll(elements => elements
        .map(e => (e.innerText || e.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 30));
      // Instagram may update the state asynchronously after the first response.
      await igPage.waitForTimeout(2500);
      if (!(await hasVisibleControlText(igPage, followingPattern))) {
        throw new Error(`Follow click was not confirmed; controls: ${currentControls.join(' | ')}`);
      }
    }
  }

  // Submit verification until PR.SOCIAL removes this task from the list.
  await prPage.bringToFront();
  const maxAttempts = 5;
  console.log(`Waiting ${verificationDelay} ms before verification`);
  await prPage.waitForTimeout(verificationDelay);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const check = prPage.locator('button[data-go="apicheck"], button').filter({ hasText: /Periksa follow saya/i }).first();
    if (!(await check.isVisible().catch(() => false))) {
      const row = prPage.locator(`button.trow[data-row="${String(task.id).replace(/"/g, '')}"]`).first();
      if (await row.count()) {
        await row.click();
        await prPage.waitForTimeout(300);
      }
    }
    const retryCheck = prPage.locator('button[data-go="apicheck"], button').filter({ hasText: /Periksa follow saya/i }).first();
    if (!(await retryCheck.isVisible().catch(() => false))) {
      const taskText = (await prPage.locator('body').innerText()).slice(-1800);
      throw new Error(`PR.SOCIAL verification button not found; task state: ${taskText.replace(/\s+/g, ' ').slice(0, 500)}`);
    }

    console.log(`Submitting follow verification (${attempt}/${maxAttempts})`);
    await retryCheck.click();
    await prPage.waitForTimeout(1800);

    // Refresh task state. Successful verification closes active task; failed submit keeps it active.
    await prPage.goto(`${BASE}/tasks?net=instagram`, { waitUntil: 'domcontentloaded' });
    await prPage.waitForTimeout(700);
    const currentBody = await prPage.locator('body').innerText();
    const activeTask = new RegExp(`Sedang dikerjakan[\\s\\S]{0,500}${username.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}`, 'i').test(currentBody) ||
      new RegExp(`${username.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}[\\s\\S]{0,500}Periksa follow saya`, 'i').test(currentBody);
    if (!activeTask) return 'followed-and-verified';

    if (attempt < maxAttempts) {
      console.log(`Verification still pending; waiting ${verificationDelay} ms before retrying.`);
      await prPage.waitForTimeout(verificationDelay);
    }
  }
  throw new Error(`PR.SOCIAL verification did not advance after ${maxAttempts} attempts`);
}
async function worker() {
  const delay = Math.max(2000, Number(getArg('--delay-ms', DELAY)) || DELAY);
  const verificationDelay = Math.max(5000, Number(getArg('--verification-delay-ms', 15000)) || 15000);
  const cdp = getArg('--cdp');
  let browser;
  let context;
  if (cdp) {
    browser = await chromium.connectOverCDP(cdp);
    context = browser.contexts()[0];
    if (!context) throw new Error('CDP connected but no browser context found');
  } else {
    if (!fs.existsSync(STORAGE)) throw new Error(`No session. Run login first: node src/cli.js login --cookie-file <file>`);
    context = await chromium.launchPersistentContext('', { headless: false, storageState: STORAGE });
  }
  const existing = context.pages().find(p => /pr\\.social/i.test(p.url()));
  const page = existing || await context.newPage();
  if (cdp) console.log(`Attached to Chrome via CDP: ${cdp}`);
  const state = readState(STATE);
  console.log(`Worker started. Delay: ${delay} ms. Stop with Ctrl+C.`);
  try {
    while (true) {
      const tasks = await getTasks(page);
      const task = selectInstagramFollowTask(tasks);
      if (!task) { console.log('No Instagram follow task. Waiting 10s.'); await sleep(10000); continue; }
      const wait = computeWait(state.lastCompletedAt, delay);
      if (wait) { console.log(`Delay ${wait} ms`); await sleep(wait); }
      try {
        const result = await completeFollow(page, context, task, verificationDelay);
        state.lastCompletedAt = Date.now(); state.lastTaskId = task.id; writeState(STATE, state);
        console.log(`Task ${task.id || '(unknown)'} ${result}`);
      } catch (err) {
        console.error(`Task failed: ${err.message}`);
        if (/session expired|challenge|required/i.test(err.message)) throw err;
        await sleep(delay);
      }
      await sleep(delay);
    }
  } finally {
    if (!cdp) await context.close();
  }
}
(async () => {
  try {
    const command = process.argv[2];
    if (command === 'login') await login();
    else if (command === 'worker') await worker();
    else usage();
  } catch (err) { console.error(`Error: ${err.message}`); process.exitCode = 1; }
})();
