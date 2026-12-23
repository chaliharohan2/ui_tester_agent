# Local AI UI Test Agent (Chrome Extension + Python Backend)

A Chrome Manifest V3 Side Panel extension powered by a local vLLM model (such as `cyankiwi/Qwen3.8-27B-AWQ-INT4`) and a Python agent backend. Open the side panel on any website, tell the agent what to test, and watch it inspect and interact with your live browser tab while reporting structured test points or asking you for any needed info.

## Architecture

- **Frontend (`extension/`)**: React + TypeScript + Vite Chrome MV3 Side Panel extension.
  - `sidepanel.html` + `src/sidepanel/`: Compact chat UI, live tool cards, screenshot evidence previews, interactive `ask_user` prompt cards, structured Test Report drawer (with Pass/Fail/Warning filters and Markdown export), Settings, and Session History.
  - `src/background/`: MV3 service worker. `session.ts` keeps one Chrome debugger session per test run (tested tab and the tabs it opens, JavaScript dialogs, network log, element numbers); `actions.ts` performs the actions with real mouse and keyboard input; `keys.ts` maps key names.
  - `src/content/content.ts`: Runs in every frame. Reads the page (including shadow DOM and icon labels), checks whether the mouse can actually reach an element, and reports what changed after each action. It never clicks or types by itself.
  - `src/content/page_monitor.ts`: Injected in the page `MAIN` world at `document_start` to capture console errors, uncaught JS exceptions, unhandled promise rejections, and failed `fetch`/`XHR` requests made before the debugger was attached.
- **Backend (`backend/`)**: Python (`aiohttp`, `httpx`, `sqlite3`) running on `http://127.0.0.1:8788`.
  - Streams local vLLM chat completions (supports native OpenAI tool calls + Qwen3 XML fallback parser + optional Qwen3 reasoning trace).
  - Bridges browser tool calls to the extension over SSE (`browser_action`) + `POST /api/browser-result/{id}`, and human-in-the-loop questions via `user_question` + `POST /api/questions/{id}`.
  - `safety.py` decides which actions need your permission (see below).
  - Persists sessions, messages, and test findings in SQLite (`data/ui_tests.db`).

## Quick Start

### 1. Configure `.env`

```bash
cp .env.example .env
```

Edit `.env` to point to your local vLLM server(s):

```dotenv
VLLM_SERVERS=Qwen-103=http://103.48.50.161:8000
VLLM_API_KEY=your-key-if-needed
BACKEND_HOST=127.0.0.1
BACKEND_PORT=8788
```

### 2. Start the Python Backend

```bash
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
.venv/bin/python backend/app.py
```

### 3. Build & Load the Chrome Extension

```bash
cd extension
npm install
npm run build
```

Then in Chrome (or Chromium / Brave / Edge):
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `extension/dist`
4. After every rebuild, press the reload button on the extension's card, then reload the site you are testing
5. Click the **Local AI UI Test Agent** icon in the toolbar to open the Side Panel alongside any website!

### 4. Try It on the Included Demo Site (Optional)

```bash
python3 -m http.server 4173 --directory demo_site
```

Open `http://127.0.0.1:4173`, open the extension side panel, and ask it to audit the page or test the signup & checkout flow!

## Attaching a Document (Optional)

Use **+ Attach document** above the message box to add `.md` or `.txt` files that explain the system: screens, rules, expected results, test data. Then type what to test as usual.

- The agent uses the documents as the expected behaviour and reports where the page differs. It still has to see a result on the page before logging a pass.
- Documents stay attached for the whole session, including follow-up messages, and come back when you reopen it. Remove one with ✕. A new session starts without documents.
- The limit is 100,000 characters for all documents together (roughly 40 pages). For PDF or Word files, save the text as `.txt` or `.md` first.
- Documents are saved unmasked in `data/ui_tests.db` and sent to the model server, so do not put real passwords in them.

## Safety

These rules are enforced by the backend, not left to the model:

- **Delete, pay, send and submit actions** ask for your permission first, with "Allow once", "Allow every … this run" and "Block". Any other reply, or no reply, counts as a refusal. In Settings you can switch to *never allow* (read-only testing) or *allow without asking* (only for disposable test data). Login and search forms do not ask.
- **Other sites**: the agent acts only on the site where the run starts. Add more hosts under *Allowed sites*, or approve them when asked.
- **Passwords** typed into password fields are masked in tool cards, the saved chat, findings and logs. The message in which *you* gave the password is saved as you typed it, so use test accounts.
- Risky actions are recognised by their wording, icons and context. An action with a misleading or non-English label can slip through, so avoid pointing the agent at production data.

While a run is active Chrome shows a bar saying the extension "started debugging this browser". That is how the agent gets real mouse and keyboard input. It goes away when the run ends; closing it yourself stops the run immediately. The agent cannot work on a tab controlled by another debugger extension.

### Chrome's "Change your password" warning

If a test account uses a common password, Chrome may show a data breach warning after login. It blocks all mouse and keyboard input to the page. The agent detects this and asks you to close the warning. To avoid it, turn off the password breach warning in Chrome's security settings for the profile you test with.

## Running Tests

```bash
# Python backend tests
.venv/bin/pytest

# React extension tests & typecheck/build
cd extension && npm test && npm run build
```
