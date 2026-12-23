"""Stream event reducer shared between the backend and frontend.

An assistant message renders a list of ordered ``parts``:
  - reasoning
  - text
  - tool (with optional screenshot thumbnail and optional embedded user question)
  - finding (structured test point: pass / fail / warning / info)
"""

from __future__ import annotations

from typing import Any

MAX_PROGRESS = 60


def _find_tool(parts: list[dict[str, Any]], call_id: str) -> dict[str, Any] | None:
    for part in reversed(parts):
        if part.get("type") == "tool" and part.get("id") == call_id:
            return part
    return None


def apply_event(parts: list[dict[str, Any]], event: dict[str, Any]) -> None:
    kind = event.get("type")
    if kind in ("text", "reasoning"):
        if parts and parts[-1].get("type") == kind:
            parts[-1]["text"] += event["text"]
        else:
            parts.append({"type": kind, "text": event["text"]})
    elif kind == "tool_start":
        parts.append({
            "type": "tool",
            "id": event["id"],
            "name": event["name"],
            "args": event.get("args") or {},
            "status": "running",
            "summary": "",
            "output": "",
            "progress": [],
            "screenshot": None,
        })
    elif kind == "tool_args":
        part = _find_tool(parts, event.get("id") or "")
        if part is not None:
            part["args"] = event.get("args") or {}
    elif kind == "tool_progress":
        part = _find_tool(parts, event.get("id") or "")
        if part is not None:
            part["progress"] = (part["progress"] + [event["message"]])[-MAX_PROGRESS:]
    elif kind == "tool_end":
        part = _find_tool(parts, event.get("id") or "")
        if part is not None:
            part["status"] = "done" if event.get("ok") else "error"
            part["summary"] = event.get("summary") or ""
            part["output"] = event.get("output") or ""
            if event.get("screenshot"):
                part["screenshot"] = event["screenshot"]
            if event.get("duration_ms") is not None:
                part["duration_ms"] = event["duration_ms"]
    elif kind == "finding":
        parts.append({
            "type": "finding",
            "id": event["id"],
            "title": event["title"],
            "status": event["status"],
            "severity": event.get("severity", "info"),
            "details": event.get("details", ""),
            "repro": event.get("repro", ""),
            "url": event.get("url", ""),
        })
    elif kind == "user_question":
        part = _find_tool(parts, event.get("tool_call_id") or "")
        question_obj = {
            "request_id": event["request_id"],
            "question": event.get("question", ""),
            "options": event.get("options") or [],
            "context": event.get("context", ""),
            "state": "pending",
            "answer": "",
        }
        if part is not None:
            part["question"] = question_obj
        else:
            parts.append({"type": "question", **question_obj})
    elif kind == "user_question_resolved":
        part = _find_tool(parts, event.get("tool_call_id") or "")
        if part is not None and (part.get("question") or {}).get("request_id") == event.get("request_id"):
            part["question"]["state"] = "cancelled" if event.get("cancelled") else "answered"
            part["question"]["answer"] = event.get("answer", "")


def finalize(parts: list[dict[str, Any]]) -> None:
    """Close any in-flight tool cards or unanswered questions on stop/error."""
    for part in parts:
        if part.get("type") == "tool":
            if part.get("status") == "running":
                part["status"] = "error"
                part["summary"] = part.get("summary") or "stopped"
            q = part.get("question")
            if isinstance(q, dict) and q.get("state") == "pending":
                q["state"] = "cancelled"
