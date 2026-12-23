"""UI Testing Agent tools: browser automation via Chrome Extension + chat reporting & Q&A."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from backend.bridge import (
    BridgeCancelledError,
    BridgeTimeoutError,
    BrowserBridge,
    Emit,
    QuestionBroker,
)
from backend.db import Database
from backend.safety import ALLOW_ONCE, BLOCK, MASK, Risk, RunState, classify, host_of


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
    state: RunState = field(default_factory=RunState)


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

    if res.get("fatal"):
        # The tab is gone or the user closed Chrome's debugging bar: end the run instead of retrying.
        ctx.stop.set()
    if not res.get("ok", True):
        raise ToolError(str(res.get("error") or f"Browser action '{action}' failed."))
    return res


# ------------------------------------------------------------------ Safety gate


def _target_params(args: dict[str, Any], *keys: str) -> dict[str, Any]:
    params: dict[str, Any] = {}
    if args.get("index") is not None:
        try:
            params["index"] = int(args["index"])
        except (TypeError, ValueError) as exc:
            raise ToolError(f"index must be a whole number, got {args['index']!r}.") from exc
    for key in keys:
        value = str(args.get(key) or "").strip()
        if value and "index" not in params:
            params[key] = value
    if not params:
        raise ToolError(f"Provide 'index' (from get_page_snapshot/find_elements){''.join(f' or {k!r}' for k in keys)}.")
    return params


async def _ask_permission(ctx: ToolContext, question: str, context: str, always: str) -> str:
    """Returns 'once', 'always' or a refusal reason. Anything but an explicit yes is a refusal."""
    try:
        res = await ctx.questions.ask(
            ctx.emit, ctx.stop, tool_call_id=ctx.call_id, question=question,
            options=[ALLOW_ONCE, always, BLOCK], context=context,
        )
    except BridgeTimeoutError:
        return "nobody answered the permission request"
    except BridgeCancelledError as exc:
        raise ToolError(str(exc)) from exc
    answer = str(res.get("answer") or "").strip()
    if not res.get("cancelled") and answer == ALLOW_ONCE:
        return "once"
    if not res.get("cancelled") and answer == always:
        return "always"
    return f"the user said: {answer}" if answer and answer != BLOCK else "the user blocked it"


async def _check_site(ctx: ToolContext, url: str) -> None:
    policy = ctx.state.policy
    if policy.site_allowed(url):
        return
    host = host_of(url)
    refusal = f"Not done: {host} is outside the sites allowed for this test"
    if policy.mode == "readonly" or host in policy.denied_sites:
        raise ToolError(f"{refusal}. Stay on the site under test.")
    always = f"Allow {host} for this run"
    verdict = await _ask_permission(
        ctx, f"The agent wants to use a different site: {host}. Allow it?",
        f"{url[:200]}\nThis run started on {host_of(policy.start_url) or 'another site'}.", always,
    )
    if verdict == "always":
        policy.approved_sites.add(host)
    elif verdict != "once":
        policy.denied_sites.add(host)
        raise ToolError(f"{refusal} and {verdict}. Do not try to reach it another way.")


async def _check_risk(ctx: ToolContext, target: dict[str, Any], action: str) -> None:
    """Stop delete / pay / send / submit actions until the user has agreed."""
    ctx.state.last_action_approved = False
    risk = classify(target)
    if risk is not None:
        await _require_approval(ctx, risk, str(target.get("pageUrl") or ""), action)


async def _require_approval(ctx: ToolContext, risk: Risk, page_url: str, action: str) -> None:
    state, policy = ctx.state, ctx.state.policy
    if policy.mode == "allow" or risk.key in policy.approved:
        state.last_action_approved = True
        return
    refusal = f"Not done: {action} \"{risk.label}\" is a {risk.category} action"
    advice = "Do not attempt it another way. Continue with other checks and report this one as not tested."
    if policy.mode == "readonly":
        raise ToolError(f"{refusal} and this run is read-only. {advice}")
    if risk.key in policy.denied:
        raise ToolError(f"{refusal} that the user already blocked in this run. {advice}")
    host = host_of(page_url)
    always = f"Allow every \"{risk.label[:40]}\" this run"
    verdict = await _ask_permission(
        ctx, f"Allow the agent to {action} \"{risk.label}\"? This may {risk.category} something for real.",
        " · ".join(p for p in (f"On {host}" if host else "", f"Next to: {risk.where}" if risk.where else "") if p), always,
    )
    if verdict == "always":
        policy.approved.add(risk.key)
    elif verdict != "once":
        policy.denied.add(risk.key)
        raise ToolError(f"{refusal} and {verdict}. {advice}")
    state.last_action_approved = True


async def _authorize(ctx: ToolContext, params: dict[str, Any], action: str, *, risky: bool = True, **extra: Any) -> dict[str, Any]:
    """Pin the target to one element, check site and risk, and return its description."""
    res = await _run_browser_action(ctx, "describe_target", {**params, **extra})
    target = res.get("data") or {}
    await _check_site(ctx, str(target.get("pageUrl") or ""))
    ctx.state.last_action_approved = False
    if risky:
        await _check_risk(ctx, target, action)
    ctx.state.acted = True
    return target


# ------------------------------------------------------------------ Formatting


def _format_element(el: dict[str, Any]) -> str:
    tag, role = el.get("tag", ""), el.get("role", "")
    kind = tag + (f" type={el['type']}" if el.get("type") else "") + (f" role={role}" if role and role != tag else "")
    bits = [f"[{el.get('index')}] <{kind}>"]
    name = el.get("name") or ""
    if name:
        bits.append(f'"{name}"')
    elif el.get("icon"):
        bits.append(f"(no label, icon: {el['icon']})")
    if el.get("media"):
        bits.append(f"icons: {el['media']}")
    if el.get("placeholder") and el["placeholder"] != name:
        bits.append(f'placeholder="{el["placeholder"]}"')
    if el.get("value") not in (None, ""):
        bits.append(f'value="{el["value"]}"')
    if el.get("href"):
        bits.append(f'href="{el["href"]}"')
    if el.get("flags"):
        bits.append(f"({', '.join(el['flags'])})")
    if el.get("testId"):
        bits.append(f'testid="{el["testId"]}"')
    if el.get("frame"):
        bits.append("in iframe")
    return " ".join(bits)


_ZONES = (("popup", "In the open popup/dialog"), ("view", "On screen"), ("page", "Off screen (scroll or click by index)"))


def _format_snapshot(data: dict[str, Any]) -> str:
    vp = data.get("viewport") or {}
    lines = [
        f"URL: {data.get('url', '')}",
        f"Title: {data.get('title', '')}",
        f"Viewport: {vp.get('width', '?')}x{vp.get('height', '?')} | Scroll: {vp.get('scrollY', 0)}/{vp.get('scrollHeight', '?')}px "
        f"(horizontal overflow: {'YES' if vp.get('horizontalOverflow') else 'no'})",
    ]
    if data.get("notice"):
        lines.append(f"NOTE: {data['notice']}")
    tabs = data.get("openTabs") or []
    if len(tabs) > 1:
        lines.append("Tabs in this test:")
        lines += [f"  tab {t['id']}{' (current)' if t.get('current') else ''}: {t.get('url')} \"{t.get('title')}\"" for t in tabs]
    if data.get("activeElement"):
        lines.append(f"Focused element: {data['activeElement']}")

    for popup in data.get("popups") or []:
        lines.append(f"\nOPEN POPUP/DIALOG \"{popup.get('title') or 'untitled'}\": {popup.get('text', '')}")
    if data.get("alerts"):
        lines.append("\nVisible alerts / validation errors:")
        lines += [f"  - {alert}" for alert in data["alerts"]]

    elements = data.get("elements") or []
    total = data.get("total") or len(elements)
    if total > len(elements):
        lines.append(
            f"\nInteractive elements: {len(elements)} of {total} listed. {total - len(elements)} ARE NOT SHOWN; "
            f"use find_elements(query=...) for them, or a larger max_elements."
        )
    else:
        lines.append(f"\nInteractive elements (all {total}):")
    for zone, heading in _ZONES:
        group = [el for el in elements if (el.get("zone") or "view") == zone]
        if group:
            lines.append(f" {heading}:")
            lines += ["  " + _format_element(el) for el in group]

    text = (data.get("text") or "").strip()
    if text:
        cut = " (cut off; more text exists, use find_elements or wait_for to check for specific text)" if data.get("textTruncated") else ""
        lines.append(f"\nVisible page text{cut}:\n{text}")
    for frame in data.get("frames") or []:
        lines.append(f"\nText inside iframe {frame.get('url')}:\n{frame.get('text') or '(empty)'}")
    for url in data.get("unreadableFrames") or []:
        lines.append(f"\nWARNING: the content of iframe {url} could not be read. Do not draw conclusions about it.")

    errors, failed = data.get("consoleErrorCount") or 0, data.get("networkErrorCount") or 0
    if errors or failed:
        lines.append(
            f"\nCaptured runtime errors so far: {errors} console/JS error(s), {failed} failed network request(s). "
            f"Call get_console_and_network_errors for details."
        )
    return "\n".join(lines)


# ------------------------------------------------------------------ Browser tools


def _int(args: dict[str, Any], key: str, default: int, low: int, high: int) -> int:
    try:
        value = int(args[key]) if args.get(key) is not None else default
    except (TypeError, ValueError):
        value = default
    return max(low, min(value, high))


async def tool_get_page_snapshot(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params = {"include_text": bool(args.get("include_text", True)), "max_elements": _int(args, "max_elements", 200, 10, 500)}
    data = (await _run_browser_action(ctx, "get_page_snapshot", params)).get("data") or {}
    shown, total = len(data.get("elements") or []), data.get("total") or 0
    count = f"{shown} of {total}" if total > shown else str(shown)
    return ToolResult(_format_snapshot(data), summary=f"{count} elements · {data.get('title') or data.get('url') or 'page'}"[:120])


async def tool_find_elements(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    query, selector = str(args.get("query") or "").strip(), str(args.get("selector") or "").strip()
    if not query and not selector:
        raise ToolError("Provide 'query' (visible text/label/href/id substring) and/or 'selector' (CSS selector).")
    params = {
        "query": query, "selector": selector, "include_hidden": bool(args.get("include_hidden", False)),
        "max_results": _int(args, "max_results", 20, 1, 100),
    }
    data = (await _run_browser_action(ctx, "find_elements", params)).get("data") or {}
    matches = data.get("matches") or []
    if not matches:
        hint = "" if params["include_hidden"] else " (visible elements only; include_hidden=true also searches hidden ones)"
        return ToolResult(f"No elements matched query={query!r} selector={selector!r}{hint}.", summary="0 matches")
    total = max(data.get("total") or 0, len(matches))
    more = f" {total - len(matches)} more are NOT shown; raise max_results or narrow the query." if total > len(matches) else ""
    lines = [f"Found {total} matching element(s).{more}"]
    for el in matches:
        notes = ([] if el.get("clickable") else ["not clickable"]) + ([] if el.get("visible", True) else ["HIDDEN from users"])
        lines.append(f"  {_format_element(el)} selector={el.get('selector', '')}{' - ' + ', '.join(notes) if notes else ''}")
    return ToolResult("\n".join(lines), summary=f"{len(matches)} of {total} match(es)" if more else f"{total} match(es)")


async def _click(ctx: ToolContext, args: dict[str, Any], verb: str, **extra: Any) -> ToolResult:
    params = _target_params(args, "text", "selector")
    target = await _authorize(ctx, params, verb, for_click=True)
    # From here on use the exact element that was judged, and insist that its label is unchanged.
    pinned = {"index": target["index"], "expect_label": target.get("label", "")} if target.get("index") is not None else params
    data = (await _run_browser_action(ctx, "click_element", {**pinned, "wait_after_ms": _int(args, "wait_after_ms", 700, 0, 5000), **extra})).get("data") or {}
    message = data.get("message") or "Clicked element."
    if target.get("ties"):
        message += f" Note: {target['ties']} other element(s) match {params.get('text')!r} equally well; use an [index] to choose another."
    return ToolResult(message, summary=data.get("label") or f"clicked {params}")


async def tool_click_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    kind = str(args.get("kind") or "single").lower()
    if kind == "double":
        return await _click(ctx, args, "double-click", click_count=2)
    if kind == "right":
        return await _click(ctx, args, "right-click", button="right")
    return await _click(ctx, args, "click")


async def tool_type_text(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params = _target_params(args, "selector")
    text, press_enter = str(args.get("text", "")), bool(args.get("press_enter", False))
    if text and not text.strip("•"):
        raise ToolError(f"{MASK} is a hidden password from earlier in this chat, not its real value. Take it from the user's message or use ask_user.")
    target = await _authorize(ctx, params, "type and press Enter, activating", risky=press_enter, via_enter=press_enter)
    if target.get("isPassword") and text:
        ctx.state.secrets.add(text)
    await ctx.emit({"type": "tool_args", "id": ctx.call_id, "args": ctx.state.redact(args)})
    pinned = {"index": target["index"]} if target.get("index") is not None else params
    data = (await _run_browser_action(
        ctx, "type_text", {**pinned, "text": text, "clear": bool(args.get("clear", True)), "press_enter": press_enter},
        timeout_s=60.0,
    )).get("data") or {}
    message = data.get("message") or "Typed into element."
    if text and not target.get("isPassword"):
        # Language models miscount characters, which makes checks of length limits wrong.
        message += f" (typed text is {len(text)} character{'' if len(text) == 1 else 's'} long)"
    return ToolResult(message, ok="WARNING: the field does NOT" not in message, summary=data.get("label") or f"typed into {params}")


async def tool_select_option(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params, value = _target_params(args, "selector"), str(args.get("value", ""))
    target = await _authorize(ctx, params, "select in", risky=False)
    pinned = {"index": target["index"]} if target.get("index") is not None else params
    data = (await _run_browser_action(ctx, "select_option", {**pinned, "value": value})).get("data") or {}
    return ToolResult(data.get("message") or f"Selected '{value}'.", ok=not data.get("reverted"), summary=f"selected {value}")


async def tool_press_key(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    key = str(args.get("key") or "")
    key = key if key == " " else key.strip()
    if not key:
        raise ToolError("key is required (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown', 'Control+a').")
    activates = key.rpartition("+")[2].strip().lower() in ("enter", "return", "space", "spacebar", "") or key == " "
    target = (await _run_browser_action(ctx, "describe_target", {"focused": True})).get("data") or {}
    await _check_site(ctx, str(target.get("pageUrl") or ""))
    ctx.state.last_action_approved = False
    space_in_text = key.lower() in (" ", "space", "spacebar") and target.get("isTextEntry")
    if activates and target.get("label") is not None and not space_in_text:
        await _check_risk(ctx, target, f"press {key} on")
    ctx.state.acted = True
    data = (await _run_browser_action(ctx, "press_key", {"key": key, "times": _int(args, "times", 1, 1, 50)})).get("data") or {}
    return ToolResult(data.get("message") or f"Pressed key '{key}'.", summary=f"key {key}")


async def tool_hover_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    data = (await _run_browser_action(ctx, "hover_element", _target_params(args, "text", "selector"))).get("data") or {}
    return ToolResult(data.get("message") or "Hovered element.", summary=data.get("label") or "hovered")


async def tool_drag_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    source = _target_params({"index": args.get("from_index")})
    goal = _target_params({"index": args.get("to_index")})
    await _authorize(ctx, source, "drag", risky=False)
    # Dropping on a "Delete" area is as final as clicking a delete button.
    await _authorize(ctx, goal, "drop onto")
    data = (await _run_browser_action(ctx, "drag_element", {"from_index": source["index"], "to_index": goal["index"]})).get("data") or {}
    return ToolResult(data.get("message") or "Dragged element.", summary="dragged")


async def tool_upload_file(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params = _target_params(args, "selector")
    target = await _authorize(ctx, params, "attach a file to", risky=False)
    pinned = {"index": target["index"]} if target.get("index") is not None else params
    payload = {
        **pinned, "filename": str(args.get("filename") or "test.txt"), "content": str(args.get("content") or "UI test file"),
        "size_kb": _int(args, "size_kb", 0, 0, 25_000), "mime_type": str(args.get("mime_type") or ""),
    }
    data = (await _run_browser_action(ctx, "upload_file", payload)).get("data") or {}
    return ToolResult(data.get("message") or "Attached file.", summary=f"attached {payload['filename']}")


async def tool_handle_dialog(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    if not isinstance(args.get("accept"), bool):
        raise ToolError("accept is required: true for OK, false for Cancel.")
    accept = args["accept"]
    info = (await _run_browser_action(ctx, "get_dialog", {})).get("data") or {}
    dialog = info.get("dialog")
    if not dialog:
        raise ToolError("No JavaScript dialog is open.")
    if accept and dialog.get("type") != "alert":
        await _check_site(ctx, str(info.get("pageUrl") or ""))
        if not ctx.state.last_action_approved:
            # "Are you sure?" says nothing reliable about what follows, so any confirmation needs the user.
            message = " ".join(str(dialog.get("message") or dialog.get("type")).split())
            await _require_approval(ctx, Risk("submit", message[:160]), str(info.get("pageUrl") or ""), "accept the dialog")
    params: dict[str, Any] = {"accept": accept}
    if args.get("prompt_text") is not None:
        params["prompt_text"] = str(args["prompt_text"])
    data = (await _run_browser_action(ctx, "handle_dialog", params)).get("data") or {}
    return ToolResult(data.get("message") or "Dialog handled.", summary="accepted" if accept else "dismissed")


async def tool_switch_tab(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    if args.get("tab_id") is None:
        raise ToolError("tab_id is required; the snapshot lists the tabs of this test.")
    data = (await _run_browser_action(ctx, "switch_tab", {"tab_id": _int(args, "tab_id", 0, 0, 2**53)})).get("data") or {}
    return ToolResult(data.get("message") or "Switched tab.", summary=str(data.get("url") or "")[:90])


async def tool_scroll_page(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params: dict[str, Any] = {"amount": _int(args, "amount", 600, 50, 5000)}
    if args.get("direction"):
        params["direction"] = str(args["direction"]).lower()
    if args.get("index") is not None:
        params["index"] = _int(args, "index", 0, 0, 2**31)
    data = (await _run_browser_action(ctx, "scroll_page", params)).get("data") or {}
    return ToolResult(data.get("message") or "Scrolled.", summary=f"scroll {params.get('direction', 'to element')}")


def _nav_result(data: dict[str, Any], text: str) -> ToolResult:
    note = f" {data['note']}" if data.get("note") else ""
    return ToolResult(f"{text} {data.get('url', '')} (title: {data.get('title', '')}).{note}", ok="failed to load" not in note, summary=str(data.get("url", ""))[:90])


async def tool_navigate(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    url = str(args.get("url") or "").strip()
    if not url.startswith(("http://", "https://")):
        raise ToolError("url is required and must start with http:// or https://")
    await _check_site(ctx, url)
    return _nav_result((await _run_browser_action(ctx, "navigate", {"url": url})).get("data") or {}, "Now at")


async def tool_browser_nav(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    action = str(args.get("action") or "").lower()
    if action not in ("back", "forward", "reload"):
        raise ToolError("action must be one of: back, forward, reload.")
    return _nav_result((await _run_browser_action(ctx, "browser_nav", {"action": action})).get("data") or {}, f"Browser {action} done. Now at")


async def tool_wait_for(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    timeout_ms = _int(args, "timeout_ms", 5000, 200, 20000)
    params = {"text": str(args.get("text") or "").strip(), "selector": str(args.get("selector") or "").strip(), "timeout_ms": timeout_ms}
    data = (await _run_browser_action(ctx, "wait_for", params, timeout_s=timeout_ms / 1000.0 + 15.0)).get("data") or {}
    found = bool(data.get("found", True))
    return ToolResult(data.get("message") or ("Condition met." if found else "Condition timed out."), ok=found, summary="found" if found else "timed out")


async def tool_inspect_element(ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
    params = _target_params(args, "text", "selector")
    data = (await _run_browser_action(ctx, "inspect_element", params)).get("data") or {}
    return ToolResult(json.dumps(data, indent=1, ensure_ascii=False), summary=data.get("selector") or "inspected")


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
    total = max(data.get("total") or 0, len(issues))
    lines = [f"Automated layout & accessibility audit found {total} issue(s){f', first {len(issues)} listed' if total > len(issues) else ''}:"]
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
                f"  - {item.get('method', 'GET')} {item.get('kind') or 'request'} {item.get('url', '')} -> "
                f"{item.get('status', 'network_error')} {item.get('error', '')}".strip()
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
    args = ctx.state.redact(args)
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


_INDEX = {"type": "integer", "description": "Element [index] from get_page_snapshot or find_elements."}
_SELECTOR = {"type": "string", "description": "Standard CSS selector, only if you have no index."}
_TEXT = {"type": "string", "description": "Exact visible label (e.g. 'HRMS'), if you have no index."}

TOOLS: list[ToolSpec] = [
    ToolSpec(
        "get_page_snapshot",
        "Read the tab under test: URL, open popups/dialogs, alerts, interactive elements with [index] numbers "
        "(popup first, then on-screen, then off-screen), visible text including icon labels, and iframe content. "
        "An [index] keeps pointing at the same element until that element leaves the page.",
        obj({
            "include_text": {"type": "boolean", "description": "Include readable page text (default true)."},
            "max_elements": {"type": "integer", "description": "Max interactive elements to list (default 200, max 500)."},
        }),
        tool_get_page_snapshot,
    ),
    ToolSpec(
        "find_elements",
        "Search the page, including iframes, for elements by visible text, label, href, id, class or data-date ('query') "
        "and/or CSS 'selector'. Each result gets an [index].",
        obj({
            "query": {"type": "string", "description": "Case-insensitive substring."},
            "selector": {"type": "string", "description": "Optional standard CSS selector."},
            "include_hidden": {"type": "boolean", "description": "Also return elements users cannot see (default false)."},
            "max_results": {"type": "integer", "description": "Max matches to return (default 20, max 100)."},
        }),
        tool_find_elements,
    ),
    ToolSpec(
        "click_element",
        "Click with a real mouse and report what changed (popups, messages, URL, new tabs, failed requests). Fails if the "
        "element is disabled or covered, because a user could not click it either: report that as a bug, do not work around it. "
        "Delete/pay/send/submit actions automatically ask the user for permission.",
        obj({
            "index": _INDEX, "text": _TEXT, "selector": _SELECTOR,
            "kind": {"type": "string", "enum": ["single", "double", "right"], "description": "Kind of click (default single)."},
            "wait_after_ms": {"type": "integer", "description": "How long to watch for effects (default 700, max 5000)."},
        }),
        tool_click_element,
    ),
    ToolSpec(
        "type_text",
        "Click a field and type into it with the real keyboard, then verify what the field contains. Also works on code editors "
        "(CodeMirror, Monaco, Ace) and rich text. Dates use YYYY-MM-DD, times HH:MM.",
        obj(
            {
                "index": _INDEX, "selector": _SELECTOR,
                "text": {"type": "string", "description": "Text to type."},
                "clear": {"type": "boolean", "description": "Replace the existing value (default true)."},
                "press_enter": {"type": "boolean", "description": "Press Enter afterwards (default false)."},
            },
            ["text"],
        ),
        tool_type_text,
    ),
    ToolSpec(
        "select_option",
        "Choose an option of a native <select> by label or value. For custom dropdowns, click to open and then click the option.",
        obj({"index": _INDEX, "selector": _SELECTOR, "value": {"type": "string", "description": "Option label or value."}}, ["value"]),
        tool_select_option,
    ),
    ToolSpec(
        "press_key",
        "Press a real key or combination on the focused element, e.g. Enter, Escape, Tab, ArrowDown, Control+a. "
        "Reports what changed and where focus is now.",
        obj({
            "key": {"type": "string", "description": "Key name or combination."},
            "times": {"type": "integer", "description": "Repeat count (default 1)."},
        }, ["key"]),
        tool_press_key,
    ),
    ToolSpec(
        "hover_element",
        "Move the real mouse over an element and leave it there; reports tooltips or menus that appear.",
        obj({"index": _INDEX, "text": _TEXT, "selector": _SELECTOR}),
        tool_hover_element,
    ),
    ToolSpec(
        "drag_element",
        "Drag one element and drop it on another with the real mouse.",
        obj({"from_index": _INDEX, "to_index": _INDEX}, ["from_index", "to_index"]),
        tool_drag_element,
    ),
    ToolSpec(
        "upload_file",
        "Attach a generated test file to a file input. No real files from the user's computer are used.",
        obj({
            "index": _INDEX, "selector": _SELECTOR,
            "filename": {"type": "string", "description": "e.g. 'resume.pdf'."},
            "content": {"type": "string", "description": "Text content of the file."},
            "size_kb": {"type": "integer", "description": "Pad the file to this size, to test size limits (max 25000)."},
            "mime_type": {"type": "string", "description": "e.g. 'application/pdf'."},
        }, ["filename"]),
        tool_upload_file,
    ),
    ToolSpec(
        "handle_dialog",
        "Answer an open JavaScript alert/confirm/prompt dialog. The page is frozen until this is called.",
        obj({
            "accept": {"type": "boolean", "description": "true = OK, false = Cancel."},
            "prompt_text": {"type": "string", "description": "Text to enter in a prompt dialog."},
        }, ["accept"]),
        tool_handle_dialog,
    ),
    ToolSpec(
        "switch_tab",
        "Continue testing in another tab opened during this test (tab ids appear in click results and the snapshot).",
        obj({"tab_id": {"type": "integer", "description": "Tab id."}}, ["tab_id"]),
        tool_switch_tab,
    ),
    ToolSpec(
        "scroll_page",
        "Scroll the page, or the scrollable panel around an element when both 'index' and 'direction' are given. "
        "With only 'index', brings that element into view.",
        obj({
            "direction": {"type": "string", "enum": ["down", "up", "top", "bottom"]},
            "amount": {"type": "integer", "description": "Pixels for up/down (default 600)."},
            "index": _INDEX,
        }),
        tool_scroll_page,
    ),
    ToolSpec(
        "navigate",
        "Open an http/https URL in the tab under test and wait for it to load. Other sites need the user's permission.",
        obj({"url": {"type": "string", "description": "Full http:// or https:// URL."}}, ["url"]),
        tool_navigate,
    ),
    ToolSpec(
        "browser_nav",
        "Browser back, forward or reload.",
        obj({"action": {"type": "string", "enum": ["back", "forward", "reload"]}}, ["action"]),
        tool_browser_nav,
    ),
    ToolSpec(
        "wait_for",
        "Wait until text or a CSS selector is visible, or just wait timeout_ms if neither is given.",
        obj({
            "text": {"type": "string", "description": "Visible substring to wait for."},
            "selector": {"type": "string", "description": "CSS selector to wait for."},
            "timeout_ms": {"type": "integer", "description": "Maximum wait (default 5000)."},
        }),
        tool_wait_for,
    ),
    ToolSpec(
        "inspect_element",
        "Details of one element: styles, size, whether the mouse can reach it, validation state, icon labels, attributes.",
        obj({"index": _INDEX, "text": _TEXT, "selector": _SELECTOR}),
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
        "Console errors/warnings, uncaught JS exceptions, and failed requests of every kind (images, scripts, API calls), "
        "including API calls that answered 200 with an error in the body.",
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
        "expected behavior or OTP/2FA codes. Not needed for permission: risky actions ask by themselves. "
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
