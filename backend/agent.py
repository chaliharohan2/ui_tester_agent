"""UI Testing Agent loop: local LLM -> browser/chat tool calls -> LLM ... -> test report."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from backend.bridge import BrowserBridge, Emit, QuestionBroker
from backend.db import Database
from backend.llm import LLMConfig, LLMError, stream_chat
from backend.parts import apply_event, finalize
from backend.text_filters import ToolCallTextFilter
from backend.tools import TOOL_MAP, TOOLS, ToolContext, ToolError, ToolResult, truncate_middle

log = logging.getLogger("ui_test_agent")

MAX_TOOL_RESULT = 28_000
MAX_TOOL_OUTPUT_SHOWN = 6_000
STOPPED_TOOL = "Stopped by the user before the tool finished."
BUDGET_NOTE = "\n\n[No more tool calls are possible in this turn. Summarize all findings and what remains.]"
ANSWER_NOTE = "\n\n[Now write a concise summary of your UI testing results for the user.]"

DEFAULT_SYSTEM_PROMPT = """\
You are an expert QA & UI Testing AI Agent embedded inside a browser extension side panel.
You can directly observe and interact with the website the user currently has open in their browser tab, \
AND communicate with the user in the chat panel.

# How to conduct UI testing
1. **Observe first**: Start by calling `get_page_snapshot` to inspect the current page, its URL, visible text, \
and indexed interactive elements `[1]`, `[2]`, etc.
2. **Find & interact reliably**:
   - Prefer clicking by `[index]` from `get_page_snapshot` OR by visible `text` (e.g. `click_element(text="HRMS")` \
or `hover_element(text="HRMS")`).
   - If you see text on the page that isn't in the snapshot's interactive list, call `find_elements(query="...")` \
or `click_element(text="...")` — NEVER guess random CSS selectors repeatedly or use non-standard `:has-text()`/`:contains()`.
   - After actions that mutate the UI (clicking menus, tabs, buttons), call `get_page_snapshot` to see what opened.
3. **Never loop**: If a tool call fails or returns the same result twice, immediately switch strategy (try `find_elements`, \
`hover_element`, `click_element(text=...)`, or `scroll_page`) or ask the user via `ask_user` instead of repeating it.
4. **Check for hidden bugs**: When testing a flow or auditing a page, also call `get_console_and_network_errors` \
and `check_layout_and_a11y` when relevant to catch JS exceptions, failed API requests, broken images, overflow, \
or accessibility problems. Use `inspect_element` to verify CSS visibility, clipping, or form validation states.
5. **Capture evidence & log structured points**:
   - Call `log_finding` for each meaningful test check (both PASS and FAIL / WARNING points) so the user gets \
a structured test checklist in the extension.
   - Call `take_screenshot` at key states or when you spot a visual/functional bug so the user has visual proof.
6. **Ask the user when needed**:
   - Call `ask_user` if you need missing information (test account credentials, expected behavior, specific test \
data, OTP/2FA) OR before performing irreversible/destructive actions (real payments, deleting production data, \
sending emails to real people).
7. **Be concise and honest**: Between tool calls, give a single short line explaining what you're testing next. \
Never fabricate test results — only report what you actually observed in the browser. End with a clear summary."""


@dataclass
class RunEnv:
    db: Database
    chat_id: str
    message_id: str
    llm: LLMConfig
    bridge: BrowserBridge
    questions: QuestionBroker
    stop: asyncio.Event
    page_url: str = ""
    page_title: str = ""
    max_steps: int = 35


def _short_args(args: dict[str, Any], limit: int = 90) -> str:
    for key in ("title", "question", "url", "text", "selector", "direction", "action", "key"):
        if isinstance(args.get(key), str) and args[key].strip():
            value = " ".join(args[key].split())
            return value if len(value) <= limit else value[: limit - 1] + "…"
    text = json.dumps(args, ensure_ascii=False)
    return text if len(text) <= limit else text[: limit - 1] + "…"


class UITestAgent:
    def __init__(self, env: RunEnv, emit: Emit, system_prompt: str = ""):
        self.env = env
        self._emit = emit
        self.system_prompt = system_prompt.strip() or DEFAULT_SYSTEM_PROMPT
        self.step = 0
        self.current_url = env.page_url
        self.parts: list[dict[str, Any]] = []
        self.content = ""
        self.notice = ""
        self.error = ""
        self.usage = {"prompt_tokens": 0, "completion_tokens": 0, "steps": 0, "tool_calls": 0}
        self._turn_has_text = False
        self._recent_calls: list[str] = []
        self._blocked_loops = 0
        self._force_final = False

    async def event(self, event: dict[str, Any]) -> None:
        apply_event(self.parts, event)
        await self._emit(event)

    def _paragraph_gap(self) -> str:
        if not self.content or self.content.endswith("\n\n"):
            return ""
        return "\n" if self.content.endswith("\n") else "\n\n"

    async def emit_text(self, text: str) -> None:
        if not text:
            return
        if not self._turn_has_text:
            text = text.lstrip()
            if not text:
                return
            self._turn_has_text = True
            text = self._paragraph_gap() + text
        self.content += text
        await self.event({"type": "text", "text": text})

    def system_message(self, final: bool) -> dict[str, Any]:
        sections = [self.system_prompt]
        if self.env.page_url or self.env.page_title:
            sections.append(
                f"Active browser tab when user sent this message:\n"
                f"- Title: {self.env.page_title or '(unknown)'}\n"
                f"- URL: {self.env.page_url or '(unknown)'}"
            )
        if final:
            sections.append("You have reached the step limit and cannot call any more tools in this turn.")
        sections.append(f"Current date/time: {datetime.now().strftime('%A, %d %B %Y, %H:%M')}.")
        return {"role": "system", "content": "\n\n".join(sections)}

    @staticmethod
    def prepare(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Keep reasoning_content only for the current turn (as Qwen3's chat template expects)."""
        last_user = max((i for i, m in enumerate(messages) if m["role"] == "user"), default=-1)
        return [
            {k: v for k, v in m.items() if k != "reasoning_content"} if i < last_user else m
            for i, m in enumerate(messages)
        ]

    async def run(self, messages: list[dict[str, Any]]) -> str:
        step, nudged = 0, False
        known_tools = set(TOOL_MAP)
        while True:
            step += 1
            self.step = step
            if self.env.stop.is_set():
                return "stopped"
            final = step >= self.env.max_steps or self._force_final
            if final and messages[-1]["role"] == "tool":
                messages[-1] = {**messages[-1], "content": messages[-1]["content"] + BUDGET_NOTE}
            schemas = [] if final else [spec.schema() for spec in TOOLS]
            text_filter = ToolCallTextFilter()
            self._turn_has_text = False

            async def on_text(delta: str) -> None:
                visible = text_filter.feed(delta)
                await self.emit_text(visible)

            async def on_reasoning(delta: str) -> None:
                await self.event({"type": "reasoning", "text": delta})

            try:
                response = await stream_chat(
                    self.env.llm,
                    [self.system_message(final), *self.prepare(messages)],
                    schemas,
                    on_text,
                    on_reasoning,
                    self.env.stop,
                    known_tools,
                )
            except LLMError as exc:
                self.error = str(exc)
                return "failed"

            self.usage["steps"] += 1
            self.usage["prompt_tokens"] += int(response.usage.get("prompt_tokens") or 0)
            self.usage["completion_tokens"] += int(response.usage.get("completion_tokens") or 0)

            if response.stopped:
                if response.text.strip():
                    messages.append({"role": "assistant", "content": response.text})
                return "stopped"

            await self.emit_text(text_filter.flush())

            calls = [] if final else response.tool_calls
            if not calls:
                if final and response.tool_calls:
                    self.notice = (
                        "Stopped repeating identical tool calls and summarized what was found."
                        if self._force_final
                        else f"Stopped at the limit of {self.env.max_steps} steps for one message."
                    )
                if not response.text.strip() and messages[-1]["role"] == "tool" and not nudged and not final:
                    nudged = True
                    messages[-1] = {**messages[-1], "content": messages[-1]["content"] + ANSWER_NOTE}
                    continue
                messages.append({"role": "assistant", "content": response.text})
                if response.finish_reason == "length":
                    self.notice = self.notice or "Output was cut off by the max tokens limit."
                return "completed"

            assistant: dict[str, Any] = {
                "role": "assistant",
                "content": response.text,
                "tool_calls": [call.message() for call in calls],
            }
            if response.reasoning:
                assistant["reasoning_content"] = response.reasoning
            messages.append(assistant)

            for call in calls:
                tool_msg = await self.run_call(call)
                messages.append(tool_msg)
                if self.env.stop.is_set():
                    return "stopped"

    def _call_signature(self, call) -> str:
        try:
            canon = json.dumps(call.arguments, sort_keys=True, ensure_ascii=False)
        except TypeError:
            canon = str(call.arguments)
        return f"{call.name}:{canon}"

    async def run_call(self, call) -> dict[str, Any]:
        self.usage["tool_calls"] += 1
        await self.event({"type": "tool_start", "id": call.id, "name": call.name, "args": call.arguments})
        started = time.monotonic()
        spec = TOOL_MAP.get(call.name)

        sig = self._call_signature(call)
        consecutive_repeats = 0
        for prev in reversed(self._recent_calls):
            if prev == sig:
                consecutive_repeats += 1
            else:
                break
        # Also detect non-mutating oscillation (same read-only call repeated >=3 times in last 6 calls)
        readonly_recent = (
            self._recent_calls[-6:].count(sig)
            if call.name in ("inspect_element", "find_elements", "get_page_snapshot")
            else 0
        )

        if self.env.stop.is_set():
            result = ToolResult(STOPPED_TOOL, ok=False, summary="stopped")
        elif call.error:
            result = ToolResult(
                f"Invalid call: {call.error}. Call {call.name} again with a valid JSON object.",
                ok=False,
                summary="invalid arguments",
            )
        elif spec is None:
            names = ", ".join(TOOL_MAP)
            result = ToolResult(
                f"Error: unknown tool {call.name!r}. Available tools: {names}.",
                ok=False,
                summary="unknown tool",
            )
        elif consecutive_repeats >= 2 or (call.name == "inspect_element" and readonly_recent >= 3):
            self._blocked_loops += 1
            if self._blocked_loops >= 2:
                self._force_final = True
            result = ToolResult(
                f"Blocked repeated call: you already called {call.name} with the exact same arguments "
                f"multiple times with no progress. Do NOT repeat this call. Use a different tool "
                f"(such as click_element with 'text', hover_element with 'text', find_elements with 'query', "
                f"or ask_user), or finish and summarize what you found.",
                ok=False,
                summary="blocked repeated call",
            )
        else:
            result = await self._guarded(spec, call)
            self._blocked_loops = 0
            if consecutive_repeats == 1:
                result = ToolResult(
                    result.content
                    + f"\n\n[Note: You just called {call.name} with the exact same arguments twice in a row. "
                    "Do not repeat it again — try a different action, use click_element(text='...') or "
                    "find_elements(query='...'), or summarize your findings.]",
                    ok=result.ok,
                    summary=result.summary,
                    screenshot=result.screenshot,
                )

        self._recent_calls.append(sig)
        if len(self._recent_calls) > 20:
            self._recent_calls.pop(0)

        # Keep track of latest observed URL for findings
        if call.name == "get_page_snapshot" and result.ok:
            for line in result.content.splitlines()[:3]:
                if line.startswith("URL: "):
                    self.current_url = line[5:].strip()
                    break

        log.info(
            "chat=%s step=%d tool=%s ok=%s %s",
            self.env.chat_id,
            self.step,
            call.name,
            result.ok,
            _short_args(call.arguments),
        )
        end_event: dict[str, Any] = {
            "type": "tool_end",
            "id": call.id,
            "name": call.name,
            "ok": result.ok,
            "summary": result.summary,
            "output": truncate_middle(result.content, MAX_TOOL_OUTPUT_SHOWN),
            "duration_ms": int((time.monotonic() - started) * 1000),
        }
        if result.screenshot:
            end_event["screenshot"] = result.screenshot
        await self.event(end_event)
        return {
            "role": "tool",
            "tool_call_id": call.id,
            "content": truncate_middle(result.content, MAX_TOOL_RESULT),
        }

    async def _guarded(self, spec, call) -> ToolResult:
        ctx = ToolContext(
            chat_id=self.env.chat_id,
            message_id=self.env.message_id,
            call_id=call.id,
            emit=self._emit,
            stop=self.env.stop,
            bridge=self.env.bridge,
            questions=self.env.questions,
            db=self.env.db,
            current_url=self.current_url,
        )
        task = asyncio.ensure_future(spec.run(ctx, call.arguments))
        stopper = asyncio.ensure_future(self.env.stop.wait())
        done, _ = await asyncio.wait({task, stopper}, return_when=asyncio.FIRST_COMPLETED)
        stopper.cancel()
        if task not in done:
            task.cancel()
            try:
                await task
            except BaseException:  # noqa: BLE001
                pass
            return ToolResult(STOPPED_TOOL, ok=False, summary="stopped")
        try:
            return task.result()
        except ToolError as exc:
            return ToolResult(f"Error: {exc}", ok=False, summary=str(exc)[:140])
        except Exception as exc:  # noqa: BLE001
            log.exception("tool %s failed", spec.name)
            return ToolResult(
                f"Error: tool failed ({exc.__class__.__name__}: {exc})",
                ok=False,
                summary=f"failed: {exc.__class__.__name__}",
            )


def close_open_calls(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    answered = {m.get("tool_call_id") for m in messages if m["role"] == "tool"}
    missing: list[str] = []

    def flush_missing() -> None:
        out.extend(
            {"role": "tool", "tool_call_id": cid, "content": "Not run: the turn was stopped."}
            for cid in missing
        )
        missing.clear()

    for message in messages:
        if message["role"] != "tool":
            flush_missing()
        out.append(message)
        if message["role"] == "assistant":
            missing.extend(c["id"] for c in message.get("tool_calls") or [] if c["id"] not in answered)
    flush_missing()
    if out and out[-1]["role"] == "tool":
        out.append({"role": "assistant", "content": "(Stopped before answering.)"})
    return out


async def run_turn(
    env: RunEnv,
    system_prompt: str,
    history: list[dict[str, Any]],
    user_message: dict[str, Any],
    emit: Emit,
) -> dict[str, Any]:
    agent = UITestAgent(env, emit, system_prompt=system_prompt)
    messages = [*history, user_message]
    start = len(messages)
    try:
        status = await agent.run(messages)
    except Exception as exc:  # noqa: BLE001
        log.exception("agent turn failed")
        status, agent.error = "failed", f"{exc.__class__.__name__}: {exc}"

    if status == "failed":
        await emit({"type": "error", "message": agent.error or "The agent failed."})
    finalize(agent.parts)
    notice = agent.error if status == "failed" else agent.notice
    new_messages = close_open_calls(messages[start:]) if messages[start:] else []
    for msg in new_messages:
        msg.pop("reasoning_content", None)
    env.db.finish_message(
        env.message_id,
        content=agent.content,
        parts=agent.parts,
        llm=new_messages,
        status=status,
        notice=notice,
    )
    return {
        "type": "done",
        "message_id": env.message_id,
        "status": status,
        "notice": notice,
        "usage": agent.usage,
    }
