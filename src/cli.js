#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const { chromium } = require('playwright');
const { parseCookieJson, computeWait, readState, writeState, sleep, targetFromTask,
  randInt, humanWait, chance, summarizeRows, pickTask, markDead, pruneDead, isFollowLabel,
  noteCompletedTask, classifyStartError, classifyCheckResult, classifyDetail,
  classifyStartState, analyzeRecording, suggestDelays } = require('./core');

const HOME = path.join(os.homedir(), '.pr-social-cli');
const STORAGE = path.join(HOME, 'storage-state.json');
const STATE = path.join(HOME, 'worker-state.json');
const RECORDINGS = path.join(HOME, 'recordings');
const BASE = 'https://pr.social';
const DELAY = 2000;

function usage() {
  console.log(`Usage:
  node src/cli.js login
  node src/cli.js login --cookie-file <storage-state.json|cookies.json>
  node src/cli.js worker [--delay-ms 2000] [--verification-delay-ms 5000] [--max-tasks 0]
  node src/cli.js worker --cdp http://127.0.0.1:9222 [--delay-ms 2000] [--verification-delay-ms 5000] [--max-tasks 0]
  node src/cli.js record [--cdp http://127.0.0.1:9222] [--out <file>]
  node src/cli.js report [file]

Default login opens browser and asks username/password, then saves session only.
Cookie file mode accepts Playwright storageState JSON, or a JSON array of cookies.
CDP mode attaches to Chrome you opened and logged into manually; no cookie file is used.
--max-tasks stops after that many completed tasks (0 = run until stopped).
Delays are humanized: each wait is randomized around the given value, and a
randomly chosen task is taken instead of always the top one.
After every 25-50 completed tasks (a fresh random count each cycle) the worker
takes a longer break of 2-5 minutes.
record watches you do tasks by hand and timestamps every click, follow and result.
report reads the newest recording, prints your average pauses and the worker flags
that match them. Stop the worker while recording, so only your own actions are logged.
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
// One connection path for worker and record: attach to the Chrome the user already
// opened with --remote-debugging-port, or launch the saved session. In CDP mode the
// browser object is only dropped, never closed: closing it would kill the user's Chrome.
async function openContext() {
  const cdp = getArg('--cdp');
  if (cdp) {
    const browser = await chromium.connectOverCDP(cdp);
    const context = browser.contexts()[0];
    if (!context) throw new Error('CDP connected but no browser context found');
    return { context, cdp };
  }
  if (!fs.existsSync(STORAGE)) throw new Error(`No session. Run login first: node src/cli.js login --cookie-file <file>`);
  const context = await chromium.launchPersistentContext('', { headless: false, storageState: STORAGE });
  return { context, cdp: null };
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
        action: e.dataset.action || e.dataset.kind || (/Ikuti di Instagram|\bfollow\b/i.test(text) ? 'follow' : ''),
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
      const text = (element.innerText || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getBoundingClientRect().width > 0 && regex.test(text);
    });
  }, pattern.source);
}

// ---------- UI helpers -----------------------------------------------------------------
async function pause(page, min, max) { await page.waitForTimeout(randInt(min, max)); }
async function panelText(page) {
  const tk = page.locator('.ov .tk').first();
  if (!(await tk.count().catch(() => 0))) return '';
  return (await tk.innerText().catch(() => '')) || '';
}
async function toastText(page) {
  const toast = page.locator('#toast').first();
  if (!(await toast.count().catch(() => 0))) return '';
  return (await toast.textContent().catch(() => '')) || '';
}
async function visibleText(page) {
  return `${await panelText(page)}\n${await toastText(page)}`.trim();
}
async function closeDetail(page) {
  const close = page.locator('.ov .xbtn').first();
  if (await close.isVisible().catch(() => false)) { await close.click().catch(() => {}); return; }
  const overlay = page.locator('.ov').first();
  if (await overlay.count().catch(() => 0)) await overlay.click({ position: { x: 4, y: 4 } }).catch(() => {});
}
async function openDetail(page, taskId) {
  const row = page.locator(`button.trow[data-row="${String(taskId).replace(/"/g, '')}"]`).first();
  if (!(await row.count().catch(() => 0))) return false;
  if (await page.locator('.ov .tk').count().catch(() => 0)) await closeDetail(page);
  await row.click().catch(() => {});
  await pause(page, 500, 1300);
  return !!(await page.locator('.ov .tk').count().catch(() => 0));
}
// Site answers to a start attempt (START_ERR): taken, closed, claimed, in progress, cooldown, limits…
function startOutcome(code) {
  if (['taken', 'closed', 'claimed', 'own-order', 'cooldown', 'gone'].includes(code)) return { outcome: 'skipped', reason: code };
  if (['in-progress', 'daily', 'hourly', 'restricted', 'network-paused', 'level', 'no-account', 'not-main', 'pick-account'].includes(code)) return { outcome: 'blocked', reason: code };
  return { outcome: 'failed', reason: code || 'start-failed' };
}
// Waits for the site's verdict on a start attempt: the running panel ("started"),
// a refusal message, or nothing yet. The first read happens right after the click
// pause, later reads are spaced out so a slow answer still gets caught. Returns
// null when the panel never showed a verdict - the caller must not proceed on that.
async function awaitStartAnswer(prPage) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) await prPage.waitForTimeout(randInt(1500, 3000));
    const running = await prPage.locator('.ov button[data-go="apicheck"], .ov button[data-go="cancel"]').count().catch(() => 0);
    const verdict = classifyStartState(await visibleText(prPage), running > 0);
    if (verdict !== 'pending') return verdict;
  }
  return null;
}
// Opens the task detail and starts it, answering the site's own errors instead of failing blind.
async function startTask(prPage, task) {
  if (!(await openDetail(prPage, task.id))) return { outcome: 'skipped', reason: 'gone' };
  const detail = classifyDetail(await panelText(prPage));
  if (!detail.follow) { await closeDetail(prPage); return { outcome: 'skipped', reason: 'not-follow' }; }
  if (detail.places === 0) { await closeDetail(prPage); return { outcome: 'skipped', reason: 'taken' }; }

  let answer = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const start = prPage.locator('.ov button[data-go="start"]').first();
    if (!(await start.isVisible().catch(() => false))) break;
    await start.click();
    await pause(prPage, 900, 2000);
    // Wait for the site's own verdict before going anywhere: the task is ours,
    // it refused, or - after enough waiting - nothing at all, which is not success.
    answer = await awaitStartAnswer(prPage);
    if (answer === 'started') return { outcome: 'started', detail };
    if (answer === 'cooldown') {
      const wait = randInt(4000, 9000);
      console.log(`Site asked for a short pause before starting; waiting ${wait} ms`);
      await prPage.waitForTimeout(wait);
      continue;
    }
    if (answer) { await closeDetail(prPage); return startOutcome(answer); }
    break; // no verdict yet: read the panel one last time below
  }
  const running = await prPage.locator('.ov button[data-go="apicheck"], .ov button[data-go="cancel"]').count().catch(() => 0);
  const verdict = classifyStartState(await visibleText(prPage), running > 0);
  if (verdict === 'started') return { outcome: 'started', detail };
  await closeDetail(prPage);
  // The site never confirmed the take (slow answer, lost click, or a state we do
  // not recognise): treat the task as not taken and blacklist it for a while
  // instead of opening Instagram for a task that may belong to someone else.
  if (verdict === 'pending') return { outcome: 'failed', reason: 'start-unknown' };
  return startOutcome(verdict);
}

async function doInstagramFollow(context, username, url) {
  // Reuse any open Instagram tab and navigate it: creating or switching tabs
  // makes Chromium request window activation, which yanks the user to the
  // browser's workspace (Omarchy sets misc:focus_on_activate = true). Plain
  // navigation of an existing tab never activates the window.
  let igPage = context.pages().find(p => /instagram\.com/i.test(p.url()));
  if (!igPage) igPage = await context.newPage();
  const wanted = String(url).replace(/\/$/, '');
  // Re-navigate when the URL differs OR when a previous navigation failed and
  // left a blank shell (URL set, but nothing rendered).
  const blank = await igPage.evaluate(() => !document.body || document.body.innerText.trim().length < 50)
    .catch(() => true);
  if (igPage.url().replace(/\/$/, '') !== wanted || blank) {
    await igPage.goto(url, { waitUntil: 'domcontentloaded' }).catch(async () => {
      // One retry: Instagram occasionally stalls the first navigation.
      await igPage.waitForTimeout(randInt(2000, 4000));
      await igPage.goto(url, { waitUntil: 'domcontentloaded' });
    });
  }
  console.log(`Opening Instagram target: ${igPage.url()}`);
  await igPage.waitForTimeout(randInt(900, 2100));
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
    await igPage.waitForTimeout(randInt(900, 2000));
    const confirmed = await hasVisibleControlText(igPage, followingPattern);
    if (!confirmed) {
      const currentControls = await igPage.locator('button, [role="button"]').evaluateAll(elements => elements
        .map(e => (e.innerText || e.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 30));
      // Instagram may update the state asynchronously after the first response.
      await igPage.waitForTimeout(randInt(2000, 4000));
      if (!(await hasVisibleControlText(igPage, followingPattern))) {
        throw new Error(`Follow click was not confirmed; controls: ${currentControls.join(' | ')}`);
      }
    }
  }
  return igPage;
}

// Submit the check until PR.SOCIAL answers: paid, sent for review, or an explicit failure.
async function verifyTask(prPage, task, verificationDelay) {
  const maxAttempts = 9;
  let notFound = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const waitMs = humanWait(verificationDelay, Math.random, attempt === 1 ? 0.25 : 0.15, 0.7);
    console.log(`Waiting ${waitMs} ms before verification attempt ${attempt}/${maxAttempts}`);
    await prPage.waitForTimeout(waitMs);

    if (!(await prPage.locator('.ov .tk').count().catch(() => 0))) {
      if (!(await openDetail(prPage, task.id))) return { outcome: 'skipped', reason: 'gone' };
    }

    // Nothing to verify when the panel is not on our running task: a visible Start
    // button or a start refusal (taken, closed, claimed) means the site never gave
    // us this task - stop instead of waiting nine rounds for a check button that
    // will never appear.
    if (await prPage.locator('.ov button[data-go="start"]').first().isVisible().catch(() => false)) {
      return { outcome: 'skipped', reason: 'not-started' };
    }
    const text = await visibleText(prPage);
    const refusal = classifyStartError(text);
    if (['taken', 'closed', 'claimed', 'own-order'].includes(refusal)) {
      return startOutcome(refusal);
    }

    const seen = classifyCheckResult(text);
    if (seen === 'approved') return { outcome: 'verified' };
    if (seen === 'review') return { outcome: 'review' };
    if (seen === 'closed') return { outcome: 'skipped', reason: 'closed' };
    if (seen === 'rejected' || seen === 'no-attempts') return { outcome: 'failed', reason: seen };

    const check = prPage.locator('.ov button[data-go="apicheck"]').first();
    if (await check.isVisible().catch(() => false)) {
      console.log(`Submitting follow verification (${attempt}/${maxAttempts})`);
      await check.click();
      await pause(prPage, 1500, 3200);
    } else {
      // No check button: a countdown ("Check again in 0:12"), a busy check, or the task already ended.
      const waiting = classifyCheckResult(await visibleText(prPage));
      if (waiting === 'approved') return { outcome: 'verified' };
      if (waiting === 'review') return { outcome: 'review' };
      if (waiting === 'closed') return { outcome: 'skipped', reason: 'closed' };
      console.log(`No check button yet (${waiting || 'unclear state'}); waiting out the pause.`);
      await prPage.waitForTimeout(randInt(5000, 11000));
      continue;
    }

    const answer = classifyCheckResult(await visibleText(prPage));
    console.log(`Verification answer: ${answer || 'unclear'}`);
    if (answer === 'approved') return { outcome: 'verified' };
    if (answer === 'review') return { outcome: 'review' };
    if (answer === 'closed') return { outcome: 'skipped', reason: 'closed' };
    if (answer === 'rejected' || answer === 'no-attempts') return { outcome: 'failed', reason: answer };
    if (answer === 'not-found') {
      notFound += 1;
      if (notFound >= 4) return { outcome: 'failed', reason: 'not-found' };
    }
  }
  const last = classifyCheckResult(await visibleText(prPage));
  if (last === 'approved') return { outcome: 'verified' };
  if (['review', 'checking', 'pending', 'too-fast', 'busy'].includes(last)) return { outcome: 'review', reason: 'decision-pending' };
  return { outcome: 'failed', reason: 'verification-timeout' };
}

// An earlier run may have left a task running; finish it before taking a new one.
async function resumeActiveTask(prPage, context, verificationDelay) {
  await prPage.goto(`${BASE}/my-tasks`, { waitUntil: 'domcontentloaded' });
  if (/login/i.test(prPage.url())) throw new Error('PR.SOCIAL session cookie expired or invalid');
  await pause(prPage, 900, 2000);
  const rows = await prPage.locator('button.trow').evaluateAll(els => els.map(e => ({
    id: e.dataset.row || '',
    text: (e.innerText || '').replace(/\s+/g, ' ').trim()
  }))).catch(() => []);
  const active = rows.find(r => /in progress|sedang dikerjakan/i.test(r.text) && isFollowLabel(r.text));
  if (!active) return { outcome: 'none' };
  const username = (active.text.match(/@[\w.]+/) || [''])[0].replace(/^@/, '');
  if (!username) return { outcome: 'none' };
  console.log(`Finishing the task already in progress: ${active.id} @${username}`);
  if (!(await openDetail(prPage, active.id))) return { outcome: 'none' };
  const detail = classifyDetail(await panelText(prPage));
  if (!detail.follow) { await closeDetail(prPage); return { outcome: 'none' }; }
  await doInstagramFollow(context, username, `https://www.instagram.com/${username}/`);
  const outcome = await verifyTask(prPage, { id: active.id }, verificationDelay);
  return Object.assign({ id: active.id }, outcome);
}

async function completeFollow(prPage, context, task, verificationDelay) {
  const target = targetFromTask(task);
  if (!target) return { outcome: 'skipped', reason: 'no-target' };
  const username = String(target).replace(/^@/, '').replace(/\/$/, '');
  const url = /^https?:\/\//i.test(target) ? target : `https://www.instagram.com/${username}/`;

  // PR.SOCIAL requires starting the task before its target link becomes active.
  const started = await startTask(prPage, task);
  if (started.outcome !== 'started') return started;

  await doInstagramFollow(context, username, url);

  return verifyTask(prPage, task, verificationDelay);
}
async function worker() {
  const delay = Math.max(2000, Number(getArg('--delay-ms', DELAY)) || DELAY);
  const verificationDelay = Math.max(5000, Number(getArg('--verification-delay-ms', 15000)) || 15000);
  const { context, cdp } = await openContext();
  const existing = context.pages().find(p => /pr\.social/i.test(p.url()));
  const page = existing || await context.newPage();
  // Create the shared Instagram tab now, at startup: creating a tab mid-run
  // activates the browser window and yanks the user to its workspace.
  if (!context.pages().some(p => /instagram\.com/i.test(p.url()))) {
    const igTab = await context.newPage();
    await igTab.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  }
  if (cdp) console.log(`Attached to Chrome via CDP: ${cdp}`);
  const state = readState(STATE);
  pruneDead(state, Date.now());
  if (!state.longBreakEvery) state.longBreakEvery = randInt(25, 50);
  if (!state.tasksSinceLongBreak) state.tasksSinceLongBreak = 0;
  writeState(STATE, state);
  const maxTasks = Math.max(0, Number(getArg('--max-tasks', 0)) || 0);
  let completed = 0;
  console.log(`Worker started. Delay: ${delay} ms, verification delay: ${verificationDelay} ms (both randomized). Long break of 2-5 min after every ${state.tasksSinceLongBreak}/${state.longBreakEvery} tasks so far.${maxTasks ? ` Stopping after ${maxTasks} task(s).` : ''} Stop with Ctrl+C.`);

  // Turns a task outcome into state changes and the next thing the loop should do.
  const record = (taskId, result) => {
    if (result.outcome === 'verified' || result.outcome === 'review') {
      state.lastCompletedAt = Date.now();
      state.lastTaskId = taskId;
      writeState(STATE, state);
      completed += 1;
      const note = result.reason ? ` (${result.reason})` : '';
      const what = result.outcome === 'verified' ? 'followed and verified' : 'sent for review';
      console.log(`Task ${taskId} ${what}${note}. Done ${completed}${maxTasks ? `/${maxTasks}` : ''}.`);
      return maxTasks && completed >= maxTasks ? 'stop' : 'done';
    }
    if (result.outcome === 'skipped') {
      markDead(state, taskId, result.reason, Date.now());
      writeState(STATE, state);
      console.log(`Skipped task ${taskId}: ${result.reason}.`);
      return 'skipped';
    }
    if (result.outcome === 'blocked') {
      console.log(`Cannot take a task now: ${result.reason}.`);
      return 'blocked';
    }
    markDead(state, taskId, result.reason || 'error', Date.now());
    writeState(STATE, state);
    console.error(`Task ${taskId} failed: ${result.reason || 'unknown'}`);
    return 'failed';
  };

  // Counts a completed task toward the structured long break and takes the
  // 2-5 minute rest when the random 25-50 task count is reached.
  const longBreakIfNeeded = async () => {
    const plan = noteCompletedTask(state);
    writeState(STATE, state);
    if (!plan.due) return false;
    const mins = Math.round((plan.ms / 60000) * 10) / 10;
    console.log(`Long break: ${plan.tasks} tasks done (one is planned every ${plan.every}); resting ${mins} min.`);
    await sleep(plan.ms);
    console.log('Long break over, resuming.');
    return true;
  };

  try {
    while (true) {
      const tasks = await getTasks(page);
      pruneDead(state, Date.now());
      const summary = summarizeRows(tasks, state);
      const task = pickTask(tasks, state);
      if (!task) {
        const reasons = Object.entries(summary.skipped).map(([k, v]) => `${k}=${v}`).join(', ') || 'list is empty';
        const wait = humanWait(10000, Math.random, 0.4, 0.4);
        console.log(`No eligible Instagram follow task (${reasons}). Waiting ${wait} ms.`);
        await sleep(wait);
        continue;
      }

      // Human pause: the configured minimum stays, plus a random tail and an occasional longer break.
      const wait = computeWait(state.lastCompletedAt, delay);
      const tail = randInt(Math.round(delay * 0.1), Math.round(delay * 0.5));
      const longBreak = chance(0.15) ? randInt(15000, 60000) : 0;
      const pauseMs = wait + tail + longBreak + randInt(400, 1600);
      console.log(`Pausing ${pauseMs} ms, then taking task ${task.id}.`);
      await sleep(pauseMs);

      let result;
      try {
        result = await completeFollow(page, context, task, verificationDelay);
      } catch (err) {
        if (/session expired|challenge|required/i.test(err.message)) throw err;
        result = { outcome: 'failed', reason: err.message };
      }

      const status = record(task.id, result);
      if (status === 'stop') { console.log('Reached --max-tasks, stopping.'); break; }
      if (status === 'done') await longBreakIfNeeded();
      if (status === 'skipped') { await sleep(randInt(1500, 4500)); continue; }
      if (status === 'failed') { await sleep(humanWait(delay)); continue; }
      if (status === 'blocked') {
        if (result.reason === 'in-progress') {
          // Something is still running from before: finish it instead of queueing behind it.
          const resumed = await resumeActiveTask(page, context, verificationDelay)
            .catch(err => { if (/session expired|challenge/i.test(err.message)) throw err; return { outcome: 'failed', reason: err.message }; });
          if (resumed.outcome === 'none') {
            console.log('Nothing left in progress on My tasks; continuing.');
            await sleep(randInt(2500, 6000));
            continue;
          }
          const resumedStatus = record(resumed.id || task.id, resumed);
          if (resumedStatus === 'stop') { console.log('Reached --max-tasks, stopping.'); break; }
          if (resumedStatus === 'done') {
            if (!(await longBreakIfNeeded())) await sleep(randInt(2500, 6000));
            continue;
          }
          if (resumedStatus === 'skipped') { await sleep(randInt(2500, 6000)); continue; }
        }
        await sleep(humanWait(result.reason === 'in-progress' ? 60000 : 120000, Math.random, 0.2, 0.5));
      }
    }
  } finally {
    if (!cdp) await context.close();
  }
}

// ---------- record your own pacing -------------------------------------------------------
// Evaluated in every page of the connected browser (and again after each navigation).
// It timestamps clicks, the PR.SOCIAL result panel and the toast, and hands every
// event to Node through the exposed binding immediately, so nothing is lost when a
// page navigates away. Timestamps are taken inside the page, so the gaps stay exact.
const RECORDER_SOURCE = `(() => {
  if (window.__prRecorder) return;
  window.__prRecorder = true;
  // Only the two sites the pacing is about: no clicks from any other tab end up
  // in the recording. The optional .localhost suffix is used by the smoke test.
  const wantedHost = (host) => /^(?:[a-z0-9-]+\\.)*(?:pr\\.social|instagram\\.com)(?:\\.localhost)?$/i.test(String(host || ''));
  const emit = (event) => {
    if (!wantedHost(location.hostname)) return;
    try { window.__prSocialRecord(event); } catch (err) {}
  };
  const clip = (value, max) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim().slice(0, max || 120);
  const shown = (el) => {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };

  emit({ type: 'page', t: Date.now(), url: location.href, title: document.title });

  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!target || !target.closest) return;
    const hit = target.closest('button, a, [role="button"], input, [onclick]');
    if (!hit || !shown(hit)) return;
    // Walk up for the semantic attributes: the row/button that carries data-go or
    // data-row is often an ancestor of the element that was actually clicked.
    let dataGo = null;
    let dataRow = null;
    let trow = false;
    let node = hit;
    while (node && node.getAttribute) {
      if (dataGo == null) dataGo = node.getAttribute('data-go');
      if (dataRow == null) dataRow = node.getAttribute('data-row');
      if (/\\btrow\\b/.test(String(node.className || ''))) trow = true;
      node = node.parentElement;
    }
    emit({
      type: 'click',
      t: Date.now(),
      url: location.href,
      tag: String(hit.tagName || '').toLowerCase(),
      text: clip(hit.innerText || hit.value || '', 100),
      aria: clip(hit.getAttribute('aria-label'), 60) || null,
      cls: clip(String(hit.className || ''), 120) || null,
      id: hit.id || null,
      role: hit.getAttribute('role'),
      href: hit.href || hit.getAttribute('href'),
      dataGo: dataGo || null,
      dataRow: dataRow || null,
      trow: trow || null
    });
  }, true);

  // The result of a check appears in the detail panel (.ov .tk) or in #toast.
  // Watch both for text changes; the same text twice in a row is not a new result.
  const lastText = { panel: null, toast: null };
  const held = {};
  const watch = (selector, type) => {
    const el = document.querySelector(selector);
    if (!el) return;
    const seen = held[selector];
    if (seen && seen.el === el && document.contains(el)) return;
    if (seen && seen.observer) seen.observer.disconnect();
    const report = () => {
      if (!document.contains(el) || !shown(el)) return;
      // Normalize before comparing: the panel re-renders every second and only
      // its whitespace changes, which must not count as a new result.
      const text = clip(el.innerText || '', 500);
      if (!text || text === lastText[type]) return;
      lastText[type] = text;
      emit({ type, t: Date.now(), url: location.href, text });
    };
    const observer = new MutationObserver(report);
    observer.observe(el, { subtree: true, childList: true, characterData: true });
    held[selector] = { el, observer };
    report();
  };
  const poll = () => { watch('.ov .tk', 'panel'); watch('#toast', 'toast'); };
  poll();
  setInterval(poll, 400);

  ['pushState', 'replaceState'].forEach((name) => {
    const original = history[name];
    if (typeof original !== 'function') return;
    history[name] = function () {
      const result = original.apply(this, arguments);
      emit({ type: 'nav', t: Date.now(), url: location.href });
      return result;
    };
  });
})();`;

async function record() {
  const { context, cdp } = await openContext();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.resolve(getArg('--out') || path.join(RECORDINGS, `rec-${stamp}.jsonl`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const stream = fs.createWriteStream(out, { flags: 'a', mode: 0o600 });
  stream.on('error', err => console.error(`Recording write error: ${err.message}`));
  let accepting = true;
  let count = 0;
  await context.exposeBinding('__prSocialRecord', (source, event) => {
    if (!accepting || !event || typeof event !== 'object') return;
    stream.write(`${JSON.stringify(event)}\n`);
    count += 1;
    if (count === 1) console.log('First event captured, the recorder is working.');
  });
  await context.addInitScript(RECORDER_SOURCE);
  // Pages and frames created or navigated later get the script from addInitScript;
  // documents already loaded need it pushed in once. The sweep also covers tabs the
  // user or another client opens while recording, so polling is the safety net.
  const installed = new WeakSet();
  const install = async (page) => {
    for (const frame of page.frames()) {
      if (installed.has(frame)) continue;
      const ok = await frame.evaluate(RECORDER_SOURCE).then(() => true).catch(() => false);
      if (ok) installed.add(frame);
    }
  };
  const sweep = async () => {
    for (const page of context.pages()) await install(page).catch(() => {});
  };
  await sweep();
  context.on('page', page => { install(page).catch(() => {}); });
  const sweeper = setInterval(() => { sweep().catch(() => {}); }, 700);

  const urls = context.pages().map(page => { try { return page.url(); } catch { return '?'; } });
  console.log(`Recording to ${out}`);
  console.log(`Recorder attached to ${context.pages().length} open page(s): ${urls.join(', ') || 'none'}`);
  console.log('Now do your tasks by hand: open a task, Start, follow on Instagram, Check my follow, wait for the result.');
  console.log('Keep the PR.SOCIAL task panel visible until the result appears. About 10 tasks is plenty.');
  console.log('Press Ctrl+C to stop.');

  await new Promise(resolve => {
    const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  clearInterval(sweeper);
  await new Promise(resolve => setTimeout(resolve, 400)); // let in-flight events land
  accepting = false;
  await new Promise(resolve => stream.end(resolve));
  console.log(`Saved ${count} events to ${out}`);
  console.log('Next: node src/cli.js report');
  if (!cdp) await context.close();
}

// ---------- report ----------------------------------------------------------------------
function newestRecording() {
  let names = [];
  try { names = fs.readdirSync(RECORDINGS); } catch { return null; }
  let newest = null;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const file = path.join(RECORDINGS, name);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    if (!newest || mtime > newest.mtime) newest = { file, mtime };
  }
  return newest ? newest.file : null;
}
function readRecording(file) {
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}
const METRIC_ROWS = [
  ['pauseToNextOpen', 'pause: finished -> next task opened'],
  ['pauseToNextStart', 'pause: finished -> next task started'],
  ['startToFollow', 'task start -> Instagram follow'],
  ['followToVerify', 'follow -> first check click'],
  ['verifyRetryGap', 'gap between repeated checks'],
  ['verifyToResult', 'last check -> result'],
  ['taskDuration', 'whole task: start -> result']
];
async function report() {
  const arg = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : null;
  const file = arg ? path.resolve(arg) : newestRecording();
  if (!file || !fs.existsSync(file)) throw new Error('No recording found. Run: node src/cli.js record');
  const events = readRecording(file);
  if (!events.length) throw new Error(`Recording is empty: ${file}`);
  const analysis = analyzeRecording(events);
  const times = events.map(e => Number(e.t)).filter(Number.isFinite);
  const span = times.length ? Math.round((Math.max(...times) - Math.min(...times)) / 60000) : 0;
  console.log(`Recording: ${file}`);
  console.log(`${analysis.events} events over ${span} min, ${analysis.completed} completed task(s), ${analysis.abandoned} start(s) that got no result (task taken or closed).`);
  console.log('');
  console.log('Your timing in ms:');
  const rows = METRIC_ROWS
    .map(([key, label]) => ({ label, s: analysis.metrics[key] }))
    .filter(row => row.s.count);
  if (!rows.length) {
    console.log('  No completed task in this recording. Record again and keep the PR.SOCIAL panel visible until the result appears.');
    return;
  }
  const width = Math.max(...rows.map(row => row.label.length));
  console.log(`  ${'metric'.padEnd(width)}  count       min   median      mean       p90       max`);
  for (const { label, s } of rows) {
    console.log(`  ${label.padEnd(width)}${String(s.count).padStart(7)}${String(s.min).padStart(10)}${String(s.median).padStart(9)}${String(s.mean).padStart(10)}${String(s.p90).padStart(9)}${String(s.max).padStart(9)}`);
  }
  const advice = suggestDelays(analysis);
  console.log('');
  if (advice.delayMs === null && advice.verificationDelayMs === null) {
    for (const note of advice.notes) console.log(note);
    return;
  }
  const flags = [];
  if (advice.delayMs !== null) flags.push(`--delay-ms ${advice.delayMs}`);
  if (advice.verificationDelayMs !== null) flags.push(`--verification-delay-ms ${advice.verificationDelayMs}`);
  console.log('Suggested worker flags:');
  console.log(`  node src/cli.js worker --cdp http://127.0.0.1:9222 ${flags.join(' ')}`);
  for (const note of advice.notes) console.log(`  - ${note}`);
}
if (require.main === module) {
  (async () => {
    try {
      const command = process.argv[2];
      if (command === 'login') await login();
      else if (command === 'worker') await worker();
      else if (command === 'record') await record();
      else if (command === 'report') await report();
      else usage();
    } catch (err) { console.error(`Error: ${err.message}`); process.exitCode = 1; }
  })();
}

// Exported for the tests: deciding whether the site really gave us a task
// (start) and whether there is anything to verify (verify) is the worker's
// most failure-prone path.
module.exports = { startTask, verifyTask };
