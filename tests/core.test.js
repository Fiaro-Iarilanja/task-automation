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

test('start verdict needs a positive sign; silence is only pending', () => {
  const { classifyStartState } = core;
  const idlePanel = 'Follow on Instagram\n@dr.shankar_iyer\nREWARD\n$0.002\nACCOUNT\n@awk.wardfellow86\nPLACES LEFT\n3,000\nOpen the profile and follow it\nThe link opens after you start.\nConfirm your follow\nWe check it by ourselves. No screenshot is needed.\nStart · $0.002';
  const runningPanel = 'Follow on Instagram In progress @nnauto.ua REWARD $0.0023 ACCOUNT @awk.wardfellow86 STARTED Today 16:44 Open the profile and follow it www.instagram.com/nnauto.ua Confirm your follow We check it by ourselves. No screenshot is needed. Check my follow Cancel task Link does not work';
  const takenPanel = 'Follow on Instagram\nAll places are taken\nSomeone took the last place a moment ago.\nNext task';
  // the panel still offers Start after the click: a slow site, never success
  assert.equal(classifyStartState(idlePanel, false), 'pending');
  assert.equal(classifyStartState('', false), 'pending');
  // positive signs: the running panel heading or its check/cancel buttons
  assert.equal(classifyStartState(runningPanel, false), 'started');
  assert.equal(classifyStartState(idlePanel, true), 'started');
  // a refusal wins even over a stale running sign
  assert.equal(classifyStartState(takenPanel, true), 'taken');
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

test('long break comes due after a random 25-50 completed tasks and lasts 2-5 minutes', () => {
  const { noteCompletedTask } = core;
  const rng = seeded(3);
  const state = {};

  const first = noteCompletedTask(state, rng);
  assert.equal(first.due, false, 'first task is never enough');
  assert.equal(first.tasks, 1);
  assert.ok(first.every >= 25 && first.every <= 50, `plan out of band: ${first.every}`);

  // count up to one before the planned number: never due
  // (the first call already counted task 1, so this needs every - 2 more)
  for (let i = 1; i < first.every - 1; i++) {
    const r = noteCompletedTask(state, rng);
    assert.equal(r.due, false, `due too early at ${r.tasks}/${r.every}`);
  }

  // the next completed task is due, inside the 2-5 minute band, and resets the cycle
  const due = noteCompletedTask(state, rng);
  assert.equal(due.due, true);
  assert.equal(due.tasks, due.every);
  assert.ok(due.ms >= 120000 && due.ms <= 300000, `break out of band: ${due.ms}`);
  assert.equal(state.tasksSinceLongBreak, 0, 'counter resets after a break');
  assert.ok(state.longBreakEvery >= 25 && state.longBreakEvery <= 50, 'new plan is redrawn in band');

  // across many cycles every break stays in band and the counter never exceeds the plan
  let breaks = 0;
  for (let i = 0; i < 2000; i++) {
    const r = noteCompletedTask(state, rng);
    assert.ok(r.tasks <= r.every, `counter ran past the plan: ${r.tasks}/${r.every}`);
    if (r.due) {
      breaks += 1;
      assert.ok(r.ms >= 120000 && r.ms <= 300000, `break out of band: ${r.ms}`);
      assert.equal(state.tasksSinceLongBreak, 0);
      assert.ok(state.longBreakEvery >= 25 && state.longBreakEvery <= 50);
    }
  }
  assert.ok(breaks >= 20, `expected many cycles in 2000 tasks, got ${breaks}`);

  // a corrupt plan from an old state file is replaced, not trusted
  const bad = { longBreakEvery: 3, tasksSinceLongBreak: 2 };
  const fixed = noteCompletedTask(bad, rng);
  assert.ok(fixed.every >= 25 && fixed.every <= 50, `corrupt plan not replaced: ${fixed.every}`);
});

test('classifyRecordEvent maps recorded clicks to task actions', () => {
  const { classifyRecordEvent } = core;
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', dataGo: 'start' }), 'task-start');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', dataGo: 'apicheck' }), 'verify-submit');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', dataGo: 'cancel' }), 'task-cancel');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', dataGo: 'next', text: 'Next task' }), 'task-open');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', cls: 'trow wide' }), 'task-open');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', dataRow: '42' }), 'task-open');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', cls: 'ov xbtn' }), 'detail-close');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://www.instagram.com/x/', tag: 'button', text: 'Follow' }), 'ig-follow');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://www.instagram.com/x/', tag: 'button', text: 'Ikuti' }), 'ig-follow');
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://www.instagram.com/x/', tag: 'button', aria: 'Following' }), 'ig-follow');
  // clicks that are not part of a task stay out
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://pr.social/tasks', text: 'Tasks' }), null);
  assert.equal(classifyRecordEvent({ type: 'click', url: 'https://www.instagram.com/', tag: 'button', text: 'Search' }), null);
  assert.equal(classifyRecordEvent({ type: 'panel', url: 'https://pr.social/', text: 'Paid' }), null);
  assert.equal(classifyRecordEvent(null), null);
});

test('analyzeRecording measures the pauses of a manual session', () => {
  const T = 1000000;
  const at = (t, e) => ({ t: T + t, ...e });
  const events = [
    at(0, { type: 'page', url: 'https://pr.social/tasks' }),
    // a stray result before any task was started must not count as a completion
    at(2000, { type: 'panel', url: 'https://pr.social/tasks', text: 'Paid' }),
    // task 1: open at +5 s, start at +7 s, follow at +12 s, two checks, approved at +48 s
    at(5000, { type: 'click', url: 'https://pr.social/tasks', cls: 'trow', dataRow: 'a' }),
    at(7000, { type: 'click', url: 'https://pr.social/tasks', dataGo: 'start' }),
    at(12000, { type: 'click', url: 'https://www.instagram.com/a/', tag: 'button', text: 'Follow' }),
    at(30000, { type: 'click', url: 'https://pr.social/tasks', dataGo: 'apicheck' }),
    at(33000, { type: 'panel', url: 'https://pr.social/tasks', text: 'A little too fast' }),
    at(45000, { type: 'click', url: 'https://pr.social/tasks', dataGo: 'apicheck' }),
    at(48000, { type: 'panel', url: 'https://pr.social/tasks', text: 'Confirmed. The reward is on your balance.' }),
    // 40 s of rest, then task 2: open at +88 s, start at +91 s, followed by +95 s, sent for review
    at(88000, { type: 'click', url: 'https://pr.social/tasks', cls: 'trow', dataRow: 'b' }),
    at(91000, { type: 'click', url: 'https://pr.social/tasks', dataGo: 'start' }),
    at(95000, { type: 'click', url: 'https://www.instagram.com/b/', tag: 'button', text: 'Ikuti' }),
    at(100000, { type: 'click', url: 'https://pr.social/tasks', dataGo: 'apicheck' }),
    at(103000, { type: 'toast', url: 'https://pr.social/tasks', text: 'Sent for review' })
  ];
  const analysis = core.analyzeRecording(events);
  assert.equal(analysis.events, events.length);
  assert.equal(analysis.completed, 2);
  assert.equal(analysis.abandoned, 0);
  const m = analysis.metrics;
  // rest after task 1: finished at +48 s, next open at +88 s, next start at +91 s
  assert.equal(m.pauseToNextOpen.count, 1);
  assert.equal(m.pauseToNextOpen.median, 40000);
  assert.equal(m.pauseToNextStart.median, 43000);
  // start -> follow: 5 s and 4 s
  assert.equal(m.startToFollow.count, 2);
  assert.equal(m.startToFollow.min, 4000);
  assert.equal(m.startToFollow.max, 5000);
  assert.equal(m.startToFollow.mean, 4500);
  // follow -> first check: 18 s and 5 s
  assert.equal(m.followToVerify.count, 2);
  assert.equal(m.followToVerify.min, 5000);
  assert.equal(m.followToVerify.max, 18000);
  // one retry in task 1: 15 s between the two checks
  assert.equal(m.verifyRetryGap.count, 1);
  assert.equal(m.verifyRetryGap.median, 15000);
  // last check -> result: 3 s in both tasks
  assert.equal(m.verifyToResult.count, 2);
  assert.equal(m.verifyToResult.median, 3000);
  // whole task: 41 s and 12 s
  assert.equal(m.taskDuration.count, 2);
  assert.equal(m.taskDuration.min, 12000);
  assert.equal(m.taskDuration.max, 41000);
});

test('statSummary reports count, min, median, mean, p90 and max', () => {
  const { statSummary } = core;
  assert.deepEqual(statSummary([]), { count: 0, min: 0, median: 0, mean: 0, p90: 0, max: 0 });
  const five = statSummary([10, 20, 30, 40, 50]);
  assert.equal(five.count, 5);
  assert.equal(five.min, 10);
  assert.equal(five.median, 30);
  assert.equal(five.mean, 30);
  assert.equal(five.p90, 46);
  assert.equal(five.max, 50);
  const two = statSummary([4000, 5000]);
  assert.equal(two.median, 4500);
  assert.equal(two.mean, 4500);
  // junk values are dropped, not counted
  assert.equal(statSummary([10, NaN, 20]).count, 2);
});

test('suggestDelays turns measured medians into worker flags', () => {
  const { suggestDelays } = core;
  const measured = { metrics: {
    pauseToNextOpen: { count: 5, median: 40000 },
    followToVerify: { count: 5, median: 18000 }
  } };
  const flags = suggestDelays(measured);
  assert.equal(flags.delayMs, 30000, 'base absorbs the +10-50% tail (median +30%) and ~1 s jitter');
  assert.equal(flags.verificationDelayMs, 14694, 'base absorbs the -25%..+70% spread (median +22.5%)');
  // faster than the worker allows: floors win and the report says so
  const tooFast = { metrics: {
    pauseToNextOpen: { count: 3, median: 1500 },
    followToVerify: { count: 3, median: 3000 }
  } };
  const floored = suggestDelays(tooFast);
  assert.equal(floored.delayMs, 2000);
  assert.equal(floored.verificationDelayMs, 5000);
  assert.ok(floored.notes.some(note => /slower than you/.test(note)), `missing floor note: ${floored.notes.join(' | ')}`);
  // nothing usable recorded yet
  const empty = suggestDelays({ metrics: {} });
  assert.equal(empty.delayMs, null);
  assert.equal(empty.verificationDelayMs, null);
  assert.ok(empty.notes.length > 0);
  // no "finished -> next opened" samples (session only used Next task):
  // the start-based pause is used instead
  const noOpens = suggestDelays({ metrics: {
    pauseToNextOpen: { count: 0, median: 0 },
    pauseToNextStart: { count: 4, median: 6500 },
    followToVerify: { count: 4, median: 3200 }
  } });
  assert.equal(noOpens.delayMs, 4231, 'falls back to finished -> next started');
  assert.equal(noOpens.verificationDelayMs, 5000, '3200 ms / 1.225 is under the floor');
});
