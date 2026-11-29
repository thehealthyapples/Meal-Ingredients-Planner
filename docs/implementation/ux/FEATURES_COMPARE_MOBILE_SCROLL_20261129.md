# Features Compare Mobile Scroll — Implementation Report

**Date:** 2026-11-29
**Repository:** `G:\The Healthy Apples\Applications\GitHub\tha-integrated-dev-g-native-20261003`
**Branch/base:** `feat/integrated-dev` / `c9f706d15cf664ef054405efd5c781f1bfcfae2e`
**Risk:** Green — responsive presentation and touch scrolling only.
**Status:** Source/build checks complete; phone browser acceptance awaits the local app/database service.

## Change

Reduced the frozen area on narrow screens. The Feature column now scales from 8rem to 16rem using a viewport clamp; THA scales from 3rem to 4rem. At a 390px viewport the pinned area is about 188px wide, leaving roughly 200px for competitor columns. The THA column label displays as `THA` on small screens while its accessible name and title remain `The Healthy Apples`; larger screens retain the full angled name. The feature/THA grid tracks and sticky offset share the same CSS variables. The existing scroll region now declares native touch panning, horizontal overscroll containment, and WebKit momentum scrolling.

## Governing sources and compliance

Read for this task: root `AGENTS.md`, `PROJECT_GOVERNANCE.md`, `docs/architecture/README.md`, `docs/architecture/GOVERNING_EXPERIENCE_ARCHITECTURE.md` §18.2, `docs/architecture/THA_EXPERIENCE_ARCHITECTURE.md` §18, `docs/architecture/THA_UI_ARCHITECTURE.md` §18, `.engineering/OPERATING_MANUAL.md`, `.engineering/protocols/ROLLBACK_PROTECTION_PROTOCOL.md`, and `docs/product/structure/pages/page-features-compare.md`.

- **Experience check:** mobile hospitality and confidence improve by leaving more comparison content visible. No new voice/copy, decision, state, evidence, or capability; page weight is reduced; user agency is unchanged; this is presentation at the existing page layer.
- **Architecture:** existing page grid, row model, route, product order, evidence, sort and detail interaction are extended in place. No new owner, state or workflow.
- **Product registry impact:** NO; purpose, capabilities and claims unchanged.
- **Adoption register impact:** NO; no shared client building block or system token introduced.
- **Data impact:** NO; no persistence, schema, migration, runtime data, or user data change.
- **AI compliance:** not applicable.
- **Trust/accessibility:** THA full name remains available to assistive technology; existing labels, evidence, status colors and focusable controls are unchanged. No color-only meaning introduced.

## Definition of done

- On narrow screens, pinned columns use less width while staying aligned.
- THA remains immediately after Feature and both stay pinned during scroll.
- Header remains sticky; competitor evidence and sorting remain unchanged.
- Touch scrolling retains native panning and iOS momentum behavior.
- Production build passes.
- Phone-browser verification is recorded after the local service is available.

## Verification

- `npm run build` — **PASS**; client and server bundles produced. Existing warnings: stale Browserslist data, PostCSS `from` option, large chunks and `NODE_ENV` assignment.
- Compiled CSS inspection — **PASS**; `left:var(--feature-column-width)`, touch-pan, overscroll containment, and responsive utility rules are present.
- Built page JS inspection — **PASS**; responsive width clamps are present.
- `git diff --check` — **PASS** for the source file.
- Live mobile browser — **NOT RUN**. The local page returned connection refused previously; dev-server startup failed at migrations when PostgreSQL connections were denied (`EACCES`). No database or app data was touched in that failed startup.
- Automated tests — not run; presentation-only request and no test was requested.

## Rollback and scope lock

Annotated rollback tag created before editing: `rollback/ux-features-compare-mobile-scroll-20261129` → `c9f706d15cf664ef054405efd5c781f1bfcfae2e`. It protects committed HEAD only; unrelated dirty files are excluded. Revert only this task's changes in `client/src/pages/features-compare-page.tsx` if acceptance fails. No reset, clean, stash, deployment, migration or configuration changes.

Scope lock: the existing public comparison grid's responsive widths, compact mobile THA label, and touch-scroll declarations plus task documentation/session tracking.

**SUGGESTIONS**

- Capture real phone browser acceptance once the local backend is reachable.

## Owner acceptance

Owner reported that the fixed columns dominated mobile width and scrolling felt glitchy. The corrected layout is implemented and built; a live phone check is still pending local database/service access.
