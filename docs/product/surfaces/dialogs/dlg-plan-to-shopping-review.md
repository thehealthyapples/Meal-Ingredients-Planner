---
entry: dlg-plan-to-shopping-review
name: Plan to shopping review
section: dialogs
status: live
visibility: household
owner: Colin Clapson
last_verified: 2026-11-12
version: 1
---

# Plan to shopping review

> A household reviews the week's planned meals and exact pantry name matches
> before explicitly adding the meals to the shared shopping list.

## What it is

A dialog opened from the weekly planner that lists every meal planned for the
week, grouped by day and slot. For each meal the household must enter how
many people will eat it, then how many extra full meals (if any) to cook
alongside it for the freezer. Both fields are required before the dialog
will let the household confirm — an incomplete row is highlighted, and the
confirm action stays disabled until every row is valid.

From those two numbers per meal, the dialog computes person-servings to cook
and person-servings to freeze, which is what drives the shopping list
quantities added afterwards (not a flat "1 meal = 1 batch" assumption).

## Where it lives

| | |
|---|---|
| Source | `client/src/components/plan-to-shopping-review-dialog.tsx` |
| Source | `client/src/lib/plan-to-shopping-review-model.ts` |
| Opened from | `client/src/pages/weekly-planner-page.tsx` ("Send to shopping" on the planner's week toolbar) |

## Related

- [[page-planner]] — where the dialog is opened from
- [[jrn-shop]] — the shopping journey this feeds into

---

_Registry entry. Present tense; if it is no longer true it is a defect, not
history (Rule PKR15). Owner: Colin Clapson. Last verified 2026-11-12._
