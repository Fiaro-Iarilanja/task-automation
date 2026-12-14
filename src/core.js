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

// ---------- human-like randomness -------------------------------------------------------
function randInt(min, max, rng = Math.random) {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  if (hi <= lo) return lo;
  return lo + Math.floor(rng() * (hi - lo + 1));
}
// Random wait around a base: never shorter than base*(1-down), never longer than base*(1+up).
function humanWait(ms, rng = Math.random, down = 0.3, up = 0.6) {
  const base = Math.max(0, Number(ms) || 0);
  return Math.max(0, base + randInt(-Math.round(base * down), Math.round(base * up), rng));
}
function chance(p, rng = Math.random) {
  return rng() < p;
}

// ---------- task rows ------------------------------------------------------------------
// "9,436 left" / "175K left" on a list row, "PLACES LEFT\n13,563" in the detail pane,
// Indonesian "{n} tersisa" / "Sisa slot".
function parsePlacesLeft(text) {
  const raw = String(text || '');
  let m = raw.match(/(\d[\d.,]*)\s*([KMB])?\s*(?:left|tersisa)\b/i);
  if (!m) m = raw.match(/(?:places?\s*left|sisa\s*slot)\s*[:\n]*\s*(\d[\d.,]*)\s*([KMB])?/i);
  if (!m) return null;
  const digits = m[1].replace(/[^\d]/g, '');
  if (!digits) return null;
  let n = Number(digits);
  const suffix = String(m[2] || '').toUpperCase();
  if (suffix === 'K') n *= 1e3;
  else if (suffix === 'M') n *= 1e6;
  else if (suffix === 'B') n *= 1e9;
  return n;
}
// Row labels are "Follow on Instagram …" / "Ikuti di Instagram …"; anything else
// (Like, Comment, Retweet, …) is not a follow task and must be skipped.
function isFollowLabel(text) {
  return /^(follow|ikuti)\b/i.test(String(text || '').trim());
}
function classifyTaskRow(row) {
  if (!row || typeof row !== 'object') return { ok: false, reason: 'invalid' };
  if (String(row.network || '').toLowerCase() !== 'instagram') return { ok: false, reason: 'not-instagram' };
  if (String(row.action || '').toLowerCase() !== 'follow') return { ok: false, reason: 'not-follow' };
  if (!row.target) return { ok: false, reason: 'no-target' };
  if (!isFollowLabel(row.text)) return { ok: false, reason: 'not-follow' };
  const places = parsePlacesLeft(row.text);
  if (places !== null && places <= 0) return { ok: false, reason: 'exhausted' };
  return { ok: true, reason: '' };
}

// ---------- dead task blacklist ---------------------------------------------------------
const DEAD_TTL = {
  taken: 8 * 60e3,        // someone grabbed the last place
  closed: 8 * 60e3,       // finished or removed a moment ago
  gone: 8 * 60e3,         // disappeared from the feed between scan and click
  claimed: 30 * 60e3,     // already taken by this account
  exhausted: 30 * 60e3,   // 0 places left
  'not-follow': 60 * 60e3,
  rejected: 60 * 60e3,
  'no-attempts': 60 * 60e3,
  attempts: 60 * 60e3,
  cooldown: 60e3,
  error: 3 * 60e3,
  default: 5 * 60e3
};
function markDead(state, id, kind, now = Date.now()) {
  if (id === null || id === undefined || id === '') return;
  if (!state || typeof state !== 'object') return;
  if (!state.dead || typeof state.dead !== 'object') state.dead = {};
  const key = String(id);
  const ttl = DEAD_TTL[String(kind || 'error')] || DEAD_TTL.default;
  state.dead[key] = { kind: String(kind || 'error'), until: now + ttl };
}
function pruneDead(state, now = Date.now()) {
  if (!state || !state.dead) return;
  for (const [id, entry] of Object.entries(state.dead)) {
    if (!entry || typeof entry.until !== 'number' || entry.until <= now) delete state.dead[id];
  }
}
function isDead(state, id, now = Date.now()) {
  const entry = state && state.dead && state.dead[String(id)];
  return !!(entry && typeof entry.until === 'number' && entry.until > now);
}
function summarizeRows(rows, state, now = Date.now()) {
  const eligible = [];
  const skipped = {};
  const count = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };
  for (const row of Array.isArray(rows) ? rows : []) {
    const verdict = classifyTaskRow(row);
    if (!verdict.ok) { count(verdict.reason); continue; }
    if (isDead(state, row.id, now)) { count('blacklisted'); continue; }
    eligible.push(row);
  }
  return { eligible, skipped };
}
// Random pick among eligible rows, so the worker does not always take the top one.
function pickTask(rows, state, now = Date.now(), rng = Math.random) {
  const { eligible } = summarizeRows(rows, state, now);
  if (!eligible.length) return null;
  return eligible[randInt(0, eligible.length - 1, rng)];
}

// ---------- structured long break -------------------------------------------------------
// Small pauses happen between every task and before every verification attempt.
// On top of that, after a random number of completed tasks (25-50, redrawn after
// each break) the worker takes a real rest of 2-5 minutes.
// The count lives in the worker state, so a restart does not reset it.
// Mutates state.tasksSinceLongBreak / state.longBreakEvery and returns whether
// a break is due now, plus its length in ms.
function noteCompletedTask(state, rng = Math.random) {
  if (!state || typeof state !== 'object') return { due: false, tasks: 0, every: 0, ms: 0 };
  if (!state.longBreakEvery || state.longBreakEvery < 25 || state.longBreakEvery > 50) {
    state.longBreakEvery = randInt(25, 50, rng);
  }
  state.tasksSinceLongBreak = (state.tasksSinceLongBreak || 0) + 1;
  const tasks = state.tasksSinceLongBreak;
  const every = state.longBreakEvery;
  if (tasks < every) return { due: false, tasks, every, ms: 0 };
  const ms = randInt(120000, 300000, rng); // 2-5 minutes
  state.tasksSinceLongBreak = 0;
  state.longBreakEvery = randInt(25, 50, rng);
  return { due: true, tasks, every, ms };
}

// ---------- site messages (English + Indonesian) ----------------------------------------
const START_ERRORS = [
  ['taken', /all places are taken|someone took the last place|task is fully claimed|semua slot sudah terisi|slot terakhir baru saja diambil|все места заняты/i],
  ['closed', /this task is closed|it was finished or removed|task not found|no longer available|tugas ini sudah ditutup|tugas ini tidak lagi tersedia|tugas tidak ditemukan/i],
  ['claimed', /you already took this task|you already claimed this task|anda sudah mengambil tugas ini/i],
  ['in-progress', /you have another task in progress|you already have an active task|finish .{0,3} or cancel it|tugas sedang dikerjakan|sudah ada tugas/i],
  ['cooldown', /a short pause between tasks|the button will be ready|please wait \d+\s*s before taking|start in \d|mulai dalam \d|jeda singkat/i],
  ['daily', /daily limit reached|daily task limit|batas harian/i],
  ['hourly', /hourly limit reached|batas per jam/i],
  ['no-account', /no \w+ account is linked|need an approved|link one in your profile/i],
  ['pick-account', /choose account|pilih akun|select which .* account/i],
  ['not-main', /one account per network|tasks go to /i],
  ['restricted', /your account is restricted|account_restricted/i],
  ['network-paused', /tasks are paused until|follows sent from your account were not made/i],
  ['level', /higher social score level|tasks are closed for now|level social score/i],
  ['attempts', /no attempts left|maximum attempts reached|rejected \d+ times|ditutup untuk anda/i],
  ['own-order', /this is your own order|pesanan anda sendiri/i],
  ['server', /could not start the task|server error|network error|check your connection/i]
];
const CHECK_RESULTS = [
  ['approved', /confirmed\.?\s*the reward is on your balance|the reward is on your balance|terkonfirmasi\.?\s*bayaran sudah masuk|\bpaid\b|\bdibayar\b/i],
  ['review', /sent for review|on review|waiting for a decision|dikirim untuk ditinjau|sedang ditinjau|menunggu keputusan/i],
  ['no-attempts', /no attempts left|maximum attempts reached/i],
  ['not-found', /could not find your follow|cannot find your follow|tidak (?:dapat|bisa) menemukan follow/i],
  ['rejected', /could not confirm your follow|task was not approved|\brejected\b|\bditolak\b/i],
  ['too-fast', /a little too fast|too fast|please wait a few seconds|terlalu cepat|tunggu beberapa detik/i],
  ['busy', /the check is busy|verification service is busy|sistem pemeriksaan sedang sibuk/i],
  ['checking', /checking…|still checking|checking your follow|memeriksa…|masih diperiksa/i],
  ['closed', /this task is closed|no longer active|task not found|sudah ditutup|sudah tidak aktif/i],
  ['pending', /task in progress|in progress|tugas sedang dikerjakan|sedang dikerjakan/i]
];
function classifyBy(table, text) {
  const raw = String(text || '');
  if (!raw) return null;
  for (const [code, pattern] of table) if (pattern.test(raw)) return code;
  return null;
}
function classifyStartError(text) { return classifyBy(START_ERRORS, text); }
function classifyCheckResult(text) { return classifyBy(CHECK_RESULTS, text); }
// Detail pane of an open task: heading tells the kind, "PLACES LEFT" tells availability.
function classifyDetail(text) {
  const raw = String(text || '').trim();
  const head = raw.split('\n')[0].trim();
  return { follow: isFollowLabel(head), places: parsePlacesLeft(raw), head };
}

module.exports = {
  parseCookieJson, selectInstagramFollowTask, computeWait, readState, writeState, sleep, targetFromTask,
  randInt, humanWait, chance,
  parsePlacesLeft, isFollowLabel, classifyTaskRow, summarizeRows, pickTask, noteCompletedTask,
  markDead, pruneDead, isDead,
  classifyStartError, classifyCheckResult, classifyDetail
};
