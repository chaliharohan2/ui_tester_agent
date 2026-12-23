"""Stream filters that hide inline fallback XML tool-call tags while streaming."""

from __future__ import annotations


class ToolCallTextFilter:
    """Hides a tool call the model wrote as text (``<tool_call>`` / ``<function=``) and
    everything after it. The agent parses the full text afterwards."""

    MARKERS = ("<tool_call>", "<function=")

    def __init__(self) -> None:
        self.pending = ""
        self.hiding = False

    def feed(self, text: str) -> str:
        if self.hiding:
            return ""
        self.pending += text
        for marker in self.MARKERS:
            index = self.pending.find(marker)
            if index >= 0:
                self.hiding = True
                visible, self.pending = self.pending[:index], ""
                return visible
        keep = 0
        for marker in self.MARKERS:
            for size in range(min(len(marker) - 1, len(self.pending)), 0, -1):
                if marker.startswith(self.pending[-size:]):
                    keep = max(keep, size)
                    break
        visible = self.pending[: len(self.pending) - keep]
        self.pending = self.pending[len(self.pending) - keep :]
        return visible

    def flush(self) -> str:
        rest, self.pending = ("" if self.hiding else self.pending), ""
        return rest
