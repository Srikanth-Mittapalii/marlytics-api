# ADR 0003: Security model

**Status:** accepted

**Decision.**

- **Tokens.** RS256 JWTs: identity signs, everyone verifies, and the algorithm is pinned. Access tokens last 15 minutes. Refresh tokens are opaque, stored hashed, rotated on use, and reuse revokes the token family.
- **Workspace membership.** Carried in the token, so services authorise without a network call. A role change takes effect at the next refresh (at most 15 minutes).
- **Tenancy.** Enforced in a repository base class rather than by convention.
- **Channel tokens.** Encrypted with AES-256-GCM, with the account id as associated data, and confined to channel-service.
- **Service-to-service calls.** Use a shared internal key compared in constant time. The gateway blocks `/internal/*`. In production this sits on a private network; mTLS can replace the key without code changes elsewhere.
- **Logs.** Sensitive fields are redacted (no PHI or PII in logs). Pending invitations store only an email hash.

**Consequences.** A compromised gateway or service cannot mint tokens. A database dump does not expose channel tokens or refresh tokens.
