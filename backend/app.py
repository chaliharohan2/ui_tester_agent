#!/usr/bin/env python3
"""Local Python backend server for the AI UI Testing Chrome Extension.

Runs on http://127.0.0.1:8788 by default.
- POST /api/chat streams an agent turn as Server-Sent Events (SSE).
- Browser tool calls are emitted as ``browser_action`` SSE events; the extension executes
  them in the active tab and POSTs results to /api/browser-result/{request_id}.
- ``ask_user`` calls emit ``user_question`` SSE events; the user answers in the Side Panel
  and POSTs to /api/questions/{request_id}.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import httpx  # noqa: E402
from aiohttp import web  # noqa: E402
from dotenv import load_dotenv  # noqa: E402

load_dotenv(REPO_ROOT / ".env")

from backend.agent import RunEnv, run_turn  # noqa: E402
from backend.bridge import BrowserBridge, QuestionBroker  # noqa: E402
from backend.db import Database  # noqa: E402
from backend.llm import LLMConfig, vllm_server, vllm_servers  # noqa: E402
from backend.safety import RunState, SafetyPolicy  # noqa: E402
from backend.tools import TOOLS  # noqa: E402

HOST = os.environ.get("BACKEND_HOST", "127.0.0.1")
PORT = int(os.environ.get("BACKEND_PORT", "8788"))
DB_PATH = Path(os.environ.get("BACKEND_DB_PATH", REPO_ROOT / "data" / "ui_tests.db"))
TITLE_MAX = 64
# About 25k tokens of English. Keep in step with extension/src/lib/documents.ts.
MAX_DOCUMENT_CHARS = 100_000

log = logging.getLogger("ui_test_agent")

DB = web.AppKey("db", Database)
BRIDGE = web.AppKey("bridge", BrowserBridge)
QUESTIONS = web.AppKey("questions", QuestionBroker)
RUNS = web.AppKey("runs", dict)

SAMPLING_KEYS = {
    "temperature": "temperature",
    "maxTokens": "max_tokens",
    "topP": "top_p",
    "topK": "top_k",
    "minP": "min_p",
    "repetitionPenalty": "repetition_penalty",
}


def short_title(text: str) -> str:
    title = " ".join(text.split()).strip() or "UI Test"
    if len(title) > TITLE_MAX:
        cut = title[: TITLE_MAX + 1].rsplit(" ", 1)[0]
        title = (cut if len(cut) >= TITLE_MAX // 2 else title[:TITLE_MAX]).rstrip(" ,.;:-") + "…"
    return title


def llm_config(settings: dict[str, Any]) -> LLMConfig:
    server = vllm_server(str(settings.get("server") or ""))
    params: dict[str, Any] = {}
    for key, name in SAMPLING_KEYS.items():
        if isinstance(settings.get(key), (int, float)) and not isinstance(settings.get(key), bool):
            params[name] = settings[key]
    return LLMConfig(
        model=str(settings.get("model") or "").strip(),
        api_key=str(settings.get("apiKey") or ""),
        base_url=server.base_url,
        enable_thinking=bool(settings.get("enableThinking")),
        params=params,
    )


def parse_documents(raw: Any) -> list[dict[str, str]]:
    """Reference documents sent by the panel. Raises ValueError with a message for the user."""
    if not isinstance(raw, list) or not all(isinstance(d, dict) for d in raw):
        raise ValueError("Documents must be a list of {name, content}.")
    documents = [
        {"name": " ".join(str(d.get("name") or "document").split())[:200], "content": str(d.get("content") or "").strip()}
        for d in raw
    ]
    documents = [d for d in documents if d["content"]]
    total = sum(len(d["content"]) for d in documents)
    if total > MAX_DOCUMENT_CHARS:
        raise ValueError(f"The documents are too long together: {total:,} characters, the limit is {MAX_DOCUMENT_CHARS:,}.")
    return documents


def history_messages(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in rows:
        if row["role"] == "user":
            out.append({"role": "user", "content": row["content"]})
        elif row["llm"]:
            out.extend(row["llm"])
        elif row["content"].strip():
            out.append({"role": "assistant", "content": row["content"]})
    return out


def public_message(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "role": row["role"],
        "content": row["content"],
        "parts": row["parts"],
        "status": row["status"],
        "notice": row["notice"],
    }


def _cors_origin(origin: str) -> str | None:
    if not origin:
        return None
    if origin.startswith(("chrome-extension://", "moz-extension://", "http://localhost", "http://127.0.0.1")):
        return origin
    return None


@web.middleware
async def cors_middleware(request: web.Request, handler):
    origin = _cors_origin(request.headers.get("Origin", ""))
    if request.method == "OPTIONS":
        resp = web.Response(status=204)
    else:
        resp = await handler(request)
    if origin:
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Api-Key"
    return resp


# ------------------------------------------------------------------ Handlers


async def handle_health(request: web.Request) -> web.Response:
    return web.json_response({
        "ok": True,
        "vllm": [{"id": s.id, "label": s.label, "baseUrl": s.base_url} for s in vllm_servers()],
        "tools": [t.name for t in TOOLS],
        "busy": list(request.app[RUNS]),
    })


async def handle_servers(_request: web.Request) -> web.Response:
    return web.json_response({
        "servers": [{"id": s.id, "label": s.label} for s in vllm_servers()],
    })


async def handle_models(request: web.Request) -> web.Response:
    try:
        server = vllm_server(request.match_info["server_id"])
    except KeyError:
        return web.json_response({"error": "Unknown server."}, status=404)
    headers = LLMConfig(model="", api_key=request.headers.get("X-Api-Key", "")).headers()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(10)) as client:
            r = await client.get(f"{server.base_url}/models", headers=headers)
    except httpx.HTTPError as exc:
        return web.json_response(
            {"error": f"Could not reach {server.label} ({exc.__class__.__name__})."},
            status=502,
        )
    if r.status_code >= 400:
        try:
            message = r.json().get("error", {}).get("message")
        except (ValueError, AttributeError):
            message = None
        return web.json_response(
            {"error": message or f"{server.label} answered HTTP {r.status_code}."},
            status=r.status_code,
        )
    try:
        return web.json_response(r.json())
    except ValueError:
        return web.json_response({"error": f"{server.label} did not return JSON."}, status=502)


async def handle_list_chats(request: web.Request) -> web.Response:
    return web.json_response({"chats": request.app[DB].list_chats()})


async def handle_get_chat(request: web.Request) -> web.Response:
    db = request.app[DB]
    chat = db.get_chat(request.match_info["chat_id"])
    if chat is None:
        return web.json_response({"error": "Chat not found."}, status=404)
    return web.json_response({
        "chat": chat,
        "messages": [public_message(m) for m in db.messages(chat["id"])],
        "findings": db.findings(chat["id"]),
        "documents": db.documents(chat["id"]),
        "running": chat["id"] in request.app[RUNS],
    })


async def handle_delete_chat(request: web.Request) -> web.Response:
    chat_id = request.match_info["chat_id"]
    stop = request.app[RUNS].get(chat_id)
    if stop is not None:
        stop.set()
    if not request.app[DB].delete_chat(chat_id):
        return web.json_response({"error": "Chat not found."}, status=404)
    return web.json_response({"ok": True})


async def handle_stop(request: web.Request) -> web.Response:
    stop = request.app[RUNS].get(request.match_info["chat_id"])
    if stop is not None:
        stop.set()
    return web.json_response({"ok": True, "running": stop is not None})


async def handle_browser_result(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return web.json_response({"error": "Expected JSON body."}, status=400)
    resolved = request.app[BRIDGE].resolve(request.match_info["request_id"], body)
    if not resolved:
        return web.json_response({"error": "Browser request is no longer waiting."}, status=404)
    return web.json_response({"ok": True})


async def handle_question_answer(request: web.Request) -> web.Response:
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return web.json_response({"error": "Expected JSON body."}, status=400)
    answer = str(body.get("answer") or "")
    cancelled = bool(body.get("cancelled", False))
    resolved = request.app[QUESTIONS].resolve(request.match_info["request_id"], answer, cancelled=cancelled)
    if not resolved:
        return web.json_response({"error": "Question is no longer waiting."}, status=404)
    return web.json_response({"ok": True})


async def handle_chat(request: web.Request) -> web.StreamResponse:
    app = request.app
    db: Database = app[DB]
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return web.json_response({"error": "Expected JSON body."}, status=400)

    settings = body.get("settings") or {}
    message = body.get("message") or {}
    page = body.get("page") or {}
    content = str(message.get("content") or "").strip()
    page_url = str(page.get("url") or "").strip()
    page_title = str(page.get("title") or "").strip()

    try:
        llm = llm_config(settings)
    except KeyError:
        return web.json_response({"error": "Unknown server. Pick one from Settings."}, status=400)
    if not content:
        return web.json_response({"error": "Message is empty."}, status=400)
    if not llm.model:
        return web.json_response({"error": "Choose a model first."}, status=400)

    try:
        # Without the key (an older panel), the documents already saved with the chat stay in use.
        documents = parse_documents(body["documents"]) if "documents" in body else None
    except ValueError as exc:
        return web.json_response({"error": str(exc)}, status=400)

    try:
        max_steps = max(1, min(int(settings.get("maxSteps") or 35), 100))
    except (TypeError, ValueError):
        max_steps = 35

    policy = SafetyPolicy.from_settings(settings, page_url)
    chat_settings = {
        "server": str(settings.get("server") or "") or None,
        "model": llm.model,
        "maxSteps": max_steps,
        "safetyMode": policy.mode,
    }
    chat_id = body.get("chatId")
    chat = db.get_chat(chat_id) if chat_id else None
    if chat_id and chat is None:
        return web.json_response({"error": "Chat not found."}, status=404)
    if chat is None:
        chat = db.create_chat(short_title(content), chat_settings, page_url=page_url, page_title=page_title)
    elif chat["id"] in app[RUNS]:
        return web.json_response({"error": "This chat is still running. Stop it or wait."}, status=409)
    else:
        db.update_chat(chat["id"], settings=chat_settings, page_url=page_url or None, page_title=page_title or None)
    chat_id = chat["id"]
    if documents is not None:
        db.set_documents(chat_id, documents)

    history = history_messages(db.messages(chat_id))
    db.add_message(chat_id, "user", content=content)
    assistant_id = db.add_message(chat_id, "assistant", status="running")
    stop = asyncio.Event()
    app[RUNS][chat_id] = stop

    origin = _cors_origin(request.headers.get("Origin", ""))
    headers = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    if origin:
        headers["Access-Control-Allow-Origin"] = origin

    response = web.StreamResponse(status=200, headers=headers)
    write_lock = asyncio.Lock()
    client_gone = False

    async def emit(event: dict[str, Any]) -> None:
        nonlocal client_gone
        if client_gone:
            return
        try:
            async with write_lock:
                await response.write(f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode())
        except (ConnectionResetError, RuntimeError):
            client_gone = True
            stop.set()

    env = RunEnv(
        db=db,
        chat_id=chat_id,
        message_id=assistant_id,
        llm=llm,
        bridge=app[BRIDGE],
        questions=app[QUESTIONS],
        stop=stop,
        page_url=page_url,
        page_title=page_title,
        max_steps=max_steps,
        documents=db.documents(chat_id),
        state=RunState(policy=policy),
    )
    try:
        await response.prepare(request)
        await emit({"type": "start", "chat_id": chat_id, "title": chat["title"], "message_id": assistant_id})
        done = await run_turn(
            env,
            str(settings.get("systemPrompt") or ""),
            history,
            {"role": "user", "content": content},
            emit,
        )
        db.update_chat(chat_id)
        await emit(done)
    finally:
        app[RUNS].pop(chat_id, None)
    return response


def build_app(db: Database | None = None) -> web.Application:
    app = web.Application(client_max_size=32 * 1024 * 1024, middlewares=[cors_middleware])
    app[DB] = db or Database(DB_PATH)
    app[BRIDGE] = BrowserBridge()
    app[QUESTIONS] = QuestionBroker()
    app[RUNS] = {}

    app.router.add_get("/api/health", handle_health)
    app.router.add_get("/api/servers", handle_servers)
    app.router.add_get("/api/servers/{server_id}/models", handle_models)
    app.router.add_get("/api/chats", handle_list_chats)
    app.router.add_get("/api/chats/{chat_id}", handle_get_chat)
    app.router.add_delete("/api/chats/{chat_id}", handle_delete_chat)
    app.router.add_post("/api/chats/{chat_id}/stop", handle_stop)
    app.router.add_post("/api/chat", handle_chat)
    app.router.add_post("/api/browser-result/{request_id}", handle_browser_result)
    app.router.add_post("/api/questions/{request_id}", handle_question_answer)
    return app


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    servers = ", ".join(f"{s.label}={s.base_url}" for s in vllm_servers())
    print(f"UI Test Agent Backend starting on http://{HOST}:{PORT}", flush=True)
    print(f"vLLM servers: {servers}", flush=True)
    print(f"Database: {DB_PATH}", flush=True)
    web.run_app(build_app(), host=HOST, port=PORT, print=lambda msg: print(msg, flush=True))


if __name__ == "__main__":
    main()
