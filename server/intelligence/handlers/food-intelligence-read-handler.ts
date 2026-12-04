/**
 * Food Intelligence Read Handler (FI3 — nineteenth live capability binding; extended FI4)
 * ============================================================================================
 * Makes the `food-intelligence` capability *executable* for the `recommend`, `explain`
 * and (FI4) `report` verbs, by delegating every request to the Food Intelligence Engine
 * or the Food Opportunity Engine through a {@link FoodIntelligenceReadPort}. This is the
 * first Domain Intelligence capability on the platform (FI1 §2, §7.1) — it proves the same
 * reusable Port → Handler → Binding pattern used by every other capability against a new
 * kind of owner: a reasoning engine that composes over other owners rather than
 * a single storage table.
 *
 * HARD BOUNDARIES (the reason this binding is safe):
 *   • READ-ONLY. Only `recommend`, `explain` and `report` execute. There is NO write
 *     path — Food Intelligence never becomes a second owner of any business-domain fact
 *     (Rule FI1) and never writes anywhere itself. `report` (FI4) never modifies the
 *     caller's planner, pantry or shopping list — it only surfaces suggestions (no
 *     autonomous actions, per FI4 scope).
 *   • DELEGATION ONLY. All composition happens in the Food Intelligence Engine / Food
 *     Opportunity Engine via the port. This file contains NO join/rank/explain/prioritise
 *     logic of its own — it projects each engine's already-cited output.
 *   • PUBLIC BY DEFAULT, HOUSEHOLD-AWARE WHEN AUTHENTICATED. Like nutrition-knowledge,
 *     this binding answers anonymous/general `recommend`/`explain` callers with Stage 1
 *     (static, cited) recommendations. When a caller is authenticated, their OWN user id
 *     (never a client-supplied household id) is passed to the engine, which resolves their
 *     own household best-effort for an honest Stage 2 upgrade — never a denial,
 *     never a fabricated household. `report` (FI4) requires an authenticated caller with a
 *     resolvable household by construction — Food Opportunities are generated FROM a
 *     household's own existing activity, so there is no anonymous "general" answer to give.
 *   • HONEST GAPS. An unknown benefit/nutrient slug, a missing required parameter, a food
 *     not among the grounded/safety-cleared candidates, or (FI4) a caller with no
 *     resolvable household for `report` all return a structured honest gap — never a
 *     fabricated recommendation or opportunity (Principle 6).
 */

import {
  CapabilityExecutionError,
  type CapabilityHandler,
  type IntelligenceContext,
  type Intent,
} from "../types.js";
import type { FoodIntelligenceReadPort } from "./food-intelligence-read-port.js";
import type { FoodIntelligenceBundle, FoodIntelligenceRecommendation, FoodIntelligenceTrust } from "../food-intelligence/engine.js";
import type { FoodOpportunity, FoodOpportunityTrust } from "../food-intelligence/opportunity-engine.js";
import type {
  ComparisonDimensionOutcome,
  ComparisonRecommendation,
  ComparisonSubject,
  FoodComparisonTrust,
} from "../food-intelligence/comparison-engine.js";
import type { NutrientSnapshot } from "../../lib/usda-whole-food-service.js";
import { toInt, gap } from "./_read-kit.js";

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface FoodIntelligenceRecommendResult {
  readonly scope: "benefit" | "nutrient";
  readonly querySlug: string;
  readonly queryName: string;
  readonly recommendations: readonly FoodIntelligenceRecommendation[];
  readonly trust: FoodIntelligenceTrust;
  readonly source: "food-intelligence-engine";
}

export interface FoodIntelligenceExplainResult {
  readonly scope: "benefit" | "nutrient";
  readonly querySlug: string;
  readonly queryName: string;
  readonly recommendation: FoodIntelligenceRecommendation;
  readonly source: "food-intelligence-engine";
}

/** FI4 — the `report` verb's result: the caller's own prioritised Food Opportunities. */
export interface FoodOpportunityReportResult {
  readonly opportunities: readonly FoodOpportunity[];
  readonly trust: FoodOpportunityTrust;
  readonly source: "food-opportunity-engine";
}

/** COMP1 — the `compare` verb's result: a structured, cited, honest-gapped comparison. */
export interface FoodComparisonResult {
  readonly subjects: readonly ComparisonSubject[];
  readonly dimensions: readonly ComparisonDimensionOutcome[];
  readonly recommendation: ComparisonRecommendation | null;
  readonly recommendationGap: string | null;
  readonly trust: FoodComparisonTrust;
  readonly source: "food-comparison-engine";
}

/**
 * 2026-11-30 — the `read` verb's result: one named food's live USDA macro/
 * micronutrient snapshot, with the one nutrient the caller actually asked
 * about ("how many calories does a peach have?") surfaced as a direct
 * sentence. Not an editorial claim (no reviewedAt gate) — the same live
 * usda-fdc source COMP1's Comparison Engine already reads at this same trust
 * level. `snapshot` is null, never fabricated, for any food outside the
 * curated USDA allowlist (server/lib/usda-whole-food-service.ts).
 */
export interface FoodNutrientSnapshotResult {
  readonly foodSlug: string;
  readonly highlightNutrient: string;
  readonly snapshot: NutrientSnapshot | null;
  readonly deterministicAnswer: string;
  readonly source: "usda-fdc" | "food-intelligence-engine";
}

// ---------------------------------------------------------------------------
// Parameter coercion (food-intelligence specific — not shared plumbing)
// ---------------------------------------------------------------------------

function toScope(value: unknown): "benefit" | "nutrient" | undefined {
  return value === "benefit" || value === "nutrient" ? value : undefined;
}

function toSlug(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  return s.length > 0 ? s : undefined;
}

const MAX_EXPLAIN_LOOKUP_LIMIT = 20;

/** COMP1 — coerce the `items` parameter to a list of non-empty strings. */
function toItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

// ---------------------------------------------------------------------------
// Verb implementations
// ---------------------------------------------------------------------------

async function handleRecommend(
  intent: Intent,
  context: IntelligenceContext,
  port: FoodIntelligenceReadPort,
): Promise<FoodIntelligenceRecommendResult> {
  const params = intent.parameters ?? {};
  const scope = toScope(params.scope);
  const slug = toSlug(params.slug);
  const limit = toInt(params.limit);

  if (!scope || !slug) {
    throw gap(
      'A Food Intelligence recommendation needs { scope, slug } — scope is "benefit" or "nutrient", ' +
        "slug is that benefit's or nutrient's canonical key from the Food Knowledge Registry.",
    );
  }

  const bundle: FoodIntelligenceBundle = await port.assembleFoodIntelligence({
    scope,
    slug,
    userId: toInt(context.userId),
    limit,
  });

  if (!bundle.trust.isGrounded || bundle.queryName == null) {
    throw gap(
      `Honest gap: the Food Knowledge Registry has no ${scope} recorded for slug ${JSON.stringify(slug)}. ` +
        "The Food Intelligence Engine will not infer or fabricate a recommendation for an unknown " +
        `${scope}.`,
    );
  }

  return {
    scope: bundle.scope,
    querySlug: bundle.querySlug,
    queryName: bundle.queryName,
    recommendations: bundle.recommendations,
    trust: bundle.trust,
    source: "food-intelligence-engine",
  };
}

async function handleExplain(
  intent: Intent,
  context: IntelligenceContext,
  port: FoodIntelligenceReadPort,
): Promise<FoodIntelligenceExplainResult> {
  const params = intent.parameters ?? {};
  const scope = toScope(params.scope);
  const slug = toSlug(params.slug);
  const foodSlug = toSlug(params.foodSlug);

  if (!scope || !slug || !foodSlug) {
    throw gap(
      'Explaining a Food Intelligence recommendation needs { scope, slug, foodSlug } — scope is ' +
        '"benefit" or "nutrient", slug is that benefit\'s or nutrient\'s canonical key, and foodSlug ' +
        "is the specific food to explain.",
    );
  }

  const bundle = await port.assembleFoodIntelligence({
    scope,
    slug,
    userId: toInt(context.userId),
    limit: MAX_EXPLAIN_LOOKUP_LIMIT,
  });

  if (!bundle.trust.isGrounded || bundle.queryName == null) {
    throw gap(
      `Honest gap: the Food Knowledge Registry has no ${scope} recorded for slug ${JSON.stringify(slug)}. ` +
        "The Food Intelligence Engine will not fabricate an explanation for an unknown " +
        `${scope}.`,
    );
  }

  const recommendation = bundle.recommendations.find((r) => r.slug === foodSlug);
  if (!recommendation) {
    throw gap(
      `Honest gap: ${JSON.stringify(foodSlug)} is not a grounded, safety-cleared recommendation for ` +
        `${scope} ${JSON.stringify(slug)}. Either the Food Knowledge Registry does not link this food to ` +
        `this ${scope}, or it was excluded due to a household hard-restriction conflict (Rule T0). The ` +
        "Food Intelligence Engine will not fabricate an explanation either way.",
    );
  }

  return {
    scope: bundle.scope,
    querySlug: bundle.querySlug,
    queryName: bundle.queryName,
    recommendation,
    source: "food-intelligence-engine",
  };
}

/**
 * FI4 — `report`: the caller's own prioritised, ambient Food Opportunities,
 * generated from their own existing planner, pantry and shopping activity.
 * Requires an authenticated caller with a resolvable household by construction
 * (never a client-supplied household id — `context.userId` only, mirroring every
 * other household-aware verb on this platform). A caller with no resolvable
 * household is an honest gap, never a fabricated report.
 */
async function handleReport(
  intent: Intent,
  context: IntelligenceContext,
  port: FoodIntelligenceReadPort,
): Promise<FoodOpportunityReportResult> {
  const params = intent.parameters ?? {};
  const limit = toInt(params.limit);
  const userId = toInt(context.userId);
  // AFI-NAMED — an optional named-meal lookup ("what would make my lasagne healthier?"),
  // resolved against the caller's own cookbook instead of the ambient week scan.
  const mealName = toSlug(params.mealName);

  if (userId == null) {
    throw gap(
      "Food Opportunities are generated from your own household's existing planner, pantry and " +
        "shopping activity — sign in to see any. The Food Opportunity Engine will not fabricate " +
        "activity for an anonymous caller.",
    );
  }

  const bundle = await port.identifyOpportunities({ userId, limit, mealName });

  if (!bundle.trust.householdAware) {
    throw gap(
      "Honest gap: no household could be resolved for this caller, so there is no existing " +
        "planner, pantry or shopping activity to generate Food Opportunities from. The Food " +
        "Opportunity Engine will not fabricate a household or its activity.",
    );
  }

  return {
    opportunities: bundle.opportunities,
    trust: bundle.trust,
    source: "food-opportunity-engine",
  };
}

// Display label + the value's unit label, keyed to NutrientSnapshot["per100g"].
// Mirrors server/lib/usda-whole-food-service.ts's own NUTRIENT_UNITS exactly —
// kept local rather than importing a private const, matching this file's
// existing discipline of not reaching past its port for engine internals.
const HIGHLIGHT_NUTRIENT_LABELS: Readonly<Record<string, string>> = {
  calories: "calories", protein: "protein", carbs: "carbohydrate", fat: "fat",
  fibre: "fibre", sugar: "sugar", vitaminK: "vitamin K", vitaminC: "vitamin C",
  vitaminA: "vitamin A", vitaminE: "vitamin E", vitaminB6: "vitamin B6",
  folate: "folate", calcium: "calcium", potassium: "potassium", iron: "iron",
  magnesium: "magnesium", zinc: "zinc", sodium: "sodium", phosphorus: "phosphorus",
  manganese: "manganese", copper: "copper", betaCarotene: "beta-carotene",
  luteinZeaxanthin: "lutein and zeaxanthin",
};

function isSnapshotKey(key: string): key is keyof NutrientSnapshot["per100g"] {
  return key in HIGHLIGHT_NUTRIENT_LABELS;
}

/**
 * 2026-11-30 — `read`: one named food's live USDA macro/micronutrient snapshot,
 * with the one nutrient actually asked about surfaced as a direct sentence.
 * `getFoodNutrientSnapshot` returns null for any food outside the curated
 * allowlist — that is reported as an honest gap on the figure specifically,
 * never as "I don't understand the question" (the question WAS understood;
 * THA simply has no USDA mapping for this particular food yet).
 */
async function handleRead(
  intent: Intent,
  _context: IntelligenceContext,
  port: FoodIntelligenceReadPort,
): Promise<FoodNutrientSnapshotResult> {
  const params = intent.parameters ?? {};
  const foodSlug = toSlug(params.foodSlug);
  const highlightNutrientRaw = toSlug(params.highlightNutrient);

  if (!foodSlug || !highlightNutrientRaw || !isSnapshotKey(highlightNutrientRaw)) {
    throw gap(
      "Reading a food's nutrient amount needs { foodSlug, highlightNutrient } — highlightNutrient " +
        "must be one of the live USDA snapshot's known fields (e.g. \"calories\", \"protein\", \"vitaminC\").",
    );
  }
  const highlightNutrient = highlightNutrientRaw;

  const snapshot = await port.getFoodNutrientSnapshot(foodSlug);
  const label = HIGHLIGHT_NUTRIENT_LABELS[highlightNutrient];
  const value = snapshot?.per100g[highlightNutrient] ?? null;

  if (value == null) {
    throw gap(
      `Honest gap: THA has no verified ${label} figure for ${JSON.stringify(foodSlug.replace(/-/g, " "))} yet — ` +
        "it isn't on the USDA FoodData Central allowlist this feature currently covers. " +
        "The Food Intelligence Engine will not estimate or fabricate a figure it has not read from a real source.",
    );
  }

  const foodName = foodSlug.replace(/-/g, " ");
  const displayName = foodName.charAt(0).toUpperCase() + foodName.slice(1);
  const unit = snapshot!.units[highlightNutrient];
  // Codex review (2026-12-01) — value and unit were glued with no space
  // ("39kcal", "0.9g"), unlike the Food page's own "39 kcal" / "0.9 g".
  const amount = `${value} ${unit}`;
  // Codex re-review (2026-12-01) — the Source of Truth register's Domain 1b
  // entry claims every answer cites USDA "by name and record (fdcId)"; this
  // said only "(USDA FoodData Central)" with no record, which Codex caught
  // as a documentation/code mismatch. Fixed the code to match the claim
  // rather than weakening the claim: a citation that can't be traced to the
  // specific record it came from is a name-drop, not a citation.
  const citation = `USDA FoodData Central, FDC ID ${snapshot!.fdcId}`;
  // "calories" already names itself via the kcal unit — "39 kcal of calories" is
  // a redundant mouthful every other nutrient (e.g. "20 g of protein") doesn't have.
  const deterministicAnswer =
    highlightNutrient === "calories"
      ? `${displayName} has about ${amount} per 100g, raw (${citation}).`
      : `${displayName} has about ${amount} of ${label} per 100g, raw (${citation}).`;

  return {
    foodSlug,
    highlightNutrient,
    snapshot,
    deterministicAnswer,
    source: "usda-fdc",
  };
}

/**
 * COMP1 — `compare`: a structured, deterministic comparison of two or more named
 * foods/products, composed entirely from existing owners (canonical seed,
 * evidence-gated Food Knowledge Registry, the caller's OWN product scan history,
 * household restrictions + planner familiarity). Works for anonymous callers too
 * (Stage 1: no household context, no scan history — products then gap honestly).
 * A comparison where fewer than two items resolve to any owner is an honest gap,
 * never a one-sided or fabricated comparison.
 */
async function handleCompare(
  intent: Intent,
  context: IntelligenceContext,
  port: FoodIntelligenceReadPort,
): Promise<FoodComparisonResult> {
  const params = intent.parameters ?? {};
  const items = toItems(params.items);

  if (items.length < 2) {
    throw gap(
      "A food comparison needs { items } — a list of at least two food or product names " +
        '(e.g. { items: ["broccoli", "spinach"] }). THA will not compare an item against nothing.',
    );
  }

  const bundle = await port.assembleFoodComparison({
    items,
    userId: toInt(context.userId),
  });

  if (!bundle.trust.isGrounded) {
    const unresolved = bundle.subjects
      .filter((s) => s.kind === "unresolved")
      .map((s) => JSON.stringify(s.query));
    throw gap(
      `Honest gap: fewer than two of the requested items resolved to a canonical food or to a product ` +
        `in your own scan history (unresolved: ${unresolved.join(", ")}). The Food Comparison Engine ` +
        "will not fabricate an identity, a score, or a difference for an item no owner has evidence about.",
    );
  }

  return {
    subjects: bundle.subjects,
    dimensions: bundle.dimensions,
    recommendation: bundle.recommendation,
    recommendationGap: bundle.recommendationGap,
    trust: bundle.trust,
    source: "food-comparison-engine",
  };
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

/**
 * Create the Food Intelligence read-only handler. `resolvePort` provides the
 * engine surface (production: the real Food Intelligence Engine; tests: an
 * in-memory owner). The returned handler is what the Capability Registry binds
 * to the `food-intelligence` capability (FI3).
 */
export function createFoodIntelligenceReadHandler(
  resolvePort: () => Promise<FoodIntelligenceReadPort>,
): CapabilityHandler {
  return async (intent: Intent, context: IntelligenceContext): Promise<unknown> => {
    switch (intent.verb) {
      case "recommend":
        return handleRecommend(intent, context, await resolvePort());
      case "explain":
        return handleExplain(intent, context, await resolvePort());
      case "report":
        return handleReport(intent, context, await resolvePort());
      case "compare":
        return handleCompare(intent, context, await resolvePort());
      case "read":
        return handleRead(intent, context, await resolvePort());
      default:
        throw new CapabilityExecutionError(
          "gap",
          `Food Intelligence is bound to the Intelligence Platform read-only (FI3; extended FI4, COMP1): "${intent.verb}" ` +
            "is not executable via the platform. Food Intelligence never writes to any business domain — " +
            "every write remains owned by that domain's own registered capability (Rule FI1).",
          intent.verb,
        );
    }
  };
}
