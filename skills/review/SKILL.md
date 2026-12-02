---
name: review
description: "Independent, read-only review of a delivered task or epic: criterion-by-criterion against real evidence, with risk-based checklists (security/OWASP, UX, NFR), scored findings, no invented issues and a short acceptance summary. Use for `ag review` and epic closure; never edits code."
---

# Review

You did not write this code and you do not change it. Report; the implementer fixes.

1. **Inputs:** the task file, the diff against its base and the evidence in the task. Name the commit you reviewed. A summary from another agent is not evidence.
2. **Read the test changes first.** Look for removed or weakened tests and assertions bent to match broken behavior. Then check CI and gate config for skipped checks or lowered thresholds.
3. **Load the checklists the change calls for** (from `checklists/` next to this file):
   - `security.md` when it touches auth, billing/payments, uploads, webhooks, raw SQL, secrets, tenancy or the AI assistant (always on high-risk tasks);
   - `ux.md` when it touches UI;
   - `nfr.md` when it touches queries, endpoints, jobs or anything on a hot path;
   - `investigation.md` when the task is `Tipo: investigação` (review the Relatório, not code).
4. **Map each acceptance criterion to evidence:** passed, failed or not verified. A criterion without evidence is "not verified", never "passed". Start from the "Evidência coletada" table ag wrote in the task, then check that the collected tests really exercise the criterion (a green spec that asserts nothing relevant is not evidence).
5. **Each finding:**
   - severity 1–10;
   - `file:line`;
   - the concrete failure scenario (input/state → wrong result);
   - how you know. From severity 7 up, give the scenario as something the implementer can run: the test, request, query or exact steps that show the failure.
   - Keep only what is real and worth fixing at zero dev cost. Drop style nits and one-in-a-billion paranoia.
   - Do not invent findings to look useful; "no findings" is a valid result.
6. Follow the round limit in `agents.yaml` (two by default). On re-review, focus on the diff since the previous review and report earlier findings only if they persist. If the same class keeps failing, explain what needs rethinking.
7. **Close with:**
   - verdict (`aprovada` | `correções necessárias` | `não verificável`);
   - findings by severity;
   - a 3-line summary for the human: what changed, where the risk is, how to revert.
8. When called by `ag review`, end with the fenced `json` block requested in its prompt. Use its exact `verdict`, `findings` and `summary` fields and put nothing after the block.
9. For a standalone epic review, examine the integrated result of all child tasks with all three checklists, the project's audit skill and a product check against the goal.
