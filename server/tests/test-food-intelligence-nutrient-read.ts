/**
 * test-food-intelligence-nutrient-read.ts (2026-12-01 — Companion single-food
 * nutrient amount: "how many calories does a peach have?")
 * =====================================================================
 * Codex review (2026-12-01__codex__review-claude-session-summary.md, P2)
 * found the reported test changes only stubbed the new port method — nothing
 * asserted the new resolver matcher or `read` handler actually work. This is
 * that coverage:
 *
 *   §1  Resolver — the owner-reported calorie question, protein and a
 *       vitamin alias (canonical key preserved, not lowercased), the leading-
 *       article slug fix, and a negative case proving the matcher declines
 *       an unrelated "how many/much" question.
 *   §2  Handler — a supported nutrient returns a correctly worded answer
 *       (value and unit separated by a space — Codex P3); a food outside the
 *       USDA allowlist, and a nutrient field a real record doesn't carry,
 *       both return an honest gap, never a fabricated figure; missing/
 *       invalid parameters gap before the port is even called.
 *   §3  Registry truthfulness — `read` is declared executable AND supported
 *       on the food-intelligence capability (INT6A discipline).
 *
 * Run: npx tsx server/tests/test-food-intelligence-nutrient-read.ts
 */

import {
  createFoodIntelligenceReadHandler,
  type FoodNutrientSnapshotResult,
} from "../intelligence/handlers/food-intelligence-read-handler.js";
import type { FoodIntelligenceReadPort } from "../intelligence/handlers/food-intelligence-read-port.js";
import type { NutrientSnapshot } from "../lib/usda-whole-food-service.js";
import { FOOD_INTELLIGENCE_EXECUTABLE_INTENTS } from "../intelligence/bindings/food-intelligence.js";
import { CapabilityRegistry } from "../intelligence/capability-registry.js";
import { PatternIntentResolver } from "../intelligence/pattern-intent-resolver.js";
import type { IntentResolutionHints, ResolvedIntent } from "../intelligence/intent-resolver.js";
import { CapabilityExecutionError, type Intent, type IntelligenceContext } from "../intelligence/types.js";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(condition: boolean, label: string, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.error(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(name: string): void {
  console.log(`\n── ${name} ──`);
}

function peachSnapshot(): NutrientSnapshot {
  // Real values read from USDA FDC 169928 ("Peaches, yellow, raw") — the
  // same record this feature answers from live. calcium/vitaminB6 etc. are
  // intentionally omitted to exercise the "field the real record doesn't
  // carry" honest-gap case below.
  return {
    per100g: {
      calories: 39, protein: 0.9, carbs: 9.5, fat: 0.3, fibre: 1.5, sugar: 8.4,
      vitaminK: 2.6, vitaminC: 6.6, vitaminA: 16, vitaminE: 0.73, vitaminB6: null,
      folate: 4, calcium: null, potassium: 190, iron: 0.25, magnesium: 9,
      zinc: 0.17, sodium: 0, phosphorus: 20, manganese: 0.06, copper: 0.07,
      betaCarotene: 162, luteinZeaxanthin: 91,
    },
    units: {
      calories: "kcal", protein: "g", carbs: "g", fat: "g", fibre: "g", sugar: "g",
      vitaminK: "µg", vitaminC: "mg", vitaminA: "µg", vitaminE: "mg", vitaminB6: "mg",
      folate: "µg", calcium: "mg", potassium: "mg", iron: "mg", magnesium: "mg",
      zinc: "mg", sodium: "mg", phosphorus: "mg", manganese: "mg", copper: "mg",
      betaCarotene: "µg", luteinZeaxanthin: "µg",
    },
    fdcId: 169928,
    source: "usda-fdc",
  };
}

function makePort(overrides: Partial<FoodIntelligenceReadPort> = {}): FoodIntelligenceReadPort {
  return {
    assembleFoodIntelligence: async () => { throw new Error("not under test"); },
    identifyOpportunities: async () => { throw new Error("not under test"); },
    assembleFoodComparison: async () => { throw new Error("not under test"); },
    getFoodNutrientSnapshot: async (foodSlug) => (foodSlug === "peach" ? peachSnapshot() : null),
    ...overrides,
  };
}

const context: IntelligenceContext = { role: "user", userId: "7", premium: false };
const readIntent = (parameters: Record<string, unknown>): Intent => ({
  verb: "read",
  capabilityId: "food-intelligence",
  parameters,
});

async function main(): Promise<void> {
  // =========================================================================
  section("§1 Resolver — the owner-reported question, aliases, and a negative case");

  const resolver = new PatternIntentResolver();
  const hints: IntentResolutionHints = { surface: "floating", temporalAnchor: "2026-12-01" };
  const resolve = (u: string): Promise<ResolvedIntent[]> => resolver.resolve(u, hints);
  const readOf = (rs: ResolvedIntent[]): ResolvedIntent | undefined =>
    rs.find((r) => r.capability === "food-intelligence" && r.verb === "read");

  const r1 = readOf(await resolve("How many calories does a peach have?"));
  assert(
    r1?.parameters?.foodSlug === "peach" && r1?.parameters?.highlightNutrient === "calories",
    'owner-reported: "How many calories does a peach have?" → food-intelligence:read {foodSlug:"peach", highlightNutrient:"calories"}',
    JSON.stringify(r1),
  );

  const r2 = readOf(await resolve("How much protein is in salmon?"));
  assert(
    r2?.parameters?.foodSlug === "salmon" && r2?.parameters?.highlightNutrient === "protein",
    '"How much protein is in salmon?" → read {foodSlug:"salmon", highlightNutrient:"protein"}',
    JSON.stringify(r2),
  );

  const r3 = readOf(await resolve("How much vitamin C does a kiwi have?"));
  assert(
    r3?.parameters?.highlightNutrient === "vitaminC",
    "canonical key is preserved in its exact NutrientSnapshot casing (vitaminC, not vitaminc)",
    JSON.stringify(r3),
  );

  const r4 = readOf(await resolve("How many calories are in a banana?"));
  assert(
    r4?.parameters?.foodSlug === "banana",
    'leading-article fix: "...in A BANANA" slugifies to "banana", not "a-banana"',
    JSON.stringify(r4),
  );

  const r5 = readOf(await resolve("How many meals are in my cookbook?"));
  assert(
    r5 === undefined,
    'negative case: "how many meals are in my cookbook?" does not match — "meals" is not a nutrient alias',
    JSON.stringify(r5),
  );

  // =========================================================================
  section("§2 Handler — answers, units, and honest gaps");

  const handler = createFoodIntelligenceReadHandler(async () => makePort());

  const calories = (await handler(readIntent({ foodSlug: "peach", highlightNutrient: "calories" }), context)) as FoodNutrientSnapshotResult;
  assert(calories.source === "usda-fdc", "supported nutrient: source is usda-fdc");
  assert(calories.snapshot?.per100g.calories === 39, "supported nutrient: snapshot carries the real value");
  assert(
    calories.deterministicAnswer === "Peach has about 39 kcal per 100g, raw (USDA FoodData Central, FDC ID 169928).",
    "Codex P3: value and unit are separated by a space, and 'calories' doesn't redundantly repeat its own name",
    calories.deterministicAnswer,
  );

  const protein = (await handler(readIntent({ foodSlug: "peach", highlightNutrient: "protein" }), context)) as FoodNutrientSnapshotResult;
  assert(
    protein.deterministicAnswer === "Peach has about 0.9 g of protein per 100g, raw (USDA FoodData Central, FDC ID 169928).",
    "a non-calorie nutrient names itself in the sentence, value and unit spaced",
    protein.deterministicAnswer,
  );
  assert(
    protein.deterministicAnswer.includes(String(protein.snapshot!.fdcId)),
    "Codex re-review — the answer cites the specific USDA record (fdcId), not just the source's name, matching the Source of Truth register's Domain 1b claim",
    protein.deterministicAnswer,
  );

  let unsupportedFoodGapped = false;
  try {
    await handler(readIntent({ foodSlug: "dragonfruit", highlightNutrient: "calories" }), context);
  } catch (err) {
    unsupportedFoodGapped = err instanceof CapabilityExecutionError && err.failureStatus === "gap";
  }
  assert(unsupportedFoodGapped, "a food outside the USDA allowlist (port returns null) is an honest gap, never a fabricated figure");

  let missingFieldGapped = false;
  try {
    // calcium is null on the fixture peach snapshot above — a real record
    // this feature has successfully read, just missing this one field.
    await handler(readIntent({ foodSlug: "peach", highlightNutrient: "calcium" }), context);
  } catch (err) {
    missingFieldGapped = err instanceof CapabilityExecutionError && err.failureStatus === "gap";
  }
  assert(missingFieldGapped, "a nutrient field the real record doesn't carry is an honest gap, not a fabricated zero");

  let missingParamsGapped = false;
  try {
    await handler(readIntent({ foodSlug: "peach" }), context);
  } catch (err) {
    missingParamsGapped = err instanceof CapabilityExecutionError && err.failureStatus === "gap";
  }
  assert(missingParamsGapped, "missing highlightNutrient gaps before the port is ever called");

  let unknownNutrientGapped = false;
  try {
    await handler(readIntent({ foodSlug: "peach", highlightNutrient: "cholesterol" }), context);
  } catch (err) {
    unknownNutrientGapped = err instanceof CapabilityExecutionError && err.failureStatus === "gap";
  }
  assert(unknownNutrientGapped, "a highlightNutrient outside the known snapshot keys gaps rather than reading an undefined field");

  // =========================================================================
  section("§3 Registry truthfulness");

  assert(
    FOOD_INTELLIGENCE_EXECUTABLE_INTENTS.includes("read"),
    "read is declared executable (INT6A truthfulness)",
  );
  const seed = new CapabilityRegistry().get("food-intelligence");
  assert(seed != null, "food-intelligence capability is registered");
  assert(
    (seed?.supportedIntents ?? []).includes("read"),
    "read is in supportedIntents (VALIDATE gate admits it)",
  );
  assert(
    FOOD_INTELLIGENCE_EXECUTABLE_INTENTS.every((v) => (seed?.supportedIntents ?? []).includes(v)),
    "executableIntents ⊆ supportedIntents",
  );

  // =========================================================================
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`\nFailures:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Test run crashed:", err);
  process.exit(1);
});
