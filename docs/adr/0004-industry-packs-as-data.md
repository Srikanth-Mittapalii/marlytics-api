# ADR 0004: Industry behaviour as data (industry packs)

**Status:** accepted

**Decision.** Industry packs (`libs/contracts/src/industry-packs.ts`) are configuration data. Each pack defines:

- content categories
- comment intents and their keywords
- lead labels and KPIs
- sensitive and human-required flags

Workspaces can add custom intents. The classifier is rule-based and explainable: it records the keywords that matched. Sensitive intents are listed first in each pack.

**Consequences.**

- A new industry is a data change, not a code change.
- The Phase 2 LLM classifier can replace the rule engine behind the same output shape. The sensitive-intent guard stays in code.
