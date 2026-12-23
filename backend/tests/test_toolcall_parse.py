from backend.text_filters import ToolCallTextFilter
from backend.toolcall_parse import extract_tool_calls, parse_arguments


def test_parse_arguments_tolerates_trailing_comma():
    args, err = parse_arguments('{"index": 3, "text": "hello",}')
    assert err is None
    assert args == {"index": 3, "text": "hello"}


def test_extract_qwen3_xml_tool_call():
    raw = (
        "Let me check the page.\n"
        "<tool_call>\n<function=click_element>\n"
        "<parameter=index>4</parameter>\n"
        "<parameter=wait_after_ms>500</parameter>\n"
        "</function>\n</tool_call>"
    )
    calls, rest = extract_tool_calls(raw, {"click_element"})
    assert len(calls) == 1
    assert calls[0].name == "click_element"
    assert calls[0].arguments == {"index": 4, "wait_after_ms": 500}
    assert rest == "Let me check the page."


def test_text_filter_hides_split_tool_call_marker():
    f = ToolCallTextFilter()
    out = ""
    for chunk in ["Checking ", "now <to", "ol_call><function=get_page_snapshot></function>"]:
        out += f.feed(chunk)
    out += f.flush()
    assert out == "Checking now "
