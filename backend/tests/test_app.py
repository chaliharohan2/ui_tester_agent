import json
from unittest.mock import patch

import pytest
from aiohttp.test_utils import TestClient, TestServer

from backend.app import build_app
from backend.db import Database
from backend.llm import LLMResponse, ToolCall


@pytest.mark.asyncio
async def test_health_and_cors():
    app = build_app(Database(":memory:"))
    async with TestClient(TestServer(app)) as client:
        resp = await client.get("/api/health", headers={"Origin": "chrome-extension://abcdef123456"})
        assert resp.status == 200
        assert resp.headers.get("Access-Control-Allow-Origin") == "chrome-extension://abcdef123456"
        data = await resp.json()
        assert data["ok"] is True
        assert "get_page_snapshot" in data["tools"]
        assert "ask_user" in data["tools"]
        assert "log_finding" in data["tools"]


@pytest.mark.asyncio
async def test_chat_sse_with_browser_bridge_roundtrip():
    app = build_app(Database(":memory:"))

    turns = [
        LLMResponse(
            text="Taking a look.",
            tool_calls=[ToolCall("c1", "get_page_snapshot", {}, "{}")],
        ),
        LLMResponse(text="Page looks healthy!"),
    ]

    async def fake_stream_chat(_cfg, _msgs, _tools, on_text, _on_reasoning, _stop, _known):
        resp = turns.pop(0)
        if resp.text:
            await on_text(resp.text)
        return resp

    async with TestClient(TestServer(app)) as client:
        with patch("backend.agent.stream_chat", side_effect=fake_stream_chat):
            async with client.post(
                "/api/chat",
                json={
                    "settings": {"model": "demo-model"},
                    "message": {"content": "Check this page"},
                    "page": {"url": "https://example.org", "title": "Example"},
                },
            ) as resp:
                assert resp.status == 200
                seen = []
                async for raw_line in resp.content:
                    line = raw_line.decode("utf-8").strip()
                    if not line.startswith("data:"):
                        continue
                    event = json.loads(line[5:].strip())
                    seen.append(event)
                    if event["type"] == "browser_action":
                        post = await client.post(
                            f"/api/browser-result/{event['request_id']}",
                            json={
                                "ok": True,
                                "data": {
                                    "url": "https://example.org",
                                    "title": "Example",
                                    "elements": [],
                                    "text": "Example Domain",
                                },
                            },
                        )
                        assert post.status == 200
                assert any(e["type"] == "done" and e["status"] == "completed" for e in seen)


@pytest.mark.asyncio
async def test_documents_reach_the_model_and_stay_with_the_chat():
    db = Database(":memory:")
    prompts: list[str] = []

    async def fake_stream_chat(_cfg, msgs, _tools, on_text, _on_reasoning, _stop, _known):
        prompts.append(msgs[0]["content"])
        await on_text("Fine.")
        return LLMResponse(text="Fine.")

    async def send(client, **extra):
        body = {"settings": {"model": "m"}, "message": {"content": "Check"}, "page": {}, **extra}
        async with client.post("/api/chat", json=body) as resp:
            return resp.status, await resp.text()

    doc = {"name": "system.md", "content": "Leave needs approval by a manager."}
    async with TestClient(TestServer(build_app(db))) as client:
        with patch("backend.agent.stream_chat", side_effect=fake_stream_chat):
            assert (await send(client, documents=[]))[0] == 200
            assert "Reference documents" not in prompts[-1]

            assert (await send(client, documents=[doc]))[0] == 200
            assert '<document name="system.md">\nLeave needs approval by a manager.\n</document>' in prompts[-1]
            chat_id = next(c["id"] for c in db.list_chats() if db.documents(c["id"]))
            assert (await (await client.get(f"/api/chats/{chat_id}")).json())["documents"] == [doc]

            # Follow-up without the key keeps the saved document; an empty list removes it.
            await send(client, chatId=chat_id)
            assert "approval by a manager" in prompts[-1]
            await send(client, chatId=chat_id, documents=[])
            assert "approval by a manager" not in prompts[-1]
            assert db.documents(chat_id) == []

            count = len(db.list_chats())
            status, text = await send(client, documents=[{"name": "big.txt", "content": "x" * 100_001}])
            assert status == 400 and "too long" in text
            assert (await send(client, documents="nope"))[0] == 400
            assert len(db.list_chats()) == count


def test_deleting_a_chat_deletes_its_documents(db):
    chat = db.create_chat("t", {})
    db.set_documents(chat["id"], [{"name": "a.md", "content": "A"}])
    db.delete_chat(chat["id"])
    assert db.documents(chat["id"]) == []


def test_documents_leave_less_room_for_old_snapshots():
    from backend.agent import trim_history

    messages = [{"role": "tool", "content": "URL: x\n\n" + "a" * 28_000} for _ in range(10)]
    assert trim_history(messages) == messages
    trimmed = trim_history(messages, reserved=100_000)
    assert sum(len(m["content"]) for m in trimmed) <= 120_000
    assert trimmed[-3:] == messages[-3:]
