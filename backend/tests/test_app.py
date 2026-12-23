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
