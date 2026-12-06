"""Shared playbook: failure-signature classes → remediation hints.

Ported from the JS pulse (branch-5-12-2026 scripts/pulse-mcp-server.mjs) so
both surfaces give the same advice for the same error shape.
"""

import re

# (regex, hint) — ordered; first match wins. Unknown signatures yield None.
PLAYBOOK = [
    (re.compile(r"timeout.*(exceeded|of .*ms)|waiting for", re.I),
     "Timeout: verify the waitFor/expect poll window matches realistic app latency; check for slow resources, race conditions, or a selector that never resolves. Consider tracing to see which await is stuck."),
    (re.compile(r"(no element|locator|waiting for locator|failed to find|not found|not visible)", re.I),
     "Locator: element missing — is the selector stale (renamed/moved UI), behind a loading state, or does an earlier action (auth, navigation) need to complete first? Re-run with trace to see DOM state at failure."),
    (re.compile(r"(network|request|fetch|api).*(failed|error|abort)|ERR_|ECONN|net::", re.I),
     "Network: the app under test lost a request — check the endpoint's availability from CI, auth token expiry, CORS, and whether the test depends on external third parties. Prefer route mocks for determinism."),
    (re.compile(r"(assert|expect|to be|to have|received)", re.I),
     "Assertion: the app rendered but wrong state — decide if the expectation or the app is wrong. If data-driven, check fixture/test data drift; if visual, compare a screenshot from a passing run."),
    (re.compile(r"pointer|intercept|click.*intercepted|obscures|overlay", re.I),
     "Interaction: the element was covered or moved — an overlay/toast/spinner intercepted the pointer. Wait for dismissal, or scope the selector to the stable parent."),
    (re.compile(r"navigation|page\.goto|ERR_NAME|dns", re.I),
     "Navigation: page failed to load — verify baseURL reachability in CI, DNS, and that no server-side warmup is required."),
    (re.compile(r"detached|stale|element is not attached", re.I),
     "Detached: the DOM node was replaced mid-action (re-render, frame reload). Wait for the network/render to settle, then re-query the locator instead of reusing a handle."),
]


def playbook_hint(signature: str | None) -> str | None:
    """Remediation hint for a failure signature, or None when unclassifiable."""
    if not signature:
        return None
    for rx, hint in PLAYBOOK:
        if rx.search(signature):
            return hint
    return None
