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

- Selects available Instagram follow task through PR.SOCIAL website UI.
- Starts task, follows target only when not already followed.
- Treats Diikuti, Mengikuti, Following, Requested, and Diminta as completed Instagram state.
- Waits before PR.SOCIAL verification.
- Retries verification up to five times, only while task remains active.
- Moves to next task only after PR.SOCIAL no longer reports prior task as active.

Parameters

- --delay-ms: minimum delay between completed tasks. Minimum 2000. Recommended 60000 or higher.
- --verification-delay-ms: delay before each PR.SOCIAL verification attempt. Minimum 5000. Recommended 15000 or higher.

Test

  npm test
  node --check src/cli.js

Do not commit credentials, Chrome profile directories, cookies, session state, or .env files.
