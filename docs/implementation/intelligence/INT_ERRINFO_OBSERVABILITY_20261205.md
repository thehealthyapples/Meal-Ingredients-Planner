# Companion LLM Error Metadata — Implementation

**Date:** 2026-12-05
**Branch:** `feat/companion-error-metadata-20261205`
**Base:** `feat/integrated-dev` at `d68c4a2e127b483aee903c13f1db045dc280017e`
**Risk:** 🔴 RED
**Reason:** The change persists provider exception metadata in the existing operator telemetry store.

## Rollback protection

| Item | Value |
|---|---|
| Rollback tag | `rollback/OBS1-companion-error-details-20261205` → `d68c4a2e127b483aee903c13f1db045dc280017e` |
| Working tree | Isolated worktree; the original worktree had 72 pre-existing dirty paths which were not copied into the branch. Session bookkeeping files remain local and are excluded from the PR. |
| Task code/documentation files | `server/intelligence/conversation/conversation-gateway.ts`; this implementation report |
| Rollback | Revert the PR commit, or remove `errInfo` from the existing `response-generation` metadata object. The tag anchors committed base state only. |

## Reference documents read

- `AGENTS.md`, `PROJECT_GOVERNANCE.md`
- `docs/architecture/README.md`, `docs/architecture/ENGINEERING_WORKFLOW.md`
- `docs/architecture/ARCHITECTURE_PRINCIPLES.md`, `docs/architecture/THA_SOURCE_OF_TRUTH_ARCHITECTURE_REGISTER.md`
- `docs/architecture/THA_INTELLIGENCE_PLATFORM_ARCHITECTURE.md`, `docs/architecture/INTARCH1_INTELLIGENCE_REASONING_ARCHITECTURE.md`
- `docs/architecture/THA_CONTEXT_COMPOSITION_ENGINE_ARCHITECTURE.md`, `docs/architecture/THA_OBSERVATION_ENGINE_ARCHITECTURE.md`
- `docs/ai-operating-model/README.md`, `principles.md`, `implementation-and-compliance.md`, `risk-and-approval.md`, `rollback-and-output.md`
- `.engineering/OPERATING_MANUAL.md`, `.engineering/protocols/ROLLBACK_PROTECTION_PROTOCOL.md`, `.engineering/protocols/ENGINEERING_SESSION_RECOVERY_PROTOCOL.md`

## Architecture compliance

- **One canonical identity:** No business entity or identity is added or changed.
- **One owner per fact / no duplicate state:** The failure detail is added to the existing `platform_observations` record through the existing `recordObservation()` seam; no second store or state owner is created.
- **Extends existing architecture:** The Conversation Gateway remains the capture caller; `observation-store.ts` remains the owner of persistence and the existing admin-only read surfaces remain the consumers.
- **Honest gaps:** User-facing fallback text is unchanged; telemetry capture remains best-effort and cannot affect the response.
- **No synchronization bridge or replacement:** None introduced.

## AI architecture compliance

The change remains inside the canonical Intelligence Platform and Conversation Gateway. It adds no capability, resolver, business service, assistant, conversation state, permission path, or model behavior. Existing registered capabilities and permission-aware reads are unchanged.

## Domain impact

```text
Domain affected: Platform runtime observations
Declared SoT: platform_observations, owned by server/intelligence/observation/observation-store.ts
New store created: NO
Existing store extended: YES — one existing response-generation error observation now includes errInfo
Consumer created: NO
```

The Observation Engine architecture bounds this store to 30 days / 50,000 rows and describes its read paths as operator-facing and read-only. The captured object is the already-computed exception summary: `name`, a `message` capped at 200 characters, `status`, `code`, `type`, and `error_code` (or the existing bounded raw-string fallback for non-Error throws). No utterance, prompt, or capability result is added.

## Architecture convergence status

This change does not alter the existing canonical ownership shape: one observation store, one capture seam, and operator-only projections. No duplicate owner, state, or workflow was added. A platform-wide convergence percentage was not recalculated for this one-field extension.

## Scope lock

Implemented: pass `errInfo` alongside the existing `model` and `personalityId` in the failed `response-generation` observation metadata.

Excluded: fixing the provider quota, changing provider/model configuration, changing user fallback behavior, refactoring the function, schema/migration changes, database writes, deployment, and merge.

## Definition of done

- Failed LLM generation observations include the bounded exception summary when capture is enabled.
- Successful-generation observations and user-facing behavior remain unchanged.
- The standard build passes, the exact diff stays to the requested metadata addition, a PR is opened to `main`, and its required CI result is recorded. No merge occurs without owner approval.

## Validation performed

- Render logs read-only: the Dec 4 22:23:43 GMT failure (and two earlier repetitions) reported HTTP 429 `credit_balance_exhausted` / `insufficient_quota`.
- `npm run build`: **PASS**. Existing warnings reported stale Browserslist data, PostCSS `from`, large chunks, and the `NODE_ENV` define assignment.
- `npm run typecheck`: **FAIL** on unrelated diagnostics in household UI, `server/routes.ts`, scripts, and test fixtures; the captured output contained no diagnostic for `conversation-gateway.ts`. I did not run a baseline comparison, so I am not claiming those failures predate this branch.
- `npm run test:intelligence-conversation-gateway`: could not complete. It first required `DATABASE_URL`; with an unreachable `127.0.0.1:1` dummy URL (never a real database), it reached the in-memory gateway checks, then stopped when existing storage code attempted `getUserPreferences`. No database was reachable or written.
- PR CI: pending; will be checked after the branch is pushed and PR opened.
- Diff review: one property added to the existing metadata object; no other runtime code changed.

## Data impact

- Reads existing data: NO additional reads.
- Writes new data: YES, additional fields on an existing error observation in the existing bounded telemetry store.
- Changes meaning of existing data: NO.
- Requires backfill: NO.
- Database/schema writes by this task: NONE.

## Trust check

The exception summary is technical provider diagnostics, bounded by the existing catch-block construction. It does not include the utterance, prompt, or generated answer. The new data is operator telemetry, not a user-facing nutrition answer. Observation capture remains fire-and-forget. No new source of truth or architecture duplication is introduced.

## Release and acceptance

No live service configuration, migration, database, staging, or production state was changed. No deployment or merge was performed. User acceptance for this diagnostic change is confirmation that the opened PR CI passes and that a future failed generation's existing observation contains the bounded fields; no live failure was induced to test persistence.

## Implementation completion

- Architecture complete: **YES** for this bounded metadata extension; the existing Observation Engine remains canonical.
- Engineering complete: **PARTIAL** until PR CI finishes; local build passed, typecheck has unrelated errors, and the relevant gateway suite was blocked by its database dependency.
- Interaction complete: **YES**; there is no user-facing interaction change.
- Existing assets used: Conversation Gateway `errInfo`, `recordObservation()`, and `platform_observations`.
- New assets required: NONE.
- Remaining gaps: **Repository verification gap** — CI and test coverage must confirm the change on the hosted runner. CI is the next action.
- Stop test: No remaining independent code work is left; awaiting the requested PR CI result only.
