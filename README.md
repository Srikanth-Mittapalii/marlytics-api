# Marlytics API

Backend for **Marlytics**, a universal marketing intelligence platform. It is built as **NestJS microservices on MongoDB**, behind one API gateway.
Any industry, whether a hospital, a T-shirt brand, a SaaS company or a creator, is handled by **industry packs (data)**, never by industry-specific code.

```
                          ┌──────────────────────── Gateway :4000 ─────────────────────────┐
  Angular UI  ──HTTPS──▶  │ helmet · CORS allowlist · rate limits · 1 MB cap · /internal blocked │
                          └──┬──────────┬───────────┬────────────┬─────────────┬──────────┬──┘
                             ▼          ▼           ▼            ▼             ▼          ▼
                       identity    channels     content     publishing    engagement  analytics
                         :4001       :4002        :4003        :4004         :4005      :4006
                     users, auth   OAuth, enc.  posts, rules  jobs, retry  comments,   metrics,
                     workspaces,   tokens,      approvals,    breakers     classifier, heatmap,
                     roles, audit  providers    scheduler                  replies     recommend.
                         │            │            │             │            │           │
                         └──── own MongoDB database per service (marlytics_<service>) ────┘
                                         │  transactional outbox ──▶ event bus ──▶ inbox
                                         ▼
                              marlytics_bus.deliveries  (or RabbitMQ with EVENT_BUS=rabbit)
```

## Services

| Service | Port | Owns | Key endpoints (via gateway `/api`) |
|---|---|---|---|
| **gateway** | 4000 | nothing (routing and edge security) | `/health/ready` aggregates all services |
| **identity** | 4001 | users, sessions, workspaces, memberships, business profile, audit log | `POST /auth/register · /auth/login · /auth/refresh · /auth/logout`, `GET /me`, `POST /workspaces`, `GET/PATCH /workspace`, `/workspace/members`, `PUT /workspace/profile`, `GET /workspace/audit`, `/.well-known/jwks.json` |
| **channels** | 4002 | channel accounts, **encrypted** tokens, provider adapters | `GET /channels/capabilities`, `GET /channels/accounts`, `POST /channels/connect/:channel/start`, `POST /channels/connect/complete`, `DELETE /channels/accounts/:id` |
| **content** | 4003 | posts, channel-rule validation, approvals, scheduler | `GET/POST /posts`, `POST /posts/validate`, `PATCH/DELETE /posts/:id`, `POST /posts/:id/submit · approve · request-changes · schedule · unschedule`, `GET /approvals`, `GET /calendar` |
| **publishing** | 4004 | per-channel publish jobs | `GET /publishing/jobs`, `POST /publishing/jobs/:id/retry · cancel` |
| **engagement** | 4005 | comments, classification, reply drafts | `GET /engagement/comments`, `GET /engagement/summary`, `POST /engagement/sync`, `POST /engagement/comments/:id/draft · send`, `PATCH /engagement/comments/:id` |
| **analytics** | 4006 | metric snapshots, reply stats | `GET /analytics/overview · posts · heatmap · recommendations`, `POST /analytics/refresh` |

Every service serves Swagger at `http://127.0.0.1:<port>/docs` (disabled in production unless `SWAGGER=true`).
Workspace-scoped calls send `Authorization: Bearer <token>` and `X-Workspace-Id: ws_...`.

## Safety (security)

- **Zero trust between hops.** Every service verifies the JWT itself. The gateway is not trusted to have done it.
- **Tokens.**
  - RS256 access tokens, 15 min. Only identity holds the private key; the algorithm is pinned, so `alg` confusion attacks fail.
  - Refresh tokens are random, stored only as SHA-256 hashes, and **rotated on every use**.
  - **Reusing an old refresh token revokes the whole session family** (theft detection).
- **Passwords.**
  - scrypt hashing with stored parameters.
  - Constant-time comparison, plus a dummy hash for unknown emails, so response timing does not reveal who has an account.
  - **Lockout** after 5 failures (HTTP 423), on top of the gateway rate limit.
- **Tenant isolation.**
  - `X-Workspace-Id` must be in the token's memberships. Non-members get **404**, so they cannot even tell the workspace exists.
  - All data access goes through `TenantRepository`, which injects `workspaceId` from the verified request and refuses filters that try to set it.
- **Roles.** Owner, Admin, Editor, Approver and Viewer, checked against a single permission matrix (`libs/contracts/src/permissions.ts`).
  - **Separation of duties:** an Approver cannot approve their own post.
  - The last Owner cannot be removed.
- **Channel tokens.**
  - **AES-256-GCM** at rest, with the account id as associated data, so a ciphertext copied to another record will not decrypt.
  - Tokens never leave channel-service and are never returned by any API.
  - OAuth uses a single-use, 10-minute `state` bound to workspace and user (CSRF protection).
- **Internal endpoints.**
  - `/internal/*` requires a shared key, compared in constant time.
  - The gateway blocks these paths and strips any caller-supplied key.
- **Input.**
  - Strict DTO validation: unknown fields are rejected (`forbidNonWhitelisted`).
  - 1 MB body cap; well-formed ids only; correlation ids are sanitised (no log injection).
- **Logs.** Structured JSON (pino). Passwords, tokens, emails, phone numbers and comment text are **redacted**. No PHI or PII appears in logs.
- **AI safety.**
  - Sensitive comments (medical, allergy, financial) are **never auto-drafted**, and need a reply written by a person.
  - Drafts use only **confirmed** business-profile facts and show which facts are missing.
  - Nothing is sent without a person with `engagement.send` permission approving it.

## Reliability

- **Transactional outbox.** State changes and the events they produce are written in **one MongoDB transaction**. Lost events and ghost events are impossible.
- **Durable event bus with static routing.**
  - One delivery record per event and consumer group.
  - Workers claim work with a **lease**, so a crashed worker's job is picked up again.
  - **Exponential backoff with jitter**, then **dead letters** that can be inspected and replayed (`/internal/ops/events`).
  - A consumer that was down still receives every event when it returns.
- **Inbox (idempotent consumers).** The event id is recorded in the same transaction as the handler's writes, so redelivery is harmless (effectively exactly-once).
- **Idempotency-Key** on unsafe requests.
  - A replay returns the stored response.
  - The same key with a different body is rejected (422).
  - A retry while the first request is still running gets 409.
- **Idempotent publishing end to end.**
  - Jobs are keyed by post and channel.
  - Providers check for an existing post by reference before creating one, so a crash after the network accepted a post cannot double-post.
- **Circuit breakers** (opossum).
  - Separate breakers per dependency, and per network and operation, so an Instagram outage does not block LinkedIn.
  - 4xx responses do not trip breakers.
- **Retries** only for idempotent operations and transient errors; permanent errors fail fast.
- **Partial success is a first-class state.** One failing channel gives `partially_published`, with per-channel status and manual retry.
- **Optimistic concurrency.** A `version` field on every document; a stale write returns 409 `version_conflict` instead of silently overwriting.
- **Self-healing scheduler.** Atomic claim (`scheduled → publishing`) stops two instances from publishing the same post. Posts stuck by a crash are re-dispatched safely.
- **Read models with a source-of-truth fallback.** Services keep the few facts they need locally, so they keep working if another service is down. When the local copy is behind, they confirm with the owning service.
- **Health.** `/health/live` and `/health/ready` (Mongo, event bus, breaker states); graceful shutdown; a supervisor restarts crashed services with backoff (`scripts/dev-all.js`).

## Run locally

Prerequisites: Node 20+ and MongoDB 6+ running as a **replica set**, which transactions require.

```bash
# MongoDB (single-node replica set)
mongod --replSet rs0 --dbpath ./.data --port 27017 &
mongosh --eval "rs.initiate()"

npm ci
npm run keys          # creates keys/ (RSA key pair, internal key, encryption key) - git-ignored
npm run dev           # builds and starts all 7 processes; gateway on http://127.0.0.1:4000
```

With Docker: `npm run keys && docker compose up --build`. For RabbitMQ instead of the MongoDB bus, add `--profile rabbit` and set `EVENT_BUS=rabbit` and `RABBITMQ_URL`.

## Test

```bash
npm run lint          # TypeScript strict type-check
npm test              # unit + MongoDB integration tests (outbox, inbox, dead letters, tenant repo, crypto, classifier, breakers)
npm run test:e2e      # starts all services against isolated mx_e2e_* databases and runs 42 end-to-end checks through the gateway
```

The e2e suite covers:

- onboarding, invitations, roles and the audit log
- channel OAuth
- validation, approvals and scheduling
- publishing with partial failure
- comment sync and classification, the sensitive-question guard, reply approval
- analytics with "not provided" metrics and evidence-gated recommendations
- tenant isolation and internal-endpoint blocking
- exactly-once event processing

## What is simulated (and why)

Real publishing to Instagram, Facebook, LinkedIn and YouTube needs approved developer apps and credentials (Meta App Review, LinkedIn partner access, a Google OAuth verified app). This repository therefore ships `SimulatedProvider` behind the `ChannelProvider` interface (`apps/channel-service/src/providers.ts`).

It behaves like a real network: idempotent posts, metrics that grow over time, industry-appropriate comments, and transient or permanent failures (add `#fail-transient` or `#fail-permanent` to a caption).

Adding a real network means implementing that one interface. Nothing else changes.

## Not in this release (from the PRD roadmap)

- Phase 2: AI agents and the LLM drafting service, campaigns and budgets, report builder, learning loop, X and ads connectors, GA4.
- Phase 3: audio and video ad networks (Spotify, Prime Video, Netflix, CTV).

Email delivery for invitations, media upload storage (S3) and billing are also left out of this release.

## Layout

```
apps/<service>/src     one folder per microservice (main.ts boots it)
libs/common/src        auth, tenant repository, outbox/bus/inbox, idempotency, breakers, crypto, errors, logging, bootstrap
libs/contracts/src     shared contracts: events + routing, industry packs, channel capabilities, permissions
docs/adr               architecture decision records
scripts                keys, dev supervisor, e2e
```
