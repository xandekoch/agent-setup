# Investigation checklist (`Tipo: investigação`)

The deliverable is the task's "Relatório"; the diff holds only the task file.

- **Cause:** stated as a mechanism (input/state → wrong result), not a guess. If it is not proven, the report says "hipótese" and what would prove it.
- **Evidence:** every claim points to something you can rerun: a repro script or log in the evidence folder, a query plan, an HTTP request, a commit or a file:line. A claim with no rerunnable evidence is a finding.
- **Alternatives:** the other plausible causes were ruled out, each with how.
- **Options:** at least two ways forward with cost, risk and reversibility, and one recommendation.
- **Scope:** nothing was changed in production code, data or infrastructure to get there.
