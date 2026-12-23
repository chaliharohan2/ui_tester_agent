import asyncio
from unittest.mock import patch

import pytest

from backend.agent import RunEnv, run_turn
from backend.bridge import BrowserBridge, QuestionBroker
from backend.llm import LLMConfig, LLMResponse, ToolCall


@pytest.mark.asyncio
async def test_agent_executes_browser_tool_and_logs_finding(db):
    bridge = BrowserBridge()
    questions = QuestionBroker()
    stop = asyncio.Event()
    chat = db.create_chat("Login test", {}, page_url="https://example.com/login", page_title="Login")
    msg_id = db.add_message(chat["id"], "assistant", status="running")

    events: list[dict] = []

    async def emit(ev: dict) -> None:
        events.append(ev)
        if ev["type"] == "browser_action":
            req_id = ev["request_id"]
            if ev["action"] == "get_page_snapshot":
                bridge.resolve(req_id, {
                    "ok": True,
                    "data": {
                        "url": "https://example.com/login",
                        "title": "Login",
                        "viewport": {"width": 1280, "height": 800, "scrollY": 0, "scrollHeight": 800},
                        "elements": [
                            {"index": 1, "tag": "input", "type": "email", "name": "Email", "flags": ["required"]},
                            {"index": 2, "tag": "button", "name": "Sign In", "flags": []},
                        ],
                        "text": "Sign in to your account",
                    },
                })
            elif ev["action"] == "click_element":
                bridge.resolve(req_id, {
                    "ok": True,
                    "data": {"message": "Clicked Sign In", "label": "Sign In", "urlChanged": False},
                })
        elif ev["type"] == "user_question":
            questions.resolve(ev["request_id"], "test@example.com")

    turns = [
        LLMResponse(
            text="Inspecting the page.",
            tool_calls=[ToolCall("c1", "get_page_snapshot", {}, "{}")],
        ),
        LLMResponse(
            text="Asking for test email.",
            tool_calls=[
                ToolCall("c2", "ask_user", {"question": "What email should I test with?"}, '{"question": "What email should I test with?"}')
            ],
        ),
        LLMResponse(
            text="Logging result.",
            tool_calls=[
                ToolCall(
                    "c3",
                    "log_finding",
                    {"title": "Login form renders", "status": "pass", "severity": "info", "details": "Email & Sign In visible"},
                    "{}",
                )
            ],
        ),
        LLMResponse(text="All checks completed cleanly."),
        LLMResponse(text="DONE"),  # answer to the automatic report check
    ]

    async def fake_stream_chat(_cfg, _msgs, _tools, on_text, _on_reasoning, _stop, _known):
        resp = turns.pop(0)
        if resp.text:
            await on_text(resp.text)
        return resp

    env = RunEnv(
        db=db,
        chat_id=chat["id"],
        message_id=msg_id,
        llm=LLMConfig(model="test-model", base_url="http://localhost:8000/v1"),
        bridge=bridge,
        questions=questions,
        stop=stop,
        page_url="https://example.com/login",
        page_title="Login",
    )

    with patch("backend.agent.stream_chat", side_effect=fake_stream_chat):
        done = await run_turn(env, "", [], {"role": "user", "content": "Test the login page"}, emit)

    assert done["status"] == "completed"
    assert done["usage"]["tool_calls"] == 3
    findings = db.findings(chat["id"])
    assert len(findings) == 1
    assert findings[0]["title"] == "Login form renders"
    assert findings[0]["status"] == "pass"
    assert any(ev["type"] == "user_question_resolved" and ev["answer"] == "test@example.com" for ev in events)
    saved = db.messages(chat["id"])[-1]
    assert "DONE" not in saved["content"]
    assert [p["type"] for p in saved["parts"]].count("finding") == 1


@pytest.mark.asyncio
async def test_agent_breaks_repeated_tool_call_loop(db):
    bridge = BrowserBridge()
    questions = QuestionBroker()
    stop = asyncio.Event()
    chat = db.create_chat("Loop test", {})
    msg_id = db.add_message(chat["id"], "assistant", status="running")

    browser_executions = 0

    async def emit(ev: dict) -> None:
        nonlocal browser_executions
        if ev["type"] == "browser_action":
            browser_executions += 1
            bridge.resolve(ev["request_id"], {"ok": True, "data": {"selector": "a", "tag": "a"}})

    call_count = 0

    async def looping_llm(_cfg, _msgs, tools, on_text, _on_reasoning, _stop, _known):
        nonlocal call_count
        call_count += 1
        if not tools:
            await on_text("Could not locate HRMS link; stopping.")
            return LLMResponse(text="Could not locate HRMS link; stopping.")
        return LLMResponse(
            text="Inspecting...",
            tool_calls=[ToolCall(f"c{call_count}", "inspect_element", {"selector": "a[routerlink]"}, '{"selector":"a[routerlink]"}')],
        )

    env = RunEnv(
        db=db,
        chat_id=chat["id"],
        message_id=msg_id,
        llm=LLMConfig(model="test-model", base_url="http://localhost:8000/v1"),
        bridge=bridge,
        questions=questions,
        stop=stop,
        max_steps=50,
    )

    with patch("backend.agent.stream_chat", side_effect=looping_llm):
        done = await run_turn(env, "", [], {"role": "user", "content": "Find HRMS"}, emit)

    assert done["status"] == "completed"
    # Executed at most twice before blocking and forcing final summary well below max_steps=50
    assert browser_executions == 2
    assert call_count <= 5

