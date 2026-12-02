---
name: brief
description: "Turn a request into a ready task file (or an epic split into tasks) with size, risk, verifiable acceptance criteria, an acceptance script and the product decisions still open. Use when starting new work (`ag new`), never to implement."
---

# Brief

Write the task so another agent can implement it without asking you anything, and a human can accept it by following steps.

In Herdr, acquire `ag task-lock <project/T-NNN> claim` before editing the task; if another writer owns it, stop. Release with `ag task-lock <project/T-NNN> release` after recording the handoff, including when blocked.

1. Read the project `AGENTS.md`, the relevant ADRs/scopes and the code the request touches. Answer from the repo whatever the repo can answer.
   - If the request changes the workflow itself (cycle, gates, evidence kit, board, skills, templates) and this is not `agent-setup`, it belongs there: say so under "Pendências" as a decision (recommend creating it in `agent-setup`, with this project keeping only its adapter part in a task that references it).
2. Classify:
   - **Size:** P (one-file fix), M (one feature) or G (epic).
   - **Type:** `entrega` (default) or `investigação` for a spike or a bug with no known cause: the deliverable is a `## Relatório` section in the task (cause, evidence, options, recommendation), no production code; the acceptance criteria are the questions it must answer. A fix found there becomes a new task.
   - **Risk:** high when it touches money, auth, client data, migrations, privacy/LGPD or the AI assistant, with the reason in one line.
   - **Acceptance:** `Aceite: automático` only when the risk is low, it is P or M, no migration is expected and every criterion can be proven by gate evidence (no taste call in the acceptance script); otherwise `humano`. The human can veto it.
3. Open the task draft created by `ag new` in the project's task folder. It assigns the next free number (`T-NNN`). Fill:
   - **Goal:** the user's real problem, not the solution.
   - **Scope:** in and out.
   - **Acceptance criteria:** observable behavior, each tagged with the evidence type that proves it (UI, API, banco, integração, job, NFR).
   - **Acceptance script:** numbered steps a human runs in the app, each with the expected result.
   - **Affected repos.**
   - **Ticket:** the Jira key, issue number or URL when the request came from one (`JIRA-123`, `#45`); leave `—` otherwise.
4. **Plan and decisions:** a plan is optional. If the human requests one, write it under "Plano", ordered by dependency with verification; otherwise leave the section empty. The human may request a plan later too. Investigate before asking; challenge assumptions and list every open product or irreversible-risk question under "Pendências", all at once. Each is a closed question with your recommendation. Technical choices with a clear answer in the project patterns are yours; do not ask them.
5. **Epic (G):** split into M tasks that are vertical slices, each one demoable and testable alone, with "Épico:" and "Depende de:" set. Wide refactors go expand → migrate → contract.
6. Set `Status: pronta` when every required decision is resolved so `ag run` can start the task. Set `Status: bloqueada` while a decision is pending.

Do not write code. Do not invent requirements; mark assumptions as decisions.
