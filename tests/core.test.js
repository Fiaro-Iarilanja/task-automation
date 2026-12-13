const assert = require('node:assert/strict');
const core = require('../src/core');
const { parseCookieJson, selectInstagramFollowTask, computeWait } = core;

function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`); }
  catch (e) { console.error(`not ok - ${name}`); throw e; }
}

test('parses Playwright cookie array and rejects malformed input', () => {
  const cookies = parseCookieJson('[{"name":"sid","value":"x","domain":"pr.social","path":"/"}]');
  assert.equal(cookies[0].name, 'sid');
  assert.throws(() => parseCookieJson('{}'), /array/);
});

test('selects Instagram follow task only', () => {
  const tasks = [
    { id: '1', network: 'youtube', action: 'subscribe' },
    { id: '2', network: 'instagram', action: 'follow', target: 'https://instagram.com/example' },
    { id: '3', network: 'instagram', action: 'like' }
  ];
  assert.equal(selectInstagramFollowTask(tasks).id, '2');
});

test('wait is based on last completed task and minimum delay', () => {
  const now = 10000;
  assert.equal(computeWait(9000, 2000, now), 1000);
  assert.equal(computeWait(7000, 2000, now), 0);
});

// Deterministic rng so the randomised parts can be asserted exactly.
function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

test('parses places left from list rows and the detail pane', () => {
  const { parsePlacesLeft } = core;
  assert.equal(parsePlacesLeft('Follow on Instagram\n@x\n · 9,436 left\n$0.0024'), 9436);
  assert.equal(parsePlacesLeft('Follow on Instagram @x · 175K left $0.0021'), 175000);
  assert.equal(parsePlacesLeft('Follow on Instagram @x · 0 left $0.0021'), 0);
  assert.equal(parsePlacesLeft('Follow on Instagram\n@x\n · 1.234 tersisa\n$0.0024'), 1234);
  assert.equal(parsePlacesLeft('Follow on Instagram\n@x\nPLACES LEFT\n13,563\nStart · $0.0024'), 13563);
  assert.equal(parsePlacesLeft('No numbers here'), null);
});

test('classifies rows: only live Instagram follow tasks are eligible', () => {
  const { classifyTaskRow } = core;
  const follow = { id: '1', network: 'instagram', action: 'follow', target: '@x', text: 'Follow on Instagram @x · 500 left $0.002' };
  assert.deepEqual(classifyTaskRow(follow), { ok: true, reason: '' });
  assert.equal(classifyTaskRow({ ...follow, network: 'twitter' }).reason, 'not-instagram');
  assert.equal(classifyTaskRow({ ...follow, action: 'like' }).reason, 'not-follow');
  assert.equal(classifyTaskRow({ ...follow, text: 'Like on Instagram @x · 500 left $0.002' }).reason, 'not-follow');
  assert.equal(classifyTaskRow({ ...follow, text: 'Follow on Instagram @x · 0 left $0.002' }).reason, 'exhausted');
  assert.equal(classifyTaskRow({ ...follow, target: '' }).reason, 'no-target');
  assert.equal(classifyTaskRow(null).reason, 'invalid');
});

test('blacklist keeps taken and closed tasks out until their TTL passes', () => {
  const { summarizeRows, pickTask, markDead, pruneDead, isDead } = core;
  const rows = [
    { id: 'a', network: 'instagram', action: 'follow', target: '@a', text: 'Follow on Instagram @a · 10 left $0.002' },
    { id: 'b', network: 'instagram', action: 'follow', target: '@b', text: 'Follow on Instagram @b · 10 left $0.002' },
    { id: 'c', network: 'instagram', action: 'like', target: '@c', text: 'Like on Instagram @c · 10 left $0.002' }
  ];
  const now = 1000;
  const state = {};
  markDead(state, 'a', 'taken', now);
  assert.equal(isDead(state, 'a', now), true);
  assert.equal(isDead(state, 'a', now + 9 * 60e3), false, 'taken expires after 8 minutes');
  const summary = summarizeRows(rows, state, now);
  assert.deepEqual(summary.eligible.map(r => r.id), ['b']);
  assert.equal(summary.skipped.taken, undefined);
  assert.equal(summary.skipped.blacklisted, 1);
  assert.equal(summary.skipped['not-follow'], 1);
  // deterministic pick from the single eligible row
  assert.equal(pickTask(rows, state, now, seeded(7)).id, 'b');
  // once expired the row becomes selectable again
  pruneDead(state, now + 9 * 60e3);
  assert.deepEqual(summarizeRows(rows, state, now + 9 * 60e3).eligible.map(r => r.id), ['a', 'b']);
});

test('pickTask chooses randomly instead of always the top row', () => {
  const { pickTask } = core;
  const rows = ['a', 'b', 'c', 'd'].map(id => ({
    id, network: 'instagram', action: 'follow', target: `@${id}`, text: `Follow on Instagram @${id} · 10 left $0.002`
  }));
  assert.equal(pickTask(rows, {}, 0, () => 0).id, 'a');
  assert.equal(pickTask(rows, {}, 0, () => 0.999).id, 'd');
  const rng = seeded(42);
  const picks = new Set(Array.from({ length: 50 }, () => pickTask(rows, {}, 0, rng).id));
  assert.ok(picks.size > 1, 'different draws must reach different rows');
  assert.equal(pickTask([{ id: 'x', network: 'instagram', action: 'like', text: 'Like' }], {}, 0, seeded(1)), null);
});

test('humanWait stays inside the randomized band', () => {
  const { humanWait } = core;
  assert.equal(humanWait(10000, () => 0, 0.3, 0.6), 7000);
  assert.equal(humanWait(10000, () => 0.9999, 0.3, 0.6), 16000);
  for (let i = 0; i < 200; i++) {
    const v = humanWait(15000, seeded(i), 0.3, 0.6);
    assert.ok(v >= 10500 && v <= 24000, `out of band: ${v}`);
  }
  assert.equal(humanWait(0, () => 0.5), 0);
});

test('recognises start errors that mean the task cannot be taken', () => {
  const { classifyStartError } = core;
  const cases = [
    ['All places are taken', 'taken'],
    ['Someone took the last place a moment ago.', 'taken'],
    ['Semua slot sudah terisi', 'taken'],
    ['This task is closed', 'closed'],
    ['It was finished or removed a moment ago.', 'closed'],
    ['You already took this task', 'claimed'],
    ['You have another task in progress', 'in-progress'],
    ['A short pause between tasks', 'cooldown'],
    ['Start in 0:07', 'cooldown'],
    ['Hourly limit reached', 'hourly'],
    ['Daily limit reached', 'daily'],
    ['No attempts left', 'attempts'],
    ['Your account is restricted', 'restricted'],
    ['Choose account — Select which Instagram account to use for this task', 'pick-account']
  ];
  for (const [text, expected] of cases) {
    assert.equal(classifyStartError(text), expected, `for: ${text}`);
  }
  // a healthy task detail must not look like an error
  const detail = 'Follow on Instagram\n@fotografiarte2\nREWARD\n$0.0024\nACCOUNT\n@awk.wardfellow86\nPLACES LEFT\n13,563\nOpen the profile and follow it\nThe link opens after you start.\nConfirm your follow\nWe check it by ourselves. No screenshot is needed.\nStart · $0.0024';
  assert.equal(classifyStartError(detail), null);
});

test('recognises verification answers', () => {
  const { classifyCheckResult } = core;
  const cases = [
    ['Confirmed. The reward is on your balance.', 'approved'],
    ['Paid', 'approved'],
    ['Terkonfirmasi. Bayaran sudah masuk ke saldo Anda.', 'approved'],
    ['Sent for review', 'review'],
    ['On review', 'review'],
    ['A little too fast', 'too-fast'],
    ['The check is busy', 'busy'],
    ['Still checking', 'checking'],
    ['We could not find your follow from @acc', 'not-found'],
    ['We could not confirm your follow', 'rejected'],
    ['No attempts left', 'no-attempts'],
    ['This task is closed', 'closed'],
    ['Task in progress', 'pending']
  ];
  for (const [text, expected] of cases) {
    assert.equal(classifyCheckResult(text), expected, `for: ${text}`);
  }
  // the panel before pressing check must not read as any result
  const before = 'Follow on Instagram\n@x\nPLACES LEFT\n9,436\nOpen the profile and follow it\nConfirm your follow\nCheck my follow\nCancel task';
  assert.equal(classifyCheckResult(before), null);
});

test('reads the task detail pane: kind and availability', () => {
  const { classifyDetail } = core;
  const follow = classifyDetail('Follow on Instagram\n@x\nPLACES LEFT\n13,563\nConfirm your follow\nStart · $0.0024');
  assert.equal(follow.follow, true);
  assert.equal(follow.places, 13563);
  const like = classifyDetail('Like on Instagram\n@x\nPLACES LEFT\n0\nConfirm your like\nStart · $0.0024');
  assert.equal(like.follow, false);
  assert.equal(like.places, 0);
  assert.equal(classifyDetail('').follow, false);
});
