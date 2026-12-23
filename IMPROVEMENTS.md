# Remaining Improvements

What is left to do before this agent can serve as an official tester for new applications. The original bug list, real browser input, the safety gate and reference documents are done.

Effort is a rough size: **S** small, **M** medium, **L** large.

## Suggested order

| # | Improvement | Why it matters | Effort |
|---|---|---|---|
| 1 | Written test cases | Results stop depending on what the model decides to check | L |
| 2 | Expected, actual and evidence for each finding | Every verdict can be checked by a person | M |
| 3 | "Blocked" and "Not tested" statuses | Gaps are visible in the report | S |
| 4 | Live browser tests in the repo | Changes to the extension can be checked safely | M |
| 5 | Score the agent on pages with known bugs | Shows whether a change made it better or worse | M |
| 6 | Vision | Needed to find visual bugs | M |
| 7 | Repeatable regression scripts | Fast, identical re-runs | L |
| 8 | Stored test logins per role | Passwords stay out of chat; role testing | M |
| 9 | Report export, Jira and CI | Fits the team's workflow | L |

## Trustworthy results

### 1. Written test cases
Today the agent chooses its own checks from the prompt and any attached document. Two runs of the same prompt can cover different things.

- Define cases with an ID, steps, test data, expected result and severity, linked to a requirement.
- Run each case separately and record one result per case.
- Show coverage: which cases passed, failed, were blocked or were not run.
- Optional: draft cases from an attached document for a person to approve.

**Done when:** two runs of the same suite report on exactly the same cases.

### 2. Expected, actual and evidence for each finding
`log_finding` has only a title, status, severity, free-text details and steps to reproduce. Screenshots are in the chat but not linked to a finding.

- Add separate `expected` and `actual` fields, required for pass and fail.
- Link each finding to the tool result or screenshot that proves it.
- Refuse a pass that has no supporting result.

**Done when:** every pass and fail shows its proof in the report.

### 3. "Blocked" and "Not tested" statuses
These are logged as "info" with "Not tested:" in the title, and the model sometimes uses "warning" instead. Add real statuses with their own counts and filters.

### 4. Limits tested at the boundary
The prompt asks for a value just outside a limit and one exactly on it, but only one of three real-model runs tried the exact limit. Written test cases can require both values.

### 5. Consistent severity
Severity is the model's judgement and varies between runs. Take it from the test case, or define clear rules for each level.

### 6. Thinking mode for verdicts
It is off by default. Before the recent fixes it corrected a wrong list of dates, but one run took 107 seconds. Try using it only for final verdicts, and compare accuracy and time.

## What the agent can see

### 7. Vision
Waiting for a model server that accepts images. The agent takes screenshots, but the model never sees them, so it cannot judge overlaps, wrong colours, broken charts or general appearance.

- Send screenshots to the model when the server supports images.
- Compare pages with approved baseline screenshots.

### 8. Options of native dropdowns
Page snapshots show a dropdown's current value but not its options. In one test the agent needed about ten extra calls to find a missing option. List the options in the snapshot, with a cap for long lists.

### 9. Fuller accessibility and screen-size checks
Use an established rule set such as axe-core for accessibility, and run the same checks at phone, tablet and desktop widths.

## Measuring and protecting the agent

### 10. Live browser tests in the repo
The repo has unit tests only. The checks that drive the extension in a real browser were run from temporary scripts outside the repo. Add them, with their demo pages and a stand-in model, so they run without the model server.

### 11. Score the agent on pages with known bugs
Keep a set of demo pages, some with known bugs and some correct. After every change to the prompt, tools or model, record bugs found, bugs missed, false alarms, time and steps. Run each page several times, because results vary.

### 12. Automatic checks on pull requests
Run backend tests, extension tests, type checking and the build on every pull request.

## Safety and privacy

### 13. Risk rules per application
Risky actions are recognised by wording, icon and context.

- Oddly named or non-English labels can slip through. Allow extra risky words or buttons per application.
- Harmless "Remove" buttons, such as in a cart, ask for permission. Allow exceptions per application.

### 14. Stored test logins per role
Passwords given in chat or in a document are saved as written. Store test logins separately and let the agent use them by name, such as "HR manager", so the password never reaches the model or the chat. This also makes it practical to test what each role can and cannot do.

### 15. Clean up saved data
Sessions, findings, screenshots and documents stay in `data/ui_tests.db` until deleted by hand. Add automatic deletion after a set time.

## Team use

### 16. Repeatable regression scripts
Save a passing run as a script, such as Playwright, that runs without the model. Use the agent to explore new features and repair scripts when a page changes.

### 17. Better reports
The report can only be copied as Markdown. Add HTML or PDF export with screenshots, application build, browser version, model, date and tester. Also add a comparison with the previous run: new, fixed and still failing.

### 18. Jira and CI
Create Jira issues from chosen findings after a person approves them. Export results as JUnit XML and allow runs to start from CI, which needs a way to run without the side panel.

### 19. PDF and Word documents
Attachments must be `.md` or `.txt`, up to 100,000 characters together. Extract text from PDF and Word files, and find the relevant sections of longer documents.

### 20. Reusable documents
Documents belong to one session and must be attached again in the next. Allow saving them per application.

## Small clean-ups

- `extension/package.json` says version 0.1.0 and the manifest says 0.2.0. Keep one version.

## Until items 1 to 5 of the suggested order are done

Have a person review every report, and use the agent only on test environments with test data.
