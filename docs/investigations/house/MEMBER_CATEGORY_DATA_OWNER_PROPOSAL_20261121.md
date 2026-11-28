# Household Member Category — Data Owner Proposal

**Status:** Option A selected for further design; policy decisions remain open. No schema, API, data, or runtime change is authorized by this document.  
**Date:** 2026-11-21  
**Repository:** `tha-integrated-dev`, branch `feat/integrated-dev`  
**Related UI request:** Show Colin and Lindsay under Adults, and Lilly and Daisy under Children, within the Household section.

## Decision requested

Should Household own an explicit, household-declared meal-planning category for each eater—`adult`, `child`, or `baby`—so the Household page can group named people accurately?

The request concerns a planning/display grouping. It does not require date of birth, exact age, or age-based inference. The category would nevertheless describe a person's age/life stage, so the existing architecture's open consent and parental-authority question must be resolved before implementation.

## Candidate design after Option A selection

Option A means **continue design only**. It is not approval to collect the category or change application behavior. The candidate below is intended to make the next owner decision concrete.

| Design point | Candidate for owner review | Evidence / status |
|---|---|---|
| Canonical owner | Add the category to the existing `household_eaters` record (Domain 16), if the owner authorizes this fact. Do not create a second person/category table. | **Inferred:** closest fit to the existing person/eater owner; see D16 and Household capability. |
| Meaning | A household-declared meal-planning grouping: `adult`, `child`, or `baby`; it is not verified age, a DOB, a clinical stage, or a prediction. | **Proposed:** the canonical age/life-stage policy gap remains unresolved in NK1. |
| Missing value | Existing and new eaters remain `unspecified` until an authorized person explicitly chooses a category. The UI must offer an honest ungrouped/unspecified state. | **Proposed:** avoids inference and preserves uncertainty. |
| Entry and change authority | Use only a server-enforced permission rule approved for this field. Candidate: a linked adult may set their own grouping; a dependent/no-account eater may be categorized only by a household adult authorized to manage that dependent. Do not infer “adult” from a login or membership role. | **Unresolved:** current authority rules for other dependent facts are not automatically authority for this new category. |
| Visibility and use | Limit the field to Household display and meal-planning portions/counts. Do not send it to AI/Food Intelligence, companion personalization, or analytics. | **Proposed:** aligns with the user-facing purpose and existing prohibition on per-child intelligence signals. |
| Consent and rights | Review whether current terms/consent cover this declaration; if not, define the necessary explicit action and withdrawal behavior. Decide how the field appears in personal-data export and erasure. | **Unresolved:** Trust architecture governs consent ledger and shared export/erasure registry, but NK1 leaves age/life-stage policy open. |
| Retention and deletion | Keep the category only while its canonical eater record exists; deletion/erasure should remove it with that row and leave no analytics/intelligence copy. | **Proposed:** exact behavior must be checked against eater deletion and privacy registry before implementation. |
| Existing counts | Do not independently edit aggregate counts after named category assignments become authoritative. Before release, inventory every count consumer and choose a reconciled, reversible migration; leave unassignable people `unspecified`, never auto-match totals to names. | **Unresolved:** current counts are user-scoped and do not reliably identify people. |

### Owner decisions still required before an implementation brief

1. **Meaning and collection:** Approve storing this household-declared meal-planning category for named eaters, with no DOB/exact age? If no, stop at Option B.
2. **Authority:** Who may set or change a category for a linked account and for a dependent/no-account eater? Is the candidate rule above acceptable?
3. **Household visibility:** May every active household member see each eater's category, or should it be restricted? Which existing authorization policy governs it?
4. **Consent and rights:** Is existing account consent sufficient for the category, or must a separate explicit confirmation be designed? What withdrawal, export, and erasure behavior is required?
5. **Scope and migration:** Confirm the field is only for household display/meal planning, and approve a later consumer audit/reconciliation plan for `adultsCount`, `childrenCount`, and `babiesCount` before any count source is retired.

No application code or data migration should begin until these decisions are recorded and the implementation scope is separately approved under repository governance.

## Findings

- **Verified:** The source-of-truth register and Household capability identify Domain 16 (`households`, `household_members`, `household_eaters`) as the canonical owner of household membership/eater facts. `household_eaters` is already the owner of each eater's diet and restrictions. Sources: `docs/architecture/THA_SOURCE_OF_TRUTH_ARCHITECTURE_REGISTER.md` (D16); `docs/architecture/capabilities/household.md`.
- **Verified:** `user_preferences` stores `adultsCount`, `childrenCount`, and `babiesCount` as user-scoped aggregates (`shared/schema.ts`, lines 735–737). The Profile capability maps it to D27 and the Profile page reads/edits these totals (`docs/architecture/capabilities/profile.md`; `client/src/pages/profile-page.tsx`). These counts do not identify which person each number describes.
- **Verified:** `household_eaters` stores named household eaters; `household_members` represents account membership and requires a `userId` (`shared/schema.ts`, around lines 1244–1271). The member relationship label is a social relationship, not an age category.
- **Verified:** `shared/household-eater.ts` explicitly defines `kind` as account-backed versus no-account, “never about age”; it gives a no-account grandparent as a counterexample to equating no account with child.
- **Verified:** NK1 says THA holds no age, DOB, or life-stage fact and that whether to store one, and under what consent, retention, and parental-authority model, is undecided (`docs/architecture/NK1_CANONICAL_NUTRITION_KNOWLEDGE_PLATFORM.md`, lines 553–555). Food Intelligence architecture prohibits per-child signals (§6.3, cited by NK1 at lines 426–428).
- **Verified:** Existing consumer search includes Profile, Household, Planner, Shopping, Products, Meals, server household/profile readers, and intelligence/benchmark fixtures. Named eater identity is used in multiple flows, so adding a category to the canonical eater would require reviewing each consumer and keeping it out of intelligence signals unless separately authorized.
- **Inferred:** The current UI cannot safely map the requested names to Adults/Children from existing facts alone. Account status, relationship labels, names, and aggregate counts do not establish each named eater's category.

## Options

### A. Extend the existing canonical eater record (recommended, subject to the policy decision)

Add an explicit, user-declared planning category to the existing `household_eaters` owner. The UI can then group each eater from that one row. Keep `household_members.relationshipLabel` for relationship semantics and keep account-link status solely for account semantics. Do not store DOB or infer category.

**Advantages:** One person row remains the source of truth; works for account-linked and no-account eaters; directly serves the requested grouping.  
**Costs/conditions:** Requires an explicit decision on whether this age/life-stage classification may be stored, who may set/change it, who can see it, consent/parental authority, retention/deletion, and whether the category is limited to household meal planning. It must not become a per-child intelligence signal.

### B. Keep the aggregate counts and leave named eaters ungrouped

Continue showing totals separately; list named eaters without asserting adult/child/baby categories.

**Advantages:** No new personal classification or migration.  
**Costs:** Does not satisfy the requested grouping; totals remain disconnected from names and can drift from actual eater records.

### C. Add a second category/profile table

Not recommended. It creates another owner for a fact attached to an existing canonical eater, adds synchronization and deletion complexity, and conflicts with the one-entity/one-owner principle unless a governing architecture decision establishes a distinct scope.

## Recommendation

Choose Option A only after the data owner explicitly resolves the NK1 gap. Treat the field as a household-declared **meal-planning category**, not verified age, DOB, clinical stage, or an AI attribute. Use an enum-like value with an explicit `unknown`/unset state; never infer it from `userId`, relationship label, name, or existing totals. The owner may instead reject collection, in which case Option B is the safe UI behavior.

If approved, derive displayed totals from classified eater rows and retire or stop independently editing the three aggregate counts through a separately approved migration plan. Do not keep both as independently writable sources. Historical counts cannot be assigned to named people reliably; retain those people as `unknown` until an adult household owner explicitly reviews and classifies them. Any migration must preserve unknowns and avoid guessing.

## Ownership and compliance

- **Verified owner:** Domain 16 / `household_eaters` for the household's named eater records. Profile's `user_preferences` owns current user-scoped preference aggregates (D27); it is not the appropriate long-term owner for per-person classifications.
- **Verified consumers found:** Profile page, Household API/read model and unified table, weekly Planner, Shopping workspace, Products, Meals, server household/profile readers, and benchmark/intelligence readers. A future implementation must inspect each concrete consumer before changing shared types or projections.
- **Inferred compliance path:** Extending the existing Domain 16 eater record is more consistent with single ownership than a second table or keeping editable totals beside per-eater categories. The owner decision and privacy rules remain unresolved, so architecture compliance for implementation is not yet established.
- **AI boundary:** The category must not be projected as a per-child signal to Food Intelligence or another intelligence consumer absent a separate architecture decision. Existing permission-aware household read rules continue to govern eater visibility.
- **Data impact if later approved:** New personal classification data; migration/reconciliation work; likely deprecation of three independently maintained aggregates. No data was read from a live service or changed for this proposal.

## Approval boundary and implementation plan

This proposal authorizes no implementation. If the owner approves collection and the policy questions above, a new bounded implementation decision must specify the canonical field, write permissions, visibility, consent/parental-authority behavior, retention/deletion, migration, and all affected projections. That implementation would be at least **Amber** for household workflow behavior and may require **Red** review if it changes personal-data policy or persistence. Apply the repository's required rollback package before any source change. No deployment or release timing is proposed here.

**Rollback:** This document is a reversible documentation-only addition. The existing page enhancement rollback anchor remains `rollback/PROFILE-household-page-enhancement-20261121` at `d4aa703de39addf6c76fa14ebc8444c2c16b3fec`; it is not a rollback anchor for this new document or any future schema work.

## Owner decision

Please record one decision:

1. **Approve further design** of a household-declared meal-planning category, and resolve the privacy/authority questions before implementation; or
2. **Decline collection**, keeping named eaters ungrouped and showing only clearly labeled aggregate counts; or
3. **Return for clarification** with a different canonical fact owner or intended meaning.

Until a decision is recorded, the UI must not label Lilly or Daisy as children based only on names, missing accounts, relationship labels, or aggregate counts.

## Owner decision record — 2026-11-28

The owner recorded decision **1 (Approve further design)**, with scope widened beyond this document's original coarse-label-only recommendation:

1. **Meaning and collection — widened.** Rather than storing only a coarse `adult`/`child`/`baby` label, each person may give **either an exact date of birth or a plain age number**, whichever they are comfortable sharing. The system uses whichever was given (computing current age from DOB when available). The `adult`/`child`/`baby` label is then **derived automatically** from whichever value is present (e.g. age < 2 → Baby, < 18 → Child, else → Adult); anyone who gives neither can still have the label set by hand, defaulting to `unspecified`.
   - **Risk note:** this is more sensitive than the original coarse-label proposal — an actual birthdate/age is real personal data, not just a planning category, and the owner's own prior risk note said this may need **Red** review rather than Amber. The remaining decisions below were answered with that elevated sensitivity in mind.
2. **Authority — confirmed candidate rule.** A linked adult sets their own age/DOB. A dependent/no-account eater's age/DOB may be set or changed only by a household adult authorized to manage that dependent. No inference from login status or relationship label.
3. **Household visibility — visible to all.** The exact DOB/age (not just the derived label) is visible to every active household member — the owner chose the same openness already applied to existing relationship labels, rather than restricting the raw value to managing adults only.
4. **Consent and rights — explicit one-time confirmation required.** Because this now stores a real birthdate/age rather than a coarse label, the owner requires a one-time explicit confirmation step before a household can start using the field, rather than relying on existing general account consent to cover it silently.
5. **Scope and migration — unchanged from the original proposal.** The field remains limited to Household display/meal planning; it must not be projected to Food Intelligence, companion personalization, or analytics. The three existing aggregate counts (`adultsCount`, `childrenCount`, `babiesCount`) should be retired via a separate, later reconciliation migration once named people are classified — not edited automatically or guessed from existing totals.

**Not yet decided / explicitly deferred:** retention and deletion behavior on erasure (point 6 of the original open list) was not revisited in this pass and remains open — the original proposed default (delete the age/DOB with the eater record, no analytics copy) still stands as the working assumption pending explicit confirmation.

**Status after this record:** Design is approved to proceed to a bounded implementation brief. No schema, API, data, or runtime change is authorized by this decision record alone — per the Approval Boundary section above, a separate implementation-scoped plan (with its own rollback package) is still required before any source change, and this is likely **Red** tier given the shift from a coarse label to real age/DOB data.
