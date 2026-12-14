const assert = require('node:assert/strict');
const { startTask, verifyTask } = require('../src/cli');

// Tests are async, so run them one after another and fail the file with a
// non-zero exit code when one throws.
let queue = Promise.resolve();
function test(name, fn) {
  queue = queue.then(fn).then(
    () => console.log(`ok - ${name}`),
    (e) => { console.error(`not ok - ${name}`); console.error(e); process.exitCode = 1; }
  );
}

// Panel texts as the real site shows them (from a manual recording).
const IDLE = 'Follow on Instagram\n@alice\nREWARD\n$0.0024\nPLACES LEFT\n100\nOpen the profile and follow it\nThe link opens after you start.\nConfirm your follow\nWe check it by ourselves. No screenshot is needed.\nStart · $0.0024';
const RUNNING = 'Follow on Instagram In progress @alice REWARD $0.0024 ACCOUNT @me STARTED Today 16:44 Open the profile and follow it www.instagram.com/alice/ Confirm your follow We check it by ourselves. No screenshot is needed. Check my follow Cancel task';
const TAKEN = 'Follow on Instagram\nAll places are taken\nSomeone took the last place a moment ago.\nNext task';
const COOLDOWN = 'Please wait 6 s before taking this task.';
const APPROVED = 'Confirmed. The reward is on your balance.';

// A page double that behaves like the PR.SOCIAL detail panel: every locator
// answers from one mutable state, clicks can change that state, and time is
// frozen so the polling loops run instantly.
function fakePage(state, { onStart, onCheck } = {}) {
  const clicks = [];
  const page = {
    clicks,
    waitForTimeout: async () => {},
    locator(sel) {
      const loc = {
        first: () => loc,
        count: async () => {
          if (sel === '.ov .tk') return state.panel ? 1 : 0;
          if (sel === '#toast' || sel === '.ov') return 1;
          if (sel.includes('data-go="cancel"')) return state.running ? 2 : 0;
          if (sel.includes('data-go="apicheck"')) return state.running ? 1 : 0;
          if (sel.startsWith('button.trow')) return 1;
          return 0;
        },
        isVisible: async () => {
          if (sel.includes('data-go="start"')) return !!state.start;
          if (sel.includes('data-go="apicheck"')) return !!state.running;
          return false;
        },
        innerText: async () => state.panel || '',
        textContent: async () => '',
        evaluateAll: async () => [],
        waitFor: async () => {},
        click: async () => {
          clicks.push(sel);
          if (sel.includes('data-go="start"') && onStart) onStart();
          if (sel.includes('data-go="apicheck"') && onCheck) onCheck();
        }
      };
      return loc;
    },
    url: () => 'https://pr.social/tasks',
    goto: async () => {}
  };
  return page;
}

const task = { id: '1', network: 'instagram', action: 'follow', target: 'https://instagram.com/alice' };

test('start waits for the site verdict: silence is not success', async () => {
  // High latency: the panel never changes after the click. The old code read the
  // unchanged panel once and returned "started" - the bug that sent the worker to
  // Instagram for a task it never took.
  const state = { panel: IDLE, start: true, running: false };
  const page = fakePage(state); // click changes nothing
  const result = await startTask(page, task);
  assert.deepEqual(result, { outcome: 'failed', reason: 'start-unknown' });
  // one click only - no blind re-clicking - and the panel was closed again
  assert.equal(page.clicks.filter(s => s.includes('data-go="start"')).length, 1);
  assert.ok(page.clicks.includes('.ov'), 'panel should be closed');
});

test('start reports the site refusal when the task was just taken', async () => {
  const state = { panel: IDLE, start: true, running: false };
  const page = fakePage(state, {
    onStart: () => { state.panel = TAKEN; state.start = false; }
  });
  const result = await startTask(page, task);
  assert.deepEqual(result, { outcome: 'skipped', reason: 'taken' });
});

test('start proceeds only when the panel shows the running task', async () => {
  const state = { panel: IDLE, start: true, running: false };
  const page = fakePage(state, {
    onStart: () => { state.panel = RUNNING; state.start = false; state.running = true; }
  });
  const result = await startTask(page, task);
  assert.equal(result.outcome, 'started');
  assert.equal(result.detail.follow, true);
});

test('start waits out a cooldown and retries the click', async () => {
  const state = { panel: IDLE, start: true, running: false };
  let clicks = 0;
  const page = fakePage(state, {
    onStart: () => {
      clicks += 1;
      if (clicks === 1) state.panel = COOLDOWN;
      else { state.panel = RUNNING; state.start = false; state.running = true; }
    }
  });
  const result = await startTask(page, task);
  assert.equal(result.outcome, 'started');
  assert.equal(clicks, 2);
});

test('verify bails out when the panel shows the task was never taken', async () => {
  // The old code waited nine rounds for a check button that never appeared.
  const state = { panel: IDLE, start: true, running: false };
  const page = fakePage(state);
  const result = await verifyTask(page, task, 5000);
  assert.deepEqual(result, { outcome: 'skipped', reason: 'not-started' });
  assert.equal(page.clicks.filter(s => s.includes('data-go="apicheck"')).length, 0);
});

test('verify still submits and reads the answer on a running task', async () => {
  const state = { panel: RUNNING, start: false, running: true };
  const page = fakePage(state, {
    onCheck: () => { state.panel = APPROVED; }
  });
  const result = await verifyTask(page, task, 5000);
  assert.deepEqual(result, { outcome: 'verified' });
  assert.equal(page.clicks.filter(s => s.includes('data-go="apicheck"')).length, 1);
});
