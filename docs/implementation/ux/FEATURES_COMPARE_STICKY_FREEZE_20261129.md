# Features Compare Sticky Freeze — Implementation Report

**Date:** 2026-11-29
**Owning repository:** `G:\The Healthy Apples\Applications\GitHub\tha-integrated-dev-g-native-20261003`
**Branch / base:** `feat/integrated-dev` / `9f5e28ee97c6c4961a86f430687a9dde5029129b`
**Risk:** Green — presentation-only change to an existing comparison page.
**Status:** Source and production build verified; live browser interaction check awaits a reachable local database/server.

## Scope and change

Pinned the comparison grid's feature column and The Healthy Apples column on the left, and pinned the app header row to the top of the grid's scroll viewport. The THA column remains immediately after Features. The scroll wrapper supports both axes and is keyboard focusable. Existing product order, evidence, detail interactions, priority handling, selection and sorting were left unchanged.

**Changed runtime file:** `client/src/pages/features-compare-page.tsx`.

## Governing sources and compliance

The task preflight read the repository's `AGENTS.md`, `PROJECT_GOVERNANCE.md`, architecture and operating-model entry points, Engineering Workflow, UX architecture, product page record, and the relevant risk, rollback and trust instructions. Relevant experience sources included `docs/architecture/GOVERNING_EXPERIENCE_ARCHITECTURE.md`, `THA_EXPERIENCE_ARCHITECTURE.md`, `THA_EXPERIENCE_LANGUAGE.md`, `THA_EXPERIENCE_BLUEPRINT.md`, and `THA_UI_ARCHITECTURE.md`; the product surface is `docs/product/structure/pages/page-features-compare.md`.

- **Architecture compliance:** extends the existing page/grid; introduces no new owner, feature data, workflow or state. The app order and comparator continue to use existing data and state.
- **Experience compliance:** less horizontal-scroll effort; existing evidence and user choices remain intact; no additional copy, decisions or interaction beyond scroll behavior.
- **Product registry impact:** NO. Page purpose, claims and capabilities did not change; detailed interaction behavior remains in implementation.
- **Adoption register impact:** NO. No shared building block or system contract was added.
- **AI compliance:** not applicable; no AI behavior changed.
- **Data impact:** NO schema, persistence, migration, fixture, runtime data, or user data changes.
- **Trust check:** sticky layers are opaque and have explicit z-order; THA remains the second column. Unknown/evidence statuses and explanatory content are untouched.

## Definition of done

- Feature labels and THA stay visible during horizontal scroll.
- Header stays visible during vertical scroll within the grid viewport.
- THA remains immediately after Features on all viewport sizes.
- Existing sort/evidence interactions remain unchanged.
- Production build succeeds.
- Manual desktop/mobile scroll verification is recorded when local dev service access is available.

## Verification

- `npm run build` — **PASS**, exit 0; client and server bundles produced. Existing warnings included stale Browserslist data, PostCSS `from` option, oversized chunks, and a `NODE_ENV` assignment warning.
- Exact diff review — **PASS**; only the comparison grid's wrapper, column templates and sticky positioning changed in the runtime file.
- Browser manual verification — **NOT RUN**. Existing `http://127.0.0.1:5001/features-and-compare` returned `ERR_CONNECTION_REFUSED`. `npm run dev` reached startup migrations then exited with `EACCES` connecting to configured PostgreSQL hosts on port 5432. No database or application data was changed by the failed start.
- Automated tests — not run; no test was requested, and this change is scoped to CSS/grid presentation.

## Rollback and scope lock

Annotated rollback tag created before source editing: `rollback/ux-features-compare-sticky-freeze-20261129` → `9f5e28ee97c6c4961a86f430687a9dde5029129b`. It captures committed HEAD only; pre-existing dirty changes are excluded. Revert only the sticky positioning/grid wrapper changes in `client/src/pages/features-compare-page.tsx` if visual acceptance fails. Do not reset, clean, stash, or revert unrelated work.

Scope lock: only the existing comparison grid layout and this required task documentation/session tracking. No route, product data, registry, persistence, app feature behavior or release/deployment changes.

## User acceptance and suggestions

The owner asked for the feature and THA columns to stay on the left and then clarified that the header row must stay locked too. Source implementation and production build are complete; live scrolling remains unverified until PostgreSQL is reachable and the local page loads. **SUGGESTIONS:** on the next local session, check vertical and horizontal scrolling at desktop and mobile widths, including selected comparator highlighting and the slanted app labels while scrolling.
