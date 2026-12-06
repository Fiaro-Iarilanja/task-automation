const fs = require('node:fs');
const path = require('node:path');

function parseCookieJson(input) {
  let value;
  try { value = JSON.parse(input); } catch { throw new Error('Cookie JSON is invalid'); }
  if (!Array.isArray(value)) throw new Error('Cookie JSON must be an array');
  for (const c of value) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') {
      throw new Error('Each cookie needs string name and value');
    }
  }
  return value;
}

function selectInstagramFollowTask(tasks) {
  if (!Array.isArray(tasks)) return null;
  return tasks.find(t => String(t.network || t.net || '').toLowerCase() === 'instagram' &&
    String(t.action || t.kind || '').toLowerCase() === 'follow') || null;
}

function computeWait(lastCompletedAt, delayMs, now = Date.now()) {
  if (!lastCompletedAt) return 0;
  return Math.max(0, Number(delayMs) - (now - Number(lastCompletedAt)));
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return {}; }
}
function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function targetFromTask(task) {
  return task.url || task.link || task.target || task.username || task.account || null;
}
module.exports = { parseCookieJson, selectInstagramFollowTask, computeWait, readState, writeState, sleep, targetFromTask };
