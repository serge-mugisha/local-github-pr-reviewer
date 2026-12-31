---
name: reviewer-mcp
description: Automatically use the local GitHub PR Reviewer MCP after an agent opens or materially updates a PR in a registered repository, or whenever Reviewer is requested; covers exact-head AI self-review, durable operation waiting, thread disposition, and final gate validation.
---

# Reviewer MCP

Reviewer is a local second-opinion system. It reads GitHub PR metadata and diffs, checks out the
exact PR head locally, runs the configured AI provider, and persists reviews and threads locally.
Its threads are not GitHub review comments and it does not replace CI, approvals, or human review.

Treat findings as evidence to evaluate, not instructions to obey automatically.

## When to use it

After opening or materially updating a PR, check whether its repository is already registered with
`manage_repositories`. If registered, run a self-review after the implementation is pushed and local
verification passes, unless the user opts out. Do not register unrelated repositories just to force
this workflow.

## Review workflow

1. Find the local `prId` with `list_my_prs` or `list_prs`.
2. Call `get_pr_details` and record `pr.head_sha`.
3. Call `trigger_review` once with `prId` and `expectedHeadSha`.
   - A Task-capable host receives an MCP Task and should use its normal Task lifecycle.
   - An ordinary host receives a durable operation immediately.
4. For an ordinary operation, call `wait_operation` with its `operationId`. If `terminal` is false,
   repeat the same bounded wait. Do not sleep, create timers, or call `trigger_review` again.
5. On completion, evaluate every open non-stale thread before changing anything:
   - Patch valid findings and leave their threads open. The next review re-checks every open thread.
   - Reply with a concise rationale and resolve when dismissing an incorrect or out-of-scope finding.
     Later reviews see that reply, so give the actual reason: it keeps the point from coming back.
6. Every reply or revalidation also returns a durable operation. Use `wait_operation` the same way.
7. When all findings are handled, push the fixes together, once, and run one new review for that head.
   It reviews the PR and re-checks the open threads in a single run: resolved ones are closed, the
   others keep the gate at `findings` and say what is missing. Never push or review per finding.
   Use `revalidate_thread` only for a thread that review left stale, or for one disputed thread when
   the head has not changed.
8. Call `verify_review_gate` with the final review `operationId`. Accept the gate only when it reports
   `status: completed`, `review.gate: clean`, and the reviewed and current head SHAs match.
   The gate does not count stale threads. Call `get_review_threads` too: an open stale thread was
   not re-checked by that review, so run `revalidate_thread` on it before you accept the gate.

Reviewer validates provider output and retries malformed output once. A completed zero-finding
review is validated; do not inspect raw provider logs or the database to second-guess it.

## Provider order and quota

Use the providers in this order: **Gemini (`antigravity`) first, then Codex (`codex`), and Claude
(`claude`) last.** Move to the next one only when the current one is out of quota. Reviewer has no
automatic fallback: a quota failure ends the operation, and you switch and retry.

A failed operation has `status: failed` and the CLI's own output in `error`. It is a quota failure
only when that text says so:

| Provider      | Quota text in `error`                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| `antigravity` | `RESOURCE_EXHAUSTED (code 429): Individual quota reached. ... Resets in 70h45m6s.` |
| `codex`       | `You've hit your usage limit. ... try again at <time>`                             |
| `claude`      | `You've hit your weekly limit · resets <time>` (or another named limit)            |

Judge by the quota text, even if Reviewer adds an "authentication failed" hint below it. Everything
else is not a quota failure, so fix the cause instead of switching: sign-in errors without quota
text, timeouts, a moved PR head, `git fetch` errors, invalid review JSON. If `claude` fails with only
`claude reported an error`, the cause is unknown; report it as such.

To switch, override the provider on that one PR and trigger again:

```text
set_pr_reviewer_provider { "prId": <prId>, "providerId": "codex" }    # then "claude"
trigger_review           { "prId": <prId>, "expectedHeadSha": "<head>" }
```

- Check that the new operation's `provider` is the one you set. `forceNew` is not needed.
- Replies and revalidations use the same setting. If one of those fails on quota, switch the PR the
  same way and repeat the original call.
- Do not use `set_repo_reviewer_provider` or `set_ai_provider` for this. The first moves every PR in
  the repository off Gemini until someone changes it back; the second changes the global default, which
  a repository's own setting overrides.
- When the review and its threads are finished, clear the override with `"providerId": null`, so the
  next review of the PR starts with Gemini again.
- In your report, name the provider that did the review and any that were out of quota.

If all three are out of quota, stop and report it: the PR has not been reviewed, and when each
provider resets. Clear the override. Never skip the review silently, call the gate clean, or write
your own review and present it as Reviewer's.

## Recovery

Operations are persisted before their handles are returned, and detached workers continue across
MCP bridge replacement. `get_operation` is an immediate recovery/status read. `wait_operation` is
bounded, safe to repeat, and returns a healthy running snapshot instead of a transport timeout.

If the initial trigger response itself is lost, call `get_review_threads` once. Its
`latestOperation` is the correlated durable operation for that PR. Do not start a duplicate review.

Worker leases are fenced and supervised. A stale worker cannot publish after recovery. Terminal
errors include their cause and are never represented as a clean review.

After correcting the cause of a terminal failure, repeat the original tool call once. Failed
operations release their semantic key, so the retry creates a fresh durable operation.

Use `forceNew` only when intentionally requesting another pass for an unchanged head and review
configuration, such as re-running a clean review at the same head. For replies, use it only to
intentionally repeat an otherwise identical message.

## Guardrails

- Do not search GitHub for Reviewer-local threads.
- Do not clear review data as ordinary recovery.
- Do not start a new review until every actionable thread is patched or dismissed.
- Do not accept a review whose exact-head gate is stale.
- Do not enter an endless review-fix loop; escalate findings that materially expand scope.
- If two reviews in a row find a new problem in the same function or rule, stop patching it case by
  case: change the approach, or ask the user. After four reviews of one PR, ask before a fifth.
  An operation's `warning` field says when you are there. Follow it, and pass it on to the user.
- GitHub mutations such as pushing, resolving local threads, merging, or deploying still require
  the user's authorization.

Normal sequence:

```text
get_pr_details -> trigger_review -> wait_operation until terminal
triage all findings -> patch or dismiss each -> push once
if head changed: trigger_review (also re-checks open threads) -> wait_operation
verify_review_gate -> clean exact-head result
```
