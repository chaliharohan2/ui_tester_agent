"""Async brokers bridging the Python agent with the Chrome Extension UI.

* ``BrowserBridge``: emits ``browser_action`` SSE events to the extension and waits for
  ``POST /api/browser-result/{request_id}`` with the DOM snapshot / interaction outcome.
* ``QuestionBroker``: emits ``user_question`` SSE events when the agent calls ``ask_user``
  and waits for ``POST /api/questions/{request_id}`` with the user's answer.
"""

from __future__ import annotations

import asyncio
import secrets
from typing import Any, Awaitable, Callable

Emit = Callable[[dict[str, Any]], Awaitable[None]]


class BridgeTimeoutError(Exception):
    pass


class BridgeCancelledError(Exception):
    pass


class BrowserBridge:
    """Dispatches browser tool commands to the extension and awaits results."""

    def __init__(self) -> None:
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def execute(
        self,
        emit: Emit,
        stop: asyncio.Event,
        action: str,
        params: dict[str, Any],
        tool_call_id: str = "",
        timeout_s: float = 45.0,
    ) -> dict[str, Any]:
        request_id = f"br_{secrets.token_hex(8)}"
        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[request_id] = future

        await emit({
            "type": "browser_action",
            "request_id": request_id,
            "tool_call_id": tool_call_id,
            "action": action,
            "params": params,
        })

        stopper = asyncio.ensure_future(stop.wait())
        try:
            done, _ = await asyncio.wait(
                {future, stopper},
                timeout=timeout_s,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise BridgeTimeoutError(
                    f"Timed out waiting for the browser extension to execute '{action}' ({int(timeout_s)}s)."
                )
            if future not in done:
                raise BridgeCancelledError("Stopped by user before the browser action finished.")
            return future.result()
        finally:
            stopper.cancel()
            self._pending.pop(request_id, None)

    def resolve(self, request_id: str, payload: dict[str, Any]) -> bool:
        future = self._pending.get(request_id)
        if future is None or future.done():
            return False
        future.set_result(payload)
        return True

    def cancel_all(self, reason: str = "Server shutting down") -> None:
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(BridgeCancelledError(reason))
        self._pending.clear()


class QuestionBroker:
    """Pauses the agent when it needs information from the user in the chat extension."""

    def __init__(self) -> None:
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def ask(
        self,
        emit: Emit,
        stop: asyncio.Event,
        tool_call_id: str,
        question: str,
        options: list[str],
        context: str = "",
        timeout_s: float = 600.0,
    ) -> dict[str, Any]:
        request_id = f"q_{secrets.token_hex(8)}"
        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[request_id] = future

        await emit({
            "type": "user_question",
            "request_id": request_id,
            "tool_call_id": tool_call_id,
            "question": question,
            "options": options,
            "context": context,
        })

        stopper = asyncio.ensure_future(stop.wait())
        try:
            done, _ = await asyncio.wait(
                {future, stopper},
                timeout=timeout_s,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise BridgeTimeoutError("User did not reply within the time limit.")
            if future not in done:
                raise BridgeCancelledError("Stopped by user while waiting for answer.")
            result = future.result()
            await emit({
                "type": "user_question_resolved",
                "request_id": request_id,
                "tool_call_id": tool_call_id,
                "answer": result.get("answer", ""),
                "cancelled": bool(result.get("cancelled")),
            })
            return result
        finally:
            stopper.cancel()
            self._pending.pop(request_id, None)

    def resolve(self, request_id: str, answer: str, cancelled: bool = False) -> bool:
        future = self._pending.get(request_id)
        if future is None or future.done():
            return False
        future.set_result({"answer": answer, "cancelled": cancelled})
        return True
