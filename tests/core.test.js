const assert = require('node:assert/strict');
const { parseCookieJson, selectInstagramFollowTask, computeWait } = require('../src/core');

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
