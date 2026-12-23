"""UI Testing Agent tools: browser automation via Chrome Extension + chat reporting & Q&A."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from backend.bridge import (
    BridgeCancelledError,
    BridgeTimeoutError,
    BrowserBridge,
    Emit,
    QuestionBroker,
)
from backend.db import Database


class ToolError(Exception):
    pass


@dataclass
class ToolResult:
    content: str
    ok: bool = True
    summary: str = ""
    screenshot: str | None = None


@dataclass
class ToolContext:
    chat_id: str
    message_id: str
    call_id: str
    emit: Emit
    stop: asyncio.Event
    bridge: BrowserBridge
    questions: QuestionBroker
    db: Database
    current_url: str = ""
    send_screenshots_to_llm: bool = False


ToolRunner = Callable[[ToolContext, dict[str, Any]], Awaitable[ToolResult]]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    parameters: dict[str, Any]
    run: ToolRunner

    def schema(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


def obj(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": required or []}


def truncate_middle(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    head = limit * 2 // 3
    tail = limit - head - 40
    return f"{text[:head]}\n\n... [{len(text) - head - tail} characters omitted] ...\n\n{text[-tail:]}"


async def _run_browser_action(
    ctx: ToolContext,
    action: str,
    params: dict[str, Any],
    timeout_s: float = 45.0,
) -> dict[str, Any]:
    try:
        res = await ctx.bridge.execute(
            ctx.emit,
            ctx.stop,
            action,
            params,
            tool_call_id=ctx.call_id,
            timeout_s=timeout_s,
        )
    except BridgeCancelledError as exc:
        raise ToolError(str(exc)) from exc
    except BridgeTimeoutError as exc:
        raise ToolError(str(exc)) from exc

    if not res.get("ok", True):
        raise ToolError(str(res.get("error") or f"Browser action '{action}' failed."))
    return res


def _format_snapshot(data: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"URL: {data.get('url', '')}")
    lines.append(f"Title: {data.get('title', '')}")
    vp = data.get("viewport") or {}
    lines.append(
        f"Viewport: {vp.get('width', '?')}x{vp.get('height', '?')} | "
        f"Scroll: {vp.get('scrollY', 0)}/{vp.get('scrollHeight', '?')}px "
        f"(horizontal overflow: {'YES' if vp.get('horizontalOverflow') else 'no'})"
    )
    if data.get("activeElement"):
        lines.append(f"Focused element: {data['activeElement']}")

    alerts = data.get("alerts") or []
    if alerts:
        lines.append("\nVisible alerts / dialogs / validation errors:")
        for alert in alerts:
            lines.append(f"  - {alert}")

    elements = data.get("elements") or []
    lines.append(f"\nInteractive elements ({len(elements)} shown):")
    for el in elements:
        idx = el.get("index")
        tag = el.get("tag", "")
        role = el.get("role", "")
        role_str = f" role={role}" if role and role != tag else ""
        type_str = f" type={el['type']}" if el.get("type") else ""
        name = el.get("name") or el.get("text") or ""
        bits: list[str] = [f"[{idx}] <{tag}{type_str}{role_str}>"]
        if name:
            bits.append(f'"{name}"')
        if el.get("placeholder") and el.get("placeholder") != name:
            bits.append(f'placeholder="{el["placeholder"]}"')
        if el.get("value") not in (None, ""):
            bits.append(f'value="{el["value"]}"')
        if el.get("href"):
            bits.append(f'href="{el["href"]}"')
        flags = el.get("flags") or []
        if flags:
            bits.append(f"({', '.join(flags)})")
        if el.get("testId"):
            bits.append(f'testid="{el["testId"]}"')
        lines.append("  " + " ".join(bits))

    page_text = (data.get("text") or "").strip()
    if page_text:
        lines.append(f"\nVisible page text:\n{page_text}")

    err_count = data.get("consoleErrorCount") or 0
    net_count = data.get("networkErrorCount") or 0
    if err_count or net_count:
        lines.append(
            f"\nCaptured runtime errors so far: {err_count} console/JS error(s), "
            f"{net_count} failed network request(s). Call get_console_and_network_errors for details."
        )
    return "\n".join(lines)


# ------------------------------------------------------------------ Browser tools


async def tool_get_page_snapshot(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    include_text = bool(args.get("include_text", True))
    max_elements = max(10, min(int(args.get("max_elements") or 120), 250))
    res = await _run_browser_action(
        ctx,
        "get_page_snapshot",
        {"include_text": include_text, "max_elements": max_elements},
    )
    data = res.get("data") or {}
    text = _format_snapshot(data)
    el_count = len(data.get("elements") or [])
    summary = f"{el_count} elements · {data.get('title') or data.get('url') or 'page'}"
    return ToolResult(text, ok=True, summary=summary[:120])


async def tool_find_elements(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    query = str(args.get("query") or "").strip()
    selector = str(args.get("selector") or "").strip()
    if not query and not selector:
        raise ToolError("Provide 'query' (visible text/label/href substring) and/or 'selector' (CSS selector).")
    include_hidden = bool(args.get("include_hidden", False))
    max_results = max(1, min(int(args.get("max_results") or 20), 50))
    res = await _run_browser_action(
        ctx,
        "find_elements",
        {
            "query": query,
            "selector": selector,
            "include_hidden": include_hidden,
            "max_results": max_results,
        },
    )
    matches = (res.get("data") or {}).get("matches") or []
    if not matches:
        return ToolResult(
            f"No elements matched query={query!r} selector={selector!r}.",
            ok=True,
            summary="0 matches",
        )
    lines = [f"Found {len(matches)} matching element(s) (each assigned a clickable [index]):"]
    for el in matches:
        bits = [f"[{el['index']}] <{el['tag']}>"]
        if el.get("name"):
            bits.append(f'"{el["name"]}"')
        if el.get("href"):
            bits.append(f'href="{el["href"]}"')
        if el.get("selector"):
            bits.append(f"selector={el['selector']}")
        bits.append("clickable" if el.get("clickable") else "non-clickable")
        if not el.get("visible"):
            bits.append("(hidden)")
        lines.append("  " + " ".join(bits))
    return ToolResult("\n".join(lines), ok=True, summary=f"{len(matches)} match(es)")


async def tool_click_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    index = args.get("index")
    text = str(args.get("text") or "").strip()
    selector = str(args.get("selector") or "").strip()
    if index is None and not text and not selector:
        raise ToolError("Provide 'index' (from get_page_snapshot/find_elements), 'text' (visible label), or 'selector'.")
    wait_after_ms = max(0, min(int(args.get("wait_after_ms", 500)), 5000))
    params: dict[str, Any] = {"wait_after_ms": wait_after_ms}
    if index is not None:
        params["index"] = int(index)
    if text:
        params["text"] = text
    if selector:
        params["selector"] = selector
    res = await _run_browser_action(ctx, "click_element", params)
    data = res.get("data") or {}
    msg = data.get("message") or "Clicked element."
    if data.get("urlChanged"):
        msg += f" Navigated to {data.get('url')}."
    return ToolResult(msg, ok=True, summary=data.get("label") or f"clicked {text or index or selector}")


async def tool_type_text(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    index = args.get("index")
    selector = args.get("selector")
    if index is None and not selector:
        raise ToolError("Provide either 'index' or 'selector'.")
    text = str(args.get("text", ""))
    clear = bool(args.get("clear", True))
    press_enter = bool(args.get("press_enter", False))
    params: dict[str, Any] = {"text": text, "clear": clear, "press_enter": press_enter}
    if index is not None:
        params["index"] = int(index)
    if selector:
        params["selector"] = str(selector)
    res = await _run_browser_action(ctx, "type_text", params)
    data = res.get("data") or {}
    msg = data.get("message") or f"Typed into element."
    return ToolResult(msg, ok=True, summary=data.get("label") or f"typed into #{index or selector}")


async def tool_select_option(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    index = args.get("index")
    selector = args.get("selector")
    value = str(args.get("value", ""))
    if index is None and not selector:
        raise ToolError("Provide either 'index' or 'selector'.")
    params: dict[str, Any] = {"value": value}
    if index is not None:
        params["index"] = int(index)
    if selector:
        params["selector"] = str(selector)
    res = await _run_browser_action(ctx, "select_option", params)
    data = res.get("data") or {}
    return ToolResult(data.get("message") or f"Selected '{value}'.", ok=True, summary=f"selected {value}")


async def tool_press_key(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    key = str(args.get("key") or "").strip()
    if not key:
        raise ToolError("key is required (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown').")
    res = await _run_browser_action(ctx, "press_key", {"key": key})
    data = res.get("data") or {}
    return ToolResult(data.get("message") or f"Pressed key '{key}'.", ok=True, summary=f"key {key}")


async def tool_hover_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    index = args.get("index")
    text = str(args.get("text") or "").strip()
    selector = str(args.get("selector") or "").strip()
    if index is None and not text and not selector:
        raise ToolError("Provide 'index', 'text', or 'selector'.")
    params: dict[str, Any] = {}
    if index is not None:
        params["index"] = int(index)
    if text:
        params["text"] = text
    if selector:
        params["selector"] = selector
    res = await _run_browser_action(ctx, "hover_element", params)
    data = res.get("data") or {}
    return ToolResult(data.get("message") or "Hovered element.", ok=True, summary=data.get("label") or "hovered")


async def tool_scroll_page(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    direction = str(args.get("direction") or "down").lower()
    amount = max(50, min(int(args.get("amount") or 600), 5000))
    index = args.get("index")
    params: dict[str, Any] = {"direction": direction, "amount": amount}
    if index is not None:
        params["index"] = int(index)
    res = await _run_browser_action(ctx, "scroll_page", params)
    data = res.get("data") or {}
    return ToolResult(
        data.get("message") or f"Scrolled {direction}.",
        ok=True,
        summary=f"scroll {direction} ({data.get('scrollY', '?')}px)",
    )


async def tool_navigate(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    url = str(args.get("url") or "").strip()
    if not url:
        raise ToolError("url is required.")
    if not url.startswith(("http://", "https://")):
        raise ToolError("url must start with http:// or https://")
    res = await _run_browser_action(ctx, "navigate", {"url": url}, timeout_s=45.0)
    data = res.get("data") or {}
    return ToolResult(
        f"Navigated to {data.get('url', url)} (title: {data.get('title', '')}).",
        ok=True,
        summary=data.get("url", url)[:90],
    )


async def tool_browser_nav(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    action = str(args.get("action") or "").lower()
    if action not in ("back", "forward", "reload"):
        raise ToolError("action must be one of: back, forward, reload.")
    res = await _run_browser_action(ctx, "browser_nav", {"action": action}, timeout_s=35.0)
    data = res.get("data") or {}
    return ToolResult(
        f"Browser {action} complete. Now at {data.get('url', '')} ({data.get('title', '')}).",
        ok=True,
        summary=f"{action} -> {data.get('url', '')[:70]}",
    )


async def tool_wait_for(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    text = str(args.get("text") or "").strip()
    selector = str(args.get("selector") or "").strip()
    timeout_ms = max(200, min(int(args.get("timeout_ms") or 5000), 20000))
    res = await _run_browser_action(
        ctx,
        "wait_for",
        {"text": text, "selector": selector, "timeout_ms": timeout_ms},
        timeout_s=max(10.0, timeout_ms / 1000.0 + 10.0),
    )
    data = res.get("data") or {}
    found = data.get("found", True)
    msg = data.get("message") or ("Condition met." if found else "Condition timed out.")
    return ToolResult(msg, ok=bool(found), summary="found" if found else "timed out")


async def tool_inspect_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    index = args.get("index")
    text = str(args.get("text") or "").strip()
    selector = str(args.get("selector") or "").strip()
    if index is None and not text and not selector:
        raise ToolError("Provide 'index', 'text', or 'selector'.")
    params: dict[str, Any] = {}
    if index is not None:
        params["index"] = int(index)
    if text:
        params["text"] = text
    if selector:
        params["selector"] = selector
    res = await _run_browser_action(ctx, "inspect_element", params)
    data = res.get("data") or {}
    return ToolResult(
        json.dumps(data, indent=2, ensure_ascii=False),
        ok=True,
        summary=data.get("selector") or f"inspected {text or index or selector}",
    )


async def tool_check_layout_and_a11y(ctx: ToolContext, _args: dict[str, Any]) -> ToolResult:
    res = await _run_browser_action(ctx, "check_layout_and_a11y", {})
    data = res.get("data") or {}
    issues = data.get("issues") or []
    if not issues:
        return ToolResult(
            "Automated layout & accessibility check found 0 issues on the current page.",
            ok=True,
            summary="0 issues found",
        )
    lines = [f"Automated layout & accessibility audit found {len(issues)} issue(s):"]
    for i, issue in enumerate(issues, 1):
        lines.append(
            f"{i}. [{issue.get('severity', 'minor').upper()}] {issue.get('category', 'ui')}: "
            f"{issue.get('message', '')}"
            + (f" ({issue.get('selector')})" if issue.get("selector") else "")
        )
    return ToolResult("\n".join(lines), ok=True, summary=f"{len(issues)} issue(s) found")


async def tool_get_console_and_network_errors(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    clear = bool(args.get("clear", False))
    res = await _run_browser_action(ctx, "get_console_and_network_errors", {"clear": clear})
    data = res.get("data") or {}
    console_logs = data.get("console") or []
    network_logs = data.get("network") or []
    if not console_logs and not network_logs:
        return ToolResult(
            "No console errors, uncaught JS exceptions, or failed network requests captured.",
            ok=True,
            summary="0 errors",
        )
    lines: list[str] = []
    if console_logs:
        lines.append(f"Console & JS errors ({len(console_logs)}):")
        for item in console_logs:
            lines.append(f"  - [{item.get('level', 'error')}] {item.get('message', '')}")
    if network_logs:
        lines.append(f"\nFailed network requests ({len(network_logs)}):")
        for item in network_logs:
            lines.append(
                f"  - {item.get('method', 'GET')} {item.get('url', '')} -> "
                f"status {item.get('status', 'network_error')} {item.get('error', '')}".strip()
            )
    return ToolResult(
        "\n".join(lines),
        ok=True,
        summary=f"{len(console_logs)} console · {len(network_logs)} network",
    )


async def tool_take_screenshot(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    label = str(args.get("label") or "").strip()
    res = await _run_browser_action(ctx, "take_screenshot", {"label": label})
    data = res.get("data") or {}
    data_url = data.get("dataUrl")
    if not data_url:
        raise ToolError("Screenshot capture did not return an image.")
    summary = label or f"screenshot ({data.get('url', '')[:50]})"
    return ToolResult(
        f"Captured visible tab screenshot{' (' + label + ')' if label else ''} for the user's test report.",
        ok=True,
        summary=summary,
        screenshot=str(data_url),
    )


# ------------------------------------------------------------------ Chat / QA reporting tools


async def tool_log_finding(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    title = str(args.get("title") or "").strip()
    status = str(args.get("status") or "info").lower().strip()
    severity = str(args.get("severity") or "info").lower().strip()
    details = str(args.get("details") or "").strip()
    repro = str(args.get("repro") or "").strip()
    url = str(args.get("url") or ctx.current_url or "").strip()

    if not title:
        raise ToolError("title is required.")
    if status not in ("pass", "fail", "warning", "info"):
        status = "info"
    if severity not in ("critical", "major", "minor", "info"):
        severity = "info"

    finding = ctx.db.add_finding(
        ctx.chat_id,
        ctx.message_id,
        title=title,
        status=status,
        severity=severity,
        details=details,
        repro=repro,
        url=url,
    )
    await ctx.emit({"type": "finding", **finding})
    return ToolResult(
        f"Logged test point [{status.upper()} / {severity}]: {title}",
        ok=True,
        summary=f"{status.upper()} · {title[:70]}",
    )


async def tool_ask_user(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    question = str(args.get("question") or "").strip()
    if not question:
        raise ToolError("question is required.")
    raw_options = args.get("options") or []
    options = [str(o).strip() for o in raw_options if str(o).strip()][:6] if isinstance(raw_options, list) else []
    context = str(args.get("context") or "").strip()

    try:
        res = await ctx.questions.ask(
            ctx.emit,
            ctx.stop,
            tool_call_id=ctx.call_id,
            question=question,
            options=options,
            context=context,
        )
    except (BridgeCancelledError, BridgeTimeoutError) as exc:
        raise ToolError(str(exc)) from exc

    if res.get("cancelled"):
        return ToolResult(
            "The user skipped/cancelled this question. Proceed without it or explain what could not be tested.",
            ok=True,
            summary="skipped by user",
        )
    answer = str(res.get("answer") or "").strip()
    return ToolResult(
        f"User answered: {answer}",
        ok=True,
        summary=f"answered: {answer[:60]}",
    )


# ------------------------------------------------------------------ Registry


TOOLS: list[ToolSpec] = [
    ToolSpec(
        "get_page_snapshot",
        "Inspect the current active browser tab: returns URL, title, viewport size, scroll position, "
        "visible alerts/errors, indexed interactive elements ([1], [2], ...), and visible page text. "
        "Call this first before interacting with the page and after actions that change the UI.",
        obj({
            "include_text": {"type": "boolean", "description": "Include readable page text (default true)."},
            "max_elements": {"type": "integer", "description": "Max interactive elements to return (default 120)."},
        }),
        tool_get_page_snapshot,
    ),
    ToolSpec(
        "find_elements",
        "Search the active page DOM for elements matching a text/label/href substring ('query') and/or CSS "
        "'selector'. Returns all matches with fresh clickable [index] numbers so you can click or inspect them "
        "without guessing selectors.",
        obj({
            "query": {"type": "string", "description": "Case-insensitive substring to match visible text, aria-label, href, or id."},
            "selector": {"type": "string", "description": "Optional standard CSS selector (do not use :has-text or :contains)."},
            "include_hidden": {"type": "boolean", "description": "Include hidden elements (default false)."},
            "max_results": {"type": "integer", "description": "Max matches to return (default 20)."},
        }),
        tool_find_elements,
    ),
    ToolSpec(
        "click_element",
        "Click an interactive element on the active tab by its [index] from get_page_snapshot/find_elements, "
        "by visible 'text' (e.g. text='HRMS' or text='Sign In'), or by CSS 'selector'. Highlights the element briefly.",
        obj({
            "index": {"type": "integer", "description": "Element index from get_page_snapshot or find_elements."},
            "text": {"type": "string", "description": "Visible text or accessible label to click (e.g. 'HRMS')."},
            "selector": {"type": "string", "description": "Optional standard CSS selector fallback."},
            "wait_after_ms": {"type": "integer", "description": "Milliseconds to wait after click (default 500)."},
        }),
        tool_click_element,
    ),
    ToolSpec(
        "type_text",
        "Type text into an input, textarea, or contenteditable element by its [index] or CSS selector. "
        "Works with React/Vue/Angular controlled inputs.",
        obj(
            {
                "index": {"type": "integer", "description": "Element index from get_page_snapshot."},
                "selector": {"type": "string", "description": "Optional CSS selector fallback."},
                "text": {"type": "string", "description": "Text to type."},
                "clear": {"type": "boolean", "description": "Clear existing value first (default true)."},
                "press_enter": {"type": "boolean", "description": "Press Enter after typing (default false)."},
            },
            ["text"],
        ),
        tool_type_text,
    ),
    ToolSpec(
        "select_option",
        "Select an option in a <select> dropdown by visible label or option value.",
        obj(
            {
                "index": {"type": "integer", "description": "Element index from get_page_snapshot."},
                "selector": {"type": "string", "description": "Optional CSS selector fallback."},
                "value": {"type": "string", "description": "Option label text or value attribute."},
            },
            ["value"],
        ),
        tool_select_option,
    ),
    ToolSpec(
        "press_key",
        "Press a keyboard key on the currently focused element (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown').",
        obj({"key": {"type": "string", "description": "KeyboardEvent.key name."}}, ["key"]),
        tool_press_key,
    ),
    ToolSpec(
        "hover_element",
        "Hover over an element by [index], visible 'text', or CSS 'selector' to trigger tooltips, hover menus, or submenus.",
        obj({
            "index": {"type": "integer", "description": "Element index from get_page_snapshot or find_elements."},
            "text": {"type": "string", "description": "Visible text or label of the element to hover."},
            "selector": {"type": "string", "description": "Optional standard CSS selector."},
        }),
        tool_hover_element,
    ),
    ToolSpec(
        "scroll_page",
        "Scroll the page up, down, to top, to bottom, or bring an element index into view.",
        obj({
            "direction": {
                "type": "string",
                "enum": ["down", "up", "top", "bottom"],
                "description": "Scroll direction (default 'down').",
            },
            "amount": {"type": "integer", "description": "Pixels to scroll for up/down (default 600)."},
            "index": {"type": "integer", "description": "Optional element index to scroll into view."},
        }),
        tool_scroll_page,
    ),
    ToolSpec(
        "navigate",
        "Navigate the active browser tab to a new http/https URL and wait for the page to load.",
        obj({"url": {"type": "string", "description": "Full http:// or https:// URL."}}, ["url"]),
        tool_navigate,
    ),
    ToolSpec(
        "browser_nav",
        "Use browser navigation controls on the active tab: go back, forward, or reload.",
        obj(
            {"action": {"type": "string", "enum": ["back", "forward", "reload"]}},
            ["action"],
        ),
        tool_browser_nav,
    ),
    ToolSpec(
        "wait_for",
        "Wait until specific text or a CSS selector appears on the page, or wait for timeout_ms if neither is given.",
        obj({
            "text": {"type": "string", "description": "Visible substring to wait for."},
            "selector": {"type": "string", "description": "CSS selector to wait for."},
            "timeout_ms": {"type": "integer", "description": "Maximum milliseconds to wait (default 5000)."},
        }),
        tool_wait_for,
    ),
    ToolSpec(
        "inspect_element",
        "Deeply inspect an element's computed CSS styles, bounding box, visibility, overlap/occlusion, "
        "HTML5 validation state, and ARIA attributes — ideal for verifying visual/UI assertions.",
        obj({
            "index": {"type": "integer", "description": "Element index from get_page_snapshot or find_elements."},
            "text": {"type": "string", "description": "Visible text or label of the element to inspect."},
            "selector": {"type": "string", "description": "Optional standard CSS selector."},
        }),
        tool_inspect_element,
    ),
    ToolSpec(
        "check_layout_and_a11y",
        "Run an automated UI health & accessibility check on the current page: detects broken images, "
        "horizontal viewport overflow, clipped/offscreen elements, missing alt text, unlabeled interactive "
        "controls, duplicate IDs, and dead links.",
        obj({}),
        tool_check_layout_and_a11y,
    ),
    ToolSpec(
        "get_console_and_network_errors",
        "Retrieve console.error/warn logs, uncaught JS exceptions, unhandled promise rejections, and failed "
        "fetch/XHR requests (4xx/5xx/network errors) captured on the active tab.",
        obj({
            "clear": {"type": "boolean", "description": "Clear captured logs after reading (default false)."},
        }),
        tool_get_console_and_network_errors,
    ),
    ToolSpec(
        "take_screenshot",
        "Capture a screenshot of the current visible browser tab to attach as visual evidence in the chat report.",
        obj({"label": {"type": "string", "description": "Short caption describing what this screenshot shows."}}),
        tool_take_screenshot,
    ),
    ToolSpec(
        "log_finding",
        "Log a structured test point / QA finding card in the chat extension and test report summary. "
        "Use this as you verify test cases (status='pass' or 'fail') or discover UI/console/layout bugs.",
        obj(
            {
                "title": {"type": "string", "description": "Concise test point or bug title."},
                "status": {
                    "type": "string",
                    "enum": ["pass", "fail", "warning", "info"],
                    "description": "Outcome of the check.",
                },
                "severity": {
                    "type": "string",
                    "enum": ["critical", "major", "minor", "info"],
                    "description": "Impact severity (default 'info').",
                },
                "details": {"type": "string", "description": "What was observed vs expected."},
                "repro": {"type": "string", "description": "Optional brief steps to reproduce."},
            },
            ["title", "status"],
        ),
        tool_log_finding,
    ),
    ToolSpec(
        "ask_user",
        "Pause testing and ask the user a question inside the chat extension — e.g. for test credentials, "
        "expected behavior, OTP/2FA codes, or confirmation before a destructive action (delete/payment/submit). "
        "The agent resumes as soon as the user answers.",
        obj(
            {
                "question": {"type": "string", "description": "Clear question for the user."},
                "options": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional quick-reply button choices (user can always type a custom reply).",
                },
                "context": {"type": "string", "description": "Optional brief context on why this info is needed."},
            },
            ["question"],
        ),
        tool_ask_user,
    ),
]

TOOL_MAP: dict[str, ToolSpec] = {spec.name: spec for spec in TOOLS}
