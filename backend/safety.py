"""Safety policy enforced in code: which sites the agent may act on, and which actions need the user.

The model never sees an approval step it could skip. Every acting tool first asks the extension to
describe the element, this module judges it, and only then is the click or key press sent.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlsplit

Mode = Literal["ask", "readonly", "allow"]
MODES: tuple[Mode, ...] = ("ask", "readonly", "allow")

MASK = "••••••"
ALLOW_ONCE = "Allow once"
BLOCK = "Block"


@dataclass(frozen=True)
class Risk:
    category: str  # delete | pay | send | submit
    label: str
    where: str = ""

    @property
    def key(self) -> str:
        return f"{self.category}:{self.label.lower()}"


_DELETE = re.compile(
    r"\b(delete|remove|erase|destroy|purge|wipe|terminate|deactivate|disable|suspend|revoke|archive|"
    r"unsubscribe|reset|clear all|empty (cart|trash|bin)|close account|discard)\b", re.I)
_PAY = re.compile(
    r"\b(pay|purchase|buy|place (your |my )?order|order now|complete (order|purchase|payment|booking)|"
    r"confirm (order|purchase|payment)|transfer|donate|refund|withdraw|charge|subscribe|finish)\b", re.I)
_SEND = re.compile(
    r"\b(send|resend|notify|broadcast|invite|publish|e-?mail (to |all|everyone|customers?|users?))\b|^(post|share|reply)$", re.I)
_SUBMIT = re.compile(
    r"\b(submit|approve|reject|confirm|save|create|register|sign ?up|deploy|release|import|sync|regulari[sz]e|"
    r"clock[- ]?(in|out)|check[- ](in|out)|punch (in|out)|upload|apply|update|cancel (request|order|leave|"
    r"booking|subscription|appointment|meeting))\b|^(add|book)$", re.I)
# Never waved through, whatever else the caption says.
_STRONG = re.compile(r"\b(delete|erase|destroy|purge|wipe|terminate|pay)\b", re.I)
_MESSAGE_BOX = re.compile(r"\b(message|reply|comment|chat|post)\b", re.I)
_NEUTRAL_CONFIRM = re.compile(r"^(ok|okay|yes|yes,.*|proceed|continue|confirm|done|accept|agree|i understand)$", re.I)
# Everyday controls whose wording overlaps with the lists above.
_HARMLESS = re.compile(
    r"^(sign ?in|log ?in|login|log ?out|sign ?out|search|find|go|next|previous|back|cancel|close|refresh|"
    r"refresh .*|reload|continue shopping|no|dismiss|got it|×|x)$|\b(filters?|sort(ing)?|search|columns?|zoom|view|coupon|cookies?)\b|\badd to (cart|bag|basket|wish ?list)\b", re.I)
_STEP = re.compile(r"^(continue|next|proceed|start|go)( .*)?$", re.I)
_ICONS = re.compile(r"(trash|delete|remove|bin|eraser)", re.I)
_REAL_LINK = re.compile(r"^(?!#$|javascript:|$)", re.I)


def classify(target: dict[str, Any]) -> Risk | None:
    """Decide whether activating this element could delete, pay, send or submit something."""
    label = " ".join(str(target.get("label") or "").split())
    popup_title = str(target.get("popupTitle") or "")
    popup = f"{popup_title} {target.get('popupText') or ''}".strip()
    where = str(target.get("rowText") or popup_title or "")[:120]
    shown = label or str(target.get("icon") or target.get("hints") or "unlabeled control")[:60]

    def risk(category: str) -> Risk:
        return Risk(category, shown[:80], where)

    # Long text means a card or row, not a button caption; matching words in it would be noise.
    caption = label if len(label) <= 60 else ""
    if target.get("viaEnter") and target.get("isTextEntry") and target.get("tag") != "input" and _MESSAGE_BOX.search(f"{label} {target.get('hints') or ''}"):
        return risk("send")
    if caption and _HARMLESS.search(caption) and not _STRONG.search(caption):
        return None
    if caption:
        is_link = bool(_REAL_LINK.match(str(target.get("href") or ""))) and target.get("tag") in ("a", "span", "li")
        if _DELETE.search(caption):
            return risk("delete")
        if _PAY.search(caption):
            return risk("pay")
        # A normal link only opens a page ("Create user" -> form); the form's own button is checked later.
        if not is_link:
            if _NEUTRAL_CONFIRM.match(caption) and popup:
                for category, pattern in (("delete", _DELETE), ("pay", _PAY), ("send", _SEND), ("submit", _SUBMIT)):
                    if pattern.search(popup):
                        return risk(category)
            if _SEND.search(caption):
                return risk("send")
            if target.get("formKind") in ("login", "search") and target.get("isSubmit"):
                return None
            if _SUBMIT.search(caption):
                return risk("submit")
    else:
        hints = f"{target.get('icon') or ''} {target.get('hints') or ''}"
        if not label and _ICONS.search(hints):
            return risk("delete")
    if target.get("isSubmit") and target.get("formKind") == "other" and not _STEP.match(caption):
        return risk("submit")
    return None


def host_of(url: str) -> str:
    try:
        return (urlsplit(url).netloc or "").rpartition("@")[2].lower()
    except ValueError:
        return ""


def _site_matches(host: str, entry: str) -> bool:
    entry = host_of(entry) if "://" in entry else entry.strip().strip("/").lower()
    if not entry:
        return False
    if ":" in entry:
        return host == entry
    name = host.partition(":")[0]
    return name == entry or name.endswith("." + entry)


@dataclass
class SafetyPolicy:
    mode: Mode = "ask"
    allowed_sites: list[str] = field(default_factory=list)
    start_url: str = ""
    approved: set[str] = field(default_factory=set)
    denied: set[str] = field(default_factory=set)
    approved_sites: set[str] = field(default_factory=set)
    denied_sites: set[str] = field(default_factory=set)

    @classmethod
    def from_settings(cls, settings: dict[str, Any], start_url: str) -> "SafetyPolicy":
        mode = settings.get("safetyMode")
        raw = settings.get("allowedSites") or ""
        entries = raw if isinstance(raw, list) else re.split(r"[,\s]+", str(raw))
        return cls(
            mode=mode if mode in MODES else "ask",
            allowed_sites=[str(e) for e in entries if str(e).strip()],
            start_url=start_url,
        )

    def site_allowed(self, url: str) -> bool:
        host = host_of(url)
        if not host:
            return url.startswith("about:blank") or url == "" or not host_of(self.start_url)
        start = host_of(self.start_url)
        if start and host.partition(":")[0] == start.partition(":")[0]:
            return True
        return host in self.approved_sites or any(_site_matches(host, e) for e in self.allowed_sites)


@dataclass
class RunState:
    """Safety facts shared by all tool calls of one run."""

    policy: SafetyPolicy = field(default_factory=SafetyPolicy)
    # True right after the user approved an action, so its own "Are you sure?" box is not asked twice.
    last_action_approved: bool = False
    acted: bool = False
    secrets: set[str] = field(default_factory=set)

    def redact(self, value: Any) -> Any:
        """Replace every password typed in this run, wherever it appears in a nested structure."""
        if not self.secrets:
            return value
        if isinstance(value, str):
            for secret in sorted(self.secrets, key=len, reverse=True):
                # Tool-call arguments are stored as JSON text, where quotes and backslashes are escaped.
                for form in {secret, json.dumps(secret, ensure_ascii=False)[1:-1]}:
                    # A short password such as "test" must not blank out parts of ordinary words.
                    pattern = re.escape(form) if len(form) >= 6 else rf"(?<!\w){re.escape(form)}(?!\w)"
                    value = re.sub(pattern, MASK, value)
            return value
        if isinstance(value, dict):
            return {k: self.redact(v) for k, v in value.items()}
        if isinstance(value, list):
            return [self.redact(v) for v in value]
        return value
