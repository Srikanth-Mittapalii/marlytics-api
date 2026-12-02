# ADR 0002: Transactional outbox, durable bus and inbox

**Status:** accepted

**Context.** Sending an event after saving state can lose the event if the process crashes. Sending it before saving can announce something that was rolled back. Brokers deliver at least once.

**Decision.**

- Events are written to an `outbox` collection inside the same MongoDB transaction as the state change.
- A relay, which can run on many instances because records are leased, publishes the events to the bus.
- Each consumer records the event id in an `inbox` in the same transaction as its own writes, so duplicates are skipped.

The default bus is MongoDB (`deliveries` collection). It uses static routing, leases, exponential backoff with jitter, and dead letters with replay. `RabbitEventBus` implements the same interface for higher throughput, using quorum queues, retry queues and dead queues.

**Consequences.**

- Effectively exactly-once processing.
- No extra infrastructure is needed to start; RabbitMQ is an environment-variable switch.
