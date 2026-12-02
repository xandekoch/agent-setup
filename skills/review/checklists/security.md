# Security checklist (OWASP Top 10, ASVS where it applies, OWASP LLM Top 10)

Report only what the diff makes reachable. Each item: can an attacker or another tenant do it?

- **Access control:**
  - every route and command checks authentication, membership/role and tenant ownership of every referenced id, inside the same transaction as the write;
  - no IDOR through ids in the body, query or path.
- **Injection:** raw SQL is parameterized; there is no shell or template built from input; file paths from input are confined.
- **Authentication and sessions:** tokens are validated, expired and revoked; there is no secret in the URL; reset and invite flows are single-use.
- **Sensitive data:**
  - no secret, token or personal data in logs, errors, analytics or AI prompts;
  - secrets come from env only;
  - responses do not over-share fields.
- **Webhooks and integrations:** signatures are verified against the raw body; idempotent by event id; the state is re-read from the provider API; SSRF is blocked on outbound URLs.
- **Uploads:** content type and size are limited; storage keys are not user-controlled; signed URLs are short-lived and tenant-scoped.
- **Business logic and money:**
  - integer cents;
  - idempotency keys, atomic state transitions and race conditions on double submit;
  - limits enforced server-side.
- **Dependencies:** the new packages are maintained and pinned; `osv-scanner` reports no known CVE; `gitleaks` is clean, including history.
- **AI assistant (OWASP LLM Top 10):**
  - prompt injection from user or stored data cannot trigger write tools without the user's confirmation;
  - tools re-check permissions and tenant;
  - no excessive agency;
  - outputs that are rendered or executed are escaped;
  - spend is capped.
- **Security misconfiguration:** CORS, headers, debug flags and default credentials; there are no new public routes without an explicit reason.
