/**
 * test-intent-resolver.ts — INT24
 * ================================
 * Unit tests for the Canonical Intent Engine (PatternIntentResolver).
 * No database, no OpenAI API, no platform calls required.
 *
 * Coverage:
 *   §1  Broccoli → nutrition-knowledge explain (INT22 root-cause fix)
 *   §2  Sleep → nutrition-knowledge search (benefit→foods path)
 *   §3  All 11 capabilities routed by the resolver
 *   §4  Write intents: detectWriteIntent fires BEFORE resolver
 *   §5  Confidence ordering and cap at 4
 *   §6  Surface-based primary capability routing
 *   §7  Entity slug normalisation
 *
 * Run: npx tsx server/tests/test-intent-resolver.ts
 */

import { PatternIntentResolver } from "../intelligence/pattern-intent-resolver.js";
import { detectWriteIntent } from "../intelligence/conversation/conversation-gateway.js";
import type { IntentResolutionHints, ResolvedIntent } from "../intelligence/intent-resolver.js";

// ---------------------------------------------------------------------------
// Minimal test harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(condition: boolean, label: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.error(`  ✗ ${label}`);
  }
}

function section(name: string): void {
  console.log(`\n── ${name} ──────────────────────────────────────────`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const resolver = new PatternIntentResolver();

function hints(
  surface: IntentResolutionHints["surface"] = "floating",
  overrides: Partial<IntentResolutionHints> = {},
): IntentResolutionHints {
  return {
    surface,
    temporalAnchor: "2026-07-01",
    ...overrides,
  };
}

function hasCapability(results: ResolvedIntent[], cap: string): boolean {
  return results.some(r => r.capability === cap);
}

function firstWith(results: ResolvedIntent[], cap: string): ResolvedIntent | undefined {
  return results.find(r => r.capability === cap);
}

function topResult(results: ResolvedIntent[]): ResolvedIntent {
  return results[0];
}

async function resolve(
  utterance: string,
  surface: IntentResolutionHints["surface"] = "floating",
  overrides: Partial<IntentResolutionHints> = {},
): Promise<ResolvedIntent[]> {
  return resolver.resolve(utterance, hints(surface, overrides));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {

  // ── §1 — Broccoli → nutrition-knowledge explain (INT22 fix) ──────────────
  section("Broccoli: nutrition-knowledge explain (INT22 root-cause fix)");

  {
    const r = await resolve("What is broccoli good for?");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "broccoli: top capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "broccoli: verb is explain (not read)");
    assert(
      (top.parameters.foodSlug as string) === "broccoli",
      "broccoli: foodSlug is 'broccoli'",
    );
    assert(top.confidence >= 0.88,                  "broccoli: confidence >= 0.88");
  }

  {
    const r = await resolve("What are the benefits of broccoli?");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "benefits-of: capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "benefits-of: verb is explain");
    assert(
      (top.parameters.foodSlug as string) === "broccoli",
      "benefits-of: foodSlug is 'broccoli'",
    );
  }

  {
    const r = await resolve("Benefits of kale");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "benefits-of-kale: capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "benefits-of-kale: verb is explain");
    assert(
      (top.parameters.foodSlug as string) === "kale",
      "benefits-of-kale: foodSlug is 'kale'",
    );
  }

  {
    const r = await resolve("Is broccoli good for me?");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "is-good-for-me: capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "is-good-for-me: verb is explain");
    assert(
      (top.parameters.foodSlug as string) === "broccoli",
      "is-good-for-me: foodSlug is 'broccoli'",
    );
  }

  {
    const r = await resolve("Why is broccoli healthy?");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "why-healthy: capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "why-healthy: verb is explain");
  }

  {
    const r = await resolve("What does salmon do for your body?");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "what-does-do-for: capability is nutrition-knowledge");
    assert(top.verb === "explain",                   "what-does-do-for: verb is explain");
    assert(
      (top.parameters.foodSlug as string) === "salmon",
      "what-does-do-for: foodSlug is 'salmon'",
    );
  }

  // ── §2 — Sleep → nutrition-knowledge search (benefit→foods path) ──────────
  section("Sleep: nutrition-knowledge search (benefit→foods path)");

  {
    const r = await resolve("Tell me 5 foods that help with sleep");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "sleep5: capability is nutrition-knowledge");
    assert(top.verb === "search",                    "sleep5: verb is search");
    assert(
      (top.parameters.query as string) === "sleep",
      "sleep5: query is 'sleep'",
    );
    assert(top.termQuery === "sleep",                "sleep5: termQuery is 'sleep'");
    assert(top.confidence >= 0.80,                   "sleep5: confidence >= 0.80");
  }

  {
    const r = await resolve("Foods that help with sleep");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "foods-help-with-sleep: capability is nutrition-knowledge");
    assert(top.verb === "search",                    "foods-help-with-sleep: verb is search");
    assert(
      (top.parameters.query as string) === "sleep",
      "foods-help-with-sleep: query is 'sleep'",
    );
  }

  {
    const r = await resolve("What helps with sleep?");
    assert(hasCapability(r, "nutrition-knowledge"),  "what-helps-sleep: includes nutrition-knowledge");
    const n = firstWith(r, "nutrition-knowledge")!;
    assert(n.verb === "search",                      "what-helps-sleep: verb is search");
    assert(
      (n.parameters.query as string) === "sleep",
      "what-helps-sleep: query is 'sleep'",
    );
  }

  {
    const r = await resolve("10 foods that help with digestion");
    const top = topResult(r);
    assert(top.capability === "nutrition-knowledge", "numbered-foods: capability is nutrition-knowledge");
    assert(top.verb === "search",                    "numbered-foods: verb is search");
    assert(
      (top.parameters.query as string) === "digestion",
      "numbered-foods: query is 'digestion'",
    );
  }

  {
    const r = await resolve("Foods good for immunity");
    assert(hasCapability(r, "nutrition-knowledge"),  "foods-good-for: includes nutrition-knowledge");
    const n = firstWith(r, "nutrition-knowledge")!;
    assert(n.verb === "search",                      "foods-good-for: verb is search");
    assert(
      (n.parameters.query as string) === "immunity",
      "foods-good-for: query is 'immunity'",
    );
  }

  // ── §3 — All 11 capabilities routed ──────────────────────────────────────
  section("All 11 capabilities: routing coverage");

  // 1. planner
  {
    const r = await resolve("What meals do I have this week?", "planner");
    assert(hasCapability(r, "planner"),  "planner: query on planner surface routes to planner");
    const p = firstWith(r, "planner")!;
    assert(p.verb === "read",            "planner: verb is read");
  }

  {
    const r = await resolve("what meals do I have this week?", "floating");
    assert(hasCapability(r, "planner"),  "planner keyword: floating + 'meals this week' → planner");
  }

  // 2026-11-06 (owner) — day-of-week recognition: "can you increase the protein in
  // Saturday's meals" named a real, reported Companion bug (no matcher anywhere
  // recognised a day name, so every planner question — day-named or not — read the
  // WHOLE active week, never a single day).
  {
    const r = await resolve("can you incrase the protein in saturdays meals", "floating", { activePlannerWeekId: 42 });
    const p = firstWith(r, "planner")!;
    assert(p?.verb === "read" && (p.parameters as any)?.scope === "day" && (p.parameters as any)?.dayOfWeek === 6,
      "day-of-week: 'saturdays meals' (typo'd 'increase', no apostrophe) → scope:day, dayOfWeek:6");
  }

  {
    const r = await resolve("what's for dinner on saturday", "floating", { activePlannerWeekId: 42 });
    assert(topResult(r)?.capability === "planner" && (topResult(r).parameters as any)?.scope === "day",
      "day-of-week: 'what's for dinner on saturday' → day-scoped planner read wins the turn");
  }

  {
    const r = await resolve("is chicken planned for saturday", "floating", { activePlannerWeekId: 42 });
    const p = firstWith(r, "planner")!;
    assert((p.parameters as any)?.dayOfWeek === 6, "day-of-week: 'is chicken planned for saturday' also day-scopes the planner read");
    assert(hasCapability(r, "planner-discovery"), "…alongside the existing cross-week ingredient search");
  }

  {
    // No active week published (e.g. asked from a surface other than the Planner) —
    // the day name alone names no week; the matcher still fires (so the handler can
    // state the honest gap) but carries no weekId to guess one.
    const r = await resolve("what's for dinner on monday", "floating");
    const p = firstWith(r, "planner")!;
    assert((p.parameters as any)?.weekId === undefined && (p.parameters as any)?.dayOfWeek === 1,
      "day-of-week: with no active week, dayOfWeek is still resolved but weekId is honestly absent");
  }

  {
    // PL-030 regression guard: a day name attached to a RECOMMENDATION question
    // ("what would be a good quick dinner for Tuesday?") must still reach
    // meal-discovery, not get claimed by the new day-of-week planner-read matcher.
    const r = await resolve("What would be a good quick dinner for Tuesday?", "floating", { activePlannerWeekId: 42 });
    assert(topResult(r)?.capability === "meal-discovery",
      "day-of-week guard: a day name does not hijack a 'what would be a good X' recommendation question");
  }

  // 2. shopping
  {
    const r = await resolve("show me my shopping list", "shopping");
    assert(hasCapability(r, "shopping"), "shopping: query on shopping surface routes to shopping");
    const s = firstWith(r, "shopping")!;
    assert(s.verb === "read",            "shopping: verb is read");
  }

  {
    const r = await resolve("what's in my basket?", "floating");
    assert(hasCapability(r, "shopping"), "shopping keyword: 'basket' → shopping");
  }

  // 3. nutrition-knowledge
  {
    const r = await resolve("what vitamins are good for energy?", "floating");
    assert(hasCapability(r, "nutrition-knowledge"), "nutrition-knowledge keyword: 'vitamins' → nutrition-knowledge");
  }

  {
    const r = await resolve("tell me about nutrients in spinach", "floating");
    assert(hasCapability(r, "nutrition-knowledge"), "nutrition-knowledge keyword: 'nutrients' → nutrition-knowledge");
  }

  // 4. pantry
  // 2026-12-02 (production catch-up, step 3 — stale route, not a regression):
  // PANTRY_DISCOVERY_MATCHERS explicitly routes this exact browse phrasing to
  // pantry-discovery/search with an empty query (the discovery service treats an
  // empty query as "all items") — confirmed live, returning real pantry items.
  // `pantry`/read/scope:list was never this phrasing's real route.
  {
    const r = await resolve("what's in my pantry?", "floating");
    assert(hasCapability(r, "pantry-discovery"), "pantry: 'what's in my pantry' → pantry-discovery");
    const p = firstWith(r, "pantry-discovery")!;
    assert(p.verb === "search",          "pantry: verb is search");
    assert(p.parameters.query === "",    "pantry: query is empty (browse all)");
  }

  {
    const r = await resolve("what's in my fridge?", "floating");
    assert(hasCapability(r, "pantry"),  "pantry: 'fridge' → pantry");
  }

  // 5. diary
  {
    const r = await resolve("what did I eat today?", "diary");
    assert(hasCapability(r, "diary"),   "diary: query on diary surface routes to diary");
    const d = firstWith(r, "diary")!;
    assert(d.verb === "read",           "diary: verb is read");
  }

  {
    const r = await resolve("my food diary", "floating");
    assert(hasCapability(r, "diary"),   "diary: 'my food diary' → diary");
  }

  // 6. profile — always included
  {
    const r = await resolve("hi there", "floating");
    assert(hasCapability(r, "profile"), "profile: always included for neutral utterance");
    const p = firstWith(r, "profile")!;
    assert(p.verb === "read",           "profile: verb is read");
  }

  {
    const r = await resolve("what is broccoli good for?", "floating");
    assert(hasCapability(r, "profile"), "profile: included alongside nutrition-knowledge");
  }

  // 7. household
  {
    const r = await resolve("who's in my household?", "floating");
    assert(hasCapability(r, "household"), "household: 'who's in my household' → household");
    const h = firstWith(r, "household")!;
    assert(h.verb === "read",             "household: verb is read");
    assert(h.parameters.scope === "household", "household: scope is household");
  }

  // 8. partners
  {
    const r = await resolve("which supermarkets does THA support?", "floating");
    assert(hasCapability(r, "partners"), "partners: 'supermarkets' → partners");
    const p = firstWith(r, "partners")!;
    assert(p.verb === "read",            "partners: verb is read");
  }

  {
    const r = await resolve("what retailers can I export to?", "floating");
    assert(hasCapability(r, "partners"), "partners: 'retailers' → partners");
  }

  // 9. meal discovery
  // INT35 note: these recipe-discovery phrasings routed to "meals" when this file
  // was written (INT24/INT25B); INT26 moved them to the cross-source
  // "meal-discovery" capability. Expectations updated to the live routing.
  {
    const r = await resolve("find me a recipe for chicken curry", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery: 'find recipe' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search",                "meal-discovery: find-recipe verb is search");
    assert(
      (m.parameters.query as string) === "chicken curry",
      "meal-discovery: query is 'chicken curry'",
    );
  }

  // INT25B F1 — noun-last phrasing
  {
    const r = await resolve("Find me a chicken curry recipe", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery (INT25B): 'find me a X recipe' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search", "meal-discovery (INT25B): noun-last verb is search");
    assert(
      (m.parameters.query as string) === "chicken curry",
      "meal-discovery (INT25B): noun-last query is 'chicken curry'",
    );
  }

  {
    const r = await resolve("Show me a pasta recipe", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery (INT25B): 'show me a X recipe' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search", "meal-discovery (INT25B): show-me-recipe verb is search");
    assert(
      (m.parameters.query as string) === "pasta",
      "meal-discovery (INT25B): show-me-recipe query is 'pasta'",
    );
  }

  {
    const r = await resolve("I want a fish pie recipe", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery (INT25B): 'I want a X recipe' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search", "meal-discovery (INT25B): i-want-recipe verb is search");
    assert(
      (m.parameters.query as string) === "fish pie",
      "meal-discovery (INT25B): i-want-recipe query is 'fish pie'",
    );
  }

  {
    const r = await resolve("What can I cook with chickpeas?", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery (INT25B): 'cook with X' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search", "meal-discovery (INT25B): cook-with verb is search");
    assert(
      (m.parameters.query as string) === "chickpeas",
      "meal-discovery (INT25B): cook-with query is 'chickpeas'",
    );
  }

  {
    const r = await resolve("Give me something with salmon", "floating");
    assert(hasCapability(r, "meal-discovery"), "meal-discovery (INT25B): 'something with X' → meal-discovery");
    const m = firstWith(r, "meal-discovery")!;
    assert(m.verb === "search", "meal-discovery (INT25B): something-with verb is search");
    assert(
      (m.parameters.query as string) === "salmon",
      "meal-discovery (INT25B): something-with query is 'salmon'",
    );
  }

  {
    const r = await resolve("what meals do I have?", "meals");
    assert(hasCapability(r, "meals"),    "meals: meals surface routes to meals");
  }

  // 10. templates
  {
    const r = await resolve("do I have any plan templates?", "floating");
    assert(hasCapability(r, "templates"), "templates: 'template' keyword → templates");
    const t = firstWith(r, "templates")!;
    assert(t.verb === "read",             "templates: verb is read");
  }

  {
    const r = await resolve("show me my meal plan templates", "floating");
    assert(hasCapability(r, "templates"), "templates: 'meal plan templates' → templates");
  }

  // 11. analyser
  {
    const r = await resolve("what additives should I watch out for?", "floating");
    assert(hasCapability(r, "analyser"), "analyser: 'additives' → analyser");
    const a = firstWith(r, "analyser")!;
    assert(a.verb === "read",            "analyser: verb is read");
    assert(a.parameters.scope === "additives", "analyser: scope is additives");
  }

  {
    const r = await resolve("what UPF classification does it have?", "floating");
    assert(hasCapability(r, "analyser"), "analyser: 'UPF' → analyser");
  }

  {
    const r = await resolve("tell me about additives", "analyser");
    assert(hasCapability(r, "analyser"), "analyser: analyser surface always includes analyser");
    assert(hasCapability(r, "profile"),  "analyser surface: profile always present");
  }

  {
    const r = await resolve("show me my templates", "templates");
    assert(hasCapability(r, "templates"), "templates: templates surface always includes templates");
    assert(hasCapability(r, "profile"),   "templates surface: profile always present");
  }

  // ── §4 — Write intents: detectWriteIntent fires BEFORE resolver ───────────
  section("Write intents: guard fires before resolver (gateway boundary)");

  // These tests confirm detectWriteIntent intercepts before the resolver is called.
  // The resolver itself has no write-intent knowledge — the gateway guards it.
  {
    const writeUtterances = [
      "add salmon to my shopping list",
      "delete Monday's dinner",
      "move Tuesday dinner to Wednesday",
      "replace the chicken with tofu",
      "create a new meal plan for next week",
      "update my profile diet to vegan",
    ];
    for (const u of writeUtterances) {
      const detected = detectWriteIntent(u);
      assert(detected !== null, `write guard: '${u.slice(0, 40)}' → detected as write`);
    }
  }

  {
    const readUtterances = [
      "what is broccoli good for?",
      "tell me 5 foods that help with sleep",
      "what meals do I have this week?",
      "show me my shopping list",
      "what's in my pantry?",
      "what did I eat today?",
    ];
    for (const u of readUtterances) {
      const detected = detectWriteIntent(u);
      assert(detected === null, `write guard passes read: '${u.slice(0, 40)}'`);
    }
  }

  // ── §5 — Confidence ordering and cap at 4 ────────────────────────────────
  section("Confidence ordering and cap at 4");

  {
    const r = await resolve("What is broccoli good for?", "floating");
    assert(r.length <= 4, "cap: result never exceeds 4 intents");
    for (let i = 0; i < r.length - 1; i++) {
      assert(
        r[i].confidence >= r[i + 1].confidence,
        `ordering: result[${i}].confidence >= result[${i+1}].confidence`,
      );
    }
  }

  {
    const r = await resolve("what meals and shopping and pantry and diary do I have?", "floating");
    assert(r.length <= 4, "cap: many keywords still capped at 4");
  }

  {
    const r = await resolve("hi there", "floating");
    assert(r.length >= 1, "cap: always at least 1 result (profile)");
    assert(r.length <= 4, "cap: neutral utterance capped at 4");
  }

  // ── §6 — Surface-based primary capability ────────────────────────────────
  section("Surface-based primary routing");

  {
    const r = await resolve("hi", "planner");
    assert(hasCapability(r, "planner"), "planner surface: planner included even for neutral utterance");
    assert(hasCapability(r, "profile"), "planner surface: profile always present");
  }

  {
    const r = await resolve("hi", "shopping");
    assert(hasCapability(r, "shopping"), "shopping surface: shopping included for neutral utterance");
  }

  {
    const r = await resolve("hi", "nutrition");
    assert(hasCapability(r, "nutrition-knowledge"), "nutrition surface: nutrition-knowledge included");
  }

  {
    const r = await resolve("hi", "pantry");
    assert(hasCapability(r, "pantry"), "pantry surface: pantry included");
  }

  {
    const r = await resolve("hi", "diary");
    assert(hasCapability(r, "diary"), "diary surface: diary included");
  }

  {
    const r = await resolve("hi", "household");
    assert(hasCapability(r, "household"), "household surface: household included");
  }

  {
    const r = await resolve("hi", "meals");
    assert(hasCapability(r, "meals"), "meals surface: meals included");
  }

  {
    const r = await resolve("hi", "templates");
    assert(hasCapability(r, "templates"), "templates surface: templates included");
  }

  {
    const r = await resolve("hi", "analyser");
    assert(hasCapability(r, "analyser"), "analyser surface: analyser included");
  }

  {
    const r = await resolve("hi", "partners");
    assert(hasCapability(r, "partners"), "partners surface: partners included");
  }

  // ── §7 — Entity slug normalisation ───────────────────────────────────────
  section("Entity slug normalisation");

  {
    const r = await resolve("What is sweet potato good for?");
    const top = topResult(r);
    assert(top.verb === "explain", "slug: sweet potato → explain");
    assert(
      (top.parameters.foodSlug as string) === "sweet-potato",
      "slug: 'sweet potato' → 'sweet-potato'",
    );
  }

  {
    const r = await resolve("What is oily fish good for?");
    const top = topResult(r);
    assert(top.verb === "explain", "slug: oily fish → explain");
    assert(
      (top.parameters.foodSlug as string) === "oily-fish",
      "slug: 'oily fish' → 'oily-fish'",
    );
  }

  {
    const r = await resolve("Foods that help with gut health");
    const n = firstWith(r, "nutrition-knowledge")!;
    assert(n.verb === "search", "termQuery: gut health → search");
    assert(
      (n.parameters.query as string) === "gut health",
      "termQuery: query is 'gut health'",
    );
    assert(n.termQuery === "gut health", "termQuery field is set");
  }

  // ── PHASE5E — the opportunity-explain short-circuit ───────────────────────
  //
  // The riskiest change in PHASE5E, so it is tested from every side. It must fire
  // when — and ONLY when — a household presses a specific card's "Why this?" button,
  // and when it fires it must be the WHOLE resolution (INT42's "double delivery path").
  section("PHASE5E — opportunity-delivery:explain (hint-gated short-circuit)");
  {
    const OPP = "food-intelligence:planner-empty-day:42";

    // 1. It fires, and it is the ONLY intent.
    const why = await resolve("Why are you suggesting this?", "planner", {
      selectedOpportunityId: OPP,
      activePlannerWeekId: 5,
    });
    assert(why.length === 1, "explain SHORT-CIRCUITS: exactly one intent, never a pool");
    assert(why[0].capability === "opportunity-delivery", "…and it is opportunity-delivery");
    assert(why[0].verb === "explain", "…with the explain verb (a READ — ConfirmationTier none)");
    assert(
      (why[0].parameters.opportunityId as string) === OPP,
      "…carrying the card's own id, so no prose is ever parsed to find the subject",
    );
    // The INT42 constraint, asserted structurally rather than hoped for.
    assert(
      !hasCapability(why, "planner") && !hasCapability(why, "food-intelligence") && !hasCapability(why, "profile"),
      "no other capability co-fires — the card asked about is the card answered about, and no " +
        "second delivery path can exist (INT42 §2, the FOOD_INTELLIGENCE matchers' own warning)",
    );

    // 2. It cannot fire without the pointer. A household asking "why" with no card
    //    selected gets the ordinary resolution — never an explanation of a card they
    //    never questioned.
    const whyNoPointer = await resolve("Why are you suggesting this?", "planner", { activePlannerWeekId: 5 });
    assert(
      !hasCapability(whyNoPointer, "opportunity-delivery"),
      "no pointer → no explain. THA never guesses which suggestion someone meant",
    );
    assert(hasCapability(whyNoPointer, "planner"), "…and the turn resolves normally instead");

    // 3. It cannot fire on a non-why utterance, even with a card pointer present.
    const unrelated = await resolve("What meals do I have this week?", "planner", {
      selectedOpportunityId: OPP,
      activePlannerWeekId: 5,
    });
    assert(
      !hasCapability(unrelated, "opportunity-delivery"),
      "a pointer alone never routes to explain — the household must actually be ASKING why",
    );
    assert(
      firstWith(unrelated, "planner")?.parameters.weekId === 5,
      "…and the ordinary planner resolution is completely unaffected (PHASE5D's fix still holds)",
    );

    // 4. The other why-shapes a household would actually use.
    for (const utterance of ["Why this?", "Why?", "How do you know?", "Explain this"]) {
      const r = await resolve(utterance, "shopping", { selectedOpportunityId: OPP });
      assert(
        r.length === 1 && r[0].verb === "explain",
        `"${utterance}" with a card pointer → explain`,
      );
    }
  }

  section("Weekly ingredient quantity routing");
  const chicken = await resolve("how much chicken is needed this week", "planner", { activePlannerWeekId: 13 });
  const chickenRead = firstWith(chicken, "planner");
  assert(chickenRead?.verb === "read", "weekly chicken quantity routes to planner read");
  assert(chickenRead?.parameters.ingredientQuery === "chicken", "weekly chicken quantity carries the ingredient query");
  assert(chickenRead?.parameters.weekId === 13, "weekly quantity uses the active planner week");
  assert(!hasCapability(chicken, "planner-discovery"), "weekly quantity is not sent to meal-name discovery");
  const eggs = await resolve("how many eggs are needed this week", "planner", { activePlannerWeekId: 13 });
  assert(firstWith(eggs, "planner")?.parameters.ingredientQuery === "eggs", "weekly eggs quantity carries its ingredient query");

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log("\n══════════════════════════════════════════════════════");
  console.log("INT24 — Canonical Intent Resolver (PatternIntentResolver) tests");
  console.log(`Passed: ${passed}  Failed: ${failed}`);
  if (failures.length > 0) {
    console.error("\nFailed assertions:");
    failures.forEach(f => console.error(`  ✗ ${f}`));
    process.exit(1);
  } else {
    console.log("All tests passed ✓");
  }
}

main().catch(err => {
  console.error("[test-intent-resolver] Unexpected error:", err);
  process.exit(1);
});
