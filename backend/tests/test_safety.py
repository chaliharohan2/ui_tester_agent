"""The safety gate must hold regardless of what the model asks for."""
import pytest

from backend.safety import RunState, SafetyPolicy, classify


def target(label="", **kw):
    return {"label": label, "tag": "button", "href": "", "formKind": "", "isSubmit": False, "popupText": "", "hints": "", **kw}


@pytest.mark.parametrize(("label", "category"), [
    ("Delete user", "delete"), ("Remove", "delete"), ("Permanently delete this view", "delete"), ("Reset password", "delete"),
    ("Pay invoice $9,800", "pay"), ("Place order", "pay"), ("Buy now", "pay"),
    ("Send email to all customers", "send"), ("Send", "send"), ("Email all users", "send"), ("Publish", "send"),
    ("Submit", "submit"), ("Create Account", "submit"), ("Approve", "submit"), ("Save changes", "submit"), ("Clock In", "submit"),
    ("Cancel leave", "submit"),
])
def test_risky_labels(label, category):
    risk = classify(target(label))
    assert risk is not None and risk.category == category


@pytest.mark.parametrize("label", [
    "Cancel", "Close", "Next Month", "Apply Filter", "Clear Filter", "Remove filter", "Search", "Sign In", "Attendance", "My Approvers",
    "28", "Refresh Widget", "Add to cart", "Continue", "Apply coupon", "Payslips", "Email Poller Logs", "OH7 15:11 - --:--", "Orders",
])
def test_everyday_controls_do_not_ask(label):
    assert classify(target(label)) is None


def test_context_decides_generic_buttons():
    assert classify(target("Yes", popupText="Delete this customer? Yes No")).category == "delete"
    assert classify(target("OK", popupText="Your session is ready OK")) is None
    assert classify(target("", icon="trash")).category == "delete"
    assert classify(target("Go", isSubmit=True, formKind="search")) is None
    assert classify(target("Submit", isSubmit=True, formKind="login")) is None
    assert classify(target("Absenden", isSubmit=True, formKind="other")).category == "submit"
    assert classify(target("Create user", tag="a", href="/users/new")) is None
    assert classify(target("Delete", tag="a", href="/users/1/delete")).category == "delete"
    assert classify(target("Type a message", tag="textarea", isTextEntry=True, viaEnter=True)).category == "send"


def test_site_allowlist():
    policy = SafetyPolicy.from_settings({"allowedSites": "login.example.com, 10.0.0.5:5500"}, "https://app.acme.com/home")
    assert policy.mode == "ask"
    assert policy.site_allowed("https://app.acme.com/other")
    assert policy.site_allowed("https://login.example.com/x") and policy.site_allowed("https://eu.login.example.com/")
    assert policy.site_allowed("http://10.0.0.5:5500/") and not policy.site_allowed("http://10.0.0.5:9999/")
    assert not policy.site_allowed("https://evil.com/?login.example.com")
    assert not policy.site_allowed("https://login.example.com.evil.com/")
    assert not policy.site_allowed("https://app.acme.com@evil.com/")
    assert SafetyPolicy.from_settings({"safetyMode": "off"}, "").mode == "ask"


def test_redacts_passwords_everywhere():
    state = RunState(secrets={'p"w\\1'})
    out = state.redact({"a": ['x p"w\\1 y'], "raw": '{"text": "p\\"w\\\\1"}', "n": 3})
    assert out == {"a": ["x •••••• y"], "raw": '{"text": "••••••"}', "n": 3}
    assert RunState(secrets={"test"}).redact("the latest: test") == "the latest: ••••••"
