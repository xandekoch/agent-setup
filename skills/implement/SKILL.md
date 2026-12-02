---
name: implement
description: "Implement one ready task file end to end in its worktree: reproduce first, test at the agreed seams, follow project patterns, run the gates until green and record evidence and resume notes in the task. Use for `ag run`; not for planning or reviewing."
---

# Implement

The task file is the contract. Do exactly its scope.

In Herdr, acquire `ag task-lock <project/T-NNN> claim` before editing the task or code; if it belongs to another writer, stop. Release with `ag task-lock <project/T-NNN> release` after recording the handoff or when blocked.

1. Read the task, the project `AGENTS.md` and the domain skills for the code you touch.
   When the task names an epic, consult its objective, decisions and relevant research before implementing; use short references rather than copying its whole history. If the harness supports subagents, delegate bounded research or disjoint files in this same task worktree as appropriate. The implementer remains the sole owner of the task lifecycle and integrates their results; do not let subagents commit concurrently or change task status. Use separate tasks and worktrees for independently delivered changes.
2. If it is a bug, reproduce it as the user would (browser, HTTP or SQL) before changing code.
3. Test at the seams the behavior lives in: integration/HTTP for flows, unit for pure rules, browser journeys for UI. A test must fail for the right reason before you make it pass. Do not test implementation details.
4. Follow the project patterns. Reuse before adding. Keep changes small, cohesive and reversible. Commit the implementation, tests and task edits before running `ag check`, which requires a clean worktree. When the task has a `Ticket:`, follow the repo's commit convention for it (usually the key as prefix, `JIRA-123: …`).
5. Verify each acceptance criterion and run the acceptance script as written. Give each criterion the test that produces its evidence type: a browser spec for UI, an HTTP test for API, a migration for the database; `ag check` collects them and shows any criterion left without evidence as not verified. Record anything gates cannot collect (EXPLAIN, a sandbox call) by hand, and update "Retomada" with the date, what was done, the next step and any lessons worth promoting.
   Before handing off for acceptance, fill "Resumo para aceite" top-down: result, what changed, evidence linked by its exact path, numbered human validation steps and remaining limitations. Mark anything without evidence as not verified; never fabricate a pass. Keep the wording clear for the human.
6. Run `ag check` and fix failures until it marks the task `verificada`. Preserve tests, gates and thresholds. Record a decision if a gate needs changing.
7. Run `ag review` after a green check. If reviewers request corrections, fix them, commit and repeat `ag check` → `ag review` until the task is `revisada` or a decision blocks it.
8. **When blocked** by a decision or a missing access, stop. Write it under "Pendências" (`Acesso pendente: <serviço> → <comando>`), set Status `bloqueada` and say so in one line. Never work around it.

Failures outside the task that you hit on the way (lint, flaky or broken tests) are recorded under Pendências, not fixed here; a flaky test becomes its own task, never a retry.

Each review finding you accept closes with a test that failed before the fix (or the evidence that shows it fixed), so the class cannot come back silently.

**Investigation** (`Tipo: investigação`): change no production code. Reproduce, measure and rule out causes; keep repro scripts and logs in `.ag/runs/<task>/evidence/investigação/` (with a `summary.md`), and write `## Relatório` in the task: cause (or hypothesis and how to prove it), evidence, alternatives ruled out, options with cost and a recommendation. `ag check` then only checks the report and that the diff holds nothing but the task.

**When you catch yourself thinking:**

| Thought | Answer |
| --- | --- |
| "Too simple to need a test." | Simple code breaks too; the test is cheap now and the evidence the acceptance needs. |
| "I tested it by hand." | Hand checks leave no evidence and do not rerun; write the test or the script. |
| "This gate is wrong, I'll skip or loosen it." | Gates and thresholds are not yours to change; record a decision. |
| "The test is flaky, rerun until green." | Flaky is a finding: record it and open a task, never retry to pass. |
| "While I'm here, I'll also fix…" | Out of scope: note it under Pendências. |
| "The reviewer is nitpicking." | Fix it if real and cheap; otherwise answer with evidence in the task. |
| "A comment explains why this hack is fine." | Fix the cause; a comment that justifies a workaround is a sign the design is wrong. |
