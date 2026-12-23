# Local AI UI Test Agent (Chrome Extension + Python Backend)

A Chrome Manifest V3 Side Panel extension powered by a local vLLM model (such as `cyankiwi/Qwen3.8-27B-AWQ-INT4`) and a Python agent backend. Open the side panel on any website, tell the agent what to test, and watch it inspect and interact with your live browser tab while reporting structured test points or asking you for any needed info.

## Architecture

- **Frontend (`extension/`)**: React + TypeScript + Vite Chrome MV3 Side Panel extension.
  - `sidepanel.html` + `src/sidepanel/`: Compact chat UI, live tool cards, screenshot evidence previews, interactive `ask_user` prompt cards, structured Test Report drawer (with Pass/Fail/Warning filters and Markdown export), Settings, and Session History.
  - `src/background/background.ts`: MV3 service worker routing browser actions to the locked active tab, handling navigation/reloads/screenshots, and injecting scripts on demand.
  - `src/content/content.ts`: Indexed DOM/accessibility snapshotter (`[1]`, `[2]`, …), React/Vue/Angular-safe input & click dispatcher, live element highlight overlay, CSS/visibility/occlusion inspector, and automated layout & accessibility audit.
  - `src/content/page_monitor.ts`: Injected in the page `MAIN` world at `document_start` to capture `console.error`, `console.warn`, uncaught JS exceptions, unhandled promise rejections, and failed `fetch`/`XHR` requests (4xx/5xx/network errors).
- **Backend (`backend/`)**: Python (`aiohttp`, `httpx`, `sqlite3`) running on `http://127.0.0.1:8788`.
  - Streams local vLLM chat completions (supports native OpenAI tool calls + Qwen3 XML fallback parser + optional Qwen3 reasoning trace).
  - Bridges browser tool calls to the extension over SSE (`browser_action`) + `POST /api/browser-result/{id}`, and human-in-the-loop questions via `user_question` + `POST /api/questions/{id}`.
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
4. Click the **Local AI UI Test Agent** icon in the toolbar to open the Side Panel alongside any website!

### 4. Try It on the Included Demo Site (Optional)

```bash
python3 -m http.server 4173 --directory demo_site
```

Open `http://127.0.0.1:4173`, open the extension side panel, and ask it to audit the page or test the signup & checkout flow!

## Running Tests

```bash
# Python backend tests
.venv/bin/pytest

# React extension tests & typecheck/build
cd extension && npm test && npm run build
```
