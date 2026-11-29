// KNOW5E — Composition Source Ingestion (specified in
// docs/investigations/knowledge/KNOW5_KNOWLEDGE_EXPANSION_READINESS.md §13,
// never built until now). Writes to `knowledge_food_nutrient_amounts`, a
// dedicated table (2026-11-29) — NOT the `amount` column on
// `knowledge_food_nutrients`, which shares its row (and its reviewedAt) with
// the qualitative "notable source of" claim Admin's Nutrition Claim Review
// page reviews. A gram figure and a yes/no claim are different decisions;
// giving the figure its own row means reviewing one never silently
// publishes the other. See shared/schema.ts's knowledgeFoodNutrientAmounts
// comment for the live-caught defect this replaced.
//
// RULES — same two as composition-sources.ts:
//   • Citations only — every (food, nutrient) pair below must already exist
//     as a link in FOOD_NUTRIENT_SEED. This file cites a number onto an
//     existing link; it never creates the link itself (enforced by
//     validateKnowledgeSeed).
//   • Every SourceRef must clear Layer 1 (evidence.ts) — https, trusted
//     domain (usda.gov is pre-approved, "food composition only"), ISO
//     lastReviewed.
//   • CANDIDATE-stage content (Rule KC9). Seeding this file publishes
//     nothing — `knowledge_food_nutrient_amounts.reviewed_at` stays NULL
//     through seeding regardless of what this file contains; only
//     `npm run knowledge:signoff -- --edge composition-amount --confirm
//     REVIEWED --reviewer "<name>"` lights a row up.
//
// PROVENANCE. Every amount below was read directly from
// data/usda-snapshot/ws011-usda-500.json — a bulk-downloaded USDA FoodData
// Central dataset (Foundation + SR Legacy, zero API rate limits, the same
// file WS0.11 already uses), not a live API call and not a language model's
// recollection of a figure. The matched fdcId for each food is the SAME one
// already hand-verified for raw/fresh form in
// server/lib/usda-whole-food-service.ts's SLUG_TO_FDC_ID (FOODUI12/14/15/16 —
// e.g. "carrots" deliberately resolves to fdcId 170393, "Carrots, raw", not
// the frozen or canned forms also present in the bulk dataset). `lastReviewed`
// below is 2026-11-29 — the date this file's author (Claude) read each cited
// record's own content from the downloaded dataset and checked the quoted
// amount against it. That is the citation-accuracy check this field asks
// for; it is NOT the separate claim-publication sign-off (reviewed_at on the
// row), which this file never sets and a human performs separately.
//
// Only two nutrients are populated: this dataset (and the registry's own
// nutrient vocabulary) only overlap on "protein" and "fibre" — the registry
// has no generic "calories"/"carbs"/"fat" nutrient entity to cite into yet.
import type { KnowledgeSourceRef } from "./evidence";

export interface SourcedFoodNutrientAmount {
  foodSlug: string;
  nutrientSlug: string;
  /** Editorial amount string — "never a fabricated precise figure" (schema.ts); this one is read, not invented. */
  amount: string;
  confidence: "established" | "good";
  source: string;
  sourceRefs: KnowledgeSourceRef[];
}

const LAST_REVIEWED = "2026-11-29";
const SOURCE = "USDA FDC bulk snapshot (WS0.11) via KNOW5E";
// Pairs cited to a non-raw/fresh USDA record (Codex review, 2026-11-29)
// downgrade from "established" to "good" here rather than being silently
// treated the same as every raw/fresh figure below.
const LOWER_CONFIDENCE: ReadonlySet<string> = new Set(["loganberries→fibre"]);

function usda(fdcId: number, description: string): KnowledgeSourceRef {
  return {
    body: "USDA FoodData Central",
    title: `${description} (FDC ID ${fdcId})`,
    url: `https://fdc.nal.usda.gov/food-details/${fdcId}/nutrients`,
    evidenceLevel: "established",
    lastReviewed: LAST_REVIEWED,
  };
}

// (foodSlug, nutrientSlug, amount per 100g, fdcId, USDA description) — the
// fdcId is the hand-curated, raw/fresh-verified one from SLUG_TO_FDC_ID, and
// the amount is that exact record's value in data/usda-snapshot/ws011-usda-500.json.
const RAW: Array<[string, string, number, number, string]> = [
  ["carrots", "fibre", 2.8, 170393, "Carrots, raw"],
  ["onion", "fibre", 1.7, 170000, "Onions, raw"],
  ["nectarine", "fibre", 1.5, 327357, "Nectarines, raw"],
  ["cassava", "fibre", 1.8, 169985, "Cassava, raw"],
  ["elderberries", "fibre", 7, 171727, "Elderberries, raw"],
  // Loganberries: the hand-curated map (FOODUI15) already accepted "frozen"
  // here — no raw/fresh USDA record exists for this berry at all.
  ["loganberries", "fibre", 5.3, 169088, "Loganberries, frozen"],
  ["miso", "protein", 12.8, 172442, "Miso"],
  ["flaxseed", "fibre", 23.1, 2262075, "Flaxseed, ground"],
  ["flaxseed", "protein", 18, 2262075, "Flaxseed, ground"],
  ["farro", "fibre", 7.31, 2710828, "Farro, pearled, dry, raw"],
  ["chia-seeds", "protein", 17, 2710819, "Chia seeds, dry, raw"],
  ["almond-butter", "protein", 20.8, 2262074, "Almond butter, creamy"],
  ["tahini", "protein", 19.7, 2262073, "Sesame butter, creamy"],
  ["natto", "protein", 19.4, 172443, "Natto"],
  ["natto", "fibre", 5.4, 172443, "Natto"],
  ["parsnip", "fibre", 4.9, 170417, "Parsnips, raw"],
  ["celeriac", "fibre", 1.8, 170400, "Celeriac, raw"],
  ["kohlrabi", "fibre", 3.6, 168424, "Kohlrabi, raw"],
  ["fig", "fibre", 2.9, 173021, "Figs, raw"],
  ["cranberry", "fibre", 3.6, 171722, "Cranberries, raw"],
  ["gooseberry", "fibre", 4.3, 173030, "Gooseberries, raw"],
  ["bulgur-wheat", "fibre", 11.7, 2710820, "Bulgur, dry, raw"],
  ["okra", "fibre", 3.2, 169260, "Okra, raw"],
  ["bamboo-shoots", "fibre", 2.2, 169210, "Bamboo shoots, raw"],
  ["jackfruit", "fibre", 1.5, 174687, "Jackfruit, raw"],
  ["buckwheat", "fibre", 10, 170286, "Buckwheat"],
];

export const FOOD_NUTRIENT_AMOUNT_SEED: readonly SourcedFoodNutrientAmount[] = RAW.map(
  ([foodSlug, nutrientSlug, grams, fdcId, description]) => ({
    foodSlug,
    nutrientSlug,
    amount: `${grams}g per 100g`,
    confidence: LOWER_CONFIDENCE.has(`${foodSlug}→${nutrientSlug}`) ? ("good" as const) : ("established" as const),
    source: SOURCE,
    sourceRefs: [usda(fdcId as number, description as string)],
  }),
);
