# ADR 0001: Microservices with a database per service

**Status:** accepted

**Context.** Marlytics has clearly separate capabilities with different load and failure profiles:

- identity
- channel connections
- content and approvals
- publishing to external networks
- engagement
- analytics

Publishing and metric polling depend on third-party networks that fail independently.

**Decision.** There are six NestJS services plus a gateway. Each service owns its MongoDB database (`marlytics_<service>`), and no service reads another service's database.

Services communicate in two ways:

- **events** (outbox → bus → inbox) for state changes;
- **internal HTTP**, with breakers and timeouts, only where a synchronous answer is needed: publishing, metrics, comments, and the source-of-truth fallback for read models.

**Consequences.**

- A network outage or a slow analytics query cannot take down sign-in or content editing.
- Each service scales separately; publishing workers scale with queue depth.
- Data that crosses service boundaries is eventually consistent, typically under a second. Read models plus a source-of-truth fallback hide this from users.
