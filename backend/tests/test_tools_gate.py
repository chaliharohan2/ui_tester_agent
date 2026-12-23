"""Tool-level behaviour: approvals, pinned targets, passwords and the closing report check."""
import asyncio
import json
from unittest.mock import patch

import pytest

from backend.agent import RunEnv, run_turn, trim_history
from backend.bridge import BrowserBridge, QuestionBroker
from backend.llm import LLMConfig, LLMResponse, ToolCall
from backend.safety import RunState, SafetyPolicy

PAGE = "https://shop.test/admin"


class Harness:
    def __init__(self, db, answer="Block", mode="ask", targets=None, fatal=False):
        self.db, self.answer, self.fatal = db, answer, fatal
        self.targets = targets or {}
        self.bridge, self.questions, self.stop = BrowserBridge(), QuestionBroker(), asyncio.Event()
        self.actions, self.asked, self.events = [], [], []
        self.state = RunState(policy=SafetyPolicy(mode=mode, start_url=PAGE))
        self.chat = db.create_chat("t", {})
        self.msg = db.add_message(self.chat["id"], "assistant", status="running")

    async def emit(self, ev):
        self.events.append(ev)
        if ev["type"] == "browser_action":
            action, params = ev["action"], ev["params"]
            if action == "describe_target":
                data = {"index": params.get("index", 1), "tag": "button", "pageUrl": PAGE, **self.targets.get(params.get("index"), {})}
            else:
                self.actions.append((action, params))
                data = {"dialog": {"type": "confirm", "message": "Sure?"}, "pageUrl": PAGE} if action == "get_dialog" else {"message": f"{action} ok"}
            reply = {"ok": False, "error": "gone", "fatal": True} if self.fatal else {"ok": True, "data": data}
            self.bridge.resolve(ev["request_id"], reply)
        elif ev["type"] == "user_question":
            self.asked.append(ev)
            answer = ev["options"][1] if self.answer == "always" else self.answer
            self.questions.resolve(ev["request_id"], answer)

    async def run(self, *turns):
        turns = list(turns)
        self.seen = []

        async def llm(_cfg, msgs, tools, on_text, _r, _s, _k):
            self.seen.append((msgs, [t["function"]["name"] for t in tools]))
            resp = turns.pop(0) if turns else LLMResponse(text="DONE")
            if resp.text:
                await on_text(resp.text)
            return resp

        env = RunEnv(self.db, self.chat["id"], self.msg, LLMConfig(model="m", base_url="http://x/v1"), self.bridge,
                     self.questions, self.stop, page_url=PAGE, state=self.state)
        with patch("backend.agent.stream_chat", side_effect=llm):
            self.done = await run_turn(env, "", [], {"role": "user", "content": "go"}, self.emit)
        return self.db.messages(self.chat["id"])[-1]


def calls(*pairs):
    return LLMResponse(tool_calls=[ToolCall(f"c{i}", n, a, json.dumps(a)) for i, (n, a) in enumerate(pairs)])


DELETE = {5: {"label": "Delete user", "rowText": "Priya N"}, 6: {"label": "Delete user", "rowText": "Sam K"}}


async def test_blocked_action_never_reaches_the_browser(db):
    h = Harness(db, answer="Block", targets=DELETE)
    await h.run(calls(("click_element", {"index": 5}), ("click_element", {"index": 6})), LLMResponse(text="Summary."))
    assert h.actions == []
    assert len(h.asked) == 1, "a blocked action is not asked about again"
    assert "Priya N" in h.asked[0]["context"]


async def test_free_text_reply_is_not_an_approval(db):
    h = Harness(db, answer="yes but only on staging", targets=DELETE)
    await h.run(calls(("click_element", {"index": 5})), LLMResponse(text="Summary."))
    assert h.actions == []


async def test_allow_once_asks_again_and_pins_the_element(db):
    h = Harness(db, answer="Allow once", targets=DELETE)
    await h.run(calls(("click_element", {"index": 5}), ("click_element", {"index": 6})), LLMResponse(text="Summary."))
    assert len(h.asked) == 2
    assert [(a, p["index"], p["expect_label"]) for a, p in h.actions] == [("click_element", 5, "Delete user"), ("click_element", 6, "Delete user")]


async def test_allow_for_run_asks_once(db):
    h = Harness(db, answer="always", targets=DELETE)
    await h.run(calls(("click_element", {"index": 5}), ("click_element", {"index": 6})), LLMResponse(text="Summary."))
    assert len(h.asked) == 1 and len(h.actions) == 2


async def test_readonly_refuses_without_asking(db):
    h = Harness(db, answer="Allow once", mode="readonly", targets=DELETE)
    await h.run(calls(("click_element", {"index": 5})), LLMResponse(text="Summary."))
    assert h.asked == [] and h.actions == []


async def test_other_ways_to_trigger_are_gated_too(db):
    risky = {None: {"label": "Pay now"}, 5: {"label": "Pay now", "isSubmit": True, "formKind": "other"}}
    h = Harness(db, answer="Block", targets=risky)
    await h.run(calls(
        ("press_key", {"key": "Enter"}), ("press_key", {"key": " "}), ("type_text", {"index": 5, "text": "x", "press_enter": True}),
        ("click_element", {"index": 5, "kind": "double"}), ("drag_element", {"from_index": 1, "to_index": 5}),
        ("handle_dialog", {"accept": True}),
    ), LLMResponse(text="Summary."))
    assert [a for a, _ in h.actions] == ["get_dialog"]


async def test_other_site_needs_permission(db):
    h = Harness(db, answer="Block")
    await h.run(calls(("navigate", {"url": "https://elsewhere.test/"}), ("navigate", {"url": "https://shop.test/ok"})), LLMResponse(text="S."))
    assert [p["url"] for a, p in h.actions] == ["https://shop.test/ok"]


async def test_password_is_not_stored(db):
    h = Harness(db, targets={3: {"label": "Password", "isPassword": True, "tag": "input"}})
    saved = await h.run(calls(("type_text", {"index": 3, "text": "hunter22"}), ("log_finding", {"title": "Login with hunter22", "status": "pass"})),
                        LLMResponse(text="Logged in with hunter22."))
    assert [p["text"] for a, p in h.actions] == ["hunter22"]
    assert "hunter22" not in json.dumps(saved) + json.dumps(db.findings(h.chat["id"]))
    assert "hunter22" not in json.dumps([e for e in h.events if e["type"] in ("tool_start", "tool_args", "tool_end")])


async def test_missing_findings_are_requested_before_finishing(db):
    h = Harness(db)
    saved = await h.run(
        calls(("click_element", {"index": 1})), LLMResponse(text="Summary: checkout is broken."),
        calls(("log_finding", {"title": "Checkout broken", "status": "fail"}), ("click_element", {"index": 9})), LLMResponse(text="DONE"),
    )
    assert [f["title"] for f in db.findings(h.chat["id"])] == ["Checkout broken"]
    assert h.seen[2][1] == ["log_finding"], "only logging is possible during the report check"
    assert len(h.actions) == 1
    assert saved["content"].strip() == "Summary: checkout is broken."


async def test_unfinished_ending_is_continued(db):
    h = Harness(db)
    saved = await h.run(calls(("click_element", {"index": 1})), LLMResponse(text="Day 5 did nothing.\n\nNow let me log all findings and provide a summary."),
                        calls(("log_finding", {"title": "Day 5", "status": "info"})), LLMResponse(text="Final summary."))
    assert "Final summary." in saved["content"] and len(db.findings(h.chat["id"])) == 1


async def test_closing_the_debug_bar_stops_the_run(db):
    h = Harness(db, fatal=True)
    await h.run(calls(("click_element", {"index": 1}), ("click_element", {"index": 2})), LLMResponse(text="never"))
    assert h.done["status"] == "stopped" and len(h.seen) == 1


def test_history_is_trimmed_only_when_long():
    snap = {"role": "tool", "tool_call_id": "x", "content": "URL: http://a\nTitle: A\n\n" + "z" * 20_000}
    short = [snap] * 5
    assert trim_history(short) is short
    long = trim_history([snap] * 30)
    assert len(long) == 30 and long[-1]["content"] == snap["content"] and "removed to save space" in long[0]["content"]
    assert sum(len(m["content"]) for m in long) <= 225_000


@pytest.mark.asyncio
async def test_typing_reports_the_length_except_for_passwords():
    from backend.tools import ToolContext, tool_type_text

    async def run(is_password):
        async def browser(_ctx, action, _params, timeout_s=45.0):
            return {"ok": True, "data": {"index": 1, "label": "Reason", "isPassword": is_password, "message": "Typed."}}

        async def emit(_event):
            pass

        ctx = ToolContext("c", "m", "t", emit, asyncio.Event(), None, None, None)
        with patch("backend.tools._run_browser_action", side_effect=browser):
            return (await tool_type_text(ctx, {"index": 1, "text": "Short reason"})).content

    assert "12 characters" in await run(False)
    assert "characters" not in await run(True)
