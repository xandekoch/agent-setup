# NFR checklist (target: 1k–10k users per tenant base, unless the project says otherwise)

- **Queries:** filtered and paginated in the database with a stable tie-break; indexes match the filters (check `EXPLAIN` against volume); no N+1; no unbounded relations or scans in request paths.
- **Writes:** related writes run in one transaction; concurrency is protected by a version or an atomic condition; external calls stay outside transactions, with timeout and idempotency.
- **Latency:** the endpoint stays within the project budget (p95 from the evidence when the criterion asks); heavy work goes to jobs.
- **Jobs and queues:**
  - idempotent;
  - retry with backoff;
  - a dead-letter queue;
  - per-tenant fairness;
  - no polling hot loops.
- **Scale:** stateless across instances; no in-memory state that breaks with two instances; caches have an invalidation rule.
- **Observability:** structured logs with correlation id on new failure paths; no sensitive data in them.
- **Migrations:** backward compatible (expand → migrate → contract); no long locks on big tables.
