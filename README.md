PR.SOCIAL CLI Worker

Requirements

- Node.js 20 or newer
- Google Chrome
- PR.SOCIAL and Instagram accounts logged in manually in Chrome

Install

  npm ci

Start Chrome with remote debugging

  "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\Users\user\AppData\Local\pr-social-chrome"

Log in manually to PR.SOCIAL and Instagram. Complete any CAPTCHA or security challenge yourself. Keep Chrome running.

Run worker

  node src/cli.js worker --cdp http://127.0.0.1:9222 --delay-ms 60000 --verification-delay-ms 15000

Behavior

- Selects a random available Instagram follow task through PR.SOCIAL website UI (never always the top one).
- Matches PR.SOCIAL UI labels in both English and Indonesian (Start/Mulai, Check my follow/Periksa follow saya, Task in progress/Sedang dikerjakan).
- Skips tasks that are not follow tasks, have no target, or have 0 places left.
- Reads the site's own answer when taking a task: if the last place was just taken, the task was
  closed, or it is already claimed, that id is blacklisted for a while and another task is picked.
- Never treats silence as success: after clicking Start it waits for the site's verdict (the panel
  switching to the running task, or a refusal) before opening Instagram. If the answer never
  arrives, the panel is closed and the id blacklisted instead of following on a task that is not
  ours; verification also bails out when the panel shows the task was never taken, instead of
  waiting for a check button that will never appear.
- If a task is still in progress from an earlier run, it is finished from My tasks first.
- Starts task, follows target only when not already followed.
- Treats Diikuti, Mengikuti, Following, Requested, and Diminta as completed Instagram state.
- Waits a randomized delay before each PR.SOCIAL verification attempt and reads the site's answer
  (paid, sent for review, too fast, busy, follow not found, rejected, closed) instead of guessing.
- Retries verification up to nine times while the task stays active.
- Every wait is humanized: delays are randomized around the configured value, plus an occasional
  longer break, so a run does not behave like a metronome.
- Small pauses run between tasks and before every verification attempt. On top of that, after a
  random 25-50 completed tasks the worker rests for a random 2-5 minutes (the count lives in
  worker-state.json, so restarting the worker does not reset it).
- Site limits (hourly/daily), a paused network or a restricted account pause task taking instead of
  failing in a loop.
- Never steals focus: the worker reuses one Instagram tab and navigates it instead of opening or
  switching tabs, because tab creation/switching makes the browser request window activation and
  yank the user to the browser's workspace (Omarchy sets misc:focus_on_activate = true). All tabs
  are created once at startup; mid-run only page navigation happens, which never activates a window.

Parameters

- --delay-ms: minimum delay between completed tasks. Minimum 2000. Recommended 60000 or higher.
  Each pause is this value plus a random tail (10-50%) and a 15% chance of an extra 15-60 s break.
  To swap the recommendation for your own measured pace, see "Measure your own pacing" below.
- --verification-delay-ms: delay before each PR.SOCIAL verification attempt. Minimum 5000.
  Recommended 15000 or higher. Randomized by about -25% to +70%.
- --max-tasks: stop after that many completed tasks. 0 (default) runs until stopped. Useful for a
  controlled test run: node src/cli.js worker --cdp http://127.0.0.1:9222 --max-tasks 1
- Long break: after every 25-50 completed tasks (a fresh random count is drawn after each break)
  the worker rests for a random 2-5 minutes. The counter is persisted in worker-state.json.

Measure your own pacing

The built-in delays are only a guess until they are matched to you. Stop the worker, then
record yourself doing tasks by hand:

  node src/cli.js record --cdp http://127.0.0.1:9222

Do about 10 tasks manually: open a task, Start, follow on Instagram, Check my follow, wait
for the result. Keep the PR.SOCIAL task panel visible until the result appears, because that
result text is what marks the task finished. Press Ctrl+C to stop; the events are appended
to ~/.pr-social-cli/recordings/rec-*.jsonl (use --out <file> to choose the file).

Then analyze the recording:

  node src/cli.js report

report prints your average pauses (finished -> next task opened/started, start -> follow,
follow -> first check, gaps between repeated checks, last check -> result, whole task) and
the exact worker flags that reproduce them:

  node src/cli.js worker --cdp http://127.0.0.1:9222 --delay-ms <yours> --verification-delay-ms <yours>

- Stop the worker while recording, otherwise its clicks are counted as yours.
- Only clicks on pr.social and instagram.com are recorded; every other tab is ignored.
- report reads the newest recording, or pass a file: node src/cli.js report <file>.
- Suggested values sit below the worker's floors (2000 ms / 5000 ms) when you are faster
  than that; the report says so and uses the floor.

Test

  npm test
  node --check src/cli.js
