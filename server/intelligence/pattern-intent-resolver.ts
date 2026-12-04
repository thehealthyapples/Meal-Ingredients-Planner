/**
 * PatternIntentResolver — regex/heuristic strategy (INT24)
 * =========================================================
 * First concrete implementation of IIntentResolver. Uses compiled regular
 * expressions to map user utterances to typed intents.
 *
 * Properties: zero external dependencies, zero latency, fully deterministic,
 * fully unit-testable. Coverage is intentionally specific to known patterns;
 * low-recall cases fall through to keyword fallbacks at lower confidence.
 *
 * Resolution pipeline per call (INT23 §10 routing table / INT33 / COMP2 update):
 *   0. Compound matchers    — cross-domain questions, 2–3 intents, confidence 0.80–0.88
 *   1. Specific pattern rules  — entity extraction, confidence 0.80–0.92
 *   3. Keyword fallbacks       — vocabulary scan, confidence 0.55–0.65
 *   2. Surface-primary rule    — surface → primary capability, confidence 0.65
 *   4. Profile always-on       — confidence 0.50 (personalisation context; baseline)
 *   5. Deduplicate by capability (keep highest confidence per capability)
 *   6. Sort descending, cap at MAX_INTENTS = 4
 *
 * INT35: when NO utterance-derived signal fires (steps 0, 1 and 3 all empty),
 * the always-on profile intent carries gap { kind: "unknown" } so the gateway
 * can answer "I did not understand" (with rephrase suggestions) instead of a
 * generic non-answer. Surface-primary (step 2) is context, not understanding.
 *
 * COMP2: households state situations as often as they ask questions. Conversational
 * statements — an ingredient on hand, a dislike, a budget, time pressure — are
 * matched by the same two mechanisms (steps 0 and 1) onto the same registered
 * (verb × capability) pairs. Where such a statement is recognised but names no
 * entity any capability could be searched for, the profile baseline carries
 * gap { kind: "needs-clarification" } and the gateway asks one specific question
 * instead of guessing. Step 2 is evaluated after step 3 so that decision can see
 * whether anything utterance-derived routed; collection order is irrelevant
 * downstream because step 5 keeps the highest confidence per capability.
 *
 * HARD BOUNDARIES (inherited from IIntentResolver):
 *  • No storage reads, no platform calls, no business logic.
 *  • No nutrition facts, no planner data, no food knowledge of its own.
 *  • Entity terms are extracted and normalised to slug candidates; the handler
 *    validates whether they exist and returns an honest gap when they do not.
 */

import type {
  IIntentResolver,
  IntentResolutionHints,
  IntentResolutionWithProvenance,
  ResolvedIntent,
} from "./intent-resolver.js";
import type { ConversationSurface } from "./conversation/conversation-store.js";
import { DAY_NAMES } from "@shared/time/household-time";
import { correctUtteranceForIntentMatching } from "./intent-spellcheck.js";
import { DIET_PATTERNS } from "@shared/dietRules.js";

// Maximum intents returned per turn (INT18 per-turn latency budget).
const MAX_INTENTS = 4;

// ---------------------------------------------------------------------------
// Entity normalisation
// ---------------------------------------------------------------------------

/**
 * PHASE5D — a demonstrative is not an entity name.
 *
 * The matchers extract an entity term out of free text and slugify it. Given
 * "what are the benefits of THIS FOOD?" — the nutrition persona's own shipped
 * quick action — that produced the slug `this-food`, and the platform went looking
 * for a food called "this food". There is none, so the household got an honest gap
 * about a food that does not exist, while the food they were actually reading sat
 * in `hints.currentFoodSlug`, untouched.
 *
 * That is a deixis failure, not a knowledge failure (TIP3 §5.3: "it" / "this"
 * resolve from the surface, never from the words). So a term that is ONLY a
 * demonstrative — with no entity inside it — is not slugified here. Every caller
 * already guards `if (!slug) return null`, so the matcher declines and the utterance
 * falls through to `buildSurfacePrimary`, which resolves the pointer the household's
 * surface actually published. Off such a surface there is no pointer, and an honest
 * gap is the correct answer — but it is now a gap about nothing, rather than a
 * confident answer about a fabricated food.
 */
const DEICTIC_DETERMINER = /^(?:this|that|these|those|it|its|the|a|an|my|our|your)$/;
const DEICTIC_NOUN =
  /^(?:food|foods|meal|meals|dish|dishes|item|items|product|products|recipe|recipes|ingredient|ingredients|one|ones|thing|things)$/;

function isDeicticTerm(raw: string): boolean {
  const words = raw.trim().toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (words.length === 0) return true;
  // Three or more words always carry something concrete ("this week's chicken").
  if (words.length > 2) return false;
  if (words.length === 1) return DEICTIC_DETERMINER.test(words[0]) || DEICTIC_NOUN.test(words[0]);
  return DEICTIC_DETERMINER.test(words[0]) && DEICTIC_NOUN.test(words[1]);
}

/**
 * Normalise a free-text entity term to a slug candidate.
 * Lowercase, hyphenate spaces, strip non-alphanumeric. Best-effort — the
 * handler returns an honest gap when the resulting slug has no registry entry.
 *
 * Returns "" when the term names no entity at all (a bare demonstrative — see
 * `isDeicticTerm`), so a pronoun can never become a food.
 */
function toSlug(raw: string): string {
  if (isDeicticTerm(raw)) return "";
  return raw.trim().toLowerCase()
    // 2026-11-30 (live-caught) — "what nutrients does A PEACH have?" slugified
    // to "a-peach", which getFoodBySlug (an exact-match lookup, no fuzzy/alias
    // fallback) never resolves — a leading article silently broke ANY food
    // question phrased this very ordinary way. cleanComparisonItem() already
    // stripped the same articles for COMP1's comparison items; this just
    // applies the same stripping to the slug path everything else goes through.
    .replace(/^(?:a|an|the)\s+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

// ---------------------------------------------------------------------------
// "Can I eat X [on my diet]?" — ONE extraction rule, not per-caller duplicates
// ---------------------------------------------------------------------------
//
// 2026-11-22 (live-caught) — "can I eat chicken ON MY DIET?" / "... on keto?":
// the food capture is naturally greedy (no "?"/"." to anchor on, so it runs to
// the end of the string), and swallows the trailing clause that names WHOSE
// diet to check against into the "food name" itself ("chicken on my diet" —
// no such food, honest gap on a food THA knows perfectly well). That trailing
// clause is never a second food; the diet itself is already resolved from the
// household by `checkFoodCompatibility`, so it is dropped here.
//
// This used to be fixed in TWO separate places with two different regexes —
// a "specific pattern" matcher (which can never win: compound matchers run
// first in the resolution pipeline, so a specific matcher for the same frame
// is unreachable dead code) and `DIET_COMPATIBILITY_COMPOUND` (the one that
// actually resolves the intent). Only the dead one was fixed, so the bug
// shipped unchanged. There is now exactly one extraction rule, and the
// diet-pattern vocabulary it strips is `dietRules.ts`'s own canonical, closed
// `DIET_PATTERNS` list — not a second hand-written copy that could drift from
// it — so a diet pattern added there is stripped here automatically.
const CAN_EAT_PATTERN = /\b(?:can|could|may)\s+(?:i|we|my\s+family|my\s+kids?|my\s+household)?\s*eat\s+(.+?)[\?.]?\s*$/i;

const TRAILING_DIET_CLAUSE = new RegExp(
  `\\s+(?:on|for|with|given|under)\\s+(?:a\\s+|the\\s+|my\\s+|our\\s+|his\\s+|her\\s+|their\\s+)?` +
    `(?:${DIET_PATTERNS.map((p) => p.toLowerCase().replace(/-/g, "[\\s-]")).join("|")}` +
    `|diet|household|family|restrictions?|allerg(?:y|ies))\\b.*$`,
  "i",
);

/**
 * Extract the food term from a "can I eat X?" utterance, stripping a trailing
 * clause that names whose diet/restrictions to check against rather than a
 * second food. Returns null when the utterance does not match the frame at
 * all, or captures nothing concrete.
 */
function extractCanEatFood(utterance: string): string | null {
  const m = utterance.match(CAN_EAT_PATTERN);
  const raw = m?.[1]?.trim().replace(/[\?\#\s\n]+$/, "").trim();
  if (!raw) return null;
  const stripped = raw.replace(TRAILING_DIET_CLAUSE, "").trim();
  return stripped || raw;
}

// ---------------------------------------------------------------------------
// Surface → primary capability map  (mirrors INT18 SURFACE_CAP)
// ---------------------------------------------------------------------------

const SURFACE_CAP: Partial<Record<ConversationSurface, string>> = {
  planner:   "planner",
  shopping:  "shopping",
  nutrition: "nutrition-knowledge",
  pantry:    "pantry",
  diary:     "diary",
  household: "household",
  meals:     "meals",
  templates: "templates",
  partners:  "partners",
  analyser:  "analyser",
};

// ---------------------------------------------------------------------------
// Matcher type
// ---------------------------------------------------------------------------

type Matcher = (
  utterance: string,
  lower: string,
  hints: IntentResolutionHints,
) => ResolvedIntent | null;

// ---------------------------------------------------------------------------
// CompoundMatcher type (INT33)
// ---------------------------------------------------------------------------

/**
 * A compound matcher returns 2–3 ResolvedIntents when the utterance spans
 * two or more capability domains, or null when it does not.
 * Every intent in the returned array targets a DISTINCT capability.
 *
 * The gateway already executes all resolved intents via Promise.all in
 * buildGroundedResponse() (conversation-gateway.ts). Compound matchers
 * pre-populate the intent pool with the correct multi-capability list before
 * deduplication runs. No changes to the gateway, platform, engine, registry,
 * handlers, or types are required — the execution machinery is already in place.
 *
 * HARD BOUNDARIES (same as Matcher):
 *  • No storage reads, no platform calls, no business logic.
 *  • Pattern-matching on the utterance string only.
 *  • Each array member must target a distinct capability (enforced by tests).
 */
type CompoundMatcher = (
  utterance: string,
  lower: string,
  hints: IntentResolutionHints,
) => ResolvedIntent[] | null;

// ---------------------------------------------------------------------------
// Nutrient / benefit term guards (INT26)
//
// These two regexes distinguish nutrient names ("vitamin C", "iron", "omega-3")
// and health-benefit concepts ("immunity", "bone health") from generic food terms
// ("broccoli", "salmon").  They are used as guards in multiple matcher arrays
// so that "tell me about vitamin C" routes to nutrientRead rather than foodExplain,
// and "tell me about bone health" routes to benefitExplain rather than foodExplain.
// ---------------------------------------------------------------------------

// BENCH3: `fat` → `fats?`. "What are healthy fats?" (FK-079) carried a nutrient term the
// guard could not see, so every nutrient matcher declined it and the utterance no-routed.
// 2026-11-30 (live-caught) — "how many calories does a peach have?" named a
// nutrient this guard could not see either, same bug class as BENCH3's `fat`
// fix above: `calories`/`kcal` and `sugar` were both missing even though a
// line further down this file already special-cased them individually
// (`!KNOWN_NUTRIENT_TERMS.test(u) && !/\b(?:calories?|sugar)\b/i.test(u)`) —
// the honest fix is adding them here, not another one-off workaround.
// Deliberately NOT adding "energy": it is already a KNOWN_BENEFIT_TERMS entry
// ("how do I get more energy?" is a benefit question), and the one place that
// needs "energy" to mean calories (HIGHLIGHT_NUTRIENT_ALIASES, below) only
// fires inside its own narrow question frame, so it stays local there instead
// of creating a nutrient/benefit ambiguity here.
const KNOWN_NUTRIENT_TERMS = /\b(?:vitamin\s+[a-z][0-9]*|vitamins?|minerals?|iron|zinc|calcium|magnesium|potassium|phosphorus|sodium|selenium|iodine|copper|manganese|chromium|molybdenum|omega[-\s]?[369]+|protein|fibre|fiber|carbohydrates?|carbs?|fats?|calories?|kcal|sugars?|glucose|fructose|sucrose|folate|folic\s+acid|biotin|riboflavin|niacin|thiamine?|choline|pantothenic\s+acid|cobalamin|retinol|tocopherol|antioxidants?|flavonoids?|polyphenols?|carotenoids?|lycopene|beta[\s-]?carotene|lutein|quercetin|resveratrol|curcumin|amino\s+acids?|tryptophan|leucine|isoleucine|valine|lysine|methionine|phenylalanine|threonine|histidine|electrolytes?|probiotics?|prebiotics?|enzymes?|chlorophyll|sulforaphane)\b/i;

const KNOWN_BENEFIT_TERMS = /\b(?:immunity|immune\s+system|bone\s+health|heart\s+health|brain\s+health|eye\s+health|skin\s+health|gut\s+health|digestive\s+health|digestion|sleep|energy|mood|focus|concentration|inflammation|anti[\s-]?inflammatory|weight\s+(?:management|loss)|metabolism|muscle\s+(?:health|recovery|growth)|joint\s+health|liver\s+health|kidney\s+health|blood\s+(?:pressure|sugar)|cholesterol|mental\s+health|stress|anxiety|hormonal\s+balance|fertility|pregnancy|cardiovascular|cognitive|athletic\s+performance|endurance|hydration|circulation|longevity)\b/i;

// ---------------------------------------------------------------------------
// Nutrition: food-benefit explanation (verb: explain)
// ---------------------------------------------------------------------------

function foodExplain(entity: string, confidence = 0.90): ResolvedIntent | null {
  const slug = toSlug(entity);
  if (!slug) return null;
  // Nutrient-named entities (e.g. "vitamin C") fall through to NUTRITION_NUTRIENT_MATCHERS
  // to avoid routing them to explain { foodSlug } (INT26 misfire fix).
  if (KNOWN_NUTRIENT_TERMS.test(entity)) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "explain",
    parameters: { foodSlug: slug },
    confidence,
  };
}

const NUTRITION_EXPLAIN_MATCHERS: Matcher[] = [
  // "what is broccoli good for?" / "what are almonds good for?"
  (u) => {
    const m = u.match(/\bwhat\s+(?:is|are)\s+(.+?)\s+(?:good|great|useful|helpful|beneficial)\s+for\b/i);
    return m?.[1] ? foodExplain(m[1]) : null;
  },

  // "what are the benefits of broccoli?" / "what are broccoli's benefits?"
  (u) => {
    const m = u.match(/\bwhat\s+(?:are\s+)?(?:the\s+)?benefits?\s+of\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? foodExplain(m[1]) : null;
  },

  // "benefits of kale" / "health benefits of spinach"
  (u) => {
    const m = u.match(/\b(?:health\s+)?benefits?\s+of\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? foodExplain(m[1], 0.88) : null;
  },

  // "is broccoli good for me?" / "is salmon good for you?"
  (u) => {
    const m = u.match(/\bis\s+(.+?)\s+(?:good|healthy|beneficial)\s+for\b/i);
    if (!m?.[1]) return null;
    const entity = m[1].trim();
    if (/^(?:it|that|this|which|the)$/i.test(entity)) return null;
    return foodExplain(entity, 0.86);
  },

  // "why is broccoli healthy?" / "why are oats nutritious?"
  (u) => {
    const m = u.match(/\bwhy\s+(?:is|are)\s+(.+?)\s+(?:healthy|good|beneficial|nutritious)\b/i);
    return m?.[1] ? foodExplain(m[1], 0.85) : null;
  },

  // "what does broccoli do for your body?" / "what does kale do for you?"
  (u) => {
    const m = u.match(/\bwhat\s+does\s+(.+?)\s+do\s+for\b/i);
    return m?.[1] ? foodExplain(m[1], 0.84) : null;
  },

  // BENCH3 (FK-080): "is white bread always bad?" — the nuanced-food-guidance form.
  // Adverb-gated ("always"/"really"/…) on purpose: without it, the lazy capture would
  // swallow "is this cereal a good choice…" (PR-065–071's product questions, owned by
  // the analyser) and route a product utterance to food knowledge.
  (u) => {
    const m = u.match(/\bis\s+(.+?)\s+(?:always|really|actually|inherently|automatically)\s+(?:bad|unhealthy|good|healthy|fine|ok(?:ay)?)\b/i);
    if (!m?.[1]) return null;
    const entity = m[1].trim();
    if (/^(?:it|that|this|which|the|there)$/i.test(entity)) return null;
    return foodExplain(entity, 0.84);
  },
];

// ---------------------------------------------------------------------------
// Nutrition: benefit → foods (verb: search with termQuery)
// ---------------------------------------------------------------------------

function benefitSearch(entity: string, confidence = 0.86): ResolvedIntent | null {
  const q = entity.trim().toLowerCase();
  if (!q) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "search",
    parameters: { query: q },
    confidence,
    termQuery: q,
  };
}

// Guard: reject terms that are clearly not health benefit concepts.
const NOT_A_BENEFIT = /^(?:dinner|lunch|breakfast|tea|supper|snack|tonight|today|tomorrow|me|you|myself|us|them)$/i;

// ---------------------------------------------------------------------------
// Nutrition: dietary attributes (vegan, gluten-free, keto, dairy-free, etc.)
// ---------------------------------------------------------------------------

// 2026-11-21 (stress-test): "what's gluten-free?" / "what foods are dairy-free?"
// A dietary attribute query — asking for foods that possess a particular property
// rather than a nutritional benefit. Routes to nutrition-knowledge/search to find
// foods tagged with that attribute.
const NUTRITION_DIETARY_ATTRIBUTE_MATCHERS: Matcher[] = [
  (u) => {
    const m = u.match(/\b(?:what(?:'s|\s+(?:foods?\s+)?are)|which\s+foods?)\s+(?:are\s+)?(.+?)(?:-free|compliant|suitable)\b/i);
    if (!m?.[1]) return null;
    const attr = m[1].trim().toLowerCase();
    if (!attr || attr.length < 2) return null;
    return {
      capability: "nutrition-knowledge",
      verb: "search",
      parameters: { query: attr },
      confidence: 0.84,
      termQuery: attr,
    };
  },
  // "is X vegan?" / "is X gluten-free?" (bare attribute without "-free" suffix)
  (u) => {
    const m = u.match(/\b(?:is|are)\s+.+?\s+(?:vegan|vegetarian|dairy-free|gluten-free|keto|paleo|organic)\b/i);
    if (!m) return null;
    const attr = u.match(/(?:vegan|vegetarian|dairy-free|gluten-free|keto|paleo|organic)/i)?.[0]?.toLowerCase();
    if (!attr) return null;
    return {
      capability: "nutrition-knowledge",
      verb: "search",
      parameters: { query: attr },
      confidence: 0.82,
      termQuery: attr,
    };
  },
];

const NUTRITION_BENEFIT_FOODS_MATCHERS: Matcher[] = [
  // "foods that help with sleep" / "foods that help with immunity" / "what foods ARE
  // good for my immune system?" — 2026-11-21 (owner-reported): the plain statement form
  // ("foods that help...") worked, but the extremely common "foods ARE good/great for X"
  // shape did not — neither this matcher nor the "foods good for X" one below accounted
  // for "are"/"is" sitting between "foods" and "good"/"great"/"help", so it fell through
  // to the LLM fallback, which guessed an under-specified food-intelligence/recommend
  // intent with no slug it could ever supply — a guaranteed gap every time.
  (u) => {
    const m = u.match(/\bfoods?\s+(?:are|is)?\s*(?:that\s+)?(?:help|good|great)\s+(?:with|for)\s+(?:my\s+|our\s+|your\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1] || NOT_A_BENEFIT.test(m[1].trim())) return null;
    return benefitSearch(m[1], 0.88);
  },

  // "5 foods that help with sleep" / "top 10 foods that help with digestion"
  (u) => {
    const m = u.match(/\b(?:\d+|five|ten|top)\s+foods?\s+(?:that\s+)?(?:help|support|aid|boost)\s+(?:with\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1] || NOT_A_BENEFIT.test(m[1].trim())) return null;
    return benefitSearch(m[1], 0.88);
  },

  // "tell me 5 foods that help with sleep"
  (u) => {
    const m = u.match(/\btell\s+me\s+(?:\d+|five|ten|some)\s+foods?\s+(?:that\s+)?(?:help|support|aid)\s+(?:with\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1] || NOT_A_BENEFIT.test(m[1].trim())) return null;
    return benefitSearch(m[1], 0.88);
  },

  // "foods good for sleep" / "foods for better immunity" / "foods are good for my sleep"
  (u) => {
    const m = u.match(/\bfoods?\s+(?:are|is)?\s*(?:good\s+)?for\s+(?:better\s+)?(?:my\s+|our\s+|your\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1] || NOT_A_BENEFIT.test(m[1].trim())) return null;
    return benefitSearch(m[1], 0.82);
  },

  // "what helps with sleep?" / "what aids digestion?"
  (u) => {
    const m = u.match(/\bwhat\s+(?:foods?\s+)?(?:helps?|aids?|supports?)\s+(?:with\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1]) return null;
    const term = m[1].trim();
    if (/^(?:me|you|this|that|it|my)$/.test(term)) return null;
    if (NOT_A_BENEFIT.test(term)) return null;
    return benefitSearch(term, 0.80);
  },

  // "what's good for my bones?" / "what is good for digestion?" / "what are the
  // best foods for sleep?" — 2026-11-21 (stress-test): the "is/are" verb form of
  // "what X is/are good for Y". This was entirely missed because "what's" is a
  // contraction where the apostrophe is attached, not space-separated.
  (u) => {
    const m = u.match(/\bwhat(?:'s|\s+(?:is|are))\s+(?:(?:the\s+)?(?:best|good|great)\s+)?(?:foods?\s+)?(?:for|good|great)\s+(?:my\s+|our\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1]) return null;
    const term = m[1].trim();
    if (!term || NOT_A_BENEFIT.test(term)) return null;
    return benefitSearch(term, 0.78);
  },

  // COMP_NK1 — "can you advise on a meal to have for breakfast that will boost
  // my immune system" / "a lunch to help with digestion" / "a dinner that
  // supports my sleep". The household asked for a MEAL, but named no specific
  // food or saved recipe (meal-discovery's `search` needs a non-empty query it
  // cannot honestly invent here), so the grounded answer this turn can give is
  // the same one "foods that help with X" already gives: the real foods the
  // knowledge base links to that benefit — not a fabricated single "recommended
  // meal". Anchored on a meal-slot word so it doesn't fire on an unrelated
  // "that will help/boost ..." sentence with no meal framing at all.
  //
  // COMP_NK1 follow-up — the owner's own literal wording was "boot my immune
  // system" (a typo for "boost"), which a strict word list silently dropped
  // the whole match for, falling through to the generic no-knowledge fallback.
  // "boot" is accepted alongside "boost" here for exactly that reason; the
  // meal-slot anchor plus the NOT_A_BENEFIT guard below keep this from ever
  // firing on an unrelated sentence that happens to contain the word "boot".
  (u) => {
    const m = u.match(/\b(?:meal|breakfast|lunch|dinner|snack)\b[\s\S]*?\b(?:that\s+(?:will\s+|can\s+|could\s+)?|to\s+)?(?:boost|boot|help|support|strengthen|improve)s?\s+(?:with\s+)?(?:my\s+|our\s+|your\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1]) return null;
    const term = m[1].trim();
    if (!term || NOT_A_BENEFIT.test(term)) return null;
    return benefitSearch(term, 0.83);
  },
];

// ---------------------------------------------------------------------------
// Nutrition: food detail read (verb: read, scope: food)
// ---------------------------------------------------------------------------

function foodRead(entity: string, confidence = 0.80): ResolvedIntent | null {
  const slug = toSlug(entity);
  if (!slug) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "read",
    parameters: { scope: "food", slug },
    confidence,
  };
}

const NUTRITION_FOOD_DETAIL_MATCHERS: Matcher[] = [
  // "what nutrients does broccoli have?" / "what nutrients are in salmon?"
  (u) => {
    const m = u.match(/\bwhat\s+nutrients?\s+(?:does\s+(.+?)\s+have|(?:are|is)\s+(?:there\s+)?in\s+(.+?))[\?.]?\s*$/i);
    const entity = m?.[1] ?? m?.[2];
    return entity ? foodRead(entity, 0.84) : null;
  },

  // "nutrients in spinach" / "tell me about the nutrients in kale"
  (u) => {
    const m = u.match(/\bnutrients?\s+in\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? foodRead(m[1], 0.82) : null;
  },

  // "nutritional value of broccoli" / "nutrition content of oats"
  (u) => {
    const m = u.match(/\bnutritional?\s+(?:value|content|profile|breakdown)?\s*(?:of|in)\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? foodRead(m[1], 0.82) : null;
  },

  // "what's in broccoli nutritionally?"
  (u) => {
    const m = u.match(/\bwhat'?s?\s+in\s+(.+?)\s+nutritionally\b/i);
    return m?.[1] ? foodRead(m[1], 0.82) : null;
  },

  // NOTE: "can I eat X?" is NOT handled here. A compound matcher
  // (DIET_COMPATIBILITY_COMPOUND, below in this file) matches the identical
  // frame and compound matchers run FIRST in the resolution pipeline (see this
  // file's header) — a specific matcher for the same frame is unreachable dead
  // code. `extractCanEatFood()` is the one place that extraction rule lives.
];

// ---------------------------------------------------------------------------
// Nutrition: nutrient-named queries (INT26) — verb: read { scope:"nutrient" } / search
//
// Routes queries whose entity is a KNOWN_NUTRIENT_TERMS match to the
// nutrition-knowledge handler with the correct verb+scope, fixing the INT26
// misfire where "vitamin C" was incorrectly mapped to explain { foodSlug }.
// ---------------------------------------------------------------------------

function nutrientRead(entity: string, confidence = 0.84): ResolvedIntent | null {
  const slug = toSlug(entity);
  if (!slug || !KNOWN_NUTRIENT_TERMS.test(entity)) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "read",
    parameters: { scope: "nutrient", slug },
    confidence,
  };
}

function nutrientOrBenefitSearch(entity: string, confidence = 0.80): ResolvedIntent | null {
  const q = entity.trim().toLowerCase();
  if (!q) return null;
  if (!KNOWN_NUTRIENT_TERMS.test(entity) && !KNOWN_BENEFIT_TERMS.test(entity)) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "search",
    parameters: { query: q },
    confidence,
  };
}

const NUTRITION_NUTRIENT_MATCHERS: Matcher[] = [
  // "tell me about vitamin C / iron / omega-3"
  (u) => {
    const m = u.match(/\btell\s+me\s+about\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? nutrientRead(m[1]) : null;
  },

  // "what is vitamin C?" / "what are omega-3 fatty acids?" (nutrient guard)
  //
  // 2026-11-29 (live-caught) — "what are the 5 highest proteins I can eat" captured
  // the ENTIRE remainder "the 5 highest proteins I can eat" as the candidate entity.
  // KNOWN_NUTRIENT_TERMS.test() is an unanchored substring check, so it passed (the
  // word "protein" occurs somewhere in there), and nutrientRead() slugified the WHOLE
  // sentence into garbage ("the-5-highest-protein-i-can-eat") instead of recognising
  // "protein" as the nutrient. This is a genuinely different question — "rank foods by
  // this nutrient", not "what is this nutrient" — and the dedicated matcher immediately
  // below exists for exactly that shape. Bailing out here when ranking/quantity language
  // is present lets that matcher's higher confidence (or, with this guard, its being the
  // only one that fires at all) win instead of a mangled slug.
  (u) => {
    const m = u.match(/\bwhat\s+(?:is|are)\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    if (/\b(?:highest|lowest|most|least|top|best|richest)\b|^\s*\d+\b/i.test(m[1])) return null;
    return nutrientRead(m[1].trim(), 0.82);
  },

  // 2026-11-29 (live-caught) — "what are the 5 highest proteins I can eat" / "top 5
  // foods for protein" / "foods richest in iron". Extracts ONLY the nutrient term via
  // KNOWN_NUTRIENT_TERMS' own match, never the surrounding ranking/quantity words, and
  // routes to the same read{scope:"nutrient"} path "what is X" uses above — whose
  // `foods` list already comes back ordered by notability
  // (knowledgeFoodNutrients.ranking, ascending = most notable first; see
  // getFoodsForNutrient in nutrition-knowledge-registry.ts), so "N highest" is already
  // the list's natural order. No new data or ranking logic needed, just correct
  // extraction. A specific count ("top 5") is not separately honoured — the handler
  // returns every ranked food it has; trimming to exactly N is a presentation choice
  // for composition, not a routing concern. Deliberately narrow to
  // highest/most/top/richest — "good sources of X" already has its own correctly-
  // scoped matcher a few lines below (search, not read), and is left untouched.
  (u) => {
    if (!/\b(?:highest|most|top|richest)\b/i.test(u)) return null;
    const match = u.match(KNOWN_NUTRIENT_TERMS);
    if (!match) return null;
    return nutrientRead(match[0], 0.83);
  },

  // "what does vitamin C do?" / "what does iron do for you?"
  (u) => {
    const m = u.match(/\bwhat\s+does\s+(.+?)\s+do\b/i);
    if (!m?.[1]) return null;
    return nutrientRead(m[1].trim(), 0.82);
  },

  // "explain vitamin C / omega-3 to me"
  (u) => {
    const m = u.match(/\bexplain\s+(.+?)(?:\s+to\s+me)?[\?.]?\s*$/i);
    return m?.[1] ? nutrientRead(m[1].trim(), 0.82) : null;
  },

  // "what are good sources of iron?" / "where do I get vitamin C from?"
  (u) => {
    const m = u.match(/\b(?:what\s+are\s+(?:good\s+)?sources\s+of|where\s+do\s+I\s+get)\s+(.+?)(?:\s+from)?[\?.]?\s*$/i);
    return m?.[1] ? nutrientOrBenefitSearch(m[1].trim(), 0.82) : null;
  },

  // "foods rich in / high in vitamin C" / "foods containing omega-3"
  (u) => {
    const m = u.match(/\bfoods?\s+(?:rich\s+in|high\s+in|containing|with\s+high)\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? nutrientOrBenefitSearch(m[1].trim(), 0.80) : null;
  },

  // "what foods contain vitamin D?" / "what foods have omega-3?"
  // BENCH3: "which" accepted alongside "what" — natural English uses both, and the
  // resolver only knew one (FK-082).
  (u) => {
    const m = u.match(/\b(?:what|which)\s+foods?\s+(?:contain|have|provide|are\s+high\s+in)\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? nutrientOrBenefitSearch(m[1].trim(), 0.80) : null;
  },

  // BENCH3 (FK-082): "which foods help increase iron, B12, calcium, or omega-3?" —
  // a nutrient-raising query. The nutrient guard inside nutrientOrBenefitSearch keeps
  // this from firing on non-nutrient tails ("which foods help me sleep" is owned by
  // NUTRITION_BENEFIT_FOODS_MATCHERS below, at its own confidence).
  (u) => {
    const m = u.match(/\b(?:what|which)\s+foods?\s+(?:help|helps|boost|increase|raise)\s+(?:to\s+)?(?:increase|boost|raise|improve|support|with)?\s*(.+?)[\?.]?\s*$/i);
    return m?.[1] ? nutrientOrBenefitSearch(m[1].trim(), 0.84) : null;
  },

  // BENCH3 (ND-056): "am I getting enough protein?" — an adequacy question about a
  // named nutrient. nutrition-knowledge owns what the nutrient IS and its reference
  // intake; the diary/planner compounds already own the "what have I eaten" half when
  // the utterance also carries a diary signal.
  (u) => {
    const m = u.match(/\bam\s+i\s+(?:getting|eating|having|consuming)\s+enough\s+(.+?)[\?.]?\s*$/i);
    return m?.[1] ? nutrientRead(m[1].trim(), 0.84) : null;
  },
];

// ---------------------------------------------------------------------------
// Nutrition: benefit queries (INT26) — verb: explain { benefitSlug }
//
// Routes queries whose entity is a KNOWN_BENEFIT_TERMS match to the
// nutrition-knowledge handler's explain { benefitSlug } intent.
// ---------------------------------------------------------------------------

const NUTRITION_BENEFIT_EXPLAIN_MATCHERS: Matcher[] = [
  // "tell me about immunity / bone health"
  (u) => {
    const m = u.match(/\btell\s+me\s+about\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    const entity = m[1].trim();
    if (!KNOWN_BENEFIT_TERMS.test(entity) || KNOWN_NUTRIENT_TERMS.test(entity)) return null;
    const slug = toSlug(entity);
    return slug ? { capability: "nutrition-knowledge", verb: "explain", parameters: { benefitSlug: slug }, confidence: 0.84 } : null;
  },

  // "explain immunity / heart health to me"
  (u) => {
    const m = u.match(/\bexplain\s+(.+?)(?:\s+to\s+me)?[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    const entity = m[1].trim();
    if (!KNOWN_BENEFIT_TERMS.test(entity) || KNOWN_NUTRIENT_TERMS.test(entity)) return null;
    const slug = toSlug(entity);
    return slug ? { capability: "nutrition-knowledge", verb: "explain", parameters: { benefitSlug: slug }, confidence: 0.82 } : null;
  },
];

// ---------------------------------------------------------------------------
// Nutrition: general food explain (INT26) — verb: explain { foodSlug }
//
// Catches "tell me about broccoli / salmon" utterances that did not match the
// nutrient or benefit guards above. Lower confidence since the entity is not
// validated against a known vocabulary.
// ---------------------------------------------------------------------------

const NUTRITION_GENERAL_EXPLAIN_MATCHERS: Matcher[] = [
  // "tell me about broccoli / quinoa" (fallthrough from nutrient + benefit matchers)
  (u) => {
    const m = u.match(/\btell\s+me\s+about\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    const entity = m[1].trim();
    if (KNOWN_NUTRIENT_TERMS.test(entity) || KNOWN_BENEFIT_TERMS.test(entity)) return null;
    const slug = toSlug(entity);
    return slug ? { capability: "nutrition-knowledge", verb: "explain", parameters: { foodSlug: slug }, confidence: 0.76 } : null;
  },

  // "I want to know about / I'd like to know about oats"
  (u) => {
    const m = u.match(/\bI(?:'d)?(?:\s+would)?\s+(?:like\s+to\s+|want\s+to\s+)?know\s+about\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    const slug = toSlug(m[1].trim());
    return slug ? { capability: "nutrition-knowledge", verb: "explain", parameters: { foodSlug: slug }, confidence: 0.74 } : null;
  },

  // "give me information on / about salmon"
  (u) => {
    const m = u.match(/\bgive\s+me\s+(?:information|info)\s+(?:on|about)\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    const slug = toSlug(m[1].trim());
    return slug ? { capability: "nutrition-knowledge", verb: "explain", parameters: { foodSlug: slug }, confidence: 0.72 } : null;
  },
];

// ---------------------------------------------------------------------------
// Nutrition: open knowledge search (INT26) — verb: search { query }
//
// Routes open-ended nutrient/benefit searches when the entity matches a known
// vocabulary term but no more specific matcher above applies.
// ---------------------------------------------------------------------------

const NUTRITION_KNOWLEDGE_SEARCH_MATCHERS: Matcher[] = [
  // "search for vitamin C / immunity" — requires nutrient or benefit signal
  (u) => {
    const m = u.match(/\bsearch\s+(?:(?:nutrition|knowledge|food)\s+(?:knowledge\s+)?)?for\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return nutrientOrBenefitSearch(m[1].trim(), 0.75);
  },

  // "look up vitamin D / omega-3 / immunity"
  (u) => {
    const m = u.match(/\blook\s+up\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return nutrientOrBenefitSearch(m[1].trim(), 0.74);
  },

  // "find information about iron / vitamin D"
  (u) => {
    const m = u.match(/\bfind\s+(?:information|info)\s+(?:about|on)\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return nutrientOrBenefitSearch(m[1].trim(), 0.73);
  },
];

// ---------------------------------------------------------------------------
// Nutrition: concept & category questions (BENCH3) — verb: search { query }
//
// Nutrition-education utterances whose subject is a food CATEGORY or a compound
// nutrition CONCEPT rather than a single catalogue food or a single nutrient slug
// ("healthy fats", "fermented foods", "a keto-friendly whole-food snack"). Every
// nutrient/food matcher above declines them — a slug lookup for "healthy-fats" has
// nothing to resolve against — so before BENCH3 they reached no capability at all.
//
// `search` is one of the three verbs nutrition-knowledge actually executes, and a
// term search is the honest operation for a concept: the handler returns matches or
// an empty result, never a fabricated definition.
//
// Confidence sits ABOVE the nutrient-slug matchers (0.82–0.84) so that where both
// fire ("what are healthy fats?"), the search wins deduplication over a slug read
// that could only ever produce an honest gap.
// ---------------------------------------------------------------------------

/** A term search over the nutrition knowledge store. No vocabulary guard — the handler
 *  validates and returns an honest empty result when the term has no entry. */
function knowledgeSearch(term: string, confidence: number): ResolvedIntent | null {
  const q = term.trim().toLowerCase();
  if (!q) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "search",
    parameters: { query: q },
    confidence,
    termQuery: q,
  };
}

/** Terminal nouns that mark a food-category / concept question rather than a command. */
const CONCEPT_NOUN = /\b(?:snacks?|foods?|options?|choices?|meals?|fats?|carbs?|carbohydrates?|sugars?|grains?|proteins?|oils?)\b/i;

const NUTRITION_CONCEPT_MATCHERS: Matcher[] = [
  // FK-079: "what are healthy fats?" / "what is refined sugar?" — a qualified nutrient
  // category. Anchored to the end of the utterance so "what are healthy fats good for"
  // stays with NUTRITION_EXPLAIN_MATCHERS.
  (u) => {
    const m = u.match(/\bwhat\s+(?:is|are)\s+(?:the\s+)?((?:healthy|unhealthy|good|bad|saturated|unsaturated|trans|refined|complex|simple|whole|added|processed)\s+[a-z-]+?s?)\s*[\?.!]?\s*$/i);
    return m?.[1] ? knowledgeSearch(m[1], 0.85) : null;
  },

  // FK-076: "what fermented foods should I try?" / "which high-fibre foods should I eat?"
  (u) => {
    const m = u.match(/\b(?:what|which)\s+([a-z][a-z\s-]{2,30}?)\s+(foods?|snacks?|oils?|grains?)\s+should\s+i\s+(?:try|eat|have|include|add|choose|pick)\b/i);
    if (!m?.[1]) return null;
    const descriptor = m[1].trim();
    if (/^(?:kind|kinds|sort|sorts|type|types|other|more)$/i.test(descriptor)) return null;
    return knowledgeSearch(`${descriptor} ${m[2].toLowerCase()}`, 0.85);
  },

  // FK-081: "what is a good keto-friendly whole-food snack?" — diet-pattern → food.
  // Requires a terminal food/concept noun so open "what is a good idea" cannot fire.
  (u) => {
    const m = u.match(/\bwhat\s+(?:is|are)\s+(?:a\s+|an\s+|some\s+)?good\s+(.+?)[\?.!]?\s*$/i);
    if (!m?.[1]) return null;
    const tail = m[1].trim();
    if (!CONCEPT_NOUN.test(tail)) return null;
    return knowledgeSearch(tail, 0.84);
  },

  // ND-057: "where am I low on fibre, legumes, oily fish, or fermented foods?" — the
  // nutrient guard keeps this to utterances naming a real nutrient or benefit term.
  (u) => {
    const m = u.match(/\bwhere\s+am\s+i\s+(?:low|lacking|deficient|short)\s+(?:on|in)\s+(.+?)[\?.!]?\s*$/i);
    return m?.[1] ? nutrientOrBenefitSearch(m[1].trim(), 0.85) : null;
  },
];

// ---------------------------------------------------------------------------
// Nutrition Discovery (INT27) — macro-filtered meal search
//
// Routes queries containing explicit macro thresholds or qualitative nutrition
// descriptors to the nutrition-discovery capability so the engine can filter
// user and system meals by calorie ceiling, protein floor, carb limit, etc.
// Patterns require a numeric quantity OR a known qualitative descriptor to fire,
// ensuring no false-positive routing on broad food queries.
// ---------------------------------------------------------------------------

const NUTRITION_DISCOVERY_MATCHERS: Matcher[] = [
  // "meals under 400 calories" / "recipes under 400 kcal"
  (u) => {
    if (!/\b(?:meals?|recipes?|dishes?|something)\s+under\s+\d+\s*(?:kcal|calories?|cals?)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.90 };
  },

  // "what can I have under N calories?" / "what's under 400 calories?"
  (u) => {
    if (!/\b(?:what\s+can\s+I\s+(?:eat|have|make)|what'?s?)\s+under\s+\d+\s*(?:kcal|calories?|cals?)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.89 };
  },

  // "high protein meals / recipes / dinner"
  (u) => {
    if (!/\bhigh[\s-]protein\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.88 };
  },

  // "low carb meals / recipes / dinner"
  (u) => {
    if (!/\blow[\s-]carb\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.88 };
  },

  // "low fat meals / recipes"
  (u) => {
    if (!/\blow[\s-]fat\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.86 };
  },

  // "low sugar meals / recipes"
  (u) => {
    if (!/\blow[\s-]sugar\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.86 };
  },

  // INT35B: "high fibre meals" / "high-fiber recipes" — uncovered by INT35 (only
  // high-protein fired for a "high-*" descriptor).
  (u) => {
    if (!/\bhigh[\s-](?:fibre|fiber)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.86 };
  },

  // INT35B: "low calorie meals" / "low-calorie dinners" — the qualitative form
  // ("under N calories" was covered; the descriptor phrasing was not).
  (u) => {
    if (!/\blow[\s-]cal(?:orie)?s?\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.86 };
  },

  // INT35B: "low sodium" / "low salt" meals — uncovered by INT35.
  (u) => {
    if (!/\blow[\s-](?:sodium|salt)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.84 };
  },

  // "meals with less than 500 calories" / "recipes with under 30g carbs"
  (u) => {
    if (!/\b(?:meals?|recipes?|dishes?)\s+with\s+(?:less\s+than|under|fewer\s+than)\s+\d+\s*(?:g|grams?|kcal|calories?|cals?)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.87 };
  },

  // "at least 30g protein" / "over 25g protein" meals/recipes/dishes
  (u) => {
    if (!/\b(?:at\s+least|over|more\s+than)\s+\d+\s*g\s+protein\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.86 };
  },

  // BENCHINT4 (RC1, T2.4) — superlative / comparative nutrient forms.
  // "Which meals are highest in protein?" (CB-016) matched NO nutrition-discovery entry:
  // every one above requires a numeric threshold or an adjacency descriptor
  // (`high-protein`, `low-carb`). The superlative frame — "highest in X", "most X",
  // "richest in X" — is the form a person actually says, and `protein` was already in
  // KNOWN_NUTRIENT_TERMS. The vocabulary existed; no matcher consulted it in this shape.
  //
  // Three guards, each load-bearing:
  //  · a MEAL noun, so "which foods are highest in iron" stays with nutrition-knowledge;
  //  · a superlative/comparative, so "meals with protein" does not become a ranking query;
  //  · KNOWN_NUTRIENT_TERMS, so CB-017 ("Which meals are the least processed or most
  //    whole-food based?") does not fire — "processed" and "whole-food" are concepts, not
  //    nutrients, and INT17 §4.1 measured what happens when a lexical rule mistakes one
  //    for the other. ND-058's "strongest nutritionally" likewise carries no nutrient term
  //    and correctly stays with `nutrition-knowledge`, which is what its fixture intends.
  (u) => {
    if (!/\b(?:meals?|recipes?|dishes?)\b/i.test(u)) return null;
    // 2026-11-06 (owner) — "more"/"higher"/"less"/"lower"/"fewer" added: "I want more
    // protein in my meals" carries the same ranking intent as "most protein", and the
    // engine's own parser (nutrition-discovery-engine.ts parseNutritionFilter) already
    // treats them identically. Without this, "more protein" matched no nutrition-discovery
    // entry and fell to whichever meal-discovery/keyword fallback happened to fire — none
    // of which rank by a nutrient at all.
    if (!/\b(?:highest|lowest|most|least|richest|poorest|strongest|top|best|greatest|more|higher|less|lower|fewer)\b/i.test(u)) return null;
    if (!KNOWN_NUTRIENT_TERMS.test(u) && !/\b(?:calories?|sugar)\b/i.test(u)) return null;
    return { capability: "nutrition-discovery", verb: "search", parameters: { query: u.trim().toLowerCase() }, confidence: 0.85 };
  },
];

// ---------------------------------------------------------------------------
// Planner Discovery (INT28) — search for meals within the user's planner
// ---------------------------------------------------------------------------

// NOTE: planner-discovery substring-matches a meal NAME (PlannerDiscoveryEngine.discover),
// so every matcher below extracts and validates a short named food via `cleanFoodTerm`
// rather than ever passing the raw utterance — a whole sentence is not a substring of any
// stored meal name, so passing `u.trim()` as the query silently never matches anything
// (COMP2 §4's own invariant: "planner-discovery is given a named food, not an utterance").
const PLANNER_DISCOVERY_MATCHERS: Matcher[] = [
  // "search my plan for chicken" / "search my meal plan for pasta"
  (u) => {
    const m = u.match(/\bsearch\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?\s+for\s+(.+)$/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.90 };
  },

  // "find chicken in my plan" / "find pasta in my meal planner"
  (u) => {
    const m = u.match(/\bfind\s+(.+?)\s+in\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?\b/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.88 };
  },

  // "is pasta in my plan?" / "is chicken planned this week?"
  (u) => {
    const m = u.match(/\bis\s+(.+?)\s+(?:in\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?|planned(?:\s+this\s+week)?)\b/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.86 };
  },

  // "look for X in my planner"
  (u) => {
    const m = u.match(/\blook\s+for\s+(.+?)\s+in\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?\b/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.85 };
  },

  // "do I have chicken planned?" / "do I have pasta in my plan?" / "do we have chicken this week?"
  (u) => {
    const m = u.match(/\bdo\s+(?:I|we)\s+have\s+(.+?)\s+(?:planned(?:\s+this\s+week)?|in\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?|this\s+week)\b/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.85 };
  },

  // "any chicken lined up this week?"
  (u) => {
    const m = u.match(/\b(?:any|anything)\s+(.+?)\s+lined\s+up\b/i);
    if (!m) return null;
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return { capability: "planner-discovery", verb: "search", parameters: { query: food }, confidence: 0.80 };
  },
];

// ---------------------------------------------------------------------------
// Pantry Discovery (INT31) — search the user's pantry
// ---------------------------------------------------------------------------

const PANTRY_DISCOVERY_MATCHERS: Matcher[] = [
  // "what's in my pantry?" / "what is in my pantry?"
  (u) => {
    if (!/\bwhat(?:'s|\s+is)\s+in\s+(?:my\s+)?pantry\b/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: "" }, confidence: 0.93 };
  },

  // "search my pantry for flour" / "find flour in my pantry"
  (u) => {
    if (!/\b(?:search|find)\s+(?:my\s+)?pantry\s+for\s+\S/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.91 };
  },

  // "find flour in my pantry"
  (u) => {
    if (!/\bfind\s+.+\s+in\s+(?:my\s+)?pantry\b/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.89 };
  },

  // "do I have flour in my pantry?" / "do I have oil?"
  (u) => {
    if (!/\bdo\s+I\s+have\s+\S.+\s+in\s+(?:my\s+)?pantry\b/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.88 };
  },

  // "is flour in my pantry?"
  (u) => {
    if (!/\bis\s+\S.+\s+in\s+(?:my\s+)?pantry\b/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.86 };
  },

  // "show me my pantry" / "list my pantry items"
  (u) => {
    if (!/\b(?:show\s+(?:me\s+)?(?:my\s+)?pantry|list\s+(?:my\s+)?pantry\s+items?)\b/i.test(u)) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: "" }, confidence: 0.87 };
  },

  // 2026-11-21 (stress-test): "where's the olive oil?" / "where is the milk?" — a
  // location-aware pantry search. Matches the specific location query format.
  (u) => {
    const m = u.match(/\bwhere(?:'s|\s+is)\s+(?:the\s+)?(.+?)[\?.,]?\s*$/i);
    if (!m?.[1]) return null;
    const item = m[1].trim();
    if (!item || item.length < 2) return null;
    return { capability: "pantry-discovery", verb: "search", parameters: { query: item }, confidence: 0.88 };
  },
];

// ---------------------------------------------------------------------------
// Diary Discovery (INT32) — search the user's food diary
// ---------------------------------------------------------------------------

// 2026-12-02 (owner-reported — "may have strayed" audit, item #1): every matcher below
// used to pass the WHOLE utterance (including "did I eat", "yesterday", "?", etc.) as
// a literal substring search against diary food names — which can essentially never
// match a real entry name, so these questions dead-ended into "couldn't find matches"
// regardless of what food was actually named. This strips the question scaffolding and
// any trailing relative-date words, keeping only the real search term; when nothing
// real remains (e.g. "have I eaten today?" has no food named at all), it falls back to
// an empty query, which diary-discovery already treats as "browse everything."
const DIARY_DISCOVERY_TRAILING_TEMPORAL_RE =
  /(?:^|\s+)(?:today|yesterday|this\s+week|last\s+week|this\s+month|last\s+month)\s*[?.!]*$/i;

function cleanDiaryDiscoveryQuery(rawTail: string): string {
  return rawTail
    .replace(DIARY_DISCOVERY_TRAILING_TEMPORAL_RE, "")
    .trim()
    .replace(/[?.!]+$/, "")
    .trim();
}

const DIARY_DISCOVERY_MATCHERS: Matcher[] = [
  // "search my diary for chicken" / "find chicken in my diary"
  (u) => {
    const m = u.match(/\b(?:search|find)\s+(?:my\s+)?(?:food\s+)?diary\s+for\s+(\S.*)/i);
    if (!m?.[1]) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: cleanDiaryDiscoveryQuery(m[1]) }, confidence: 0.91 };
  },

  // "find chicken in my food diary"
  (u) => {
    const m = u.match(/\bfind\s+(.+?)\s+in\s+(?:my\s+)?(?:food\s+)?diary\b/i);
    if (!m?.[1]) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: cleanDiaryDiscoveryQuery(m[1]) }, confidence: 0.89 };
  },

  // "what have I eaten?" / "what have I logged?"
  (u) => {
    if (!/\bwhat\s+have\s+I\s+(?:eaten|logged|recorded|tracked)\b/i.test(u)) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: "" }, confidence: 0.88 };
  },

  // "show me my diary" / "show my food diary" / "list my diary entries"
  (u) => {
    if (!/\b(?:show\s+(?:me\s+)?(?:my\s+)?(?:food\s+)?diary|list\s+(?:my\s+)?diary\s+entries?)\b/i.test(u)) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: "" }, confidence: 0.87 };
  },

  // "have I eaten chicken?" / "have I logged pasta?"
  (u) => {
    const m = u.match(/\bhave\s+I\s+(?:eaten|logged|had|eaten\s+any)\s+(\S.*)/i);
    if (!m?.[1]) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: cleanDiaryDiscoveryQuery(m[1]) }, confidence: 0.86 };
  },

  // "did I eat chicken yesterday?" / "did I have pasta last week?"
  (u) => {
    const m = u.match(/\bdid\s+I\s+(?:eat|have|log)\s+(\S.*)/i);
    if (!m?.[1]) return null;
    return { capability: "diary-discovery", verb: "search", parameters: { query: cleanDiaryDiscoveryQuery(m[1]) }, confidence: 0.85 };
  },
];

// ---------------------------------------------------------------------------
// Shopping Discovery (INT30) — search the user's shopping list
// ---------------------------------------------------------------------------

const SHOPPING_DISCOVERY_MATCHERS: Matcher[] = [
  // "what's on my shopping list?" / "what is on my shopping list?"
  (u) => {
    if (!/\bwhat(?:'s|\s+is)\s+on\s+(?:my\s+)?shopping\s+list\b/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: "" }, confidence: 0.92 };
  },

  // "search my shopping list for chicken" / "find chicken on my shopping list"
  (u) => {
    if (!/\b(?:search|find)\s+(?:my\s+)?shopping\s+list\s+(?:for|for\s+\S)/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.91 };
  },

  // "find chicken on my shopping list"
  (u) => {
    if (!/\bfind\s+.+\s+on\s+(?:my\s+)?shopping\s+list\b/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.89 };
  },

  // "is chicken on my shopping list?" / "is pasta on my list?"
  (u) => {
    if (!/\bis\s+\S.+\s+on\s+(?:my\s+)?(?:shopping\s+)?list\b/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.87 };
  },

  // "show me my shopping list" / "list my shopping items"
  (u) => {
    if (!/\b(?:show\s+(?:me\s+)?(?:my\s+)?shopping\s+list|list\s+(?:my\s+)?shopping\s+items?)\b/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: "" }, confidence: 0.88 };
  },

  // "do I have chicken on my shopping list?"
  (u) => {
    if (!/\bdo\s+I\s+have\s+\S.+\s+on\s+(?:my\s+)?(?:shopping\s+)?list\b/i.test(u)) return null;
    return { capability: "shopping-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.86 };
  },
];

// ---------------------------------------------------------------------------
// Household Discovery (INT29) — search members of the user's household
// ---------------------------------------------------------------------------

const HOUSEHOLD_DISCOVERY_MATCHERS: Matcher[] = [
  // "who is in my household?" / "who's in my household?"
  (u) => {
    if (!/\bwho(?:'s|\s+is)\s+in\s+(?:my\s+)?household\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.92 };
  },

  // "list my household members" / "show me my household members"
  (u) => {
    if (!/\b(?:list|show)\s+(?:me\s+)?(?:my\s+)?household\s+members\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.90 };
  },

  // "search my household for dairy allergy" / "find vegan members in my household"
  // 2026-11-21 (owner-reported): all four matchers below were anchored to the literal
  // word "household" and never accepted "family" — even though "family" is already an
  // established household synonym everywhere else in this file (see "who's in my
  // family?" and the PH-004/PR-066 household-signal matchers). A real, organically-
  // phrased question ("what food restrictions does my family have?") fell through with
  // no route at all.
  (u) => {
    if (!/\b(?:search|find)\s+(?:my\s+)?(?:household|family)\s+(?:for|members?\s+with)\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.90 };
  },

  // "find members with gluten allergy in my household"
  (u) => {
    if (!/\bfind\s+members?\s+with\s+.+\s+in\s+(?:my\s+)?(?:household|family)\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.88 };
  },

  // "what dietary restrictions does my household/family have?"
  (u) => {
    if (!/\bwhat\s+(?:dietary|diet|food)\s+(?:restrictions?|requirements?|preferences?)\s+does\s+(?:my\s+)?(?:household|family)\s+have\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.88 };
  },

  // "does anyone in my household/family have a nut allergy?"
  (u) => {
    if (!/\bdoes\s+anyone\s+in\s+(?:my\s+)?(?:household|family)\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: u.trim() }, confidence: 0.86 };
  },

  // 2026-11-21 (owner-reported): "does my family have any allergies?" — the same
  // question as the matcher above, just worded WITHOUT "anyone in" (the household/family
  // itself is the subject, not an unnamed member within it). Fell through to the generic
  // no-route fallback before this.
  (u) => {
    if (!/\bdoes\s+(?:my\s+)?(?:household|family)\s+have\s+any\b/i.test(u)) return null;
    return { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.86 };
  },

  // 2026-11-21 (owner-reported): "what can't my wife eat?" / "what can my husband not
  // have?" / "what allergies does my son have?" / "what does my partner avoid?" — a NEGATIVE
  // or relation-anchored framing naming a specific family member by relation
  // (wife/husband/partner/son/daughter/kids/child/children) rather than the generic
  // "household"/"family" noun the matchers above require. This resolver-unmatched entirely
  // before — no route at all, not even a wrong one — because none of the household matchers
  // accept a bare relation word as the household signal.
  //
  // UPDATED 2026-11-21 (household relations schema): now extracts the relation word
  // (wife/husband/partner/etc.) and passes it as the query so the handler can look up
  // the specific household member with that relationshipLabel and return their data.
  (u) => {
    const relationMatch = u.match(/\b(wife|husband|partner|spouse|son|daughter|kids?|child(?:ren)?)\b/i);
    if (!relationMatch) return null;
    const negativeFrame = /\bcan'?t\b|\bcan\s+(?:my\s+\w+\s+)?not\b/i;
    // Match: "what [anything] allergy/avoid/etc" OR "what can't ...". Allows arbitrary text between what and keyword.
    const askingFrame = /\b(?:what\s+.*?\b(?:allerg(?:y|ies)|restrictions?|can'?t\s+eat|avoid(?:s)?)\b|allerg(?:y|ies)\s+does\b)/i;
    if (!negativeFrame.test(u) && !askingFrame.test(u)) return null;
    // Pass the singular relation word (wife→wife, kids→child, children→child) so handler can query relationshipLabel
    const relationWord = relationMatch[1].toLowerCase().replace(/s$/, "").replace(/ren$/, "");
    return { capability: "household-discovery", verb: "search", parameters: { query: relationWord }, confidence: 0.85 };
  },
];

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

const PLANNER_MATCHERS: Matcher[] = [
  // "what meals do I have this week?" / "what's on my meal plan?" / "what's on my meal planner?" /
  // "what meals do we have this week?" / "what do we have planned this week?"
  (u, _l, hints) => {
    if (!/\b(?:what(?:'s|\s+is)\s+on\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?|what\s+meals?\s+do\s+(?:I|we)\s+have|what\s+do\s+(?:I|we)\s+have\s+planned)\b/i.test(u)) return null;
    return {
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId }
        : {},
      confidence: 0.85,
    };
  },

  // 2026-11-06 (owner) — "can you increase the protein in Saturday's meals" / "what's for
  // dinner on Saturday" / "is chicken planned for Saturday". Before this, NO matcher
  // anywhere recognised a day-of-week name — every planner question, day-named or not,
  // resolved the WHOLE active week ({ scope: "week" }), so "Saturday's meals" asked for a
  // single day's ingredients/calories (both already carried by PlannerDayView) but was
  // never actually scoped to that day — the model had to find Saturday itself inside a
  // full week it was handed undifferentiated, and for this exact question it didn't.
  // planner-read-handler.ts's readDay already fully supports { scope: "day", weekId,
  // dayOfWeek }; this is the one missing route to it. Resolves the day within the week ON
  // SCREEN — never a bare dayOfWeek with no week to anchor it (Principle 6) — and declines
  // for clearly past-tense phrasing ("what did I eat Saturday"), which means the Diary, not
  // the Planner.
  (u, _l, hints) => {
    const dayMatch = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?:'s|s)?\b/i.exec(u);
    if (!dayMatch) return null;
    if (!/\b(?:plan(?:ner)?|meals?|dinner|lunch|breakfast|planned|cook(?:ing)?|protein|calories?|ingredients?)\b/i.test(u)) return null;
    if (/\b(?:ate|eaten|had|was|were)\b/i.test(u)) return null;
    // PL-030 regression guard — "what WOULD BE a good quick dinner for Tuesday?" names a
    // day but asks for a RECOMMENDATION ("would be"/"should"/quick/easy framing — a
    // meal-discovery question), not a read of what's already on the planner for that day.
    if (/\bwhat\s+(?:would|should|could)\b/i.test(u)) return null;
    if (/\b(?:would|should|could)\s+be\b/i.test(u)) return null;
    if (SPEED_SIGNAL.test(u) || EFFORT_SIGNAL.test(u)) return null;
    const dayOfWeek = DAY_NAMES.findIndex((d) => d.toLowerCase() === dayMatch[1].toLowerCase());
    if (dayOfWeek < 0) return null;
    return {
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "day", weekId: hints.activePlannerWeekId, dayOfWeek }
        : { scope: "day", dayOfWeek },
      // Above every other PLANNER_MATCHERS entry (max 0.86, the "dinner tonight"
      // matcher): naming a specific day is strictly more informative than a bare
      // week/tonight framing, and dedupe keeps exactly one "planner" intent per
      // turn — the day-scoped read must win whenever both would otherwise match.
      confidence: 0.90,
    };
  },

  // 2026-11-06 (owner) — "what was on my planner last week?" / "what's on my planner next
  // week?" / "what did I have last week" / "what's for dinner next week". Steps the week
  // ON SCREEN by seven calendar days (planner-read-handler.ts's resolveAdjacentWeek), never
  // weekNumber — the Continuous Timeline's weekNumber is a per-household ordinal, not a time
  // coordinate, so "next" must mean the following calendar week, not weekNumber + 1. With no
  // active week in view there is nothing to step from; the handler states that honestly
  // rather than guessing one (Principle 6).
  (u, _l, hints) => {
    const directionMatch = /\b(last|next)\s+week\b/i.exec(u);
    if (!directionMatch) return null;
    if (!/\b(?:plan(?:ner)?|meals?|dinner|lunch|breakfast|planned|cook(?:ing)?)\b/i.test(u)) return null;
    const direction = directionMatch[1].toLowerCase() === "last" ? "previous" : "next";
    return {
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId, direction }
        : { scope: "week", direction },
      confidence: 0.85,
    };
  },

  // BENCH3 (PL-024): "what am I having for dinner tonight?" / "what's for dinner tonight?"
  // A planned-meal READ, not a recipe discovery — "what should I cook tonight?" (no plan
  // implied) stays with MEAL_DISCOVERY_MATCHERS, which requires cook/make/eat/prepare.
  // Parameters mirror the two matchers above exactly: the active week when the surface
  // supplied one, otherwise {} — the planner handler then names the identifier it needs
  // rather than the resolver inventing a week.
  (u, _l, hints) => {
    const asks =
      /\bwhat\s+(?:am\s+i|are\s+we)\s+having\s+for\s+(?:dinner|lunch|breakfast|tea|supper)\b/i.test(u) ||
      /\bwhat'?s\s+for\s+(?:dinner|lunch|breakfast|tea|supper)\b/i.test(u);
    if (!asks) return null;
    return {
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId }
        : {},
      confidence: 0.86,
    };
  },
];

// Generic planner-overview phrasing is useful context, but it does not prove
// that the resolver understood a more specific question such as a count. Keep
// it in a separate weak tier so HybridIntentResolver may ask its bounded model
// fallback only when no compound or specific matcher also fired.
const PLANNER_OVERVIEW_FALLBACKS: Matcher[] = [
  (u, _l, hints) => {
    if (!/\b(?:show\s+(?:me\s+)?(?:my\s+)?(?:meal\s+)?plan(?:ner)?|my\s+(?:meal\s+)?plan(?:ner)?(?:\s+this\s+week)?)\b/i.test(u)) return null;
    return {
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId }
        : {},
      confidence: 0.75,
    };
  },
];

// ---------------------------------------------------------------------------
// Shopping
// ---------------------------------------------------------------------------

const SHOPPING_MATCHERS: Matcher[] = [
  // "what's in my shopping list" / "what's in/on my basket or groceries" / bare
  // "my shopping list".
  // COMP-DET1 (2026-11-20) — live-caught TWO separate overlaps with
  // SHOPPING_DISCOVERY_MATCHERS, not one: its own "what's/is ON my shopping
  // list" matcher (confidence 0.92) AND its own separate "show me my shopping
  // list" / "list my shopping items" matcher (confidence 0.88) both matched
  // utterances this pattern also matched. Deduplication only resolves
  // conflicts within the SAME capability id — "shopping" and
  // "shopping-discovery" are different ids, so neither duplicate was dropped,
  // and both were routed as a false two-capability compound. Bailing out on
  // BOTH of discovery's exact owned patterns explicitly, before the broader
  // alternation below, rather than trying to carve the overlap out of one
  // dense regex — a first attempt at the carve-out silently let the bare "my
  // shopping list" catch-all re-admit the very phrasing it was meant to
  // exclude, because "what's on my shopping list" also contains "my shopping
  // list" as a substring.
  (u) => {
    if (/\bwhat(?:'s|\s+is)\s+on\s+(?:my\s+)?shopping\s+list\b/i.test(u)) return null;
    if (/\b(?:show\s+(?:me\s+)?(?:my\s+)?shopping\s+list|list\s+(?:my\s+)?shopping\s+items?)\b/i.test(u)) return null;
    if (
      !(
        /\b(?:show|what'?s?\s+(?:in|on))\s+(?:my\s+)?(?:basket|groceries)\b/i.test(u) ||
        /\bwhat'?s?\s+in\s+(?:my\s+)?shopping\s+list\b/i.test(u) ||
        /\bmy\s+shopping\s+list\b/i.test(u)
      )
    ) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.85,
    };
  },

  // BENCH3 (SH-036): "which shopping items are unresolved or need review?" — the
  // shopping handler's own `unresolved` scope, which is exactly what is being asked for.
  (u) => {
    if (!/\b(?:unresolved|need(?:s)?\s+(?:review|reviewing|checking)|flagged\s+for\s+review|require\s+review)\b/i.test(u)) return null;
    if (!/\bitems?\b|\bshopping\b|\blist\b|\bbasket\b/i.test(u)) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "unresolved" },
      confidence: 0.89,
    };
  },

  // BENCHINT4 (RC1, T2.7): "Which items should I check for allergens or additives?" (SH-042).
  //
  // The shopping keyword fallback requires `shopping list|basket|grocery|groceries`; this
  // utterance's subject noun is the bare "items", which is shopping vocabulary NOWHERE else
  // in this file except the SH-036 matcher immediately above — whose second guard already
  // treats `items` as a shopping noun once a review-shaped verb is present. This extends the
  // same precedent to the review-shaped verb `check` and its label vocabulary.
  //
  // `analyser:read {scope:"additives"}` still fires at 0.78 and is CORRECT: the fixture names
  // `shopping-list + analyser`, and the additives table is what an allergen/additive check is
  // read against. This matcher supplies the list the check is performed ON — the owner the
  // question is actually about — and outranks the analyser so the shopping list is the
  // turn's primary outcome. Neither displaces the other; both ground the answer.
  (u) => {
    if (!/\bitems?\b/i.test(u)) return null;
    if (!/\b(?:check|inspect|examine|watch\s+out\s+for|look\s+out\s+for)\b/i.test(u)) return null;
    if (!/\b(?:allergens?|allergies|allergy|additives?|e[-. ]?numbers?|ingredients?|labels?)\b/i.test(u)) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.80,
    };
  },

  // BENCH3 (SH-037): "do any items have missing or suspicious product matches or prices?"
  // Low-confidence / absent product matches are precisely what `unresolved` reports.
  (u) => {
    if (!/\b(?:missing|suspicious|dodgy|wrong|low[-\s]confidence|unmatched)\b/i.test(u)) return null;
    if (!/\b(?:product\s+match(?:es)?|matches|prices?|pricing)\b/i.test(u)) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "unresolved" },
      confidence: 0.88,
    };
  },

  // BENCH3 (SH-040): "which items are whole foods and which are more processed?"
  // Needs the item list to classify against; the classification itself is the
  // Companion's, grounded on the list the Shopping owner returns.
  (u) => {
    if (!/\b(?:which|what)\s+(?:of\s+my\s+)?items?\b/i.test(u)) return null;
    if (!/\b(?:whole\s+foods?|processed|unprocessed|refined)\b/i.test(u)) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.86,
    };
  },

  // BENCH3 (SH-041): "which items could I swap for cheaper alternatives?"
  // A price question → the handler's `basket` scope, the only view carrying the
  // owner's stored prices. When nothing is priced the handler returns an honest gap
  // rather than a fabricated total (shopping-read-handler.ts readBasketSummary) —
  // that gap is the correct answer, and reaching it is the point.
  (u) => {
    if (!/\b(?:cheaper|cheapest|less\s+expensive|better\s+value|save\s+money|budget)\b/i.test(u)) return null;
    if (!/\b(?:swap|alternatives?|substitutes?|items?|shopping|basket|list)\b/i.test(u)) return null;
    return {
      capability: "shopping",
      verb: "read",
      parameters: { scope: "basket" },
      confidence: 0.86,
    };
  },
];

// ---------------------------------------------------------------------------
// Pantry
// ---------------------------------------------------------------------------

const PANTRY_MATCHERS: Matcher[] = [
  // "what's in my fridge?" / "what's in my freezer/larder/cupboard?"
  // COMP-DET1 (2026-11-20) — "pantry" was DELIBERATELY removed from this
  // alternation. Live-caught: this pattern and PANTRY_DISCOVERY_MATCHERS'
  // dedicated "what's in my pantry?" matcher (capability "pantry-discovery",
  // confidence 0.93) both matched the exact same utterance. Deduplication
  // (resolveWithProvenance step 5) only keeps the highest-confidence match
  // PER CAPABILITY — "pantry" and "pantry-discovery" are different capability
  // ids, so neither was dropped, and BOTH were routed as if this were a
  // genuine two-capability compound question. It never was: pantry-discovery
  // already owns "what's in my X" phrasing by design (see its own module
  // comment, and the STATEMENT_START guard's "a question owned by
  // pantry-discovery" note). The fridge/freezer/larder/cupboard synonyms stay
  // here because pantry-discovery's matcher covers only the literal word
  // "pantry" — there is no overlap for those words anywhere else.
  (u) => {
    if (!/\bwhat'?s?\s+in\s+(?:my\s+)?(?:fridge|freezer|larder|cupboard)\b/i.test(u)) return null;
    return {
      capability: "pantry",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.85,
    };
  },

  // "my pantry items" / "fridge contents"
  (u) => {
    if (!/\b(?:(?:my\s+)?(?:pantry|fridge|freezer|larder|cupboard)\s+(?:stock|items?|contents?))\b/i.test(u)) return null;
    return {
      capability: "pantry",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.78,
    };
  },

  // BENCH3 (PA-049): "what should I use up first?" — a waste-reduction read over the
  // pantry's own expiry/freshness fields. The pantry owner supplies the items and their
  // dates; it never invents a date, so an item with no expiry is reported as such.
  (u) => {
    if (!/\b(?:use\s+up|going\s+off|go\s+off|expiring|expires?|use[-\s]?by|going\s+bad)\b/i.test(u)) return null;
    return {
      capability: "pantry",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.86,
    };
  },

  // BENCH3 (PA-051): "are any non-food items being mixed into food suggestions?" —
  // a data-hygiene read of the pantry's item categories.
  (u) => {
    if (!/\bnon[-\s]?food\s+items?\b/i.test(u)) return null;
    return {
      capability: "pantry",
      verb: "read",
      parameters: { scope: "list" },
      confidence: 0.85,
    };
  },
];

// ---------------------------------------------------------------------------
// Nutrition Report (standalone) — 2026-11-21 (owner-reported)
// ---------------------------------------------------------------------------
// nutrition-report (COMP-DET8, wired the same night as these matchers) was previously
// only reachable through multi-capability compounds — a plain, single-domain "how is
// our nutrition looking this week?" or "is my family eating enough fibre?" had NO route
// to it at all, so it fell back to `planner`/`profile`, which cannot answer a quantified
// nutrient/category question and said so honestly but unhelpfully. These give the exact
// capability built for this question a direct, simple route.

const NUTRITION_REPORT_MATCHERS: Matcher[] = [
  // "how is our nutrition looking this week?" / "how's my nutrition this week?"
  // Confidence 0.87 — deliberately above the planner week-scan matcher's 0.86 (this
  // exact phrasing also loosely matches "this week"), so nutrition-report's real,
  // quantified category/benefit coverage wins as the PRIMARY route instead of the
  // planner's bare meal list, which cannot answer a nutrition question at all.
  (u, _l, hints) => {
    if (!/\bhow\s+(?:is|'s|are)\s+(?:our|my|the)\s+nutrition\b/i.test(u)) return null;
    return {
      capability: "nutrition-report",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { window: "this-week", weekId: hints.activePlannerWeekId }
        : { window: "all-time" },
      confidence: 0.87,
    };
  },

  // "is my family eating enough fibre/protein/vegetables?" / "are we getting enough fibre?"
  // Confidence 0.87 — deliberately above nutrition-knowledge's bare nutrient-lookup
  // matcher (0.86), which otherwise won the primary slot with a nutrient DEFINITION
  // instead of this household's own, real intake-coverage data (live-caught: this
  // exact question stayed on "profile" / "can't compare" wording until the bump).
  (u, _l, hints) => {
    const possessiveFrame = /\b(?:is|are)\s+(?:my|our)\s+(?:family|household)\s+(?:eating|getting|having)\s+enough\b/i.test(u);
    const weFrame = /\bare\s+we\s+(?:eating|getting|having)\s+enough\b/i.test(u);
    if (!possessiveFrame && !weFrame) return null;
    return {
      capability: "nutrition-report",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { window: "this-week", weekId: hints.activePlannerWeekId }
        : { window: "all-time" },
      confidence: 0.87,
    };
  },

  // "what vegetables should I eat more of?" / "what should I eat more of?" — a generic
  // category-gap question with no specific benefit/nutrient named; nutrition-report's
  // own category coverage ("categories with room to grow") answers exactly this.
  (u, _l, hints) => {
    if (!/\bwhat\s+(?:\w+\s+)?should\s+(?:I|we)\s+(?:eat|have)\s+more\s+of\b/i.test(u)) return null;
    return {
      capability: "nutrition-report",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { window: "this-week", weekId: hints.activePlannerWeekId }
        : { window: "all-time" },
      confidence: 0.84,
    };
  },
];

// ---------------------------------------------------------------------------
// Diary
// ---------------------------------------------------------------------------

/**
 * 2026-11-21 (owner-reported) — "yesterday" was recognised by the regex below but
 * silently ignored: every match used `hints.temporalAnchor` (always TODAY) regardless
 * of which day the utterance actually named, so "what did I eat yesterday?" quietly
 * answered for today instead. This computes the real calendar date one day back from
 * the anchor, in the same YYYY-MM-DD shape `temporalAnchor` already carries.
 *
 * 2026-12-02 (owner-reported — "may have strayed" audit, item #1): "this week" / "last
 * week" were ALSO matched by the regexes below, but (like "yesterday" before the fix
 * above) there is no week-range diary scope at all — `diary`'s `read` verb only
 * supports `scope: "day"`. Silently answering for a single day while labelling it as
 * the week the user actually asked about would be a worse failure than declining, so
 * this returns `null` for week-phrased utterances to signal "cannot resolve to one
 * day" — callers must treat `null` as "decline this match", not "default to today".
 */
function diaryDateFor(utterance: string, temporalAnchor: string): string | null {
  if (/\b(?:this|last)\s+week\b/i.test(utterance)) return null;
  if (!/\byesterday\b/i.test(utterance)) return temporalAnchor;
  const anchor = new Date(`${temporalAnchor}T00:00:00Z`);
  if (Number.isNaN(anchor.getTime())) return temporalAnchor;
  anchor.setUTCDate(anchor.getUTCDate() - 1);
  return anchor.toISOString().slice(0, 10);
}

const DIARY_MATCHERS: Matcher[] = [
  // "what did I eat today?" / "what have I had today?" / "what did I eat yesterday?"
  (u, _l, hints) => {
    if (!/\bwhat\s+(?:did\s+I\s+(?:eat|have|log|track)|have\s+I\s+(?:eaten|had))\s*(?:today|yesterday|this\s+week)?\b/i.test(u)) return null;
    const date = diaryDateFor(u, hints.temporalAnchor);
    if (date == null) return null; // "this/last week" named — no day-scope answer exists; let diary-discovery handle it
    return {
      capability: "diary",
      verb: "read",
      parameters: { scope: "day", date },
      // 2026-12-02: bumped from 0.85 — this now only ever resolves to a real, correctly
      // dated single-day answer (week-phrased utterances decline above instead of
      // mislabeling today as the answer), so it should beat diary-discovery's literal
      // whole-utterance search (also ~0.85) for the same reason the matcher below does.
      confidence: 0.86,
    };
  },

  // 2026-11-21 (owner-reported): "show me what I've eaten today" / "how much sugar did
  // I eat yesterday?" both fell through the matcher above — it only recognised the
  // INVERTED question order ("what have I had"/"what did I eat"), not a statement-order
  // "I've eaten X" or a "how much [thing] did I eat/have [when]" quantity question.
  // Both are real diary day-reads; neither names anything but a date.
  (u, _l, hints) => {
    const statementOrder = /\b(?:what\s+)?I(?:'ve|\s+have)\s+(?:eaten|had|consumed|logged|tracked)\b.*?\b(?:today|yesterday)?\b/i.test(u);
    const howMuchOrder = /\bhow\s+(?:much|many)\s+.+?\s+(?:did\s+I\s+(?:eat|have|consume)|have\s+I\s+(?:eaten|had|consumed))\b/i.test(u);
    if (!statementOrder && !howMuchOrder) return null;
    const date = diaryDateFor(u, hints.temporalAnchor);
    if (date == null) return null; // "this/last week" named — decline, same reasoning as above
    return {
      capability: "diary",
      verb: "read",
      parameters: { scope: "day", date },
      // 2026-11-21 (live-caught): deliberately ABOVE diary-discovery's whole-utterance
      // literal-text search (~0.85) for this exact phrasing — a dated diary read (even
      // an honest "nothing logged that day") is strictly more informative than
      // diary-discovery's "couldn't find matches, check your spelling" dead end, which
      // otherwise won the primary-outcome slot and buried the better answer.
      confidence: 0.91,
    };
  },

  // "my food diary" / "show my diary"
  (u, _l, hints) => {
    if (!/\b(?:my\s+(?:food\s+)?diary|show\s+(?:my\s+)?diary)\b/i.test(u)) return null;
    const date = diaryDateFor(u, hints.temporalAnchor);
    if (date == null) return null; // "this/last week" named — decline, same reasoning as above
    return {
      capability: "diary",
      verb: "read",
      parameters: { scope: "day", date },
      confidence: 0.78,
    };
  },
];

// ---------------------------------------------------------------------------
// Household
// ---------------------------------------------------------------------------

const HOUSEHOLD_MATCHERS: Matcher[] = [
  // "who's in my household?" / "who's in my family?"
  (u) => {
    if (!/\bwho'?s?\s+in\s+(?:my\s+)?(?:household|family)\b/i.test(u)) return null;
    return {
      capability: "household",
      verb: "read",
      parameters: { scope: "household" },
      confidence: 0.85,
    };
  },

  // BENCH4 (PH-005): "is everyone in my household eating the same diet?" / "does everyone
  // have the same restrictions?" — a PER-MEMBER diet/restriction COMPARISON, which
  // household-read-handler.ts's "dietary-context" scope exists for (each member's own
  // dietPattern/dietRestrictions + the aggregated union) but had no matcher routing to it
  // at all: the generic "household"/"everyone in" catch-all below routes here instead,
  // whose result carries only membership rows (id/role/status) — no diet data per member.
  // Live-confirmed: with no per-member diet data in its context, the Companion still
  // confidently answered "yes, everyone... Keto... gluten-free" — a hallucination the
  // "dietary-context" scope's real per-member breakdown lets it actually check instead.
  (u) => {
    const asksComparison = /\b(?:everyone|everybody|all\s+of\s+us|we\s+all)\b/i.test(u) &&
      /\b(?:same|different)\b/i.test(u) &&
      /\b(?:diet|restriction|allerg|eating)\b/i.test(u);
    if (!asksComparison) return null;
    return {
      capability: "household",
      verb: "read",
      parameters: { scope: "dietary-context" },
      confidence: 0.87,
    };
  },

  // COMP-DET5 (2026-11-21) — PH-004: "which family member has the most dietary
  // restrictions?" is the SAME gap as PH-005 above, in superlative form rather than a
  // same/different comparison — the generic "family member"/"household" keyword floor
  // (0.60) was the only match, routing to bare membership with no restriction data at
  // all per member, so the Companion correctly refused to guess rather than confidently
  // (and wrongly) picking one. "dietary-context" is the real per-member breakdown.
  (u) => {
    const asksSuperlative = /\b(?:most|fewest|least|more|fewer)\b/i.test(u) &&
      /\b(?:restriction|allerg|diet)/i.test(u) &&
      /\b(?:member|person|people|family|household|child|children|kid)/i.test(u);
    if (!asksSuperlative) return null;
    return {
      capability: "household",
      verb: "read",
      parameters: { scope: "dietary-context" },
      confidence: 0.86,
    };
  },
];

// ---------------------------------------------------------------------------
// Profile (BENCH3) — verb: read { scope: "profile" }
//
// Profile is registered, bound and executable ("read"), and before BENCH3 NO user
// utterance in the benchmark could reach it: the resolver's only profile intent was
// the always-on personalisation baseline (step 4), which carries `baseline: true` and
// is stripped by the gateway's `routedQueried` filter (conversation-gateway.ts:483).
// The capability therefore answered questions about itself with "I'm not sure I
// understood that" — INTA1 §6.2's worked example, and BENCH2's R1 gate exists to
// catch exactly this.
//
// These matchers emit a NON-baseline profile intent, so the same handler that was
// always bound now actually receives the turn. The always-on baseline still fires and
// is deduplicated away by the higher confidence here (dedupe keeps the max per
// capability), so no intent-slot is consumed that profile did not already hold.
//
// FIRST-PERSON ONLY, deliberately: "do I have any allergies recorded" is a profile
// read; "does anyone in my household have a nut allergy" is owned by
// household-discovery and must stay there.
// ---------------------------------------------------------------------------

function profileRead(confidence: number): ResolvedIntent {
  return {
    capability: "profile",
    verb: "read",
    parameters: { scope: "profile" },
    confidence,
  };
}

// COMP-DET1 (2026-11-20) — a narrow-scope counterpart to profileRead(). Each
// of these four questions has exactly one correct answer already sitting in
// a field the profile read already fetches; routing to a dedicated scope
// lets the handler compute that answer in code and skip full generation
// entirely, instead of handing the LLM the whole profile and hoping it
// restates the one relevant field correctly.
function profileReadScoped(scope: "diet" | "restrictions" | "store-preferences" | "goals", confidence: number): ResolvedIntent {
  return {
    capability: "profile",
    verb: "read",
    parameters: { scope },
    confidence,
  };
}

const PROFILE_MATCHERS: Matcher[] = [
  // PH-001: "what diet am I following?" / "what diet am I on?"
  (u) => (/\bwhat\s+diet\s+am\s+i\s+(?:following|on|eating)\b/i.test(u) ? profileReadScoped("diet", 0.88) : null),

  // PH-002: "do I have any dietary restrictions or allergies recorded?"
  (u) => (/\bdo\s+i\s+have\s+any\s+(?:dietary\s+)?(?:restrictions?|allergies|allergens?|intolerances?)\b/i.test(u)
    ? profileReadScoped("restrictions", 0.88)
    : null),

  // PH-007: "what are my health goals?" / "what are my goals?"
  // Interrogative-anchored, or a qualified "health/nutrition goals". A bare "my goals"
  // is NOT enough: CB-021 ("recommend one meal that fits my goals") is a meal-discovery
  // question that merely mentions goals, and must not acquire a profile route FROM THIS
  // MATCHER.
  //
  // BENCHINT4: it acquires one from MEAL_GOAL_FIT_COMPOUND instead, which pairs the profile
  // read with the `meal-discovery:search` the question is actually about. That is the
  // routing this comment prescribed and no code performed — for two workstreams, the
  // destination was named here and never reached. The distinction it draws is preserved
  // exactly: a *bare* goals mention still earns no profile route on its own.
  (u) => (/\bwhat\s+(?:are\s+)?my\s+(?:health\s+|nutrition\s+|dietary\s+)?goals\b/i.test(u)
    || /\bmy\s+(?:health|nutrition)\s+goals\b/i.test(u)
    ? profileReadScoped("goals", 0.87)
    : null),

  // PH-008: "what does THA know about my family's food preferences?"
  // Scoped to "know about my/our" — TS-097's "how do you know that?" (trust-meta,
  // an explanation of provenance) carries no possessive and must not fire here.
  (u) => (/\bwhat\s+(?:do\s+you|does\s+tha)\s+know\s+about\s+(?:my|our)\b/i.test(u) ? profileRead(0.86) : null),

  // PH-009: "what gaps do you still have in my profile?" / "what's missing from my profile?"
  (u) => (/\b(?:in|from|about)\s+my\s+profile\b/i.test(u) ? profileRead(0.86) : null),

  // PH-006 (Priority 7, 2026-11-09): "what supermarkets and budget preferences have I
  // selected?" — a self-referential read of the household's OWN stored choices, not a
  // platform-capability question. Before this matcher, the bare word "supermarkets" fell
  // through every profile matcher above (none covered "have I selected/chosen/set/picked")
  // and reached PARTNERS_MATCHERS' bare-keyword fallback instead — "which supermarkets does
  // THA support?" and "what supermarkets have I selected?" are different questions and must
  // not share a route. Placed here (PROFILE_MATCHERS is composed before PARTNERS_MATCHERS)
  // so this fires first on the self-referential phrasing and the partners fallback never
  // sees it.
  (u) => (/\bwhat\s+(?:supermarkets?|retailers?|budget|preferences?)\b.*\bhave\s+i\s+(?:selected|chosen|picked|set)\b/i.test(u)
    || /\bwhich\s+(?:supermarkets?|retailers?)\s+have\s+i\s+(?:selected|chosen|picked)\b/i.test(u)
    ? profileReadScoped("store-preferences", 0.87)
    : null),

  // TS-091: "what don't you know about my household yet?" — a transparency/gaps
  // question whose own fixture entry names "profile" as the intended capability,
  // not "household". No deterministic matcher existed for this utterance before,
  // so it fell through to the bounded LLM routing fallback, which non-deterministically
  // picked "household" — whose read verb has NO "yet"/gaps scope at all and throws a
  // generic "Unsupported household read scope undefined" gap on anything unscoped
  // (household-read-handler.ts), a dead end rather than a real answer. Routing to the
  // existing "profile" scope instead surfaces the requester's real stored diet pattern
  // and preferences, the data this question needs to answer honestly. Negated polarity
  // ("don't you know") keeps this distinct from PH-008's affirmative "what do you know
  // about my..." pattern above. Verified against all 103 benchmark fixture utterances:
  // matches ONLY TS-091.
  (u) => (/\bwhat\s+don.t\s+you\s+know\s+about\s+(?:my|our)\s+household\b/i.test(u) ? profileRead(0.87) : null),
];

// ---------------------------------------------------------------------------
// Food Intelligence (BENCH4) — verb: report (FI4 Food Opportunity Engine)
//
// `food-intelligence` is the platform's first Domain Intelligence capability. It has
// been registered, bound and executable since FI3/FI4 (`recommend`, `explain`,
// `report` — see bindings/food-intelligence.ts) and NO user utterance could reach it:
// the resolver emitted the capability zero times, and no HTTP route invokes it. It was
// the last capability BENCH3 left on the benchmark's "unreachable" list — INTA1 §3.12's
// "shipped, tested reasoning engine that no user utterance can reach".
//
// WHY `report`, AND NOT `recommend`/`explain`.
// The three executable verbs are not interchangeable; each is defined by the parameters
// it can honestly be given (handlers/food-intelligence-read-handler.ts):
//
//   recommend {scope, slug}            — needs a canonical benefit/nutrient slug
//   explain   {scope, slug, foodSlug}  — needs that PLUS a specific food
//   report    {}                       — needs only the caller's own authenticated id
//
// Neither target utterance names a benefit or a nutrient. Emitting `recommend` would
// therefore require the resolver to INVENT a slug — precisely the fabrication BENCH3
// refused for the analyser (§3.2 there), and precisely what the handler's own honest-gap
// contract exists to prevent. `report` needs no slug: FI4's Food Opportunity Engine reads
// the caller's OWN planner, pantry and shopping activity and returns cited, prioritised,
// deterministic Food Opportunities — "what could you add?" — which is exactly the question
// both utterances ask. The benchmark's own expectation table agrees: it aliases BOTH
// `uplift-engine` (ND-059) and `meal-uplift` (CG-087) onto `food-intelligence` explicitly
// "because Food Intelligence owns opportunity-engine.ts, the uplift/opportunity surfacing
// engine" (server/tests/benchmark/expectations.ts).
//
// SAFETY — the two invariants these matchers must not break:
//
//  1. READ-ONLY. `report` is in READ_ONLY_VERBS (permissions.ts), so `confirmationFor()`
//     returns "none" and no confirmation round-trip is skipped. food-intelligence is
//     `capabilityClass: "read-only"` with NO write path (Rule FI1). INTA1 §8.1's standing
//     constraint — that `detectWriteIntent`'s advisory-frame escape hatch ("can I ADD…",
//     ND-059) is safe only while no WRITE verb is resolver-reachable — therefore still
//     holds unchanged. This is the reason `report` is safe where `add` would not be.
//
//  2. ONE DELIVERY PATH. `opportunity-delivery` (OD1) sits ABOVE this producer and adds
//     duplicate-delivery prevention over the same `food-intelligence · report` output
//     (opportunity-delivery/framework.ts header). It has no resolver matcher, so exactly
//     one path to those opportunities exists today: this one. If a future workstream ever
//     adds OPPORTUNITY_DELIVERY_MATCHERS, these two matchers MUST be revisited so the two
//     never co-fire on one turn — that is the "double delivery path" INT42's
//     test-intelligence-capability-composition.ts §2 warns against, and it is not reopened
//     here because no opportunity-delivery intent is emitted.
//
// Both matchers are deliberately narrow (an uplift NOUN, or an explicit "make X healthier"
// frame) so they cannot poach a neighbouring capability's questions. In particular PL-028
// ("Where can I add more vegetables … this week?") names no uplift noun and keeps its
// planner route untouched.
// ---------------------------------------------------------------------------

function foodOpportunityReport(confidence: number, mealName?: string): ResolvedIntent {
  return {
    capability: "food-intelligence",
    verb: "report",
    parameters: mealName ? { mealName } : {},
    confidence,
  };
}

// ---------------------------------------------------------------------------
// COMP1 — Food Comparison: verb `compare` (Food Comparison Engine)
//
// Named-items comparison questions route to food-intelligence:compare with the
// two item strings as parameters — everything else (identity resolution, scan-
// history matching, evidence, honest gaps) belongs to the Comparison Engine,
// never to this resolver (the resolver derives parameters from the utterance
// alone and may not read storage).
//
// GUARDS. cleanComparisonItem rejects captures that are not plausibly a named
// food/product: demonstratives and pronouns ("these two products" — that form
// stays with the analyser's PR-067 matcher and its honest gap), question words,
// and other capabilities' domain nouns ("compare my shopping list to my
// pantry" keeps its INT33 compound route). `compare` is in the capability's
// supportedIntents (COMP1) and in READ_ONLY_VERBS (permissions.ts), so the
// VALIDATE gate admits it and no confirmation round-trip is skipped.
// ---------------------------------------------------------------------------

const COMPARISON_ITEM_STOPWORDS =
  /\b(?:these|those|this|that|them|they|it|which|what|who|me|you|us|tell|say|two|both|products?|items?|options?|things?|ones?|list|lists|pantry|planner|week|diary|meals?|recipes?|shopping|basket|household)\b/i;

/** Strip a trailing "…and tell me which is better/healthier" style clause. */
function stripComparisonTrailer(u: string): string {
  return u.replace(
    /[,;:–—-]?\s*(?:and\s+)?(?:tell\s+me\s+|say\s+)?which\s+(?:one\s+)?is\s+(?:better|healthier|best)\b[^]*$/i,
    "",
  );
}

/** Normalise one captured comparison item; null when it is not a plausible named item. */
function cleanComparisonItem(raw: string): string | null {
  const item = raw
    .trim()
    .replace(/^(?:a|an|the|some|my|our)\s+/i, "")
    .replace(/[?.!,;:]+$/, "")
    .trim()
    .toLowerCase();
  if (!item || item.length > 40) return null;
  if (COMPARISON_ITEM_STOPWORDS.test(item)) return null;
  return item;
}

function foodComparison(rawA: string, rawB: string, confidence: number): ResolvedIntent | null {
  const a = cleanComparisonItem(rawA);
  const b = cleanComparisonItem(rawB);
  if (!a || !b || a === b) return null;
  return {
    capability: "food-intelligence",
    verb: "compare",
    parameters: { items: [a, b] },
    confidence,
  };
}

// ---------------------------------------------------------------------------
// Food Intelligence — verb `read`: one named nutrient's live amount for one
// named food ("how many calories does a peach have?" / "how much protein is
// in salmon?"). Routes to food-intelligence/read, NOT nutrition-knowledge/read:
// the figure comes from server/lib/usda-whole-food-service.ts (USDA FoodData
// Central, live, a curated slug allowlist — FOODUI12/14/15/16), which is NOT
// an editorial claim and carries no reviewedAt gate. COMP1's Comparison Engine
// already reads this same source at this same (ungated) trust level; this is
// the single-food counterpart to that, not a new trust decision. Nutrition /
// Knowledge's claim-reviewed registry (KNOW5/Rule KC9) answers a different
// question — "is this food a notable source of X" — and must not be asked to
// answer "how much X does this food contain", which it was never built to.
//
// 2026-11-30 (live-caught) — "How many calories does a peach have?" fell to
// the generic fallback: no food-detail matcher named a single nutrient, and
// "calories" was missing from KNOWN_NUTRIENT_TERMS besides. The screenshot
// that caught this (39 kcal/100g, raw) was never unavailable to THA — it was
// unreachable by this exact phrasing, and by the correct source for it.
// ---------------------------------------------------------------------------

const HIGHLIGHT_NUTRIENT_ALIASES: Readonly<Record<string, string>> = {
  calorie: "calories", calories: "calories", kcal: "calories", energy: "calories",
  protein: "protein", proteins: "protein",
  carb: "carbs", carbs: "carbs", carbohydrate: "carbs", carbohydrates: "carbs",
  fat: "fat", fats: "fat",
  fibre: "fibre", fiber: "fibre",
  sugar: "sugar", sugars: "sugar",
  "vitamin k": "vitaminK", "vitamin c": "vitaminC", "vitamin a": "vitaminA",
  "vitamin e": "vitaminE", "vitamin b6": "vitaminB6",
  folate: "folate", "folic acid": "folate",
  calcium: "calcium", potassium: "potassium", iron: "iron", magnesium: "magnesium",
  zinc: "zinc", sodium: "sodium", phosphorus: "phosphorus", manganese: "manganese",
  copper: "copper",
  "beta carotene": "betaCarotene", "beta-carotene": "betaCarotene", betacarotene: "betaCarotene",
  lutein: "luteinZeaxanthin", zeaxanthin: "luteinZeaxanthin",
};

function normalizeHighlightNutrient(raw: string): string | null {
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return HIGHLIGHT_NUTRIENT_ALIASES[key] ?? null;
}

function foodNutrientAmountRead(nutrientTerm: string, foodEntity: string, confidence: number): ResolvedIntent | null {
  const highlightNutrient = normalizeHighlightNutrient(nutrientTerm);
  const foodSlug = toSlug(foodEntity);
  if (!highlightNutrient || !foodSlug) return null;
  return {
    capability: "food-intelligence",
    verb: "read",
    parameters: { foodSlug, highlightNutrient },
    confidence,
  };
}

const FOOD_INTELLIGENCE_MATCHERS: Matcher[] = [
  // 2026-11-21 (owner-reported): "how can I reduce processed food in our diet?" — a
  // real question with no specific food/benefit slug, routed instead to
  // nutrition-knowledge/explain (which needs one) and gapped. food-intelligence/report
  // already surfaces exactly this signal (opportunity-engine.ts's
  // `identifyShoppingLessProcessedOpportunities`, the WS9-curated less-processed-option
  // generator) from the household's OWN shopping list — not a generic lecture.
  (u) => {
    if (!/\b(?:reduce|less|fewer|cut\s+(?:down\s+on|out)|eat\s+less)\s+(?:processed|ultra-?processed)\b/i.test(u)) return null;
    return foodOpportunityReport(0.86);
  },

  // BENCH4 (ND-059): "what simple nutrition boosts can I add this week?"
  // Requires an uplift NOUN (boost/uplift/upgrade/win) qualified by nutrition, or the
  // verb form "boost my nutrition". A bare "add more vegetables" (PL-028) carries no
  // uplift noun and is left to the planner, whose week scan is what that question means.
  (u) => {
    const upliftNoun =
      /\b(?:nutrition(?:al)?|nutrient|health(?:y|ier)?)\s+(?:boosts?|uplifts?|upgrades?|improvements?|wins?)\b/i.test(u);
    const upliftVerb = /\bboost\s+(?:the\s+|my\s+|our\s+)?(?:nutrition|nutrients?|goodness)\b/i.test(u);
    if (!upliftNoun && !upliftVerb) return null;
    return foodOpportunityReport(0.88);
  },

  // BENCH4 (CG-087): "help me make this meal healthier without making it boring."
  // Demonstrative/possessive-anchored so a general food-knowledge question ("is white
  // bread always bad?", FK-080) cannot acquire an uplift route from the word "healthier".
  (u) => {
    if (!/\bmak(?:e|ing)\s+(?:this|that|the|my|our|it)\s+(?:meal|dish|recipe|dinner|lunch|breakfast|supper)?\s*(?:healthier|more\s+nutritious|more\s+balanced)\b/i.test(u)) return null;
    return foodOpportunityReport(0.87);
  },

  // AFI-NAMED (2026-11-21, owner-reported): the matcher above only fires for a GENERIC
  // possessive ("make my meal/dish/dinner healthier") — it requires the noun after
  // my/our/this/that to be one of that fixed list, so it never captures the actual words.
  // A caller naming a specific recipe ("make my lasagne healthier", "how do I make our
  // mac and cheese more nutritious") fell through with NO route at all, because the
  // literal food name sits exactly where that matcher expects nothing or one of its fixed
  // nouns. This captures that name and passes it through so the handler can look it up
  // against the household's OWN cookbook (opportunity-engine.ts
  // `identifyNamedMealUpliftOpportunity`) instead of the ambient week scan — same engine,
  // same evidence discipline, now addressable by name.
  (u) => {
    const m = u.match(
      /\bmak(?:e|ing)\s+(?:my|our|this|that|the)\s+([a-z][a-z'\- ]{1,40}?)\s+(?:healthier|more\s+nutritious|more\s+balanced|better)\b/i,
    );
    if (!m) return null;
    const name = m[1].trim();
    // The generic nouns are already owned by the matcher above — only a REAL name reaches here.
    if (/^(?:meal|dish|recipe|dinner|lunch|breakfast|supper)$/i.test(name)) return null;
    return foodOpportunityReport(0.86, name);
  },

  // AFI-NAMED (2026-11-21): "any healthier swap for my lasagne?" / "simply better choices
  // for our fish pie" — the "swap/boost for X" frame, distinct from the "make X healthier"
  // frame above. Same named-cookbook-lookup destination.
  (u) => {
    const m = u.match(
      /\b(?:healthier|better)\s+swap\s+for\s+(?:my|our|the)\s+([a-z][a-z'\- ]{1,40}?)[?.!]?\s*$/i,
    ) ?? u.match(/\bsimply\s+better\s+(?:choice|choices)\s+for\s+(?:my|our|the)?\s*([a-z][a-z'\- ]{1,40}?)[?.!]?\s*$/i);
    if (!m) return null;
    return foodOpportunityReport(0.86, m[1].trim());
  },

  // 2026-11-11 (owner-reported): "what nutrients are missing from a balanced diet
  // this week?" had NO route at all — not even a wrong one. `opportunity-delivery`
  // sits ABOVE this producer purely as a dedup layer with no resolver matcher of
  // its own (INT42 "one delivery path" invariant, see the block comment above);
  // the SAME underlying FI4 engine this file already routes uplift/healthier
  // questions to also computes a diet-pattern-independent `nutrition-balance-gap`
  // opportunity (opportunity-engine.ts `identifyNutritionBalanceOpportunities`) —
  // it needed a route here, not a second delivery path through opportunity-delivery.
  // Deliberately keyed on "nutrient(s)...missing" or "balance/balanced" paired with
  // "diet"/"nutrition"/"week", so a bare "is this healthy?" (food-knowledge) or a
  // bare "add more vegetables" (PL-028, the planner's own week scan) stays
  // untouched — neither carries this specific pairing.
  (u) => {
    const nutrientsMissing = /\bnutrients?\b[^.?!]{0,20}\bmissing\b/i.test(u) || /\bmissing\b[^.?!]{0,20}\bnutrients?\b/i.test(u);
    const nutritionBalanceGap =
      /\bbalanced?\b[^.?!]{0,20}\b(?:diet|nutrition)\b/i.test(u) ||
      /\b(?:diet|nutrition)\b[^.?!]{0,20}\bbalanced?\b/i.test(u) ||
      /\bnutrition(?:al)?\s+(?:balance|gaps?)\b/i.test(u) ||
      /\bnutrients?\s+gaps?\b/i.test(u);
    if (!nutrientsMissing && !nutritionBalanceGap) return null;
    return foodOpportunityReport(0.87);
  },

  // COMP1: "compare cheddar and brie" / "compare butter with margarine"
  // Named-items form only. Demonstrative/pronoun captures ("these two products") are
  // rejected by cleanComparisonItem, leaving the analyser's PR-067 matcher to own that
  // form (it gaps honestly — no named items means nothing the comparison engine could
  // resolve). Domain nouns (list/pantry/planner/…) are likewise rejected so the INT33
  // cross-domain compounds keep their questions.
  (u) => {
    const scrubbed = stripComparisonTrailer(u);
    const m = scrubbed.match(/\bcompare\s+(.+?)\s+(?:and|vs\.?|versus|with|against|to)\s+(.+?)\s*$/i);
    if (!m) return null;
    return foodComparison(m[1], m[2], 0.87);
  },

  // COMP1: "which is better, oat milk or cow's milk?" / "which is healthier: X or Y"
  (u) => {
    const m = u.match(/\bwhich\s+(?:one\s+)?is\s+(?:better|healthier|the\s+(?:better|healthier)\s+(?:choice|option))\s*[,:;–—-]?\s*(.+?)\s+or\s+(.+?)[?.!]?\s*$/i);
    if (!m) return null;
    return foodComparison(m[1], m[2], 0.87);
  },

  // COMP1: "is greek yoghurt healthier than regular yoghurt?"
  (u) => {
    const m = u.match(/\bis\s+(.+?)\s+(?:better|healthier|a\s+(?:better|healthier)\s+(?:choice|option))\s+than\s+(.+?)[?.!]?\s*$/i);
    if (!m) return null;
    return foodComparison(m[1], m[2], 0.87);
  },

  // COMP1: bare "salmon vs mackerel" — whole-utterance anchored so "vs" in a longer
  // sentence cannot hijack an unrelated question.
  (u) => {
    const m = u.match(/^\s*(.+?)\s+(?:vs\.?|versus)\s+(.+?)[?.!]?\s*$/i);
    if (!m) return null;
    return foodComparison(m[1], m[2], 0.85);
  },

  // "how many calories does a peach have?" / "how much protein is in salmon?" /
  // "how many calories are in a banana?" — narrowed to a known nutrient alias
  // (HIGHLIGHT_NUTRIENT_ALIASES) so this cannot poach an unrelated "how many/much
  // X does Y have" question (e.g. "how many meals are in my cookbook" — "meals"
  // is not a nutrient alias, foodNutrientAmountRead returns null, this declines).
  (u) => {
    const m = u.match(/\bhow\s+(?:many|much)\s+(.+?)\s+(?:does\s+(.+?)\s+have|(?:are|is)\s+(?:there\s+)?in\s+(.+?))[\?.]?\s*$/i);
    if (!m) return null;
    const foodEntity = m[2] ?? m[3];
    if (!foodEntity) return null;
    return foodNutrientAmountRead(m[1], foodEntity, 0.85);
  },
];

// ---------------------------------------------------------------------------
// COMP2 — Natural Conversation
//
// Every matcher above answers a QUESTION. Households do not only ask questions:
// they state a situation and expect the other party to work out what follows.
// "We've got half a cauliflower", "the kids don't fancy chicken", "we've only
// got £30 left" carry no interrogative, no capability noun and no verb the
// resolver knew, so before COMP2 all three collapsed to the INT35 no-route
// ("I'm not sure I understood that").
//
// COMP2 adds NOTHING but matchers. No new capability, no new verb, no new
// engine, no conversation state, no knowledge store. Each conversational shape
// is mapped onto the SAME (verb × capability) pairs the registry already
// executes, and every parameter is derived from the utterance alone — the
// resolver still never reads storage and never invents an entity.
//
// FOUR SHAPES, and the honest route each one has:
//
//   1. INGREDIENT ON HAND — "we've got half a cauliflower"
//      → meal-discovery · search { query: <ingredient> }  (matches meal
//        ingredients: meal-discovery-engine.ts matchesMeal)
//      + pantry-discovery · search { query: "" }          (what else is in)
//
//   2. DISLIKE / EXCLUSION — "the kids don't fancy chicken"
//      → planner-discovery · search { query: <food> }     (where it is planned)
//      + household-discovery · search { query: "" }       (who "the kids" are)
//      NOT meal-discovery: there is no query that means "anything but chicken",
//      and inventing the food they DO want is exactly the fabrication the
//      platform forbids. The plan is searched for the food that was named.
//
//   3. BUDGET — "can we eat cheaply this week?" / "we've only got £30 left"
//      → shopping · read { scope: "basket" }              (the ONLY priced view)
//      + planner · read                                   (only with a week signal)
//      THA owns no budget store. The £30 is never persisted, never echoed back as
//      a stored fact, and never passed as a parameter no handler reads: it is a
//      signal that the priced basket is the relevant grounding, nothing more.
//      When nothing is priced, shopping-read-handler.ts returns its honest gap.
//
//   4. TIME / EFFORT PRESSURE — "I need something quick tonight"
//      → meal-discovery · search { query: "quick" | "easy" }
//      Speed and effort words are normalised onto the two terms the stored data
//      actually carries (meal names and MealTemplate.styleTags). This is query
//      normalisation, the same thing toSlug() does for foods — the handler still
//      searches honestly and returns matches or an empty result.
//
// EVERY verb emitted here is `search` or `read`, both in READ_ONLY_VERBS
// (permissions.ts), so confirmationFor() returns "none" and no confirmation
// round-trip is skipped. COMP2 opens no write path — INTA1 §8.1's standing
// constraint on detectWriteIntent's advisory-frame escape hatch still holds.
//
// CLARIFICATION (see CONVERSATIONAL_CLARIFIERS below) is reserved for the two
// shapes that are recognisable but carry no groundable entity at all. It is
// never used where a capability can honestly be searched.
// ---------------------------------------------------------------------------

/**
 * Statement frames are anchored to the START of the utterance (after an optional
 * discourse marker). This is the guard that keeps "do I have flour in my pantry"
 * — a question owned by pantry-discovery — from being read as a possession
 * statement because it happens to contain the substring "I have".
 */
const STATEMENT_START = String.raw`^\s*(?:(?:so|well|ok|okay|right|erm|um|hey)[,\s]+)?`;

/** "we've got X" / "we got X" / "I've only got X" / "I have got X". */
const ON_HAND_GOT_FRAME = new RegExp(
  STATEMENT_START + String.raw`(?:we|i)(?:['’]ve|\s+have|\s+had)?\s+(?:only\s+|just\s+|still\s+)*got\s+(.+)$`,
  "i",
);

/** "we have half a cauliflower" / "I've some leftover rice" (no "got"). */
const ON_HAND_HAVE_FRAME = new RegExp(
  STATEMENT_START + String.raw`(?:we|i)(?:['’]ve|\s+have)\s+(?:only\s+|just\s+|still\s+)*(?!got\b)(.+)$`,
  "i",
);

/** "there's chicken in the fridge" / "there are peas in the freezer". */
const ON_HAND_THERES_FRAME = new RegExp(
  STATEMENT_START + String.raw`there(?:['’]s|\s+is|\s+are)\s+(.+?)\s+in\s+the\s+(?:fridge|freezer|pantry|cupboard|larder)\b`,
  "i",
);

/** Quantity and partitive words that precede a named food in natural speech. */
const QUANTITY_PREFIX =
  /^(?:(?:about|around|roughly|maybe)\s+)?(?:(?:a|an|the|some|any|lots\s+of|loads\s+of|plenty\s+of|couple\s+of|few|two|three|four|half(?:\s+a|\s+an)?|bit\s+of|little|leftover|left[\s-]?over|spare|extra|last|remaining|frozen|fresh)\s+)+/i;

/** Container nouns: "a bag of frozen peas" → "frozen peas". */
const CONTAINER_PREFIX =
  /^(?:bag|packet|pack|tin|can|jar|box|bunch|head|block|tub|carton|punnet|bottle|handful|portion|serving|piece|slice|chunk|lump)s?\s+of\s+/i;

/** Trailing clauses that qualify possession rather than name the food. */
const ON_HAND_TRAILER = new RegExp(
  String.raw`\s+(?:left(?:\s+over)?|leftover|going\s+(?:spare|off|begging)|spare|to\s+use\s+up|that\s+needs?\s+using|` +
    String.raw`in\s+(?:the|my|our)\s+(?:fridge|freezer|pantry|cupboard|larder|kitchen|house|home)|at\s+home|` +
    String.raw`for\s+(?:dinner|tea|lunch|supper|breakfast|tonight|tomorrow)|tonight|tomorrow|today|this\s+week)\b[^]*$`,
  "i",
);

/**
 * Terms that are never a named food: pronouns, vague quantities, other
 * capabilities' domain nouns, and profile/household facts that must not be
 * mistaken for an ingredient ("I have a nut allergy" is not a cooking request).
 */
const CONVERSATIONAL_STOPWORD =
  /\b(?:it|that|this|them|they|those|these|anything|something|nothing|much|lots|loads|enough|time|money|budget|cash|idea|ideas|clue|plan|planner|list|basket|week|weekend|dinner|lunch|breakfast|tea|supper|food|foods|meal|meals|recipe|recipes|ingredients?|allerg(?:y|ies|ic)|intolerances?|coeliac|vegan|vegetarian|guests?|people|kids|children|everyone|nobody)\b/i;

/** Vague possessions that name no food — the one case worth a clarifying question. */
const VAGUE_ON_HAND =
  /^(?:some(?:thing)?|a\s+bit|a\s+few\s+bits|bits(?:\s+and\s+(?:bobs|pieces))?|stuff|things|leftovers?|odds\s+and\s+ends|not\s+much)(?:\s+left(?:\s+over)?|\s+in)?$/i;

/**
 * A quantity word left standing alone once its prefixes are stripped: "we've got
 * some (left over)" reduces to "some", which is a quantity, not a food. Searching
 * meal-discovery for "some" would match arbitrary ingredients by substring — the
 * fabrication this guard exists to prevent. Such captures produce no intent, and
 * the vague-possession clarifier asks which ingredient is meant.
 */
const BARE_QUANTITY_TERM =
  /^(?:some|any|bit|bits|stuff|things?|leftovers?|odds|ends|lot|lots|loads|few|much|extra|spare|more|less|left)$/i;

/** Take the first clause only: "half a cauliflower, what can we make?" → "half a cauliflower". */
function firstClause(raw: string): string {
  const cut = raw.search(/[,;:!?]|\.|…|\s+[–—-]\s+/);
  const clause = cut > 0 ? raw.slice(0, cut) : raw;
  return clause.split(/\s+(?:and|plus|&|with)\s+/i)[0];
}

/**
 * Normalise a conversational possession/exclusion capture to a single named food,
 * or null when the capture is not plausibly one. Null means "emit no intent" —
 * never "guess an intent", and never "invent a food".
 */
function cleanFoodTerm(raw: string): string | null {
  let s = firstClause(raw).trim().toLowerCase();
  s = s.replace(ON_HAND_TRAILER, "");
  s = s.replace(QUANTITY_PREFIX, "").replace(CONTAINER_PREFIX, "").replace(QUANTITY_PREFIX, "");
  s = s.replace(/^[^a-z]+/, "").replace(/[^a-z]+$/, "").trim();
  if (!s || s.length > 32) return null;
  if (/[0-9£$€]/.test(s)) return null;
  if (BARE_QUANTITY_TERM.test(s)) return null;
  if (CONVERSATIONAL_STOPWORD.test(s)) return null;
  if (s.split(/\s+/).length > 3) return null;
  return s;
}

/** The possession capture for this utterance, before cleaning. Null when no frame matched. */
function onHandCapture(u: string): string | null {
  const m =
    u.match(ON_HAND_THERES_FRAME) ?? u.match(ON_HAND_GOT_FRAME) ?? u.match(ON_HAND_HAVE_FRAME);
  return m?.[1] ?? null;
}

/**
 * INGREDIENT ON HAND — "we've got half a cauliflower".
 * Multi-intent by nature: the food they named is searched for meals, and the
 * pantry is read so the answer can honestly say what else is in. Only the FIRST
 * named ingredient is searched — meal-discovery takes one query string, and
 * "cauliflower and rice" matches no stored ingredient (matchesMeal uses includes).
 */
const ON_HAND_COMPOUND: CompoundMatcher = (u) => {
  const capture = onHandCapture(u);
  if (capture === null) return null;
  const food = cleanFoodTerm(capture);
  if (!food) return null;
  return [
    { capability: "meal-discovery",   verb: "search", parameters: { query: food }, confidence: 0.84 },
    { capability: "pantry-discovery", verb: "search", parameters: { query: "" },   confidence: 0.80 },
  ];
};

// ---------------------------------------------------------------------------
// DISLIKE / EXCLUSION
// ---------------------------------------------------------------------------

/** Who is doing the disliking, when the subject is someone other than the speaker. */
const HOUSEHOLD_SUBJECT =
  /\b(?:the|my|our)\s+(?:kids?|children|boys|girls|little\s+ones|family|twins|son|daughter|partner|husband|wife)\b|\b(?:everyone|everybody|nobody|no[\s-]?one)\b/i;

/** "don't fancy chicken" / "won't eat fish". */
const DISLIKE_NEGATED_VERB =
  /\b(?:don['’]?t|do\s+not|doesn['’]?t|does\s+not|won['’]?t|will\s+not)\s+(?:really\s+|much\s+)?(?:fancy|like|want|eat|touch|go\s+for|feel\s+like)\s+(.+)$/i;

/** "aren't keen on fish" / "not in the mood for pasta". */
const DISLIKE_NEGATED_ADJ =
  /\b(?:aren['’]?t|are\s+not|isn['’]?t|is\s+not|not)\s+(?:really\s+)?(?:keen\s+on|into|in\s+the\s+mood\s+for|fussed\s+about|bothered\s+about)\s+(.+)$/i;

/** "the kids hate broccoli" / "we're sick of pasta". */
const DISLIKE_POSITIVE_VERB =
  /\b(?:hates?|can['’]?t\s+stand|sick\s+of|fed\s+up\s+(?:with|of)|bored\s+of|tired\s+of|had\s+enough\s+of)\s+(.+)$/i;

/**
 * "nobody wants fish" — the negation is carried by the SUBJECT, not the verb, so
 * the verb is positive and none of the three rules above sees it. Restricted to
 * inherently-negative subjects: "everyone wants fish" must never reach here.
 */
const DISLIKE_NEGATIVE_SUBJECT =
  /\b(?:nobody|no\s?-?\s?one|none\s+of\s+(?:them|us))\s+(?:really\s+)?(?:wants?|likes?|fancies|fancy|eats?|will\s+eat|would\s+eat)\s+(.+)$/i;

interface DislikeCapture {
  /** Raw text following the dislike verb — not yet validated as a food. */
  readonly capture: string;
  /** Whether the disliking party is the household or the speaker. */
  readonly subject: "household" | "self";
}

/**
 * The dislike rules, most specific first. `subject` is fixed where the rule's own
 * subject determines it; otherwise it is read from the text preceding the match.
 */
const DISLIKE_RULES: ReadonlyArray<{ readonly re: RegExp; readonly subject?: "household" }> = [
  { re: DISLIKE_NEGATIVE_SUBJECT, subject: "household" },
  { re: DISLIKE_NEGATED_VERB },
  { re: DISLIKE_NEGATED_ADJ },
  { re: DISLIKE_POSITIVE_VERB },
];

/**
 * Locate a dislike statement and decide who it is about. Null when none is present,
 * and null when a rule matched but the subject is neither the household nor the
 * speaker ("the dog won't eat chicken") — an unrecognised subject is left unrouted
 * rather than attributed to someone the platform has no record of.
 */
function dislikeCapture(u: string): DislikeCapture | null {
  for (const rule of DISLIKE_RULES) {
    const m = u.match(rule.re);
    if (!m?.[1] || m.index === undefined) continue;
    if (rule.subject) return { capture: m[1], subject: rule.subject };
    const before = u.slice(0, m.index);
    if (HOUSEHOLD_SUBJECT.test(before)) return { capture: m[1], subject: "household" };
    if (/\b(?:i|we)\b/i.test(before)) return { capture: m[1], subject: "self" };
    return null;
  }
  return null;
}

/**
 * DISLIKE / EXCLUSION — "the kids don't fancy chicken".
 * The named food is searched IN THE PLAN (where does it appear, so it can be
 * swapped), and — when the subject is the household — the household is read so
 * the answer can name who is meant and what their recorded preferences are.
 * Nothing here proposes a replacement: the platform has no honest query for
 * "anything but chicken", and the swap belongs to the user, not the resolver.
 */
const DISLIKE_COMPOUND: CompoundMatcher = (u) => {
  const found = dislikeCapture(u);
  if (!found) return null;
  const food = cleanFoodTerm(found.capture);
  if (!food) return null;
  const plannerSearch: ResolvedIntent = {
    capability: "planner-discovery",
    verb: "search",
    parameters: { query: food },
    confidence: 0.85,
  };
  if (found.subject === "self") return [plannerSearch];
  return [
    plannerSearch,
    { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.83 },
  ];
};

// ---------------------------------------------------------------------------
// BUDGET
// ---------------------------------------------------------------------------

const MONEY_AMOUNT = /£\s?\d+(?:[.,]\d{1,2})?|\b\d+\s*(?:pounds?|quid)\b/i;

const CHEAP_SIGNAL =
  /\b(?:cheap(?:ly|er|est)?|budget|save\s+money|saving\s+money|keep\s+(?:the\s+)?(?:costs?|bill|spending)\s+down|food\s+bill|spend\s+less|afford|affordable|frugal|economical|inexpensive)\b/i;

/** A cheapness word only means "food budget" alongside a food/shopping context. */
const BUDGET_FOOD_CONTEXT =
  /\b(?:eat|eating|food|meals?|dinners?|shop|shopping|groceries|grocery|cook|cooking|week|list|basket|spend)\b/i;

/** A week/plan signal justifies reading the plan alongside the priced basket. */
const BUDGET_WEEK_SIGNAL = /\b(?:this\s+week|next\s+week|the\s+week|week|plan(?:ner|ned)?|meals?|dinners?)\b/i;

/**
 * BUDGET — "can we eat cheaply this week?" / "we've only got £30 left".
 * The basket is the only view in the platform that carries stored prices, so it
 * is the only honest grounding for a money question. The amount itself is never
 * stored, never treated as a known budget, and never passed to a handler.
 *
 * The week is READ, not SEARCHED. planner-discovery matches a query as a substring
 * of a meal name (planner-discovery-engine.ts), and a budget utterance names no
 * meal — a search for "can we eat cheaply this week?" could never match anything,
 * yet would still let the fallback claim the meal plan had been searched. The
 * planner read returns the week's actual entries, which is what a question about
 * eating cheaply this week needs. Parameters mirror PLANNER_MATCHERS exactly: the
 * active week when the surface supplied one, otherwise {} — the planner handler
 * names the identifier it needs rather than the resolver inventing a week.
 */
const BUDGET_COMPOUND: CompoundMatcher = (u, lower, hints) => {
  const budgetish = MONEY_AMOUNT.test(u) || (CHEAP_SIGNAL.test(u) && BUDGET_FOOD_CONTEXT.test(lower));
  if (!budgetish) return null;
  const intents: ResolvedIntent[] = [
    { capability: "shopping", verb: "read", parameters: { scope: "basket" }, confidence: 0.84 },
  ];
  if (BUDGET_WEEK_SIGNAL.test(lower)) {
    intents.push({
      capability: "planner",
      verb: "read",
      parameters: hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId }
        : {},
      confidence: 0.82,
    });
  }
  return intents;
};

// ---------------------------------------------------------------------------
// TIME / EFFORT PRESSURE
// ---------------------------------------------------------------------------

const SPEED_SIGNAL =
  /\b(?:quick(?:ly|er|est)?|fast|speedy|in\s+a\s+(?:hurry|rush)|no\s+time|not\s+got\s+much\s+time|haven['’]?t\s+got\s+(?:much\s+)?time|short\s+on\s+time|(?:15|20|30)\s*min(?:ute)?s?|half\s+an\s+hour)\b/i;

const EFFORT_SIGNAL =
  /\b(?:easy|simple|low[\s-]effort|minimal\s+effort|fuss[\s-]?free|no\s+fuss|can['’]?t\s+be\s+bothered|lazy)\b/i;

/** A speed word is only a meal request alongside an eating/cooking frame. */
const TIME_MEAL_FRAME =
  /\b(?:something|anything|dinner|tea|lunch|breakfast|supper|meals?|cook|make|eat|tonight|this\s+evening)\b/i;

const CONVERSATIONAL_MATCHERS: Matcher[] = [
  // COMP2: "I need something quick tonight." / "something easy for tea."
  // Speed and effort words are normalised onto "quick" / "easy" — the terms the
  // stored meal names and MealTemplate.styleTags actually carry.
  (u, lower) => {
    const speed = SPEED_SIGNAL.test(u);
    const effort = EFFORT_SIGNAL.test(u);
    if (!speed && !effort) return null;
    if (!TIME_MEAL_FRAME.test(lower)) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: speed ? "quick" : "easy" },
      confidence: 0.84,
    };
  },
];

// ---------------------------------------------------------------------------
// COMP2 — clarification
//
// A clarifier fires ONLY for an utterance whose shape is understood but which
// names no entity any capability could be searched for. It never runs alongside
// a route: resolve() discards a pending clarification the moment any matcher
// produced an utterance-derived intent, because a question the platform can
// answer must be answered, not asked back.
//
// The prompt is carried on the always-on profile intent as
// gap { kind: "needs-clarification" } — the same carrier INT35 already uses for
// gap { kind: "unknown" }. The gateway (conversation-gateway.ts) excludes gapped
// intents from `queryable`, so the turn classifies "no-route" and turn-fallback.ts
// voices the prompt verbatim in place of the generic rephrase message.
// ---------------------------------------------------------------------------

type ClarificationMatcher = (utterance: string, lower: string) => string | null;

const CONVERSATIONAL_CLARIFIERS: ClarificationMatcher[] = [
  // "We've got some left over" — a possession statement naming no food.
  (u) => {
    const capture = onHandCapture(u);
    if (capture === null) return null;
    if (cleanFoodTerm(capture) !== null) return null;
    if (!VAGUE_ON_HAND.test(firstClause(capture).trim().replace(/[.…!?]+$/, ""))) return null;
    return "What have you got in? Name the ingredient and I'll look for meals that use it.";
  },

  // "The kids don't fancy it" — an exclusion naming no food.
  (u) => {
    const found = dislikeCapture(u);
    if (!found) return null;
    if (cleanFoodTerm(found.capture) !== null) return null;
    const bare = firstClause(found.capture).trim().replace(/[.…!?]+$/, "").toLowerCase();
    if (!/^(?:it|that|this|them|those|these|much)$/.test(bare)) return null;
    return "Which food is that? Name it and I can check where it appears in your meal plan.";
  },
];

// ---------------------------------------------------------------------------
// Meal Discovery (INT26) — cross-source recipe discovery
// Routes to "meal-discovery" so the engine can fan out across personal library,
// THA system meals, meal templates, and (Phase 2) external sources in one pass.
// ---------------------------------------------------------------------------

/**
 * INT35 (INT34 G1): temporal qualifiers that mean "something I already ate" —
 * these route meal-noun queries to diary-discovery (history) instead of
 * meal-discovery (recipes to cook).
 */
const PAST_MEAL_QUALIFIER = /\b(?:past|previous|recent|last|earlier|old)\b/i;

const MEAL_DISCOVERY_MATCHERS: Matcher[] = [
  // "find me a recipe for chicken curry"
  (u) => {
    const m = u.match(/\bfind\s+(?:me\s+)?(?:a\s+)?recipe(?:\s+for)?\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.85,
    };
  },

  // "search for a pasta recipe" / "look up chicken dishes"
  (u) => {
    const m = u.match(/\b(?:search\s+for|look\s+up)\s+(?:a\s+)?(.+?)\s+(?:recipe|dish|meal)\b/i);
    if (!m?.[1]) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.82,
    };
  },

  // "find me a chicken curry recipe" / "show me a pasta recipe" / "show me pasta recipes" /
  // "I want a fish pie recipe"  — noun-last phrasing (INT25B F1: most common natural-English form)
  // INT35: plural "recipes" now matches too — "show me pasta recipes" previously fell through.
  (u) => {
    const m = u.match(/\b(?:(?:find|show|give)\s+me\s+(?:a\s+|some\s+)?|i\s+want\s+(?:a\s+)?)(.+?)\s+recipes?\b/i);
    if (!m?.[1]) return null;
    // 2026-11-06 (owner) — cleanFoodTerm, not a raw trim/lowercase: a sentence
    // containing "recipes" (or the sibling matcher's "meals") TWICE forces this
    // non-greedy capture past the first occurrence to the second, e.g. "show me
    // some meals that might be a better fit as I want more protein in my meals
    // next week" captured the entire middle clause as the "query" — a string no
    // meal name or ingredient will ever contain, so meal-discovery silently
    // matched nothing. cleanFoodTerm rejects anything longer than a named food
    // (>3 words), so this matcher now declines rather than searching garbage.
    const food = cleanFoodTerm(m[1]);
    if (!food) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: food },
      confidence: 0.83,
    };
  },

  // INT35: "show me a past meal" / "show me my recent meals" → diary-discovery (already
  // eaten — INT34 G1: "past" implies diary history, not a recipe to discover);
  // "show me a chicken meal" → meal-discovery (terminal noun "meal" without "recipe").
  (u) => {
    const m = u.match(/\b(?:(?:find|show|give)\s+me\s+|i\s+want\s+)(?:a\s+|an\s+|some\s+|my\s+)?(.+?)\s+meals?\b/i);
    if (!m?.[1]) return null;
    const qualifier = m[1].trim();
    if (/^(?:a|an|my|the|some|any|me)$/i.test(qualifier)) return null;
    if (PAST_MEAL_QUALIFIER.test(qualifier)) {
      return {
        capability: "diary-discovery",
        verb: "search",
        parameters: { query: "" },
        confidence: 0.84,
      };
    }
    // 2026-11-06 (owner) — cleanFoodTerm, not a raw qualifier: "meals" appearing
    // twice in one sentence (e.g. "...meals that might be a better fit as I want
    // more protein in my meals next week") forces the non-greedy capture above
    // past the FIRST "meals" to the second, swallowing the whole middle clause as
    // the "qualifier" — unsearchable garbage, never a real food/meal-type term.
    const food = cleanFoodTerm(qualifier);
    if (!food) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: food },
      confidence: 0.80,
    };
  },

  // INT35: bare noun-phrase queries — "pasta meals" / "chicken dishes" / "veggie recipes".
  // Whole-utterance anchor so longer sentences stay with their specific matchers; the
  // qualifier guard rejects articles/pronouns/question words so "my meals" etc. fall through.
  (u) => {
    const m = u.match(/^\s*(?:some\s+|any\s+)?([a-z][a-z\s-]{1,40}?)\s+(?:meals?|recipes?|dishes?)\s*[?.!]?\s*$/i);
    if (!m?.[1]) return null;
    const qualifier = m[1].trim();
    if (/\b(?:my|the|a|an|some|any|what|which|show|find|give|search|look|me)\b/i.test(qualifier)) return null;
    if (PAST_MEAL_QUALIFIER.test(qualifier)) {
      return {
        capability: "diary-discovery",
        verb: "search",
        parameters: { query: "" },
        confidence: 0.76,
      };
    }
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: qualifier.toLowerCase() },
      confidence: 0.72,
    };
  },

  // "what can I cook with chickpeas?" / "what can I make with salmon?"  (INT25B F1)
  (u) => {
    const m = u.match(/\bwhat\s+can\s+i\s+(?:cook|make|do|prepare)\s+with\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.82,
    };
  },

  // "give me something with salmon" / "something with chickpeas"  (INT25B F1)
  (u) => {
    const m = u.match(/\b(?:(?:give|show)\s+me\s+)?something\s+(?:made\s+)?with\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.78,
    };
  },

  // INT35B: "meal ideas" / "dinner ideas" / "recipe ideas" / "healthy dinner ideas".
  // A very common phrasing INT35 left uncovered — "ideas" was in no matcher, so
  // these collapsed to no-route. Captures an optional leading descriptor
  // ("healthy", "vegetarian") as the search query.
  (u) => {
    if (!/\b(?:meal|dinner|lunch|breakfast|recipe|food|cooking)\s+ideas?\b/i.test(u)) return null;
    const d = u.match(/\b([a-z][a-z-]{2,30})\s+(?:meal|dinner|lunch|breakfast|recipe|food)\s+ideas?\b/i);
    const desc = d?.[1] && !/^(?:some|any|give|show|me|for|my|the|a|an|more|new|good)$/i.test(d[1]) ? d[1].toLowerCase() : "";
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: desc },
      confidence: 0.80,
    };
  },

  // INT35B: "ideas for dinner" / "any ideas for lunch tonight" — the inverted form.
  (u) => {
    if (!/\bideas?\s+for\s+(?:dinner|lunch|breakfast|tea|supper|tonight|a\s+meal|meals?)\b/i.test(u)) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: "" },
      confidence: 0.78,
    };
  },

  // INT35B: "what should I cook tonight?" / "what should I make for dinner?" /
  // "what can I eat?" — open recipe suggestion with no ingredient. Guarded so the
  // ingredient form ("what can I cook WITH chickpeas") and the calorie-bounded
  // form ("what can I have UNDER 400 calories", owned by nutrition-discovery) are
  // left to their existing matchers.
  (u) => {
    if (!/\bwhat\s+(?:should|can|could)\s+i\s+(?:cook|make|eat|prepare)\b/i.test(u)) return null;
    if (/\bwith\b/i.test(u)) return null;
    if (/\bunder\s+\d/i.test(u)) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: "" },
      confidence: 0.79,
    };
  },

  // BENCHINT4 (RC1, T2.5) — the interrogative ingredient filter.
  // "Which meals include salmon?" (CB-018). The matchers above cover the IMPERATIVE
  // ("find me a recipe for X") and OPEN ("what can I cook with X") forms; the plain
  // interrogative filter had no matcher in either capability, so the 0.48 `meals`
  // coverage floor decided the turn.
  //
  // The owner is `meal-discovery`, per the ownership contract now recorded on the
  // Capability Registry (`meal-discovery.discoveryOf === "meals"`, capability-registry.ts)
  // and the Meals Capability Card: an ingredient filter carrying NO ownership qualifier is
  // a discovery query. The guard below enforces exactly that boundary — an utterance that
  // does carry the qualifier ("what chicken meals do I have", CB-012) belongs to `meals`
  // and is left to MEALS_MATCHERS, which is why this matcher declines it rather than
  // competing with it.
  (u) => {
    if (/\b(?:do\s+i\s+have|have\s+i\s+got|my\s+(?:meals?|cookbook|recipes?))\b/i.test(u)) return null;
    const m = u.match(/\b(?:which|what)\s+(?:meals?|recipes?|dishes?)\s+(?:include|contain|have|use|feature)\s+(.+?)[?.!]?\s*$/i);
    const query = m?.[1]?.trim();
    if (!query) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: query.toLowerCase() },
      confidence: 0.84,
    };
  },

  // CB-017: "Which meals are the least processed?" / "Which meals are the most whole-food based?"
  // Quality ranking questions route to meal-discovery, not meals (personal cookbook).
  // Guard: exclude nutrition vocabulary to avoid catching nutrient-analysis questions.
  (u) => {
    if (!/\bwhich\s+meals?\s+are\s+the\s+(?:least|most)\s+(?:processed|whole[\s-]?food)/i.test(u)) return null;
    if (/\b(?:nutrition|nutrient|protein|vitamin|calor|fat|carb)\b/i.test(u)) return null;
    return {
      capability: "meal-discovery",
      verb: "search",
      parameters: { query: "whole-food ranking" },
      confidence: 0.86,
    };
  },
];

// ---------------------------------------------------------------------------
// Meals (personal library queries only — explicit "my meals" / "my cookbook")
// Discovery queries (no ownership qualifier) go to meal-discovery above.
// ---------------------------------------------------------------------------

const MEALS_MATCHERS: Matcher[] = [
  // "search my meals for pasta" / "search my cookbook for chicken" / "search my recipes for X"
  (u) => {
    const m = u.match(/\bsearch\s+my\s+(?:meals?|cookbook|recipes?)\s+for\s+(.+?)[\?.]?\s*$/i);
    if (!m?.[1]) return null;
    return {
      capability: "meals",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.88,
    };
  },

  // "do I have any pasta meals?" / "have I got any chicken recipes?" / "do I have chicken dishes?"
  (u) => {
    const m = u.match(/\b(?:do\s+i\s+have|have\s+i\s+got)\s+(?:any\s+)?(.+?)\s+(?:meals?|recipes?|dishes?)\b/i);
    if (!m?.[1]) return null;
    return {
      capability: "meals",
      verb: "search",
      parameters: { query: m[1].trim().toLowerCase() },
      confidence: 0.87,
    };
  },

  // INT35 (INT34 G2): inverted OVS word order — "what pasta meals have I got" /
  // "which chicken recipes do I have" / "pasta meals have I got". Natural British
  // English puts the verb phrase LAST; the matcher above only covered SVO.
  // Week-scoped/planned phrasings ("what meals do I have planned this week") stay
  // with the planner matchers.
  (u) => {
    if (/\b(?:this|next|last)\s+week\b|\bplanned\b/i.test(u)) return null;
    const m = u.match(/\b(?:what|which)?\s*(.+?)\s+(?:meals?|recipes?|dishes?)\s+(?:have\s+i\s+got|do\s+i\s+have)\b/i);
    if (!m?.[1]) return null;
    const q = m[1].replace(/^(?:what|which)\s+/i, "").trim().toLowerCase();
    if (!q || /^(?:what|which|any|some|the|my)$/.test(q)) return null;
    return {
      capability: "meals",
      verb: "search",
      parameters: { query: q },
      confidence: 0.87,
    };
  },

  // INT35: unqualified "what meals have I got" / "which recipes do I have" — the whole
  // library, via the owner's lighter summary projection. Week-scoped phrasings stay
  // with the planner matcher ("what meals do I have this week").
  (u) => {
    if (!/\b(?:what|which)\s+(?:meals?|recipes?|dishes?)\s+(?:have\s+i\s+got|do\s+i\s+have)\b/i.test(u)) return null;
    if (/\b(?:this|next|last)\s+week\b|\bplanned\b/i.test(u)) return null;
    return {
      capability: "meals",
      verb: "read",
      parameters: { scope: "summary" },
      confidence: 0.86,
    };
  },

  // BENCH4 (CB-011): "how many meals are in my cookbook?" / "how many recipes do I have?"
  // Uses the "count" scope (mealCount + breakdown by kind) instead of full "summary"
  // with all meal objects — avoids context-budget truncation on large cookbooks.
  // Week-scoped phrasings stay with the planner matcher.
  (u) => {
    if (!/\bhow\s+many\s+(?:meals?|recipes?|dishes?)\b/i.test(u)) return null;
    if (/\b(?:this|next|last)\s+week\b|\bplanned\b/i.test(u)) return null;
    return {
      capability: "meals",
      verb: "read",
      parameters: { scope: "count" },
      confidence: 0.86,
    };
  },
];

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

const TEMPLATES_MATCHERS: Matcher[] = [
  // "show my meal plan templates" / "show my meal planner templates" / "do I have any templates?"
  (u) => {
    if (!/\b(?:(?:show\s+(?:me\s+)?(?:my\s+)?)?(?:meal\s+plan(?:ner)?\s+)?templates?|my\s+templates?)\b/i.test(u)) return null;
    return {
      capability: "templates",
      verb: "read",
      parameters: { scope: "plan-templates" },
      confidence: 0.80,
    };
  },
];

// ---------------------------------------------------------------------------
// Nutrition Knowledge (generic food concepts, NOT product-specific)
// ---------------------------------------------------------------------------

// Generic food-knowledge concept questions ("What are ultra-processed foods?",
// "Which additives should I pay attention to?") belong with nutrition-knowledge
// (which now has COMP-DET2: encyclopedia fallback + citation-grounded answers), NOT
// analyser (which is scoped to product-specific analysis and score explainability only).
// These matchers route generic concepts to nutrition-knowledge at 0.82 so they beat
// the analyser's generic fallback at 0.78.
//
// Product-specific analyser questions still route to analyser: PR-064 (E621 code),
// PR-065 (why this product scores N), PR-066/070/071 (product assessment), PR-067
// (product comparison). Those remain below, unchanged.

const NUTRITION_KNOWLEDGE_CONCEPT_MATCHERS: Matcher[] = [
  // PR-063: "What are ultra-processed foods?" — generic UPF concept, not a product assessment.
  // Excludes product-specific "is this product UPF" or "this cereal is ultra-processed" by
  // checking that it's NOT demonstrative-anchored ("this"/"that"/"the" + product name).
  (u) => {
    if (!/\b(?:ultra[-. ]?processed|upf)\b/i.test(u)) return null;
    if (/\b(?:this|that|the)\s+(?:product|item|cereal|food|bread|drink|item|brand)\b/i.test(u)) return null;
    return { capability: "nutrition-knowledge", verb: "explain", parameters: {}, confidence: 0.82 };
  },

  // PR-068: "Which additives should I pay attention to?" — generic additive guidance.
  // Not "what additives does this product have" (that's analyser territory).
  (u) => {
    if (!/\b(?:which|what)\s+(?:additives?|e[-. ]?numbers?|ingredients?)\b/i.test(u)) return null;
    if (!/\b(?:should|must|ought|need|important|watch|avoid|focus|attention|pay|look)\b/i.test(u)) return null;
    if (/\b(?:this|that|the)\s+(?:product|item|cereal|food|drink|brand)\b/i.test(u)) return null;
    return { capability: "nutrition-knowledge", verb: "explain", parameters: {}, confidence: 0.82 };
  },

  // PR-069: "Are all E-numbers bad?" — generic concept question, not product analysis.
  // The bare E-number code matcher (E621, E322) stays on analyser at 0.90 for specific lookups.
  (u) => {
    if (!/\b(?:e[-. ]?numbers?|additives?)\b/i.test(u)) return null;
    if (!/\b(?:all|every|any|bad|harmful|safe|okay|dangerous|risky)\b/i.test(u)) return null;
    return { capability: "nutrition-knowledge", verb: "explain", parameters: {}, confidence: 0.82 };
  },

  // PR-072: "What's the difference between NOVA and the THA apple score?" — concept comparison,
  // not a product score. Excludes "why did THIS product get a score" (product-specific analyser).
  (u) => {
    if (!/\b(?:nova|apple\s+score)\b/i.test(u)) return null;
    if (!/\b(?:difference|distinguish|different|separate|compare|versus)\b/i.test(u)) return null;
    if (/\b(?:this|that|the)\s+(?:product|item|cereal|food|drink)\b.*\b(?:score|apple|rating)\b/i.test(u)) return null;
    return { capability: "nutrition-knowledge", verb: "explain", parameters: {}, confidence: 0.82 };
  },
];

// ---------------------------------------------------------------------------
// Analyser
// ---------------------------------------------------------------------------

// The analyser is the platform's sharpest example of the distinction BENCH2's R1 gate
// was built to expose. It is registered and executable — but for exactly ONE operation:
// `read { scope: "additives" }`, the static additives reference table. Its registry entry
// additionally ALLOW-LISTS `explain`, `analyse` and `report`; none of the three has a live
// code path (analyser-read-handler.ts), and `compare` / `recommend` it does not claim at all.
//
// The matchers below therefore emit the verb the USER actually asked for, not the verb that
// happens to run:
//
//   PR-064 "what is E621?"                   → read     — executable; returns real data
//   PR-065 "why did this get 2 apples?"      → explain  — allow-listed, not executable
//   PR-066 "is this cereal a good choice?"   → analyse  — allow-listed, not executable
//   PR-067 "compare these two products"      → compare  — not in supportedIntents
//   PR-071 "suggest a less processed swap"   → recommend — not in supportedIntents
//
// The last four reach the analyser and receive a structured `not_executable` /
// `unsupported_intent` outcome (intent-engine.ts:76,106), which the gateway voices as an
// honest gap. That is deliberate, and it is the honest outcome in both directions: the user
// is told the analyser cannot do this yet, and the benchmark records "capability reached,
// verb missing" instead of the strictly less true "no matcher understood the question".
// Forcing these onto `read { scope: "additives" }` would clear the same R1 gate while
// handing the answer generator an additives table for a question about apple scores —
// a fabrication risk, and a false claim that the capability answered.
//
// Naming the gap is the fix INTA1 §5 (M8/M9) asks for; closing it is analyser work, not
// resolver work, and is explicitly NOT done here.

/**
 * The vocabulary the analyser's ONE executable operation — `read { scope: "additives" }` —
 * can actually answer with real data.
 */
const ANALYSER_EXECUTABLE_VOCAB = /\b(?:additives?|e[-. ]?numbers?|upf|ultra[-. ]?processed|nova|processing\s+level)\b/i;

/**
 * Emit an analyser intent for a verb with no live code path.
 *
 * INVARIANT: a non-executable verb must NEVER displace the executable read in
 * deduplication (which keeps the highest confidence per capability). Where the utterance
 * carries additives/UPF/NOVA vocabulary, the read can answer it with grounded data, and a
 * higher-confidence `explain` would silently downgrade a real answer to an honest gap.
 * PR-072 ("what's the difference between NOVA and the THA apple score?") is exactly that
 * turn: it names an apple score AND names NOVA, and the additives read owns it.
 */
function analyserUnexecutable(
  utterance: string,
  verb: ResolvedIntent["verb"],
  confidence: number,
): ResolvedIntent | null {
  if (ANALYSER_EXECUTABLE_VOCAB.test(utterance)) return null;
  return { capability: "analyser", verb, parameters: {}, confidence };
}

const ANALYSER_MATCHERS: Matcher[] = [
  // "what additives should I watch out for?" / "what UPF classification does it have?"
  (u) => {
    if (!/\b(?:additives?|e[-. ]?numbers?|upf|ultra[-. ]?processed|nova|processing\s+level)\b/i.test(u)) return null;
    return {
      capability: "analyser",
      verb: "read",
      parameters: { scope: "additives" },
      confidence: 0.78,
    };
  },

  // BENCH3 (PR-064): "what is E621?" — a bare E-number code. Matched CASE-SENSITIVELY on
  // the original utterance so a lowercase "e" in prose ("vitamin e 400") cannot fire it.
  // This is the additives table's own subject: executable, and it answers with real data.
  (u) => {
    const m = /\bE[-. ]?(\d{3,4}[a-z]?)\b/.exec(u);
    if (!m) return null;
    // COMP-DET7 (2026-11-21) — live-caught: the code was detected but never passed
    // through, so this always dumped the full 300-row additives table and left the LLM
    // to find the one named code itself. Captured and normalised ("E-621"/"e 621" -> "E621")
    // so the handler can filter to the one real row instead of handing over everything.
    return {
      capability: "analyser",
      verb: "read",
      parameters: { scope: "additives", code: `E${m[1].toUpperCase()}` },
      confidence: 0.90,
    };
  },

  // BENCH3 (PR-065): "why did this product get 2 apples?" — score explainability.
  (u) => {
    const asks =
      /\bwhy\s+(?:did|does|has)\s+(?:this|that|the)\s+(?:product|item|cereal|food)\b/i.test(u) ||
      /\b\d+\s+apples?\b/i.test(u);
    if (!asks) return null;
    return analyserUnexecutable(u, "explain", 0.86);
  },

  // BENCH3 (PR-066): "is this cereal a good choice for my family?" — product assessment.
  // Demonstrative-anchored ("this"/"that"/"the") so general food-knowledge questions
  // ("is white bread always bad?") stay with nutrition-knowledge.
  (u) => {
    if (!/\bis\s+(?:this|that|the)\s+[a-z-]+\s+(?:a\s+)?(?:good|bad|healthy|safe|sensible)\s+(?:choice|option|pick|buy)\b/i.test(u)) return null;
    return analyserUnexecutable(u, "analyse", 0.85);
  },

  // BENCH3 (PR-067): "compare these two products and tell me which is better."
  // Verb is `analyse`, not `compare`: `compare` is absent from the analyser's
  // supportedIntents allow-list, so the engine would reject it at VALIDATE with
  // "No freeform execution is permitted" (intent-engine.ts:75) instead of routing to
  // the handler's honest gap. `analyse` is on the allow-list, reaches the handler's
  // readOnlyVerbGuard, and gaps with a reason. Same R1 outcome, truthful message.
  (u) => {
    if (!/\bcompare\s+(?:these|those|the|two|both)\b.*\bproducts?\b/i.test(u)
      && !/\bwhich\s+(?:of\s+these\s+)?products?\s+is\s+(?:better|healthier)\b/i.test(u)) return null;
    return analyserUnexecutable(u, "analyse", 0.86);
  },

  // BENCH3 (PR-071): "suggest a less processed swap for this product."
  // `recommend` is likewise off the analyser allow-list — see PR-067 above.
  (u) => {
    if (!/\b(?:suggest|recommend|find)\b/i.test(u)) return null;
    if (!/\b(?:less\s+processed|healthier|better|cleaner)\s+(?:swap|alternative|substitute|option|version)\b/i.test(u)) return null;
    return analyserUnexecutable(u, "analyse", 0.86);
  },
];

// ---------------------------------------------------------------------------
// Partners
// ---------------------------------------------------------------------------

const PARTNERS_MATCHERS: Matcher[] = [
  // "which supermarkets does THA support?" / "what retailers can I export to?"
  // COMP-DET1 (2026-11-20) — the self-referential "have I selected/chosen/picked/set"
  // phrasing is explicitly EXCLUDED here. PROFILE_MATCHERS' own PH-006 matcher
  // comment claimed being composed before this group meant "the partners
  // fallback never sees it" — that assumption was wrong: every matcher group
  // independently tests the same utterance and ALL matches are collected
  // (per-capability dedup only resolves conflicts within one capability id),
  // so this bare keyword match fired alongside profile's PH-006 match too,
  // the same false-compound bug already found and fixed for pantry/shopping.
  // "what supermarkets does THA support?" (platform capability question) and
  // "what supermarkets have I selected?" (self-referential profile read,
  // owned by PH-006) are different questions and must not share a route.
  (u) => {
    if (!/\b(?:retailers?|supermarkets?)\b/i.test(u)) return null;
    if (/\bhave\s+i\s+(?:selected|chosen|picked|set)\b/i.test(u)) return null;
    return {
      capability: "partners",
      verb: "read",
      parameters: { scope: "retailers" },
      confidence: 0.78,
    };
  },
];

// ---------------------------------------------------------------------------
// Compound matchers (INT33) — cross-domain questions
//
// Each matcher fires only when the utterance contains clear signals from TWO
// or more capability domains. The returned intents enter the deduplication
// pool alongside single-domain matcher results; the highest-confidence intent
// per capability survives to the final list.
//
// Confidence range: 0.80–0.88 — intentionally below the top single-domain
// matchers (0.88–0.92) so a more-specific single-domain match can override
// a compound match's intent for a given capability when the question is
// actually single-domain.
//
// ALL_COMPOUND_MATCHERS is processed in resolve() step 0, before step 1.
// ---------------------------------------------------------------------------

/**
 * Extract a person name from an utterance: a capitalized word (not the first
 * word of the sentence, and not a common English word) that appears in the
 * original-case string. Returns the name in lowercase, or null if not found.
 */
const EXCLUDED_CAPITALIZED_WORDS = new Set([
  "What", "Who", "Where", "When", "How", "Why", "This", "That", "The",
  "Your", "My", "Our", "Its", "His", "Her", "Their", "Could", "Would",
  "Should", "Does", "Will", "Can", "Have", "Had", "Has", "Was", "Were",
  "Are", "Is", "Do", "Did", "Be", "Been", "Being", "Show", "Tell", "Give",
  "Find", "Search", "List", "Help", "Please", "Just", "Get", "Make", "Take",
  "Use", "Let", "Keep", "See", "Check", "Look",
  // BENCHINT4 (T2.8) — CALENDAR TOKENS ARE NOT PEOPLE.
  //
  // PL-030 ("What would be a good quick dinner for Tuesday?") satisfied every clause of
  // HOUSEHOLD_MEMBER_PLANNER_COMPOUND: "Tuesday" is a capitalised, non-sentence-initial,
  // non-excluded word; "for Tuesday" is a name-introduction context; "dinner" is meal
  // context. The turn was therefore routed to `household-discovery:search {query:"tuesday"}`
  // at confidence 0.86 — ABOVE the 0.84 `meal-discovery:search` that actually answered it.
  //
  // It was harmless only because the gateway's `primaryOutcome` rule takes the first
  // `ok-data` outcome and household-discovery returned `empty-result`. A weekday is never a
  // household member, and a matcher that ranks one above the capability that answers is
  // mis-scoped whether or not today's downstream rules happen to absorb it.
  //
  // WEEKDAYS AND RELATIVE-DAY WORDS ONLY. Month names are deliberately NOT listed: "April",
  // "June", "May" and "March" are ordinary English given names, and a household member
  // called June must stay reachable by name. No weekday is a given name, so this set costs
  // nothing. A month used as a planner date is a separate, unproven case — it is recorded
  // as a remaining gap rather than guessed at here.
  "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
  "Today", "Tomorrow", "Tonight", "Yesterday", "Weekend",
]);

function extractPersonName(u: string): string | null {
  const words = u.split(/\s+/);
  for (let i = 1; i < words.length; i++) {
    const clean = words[i].replace(/[^A-Za-z]/g, "");
    if (/^[A-Z][a-z]{2,}$/.test(clean) && !EXCLUDED_CAPITALIZED_WORDS.has(clean)) {
      return clean.toLowerCase();
    }
  }
  return null;
}

/** Nutrition quality + Planner: "what high-protein meals do I have planned?" */
const NUTRITION_DISCOVERY_PLANNER_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasNutrition = /\b(?:high[\s-]protein|low[\s-]carb|low[\s-]fat|low[\s-]sugar|low[\s-]calorie|under\s+\d+\s*(?:kcal|cal(?:orie)?s?)|nutritious|healthy\s+(?:meals?|recipes?|dinners?|lunches?|breakfasts?|dishes?))\b/.test(lower);
  const hasPlanner   = /\b(?:plan(?:ned|ner)?|this\s+week|my\s+(?:meal\s+)?plan|in\s+my\s+plan|scheduled)\b/.test(lower);
  if (!hasNutrition || !hasPlanner) return null;
  return [
    { capability: "nutrition-discovery", verb: "search", parameters: { query: lower }, confidence: 0.87 },
    { capability: "planner-discovery",   verb: "search", parameters: { query: lower }, confidence: 0.85 },
  ];
};

/** Named household member + Planner: "what can Lilly eat tomorrow?" */
const HOUSEHOLD_MEMBER_PLANNER_COMPOUND: CompoundMatcher = (u, lower, _hints) => {
  // Find a proper person name (capitalized non-sentence-starting word, not a common word)
  const name = extractPersonName(u);
  if (!name) return null;
  // Require the name appears in a name-introduction context (can/for/safe for/suitable for)
  const hasIntro = new RegExp(
    `\\b(?:can|could)\\s+${name}\\b|\\bfor\\s+${name}\\b|\\b${name}\\s+(?:can|eat|have|is|was)\\b`,
    "i",
  ).test(lower);
  if (!hasIntro) return null;
  const hasMealContext = /\b(?:eat|have|dinner|lunch|breakfast|meal|food|tonight|tomorrow|this\s+week|planned|planner)\b/.test(lower);
  if (!hasMealContext) return null;
  return [
    { capability: "household-discovery", verb: "search", parameters: { query: name }, confidence: 0.86 },
    { capability: "planner-discovery",   verb: "search", parameters: { query: lower }, confidence: 0.84 },
  ];
};

/** Planner + Pantry: "do I have the ingredients for this week's meals?" */
const PLANNER_PANTRY_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasPlannerSignal      = /\b(?:plan(?:ned|ner)?|this\s+week|my\s+(?:meal\s+)?plan|in\s+my\s+plan|week'?s?\s+meals?|scheduled)\b/.test(lower);
  const hasIngredientOrPantry = /\b(?:ingredients?|stock|have\s+(?:everything|enough|what\s+i\s+need)|what\s+i\s+need|what\s+i\s+have|can\s+i\s+(?:make|cook)|pantry|fridge|freezer|larder|cupboard|at\s+home|in\s+my\s+(?:kitchen|home|house))\b/.test(lower);
  if (!hasPlannerSignal || !hasIngredientOrPantry) return null;
  return [
    { capability: "planner-discovery", verb: "search", parameters: { query: lower }, confidence: 0.84 },
    { capability: "pantry-discovery",  verb: "search", parameters: { query: "" },    confidence: 0.83 },
  ];
};

/** Nutrition + Pantry + Shopping: "what should I buy for low-carb dinners?" */
const NUTRITION_SHOPPING_PANTRY_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasBuySignal = /\b(?:buy|shop(?:ping)?|need\s+to\s+get|should\s+i\s+get|what\s+(?:do\s+i\s+need|to\s+buy|to\s+get)|missing|need\s+to\s+stock\s+up)\b/.test(lower);
  const hasNutrition = /\b(?:high[\s-]protein|low[\s-]carb|low[\s-]fat|low[\s-]sugar|healthy|nutritious|under\s+\d+\s*(?:kcal|cal(?:orie)?s?))\b/.test(lower);
  if (!hasBuySignal || !hasNutrition) return null;
  return [
    { capability: "nutrition-discovery", verb: "search", parameters: { query: lower }, confidence: 0.85 },
    { capability: "pantry-discovery",    verb: "search", parameters: { query: "" },    confidence: 0.82 },
    { capability: "shopping-discovery",  verb: "search", parameters: { query: "" },    confidence: 0.80 },
  ];
};

/** Pantry + Nutrition: "what high-protein foods do I have in my fridge?" */
const PANTRY_NUTRITION_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  // PA-050 (2026-11-21) — live-caught misroute. "What should I add to the pantry for
  // healthy backup meals?" is a RECOMMENDATION question (what's missing), not a
  // "what do I have" search — but the bare word "pantry" plus "healthy" satisfied both
  // signals below, so this search-everything compound fired anyway. The fixture's own
  // expectation is "pantry + food knowledge", not the discovery pair. Bailing out here
  // on "add" framing so PANTRY_ADD_RECOMMENDATION_MATCHER (below) owns it instead.
  if (/\b(?:should\s+i\s+add|what\s+(?:should|could|would)\s+i\s+add|add\s+to\s+(?:my\s+)?pantry)\b/i.test(lower)) return null;
  const hasPantry    = /\b(?:pantry|fridge|freezer|larder|cupboard|in\s+my\s+(?:pantry|fridge|freezer)|what\s+(?:do\s+i\s+have|have\s+i\s+got))\b/.test(lower);
  const hasNutrition = /\b(?:high[\s-]protein|low[\s-]carb|low[\s-]fat|low[\s-]sugar|healthy|nutritious|protein|carbs?|under\s+\d+\s*(?:kcal|cal(?:orie)?s?))\b/.test(lower);
  if (!hasPantry || !hasNutrition) return null;
  return [
    // COMP-DET9 (2026-11-21) — live-caught (PA-052): the whole utterance ("what pantry
    // gaps stop me making quick healthy meals?") was the literal pantry-discovery
    // search term — a name/ingredient text match against a multi-word SENTENCE, which
    // matches nothing. Pantry-discovery's own dedicated "what's in my pantry?" matcher
    // already uses an empty query to browse everything (PANTRY_DISCOVERY_MATCHERS,
    // confidence 0.93) with no special flag needed — same here.
    { capability: "pantry-discovery",    verb: "search", parameters: { query: "" },    confidence: 0.84 },
    // nutrition-discovery is left on the full utterance deliberately: it parses a real
    // NUMERIC/keyword threshold ("under 400 calories", "high protein") out of the text,
    // which an empty query could never supply. Gapping honestly when no such threshold
    // is literally present (as PA-052's "quick healthy meals" has none) is correct,
    // not a bug — there is nothing for it to filter by.
    { capability: "nutrition-discovery", verb: "search", parameters: { query: lower }, confidence: 0.82 },
  ];
};

/** PA-050: "What should I add to the pantry for healthy backup meals?" — a recommendation
 *  (what's missing), not a search (what's there). Routes to pantry's own "list" read (the
 *  one thing it can actually do — see PantryReadHandler's read-only scope) so the LLM
 *  reasons from the real current contents, plus nutrition-knowledge for general healthy-
 *  eating grounding, matching the fixture's own "pantry + food knowledge" expectation. */
const PANTRY_ADD_RECOMMENDATION_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  if (!/\bpantry\b/.test(lower)) return null;
  if (!/\b(?:should\s+i\s+add|what\s+(?:should|could|would)\s+i\s+add|add\s+to\s+(?:my\s+)?pantry)\b/i.test(lower)) return null;
  return [
    { capability: "pantry",              verb: "read",   parameters: { scope: "list" },         confidence: 0.87 },
    { capability: "nutrition-knowledge", verb: "search", parameters: { query: "healthy" },       confidence: 0.80 },
  ];
};

/** Diary + Nutrition: "have I eaten enough protein today?" */
const DIARY_NUTRITION_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasDiary     = /\b(?:diary|(?:have\s+i\s+)?(?:eaten|logged|tracked|had\s+today)|what\s+(?:did|have)\s+i\s+(?:eat|log)|my\s+(?:food\s+)?diary|intake)\b/.test(lower);
  const hasNutrition = /\b(?:protein|calories?|carbs?|carbohydrates?|fat|fibre|fiber|nutrients?|enough|intake|macros?)\b/.test(lower);
  if (!hasDiary || !hasNutrition) return null;
  return [
    { capability: "diary-discovery",     verb: "search", parameters: { query: "" },    confidence: 0.84 },
    { capability: "nutrition-discovery", verb: "search", parameters: { query: lower }, confidence: 0.82 },
  ];
};

/**
 * BENCHINT4 (RC1, T2.5) — Meal Discovery + Household: household-wide meal suitability.
 * "Which meals are suitable for everyone in my household?" (CB-019).
 *
 * `household-meal-matcher.ts` is the registry's declared `owningService` for exactly this
 * question (capability-registry.ts, `household`), and before this matcher NO route reached
 * it: two independent keyword fallbacks fired (`household` on "everyone in", `meals` on
 * "meals") and the turn was grounded on a coincidence. The compound states the pairing the
 * question actually asks for, at a confidence above both floors.
 *
 * `meal-discovery` carries an EMPTY query deliberately: the constraint is the household's
 * dietary profile, which the resolver may not read (HARD BOUNDARIES, top of file). The
 * household read supplies it and the answer generator composes the two.
 *
 * Priority 7 (CB-013, 2026-11-09) — "Show me vegetarian meals my household could use." asks
 * the identical question in a different register: an imperative ("show/give/find me") instead
 * of a question ("which/what"), and "my household could use" instead of "suitable for... my
 * household". Both guards widened to admit either phrasing; neither guard alone is enough to
 * fire (a bare "show me meals" with no household clause still falls through, as before).
 */
const HOUSEHOLD_MEAL_SUITABILITY_COMPOUND: CompoundMatcher = (u, _lower, _hints) => {
  if (!/\b(?:which|what)\s+(?:meals?|recipes?|dishes?)\b|\b(?:show|give|find)\s+me\b.*\b(?:meals?|recipes?|dishes?)\b/i.test(u)) return null;
  if (!/\b(?:suitable|safe|ok|okay|fine|work|suit)\s+for\s+(?:everyone|everybody|all\s+of\s+us|(?:the\s+|my\s+|our\s+)(?:whole\s+)?(?:family|household))\b|\b(?:my|our)\s+household\s+(?:could|can)\s+(?:use|eat|have|manage|cook|make)\b/i.test(u)) return null;
  return [
    // COMP-DET4 (2026-11-21) — live-caught: meal-discovery's handler always gapped on an
    // empty query (by explicit design, to stop an ACCIDENTAL blank query dumping the whole
    // cookbook), so this compound — written specifically for "browse what's suitable" —
    // never actually executed since the day it was added. `browseAll: true` is the
    // deliberate opt-in the handler now recognises for exactly this phrasing.
    { capability: "meal-discovery", verb: "search", parameters: { query: "", browseAll: true }, confidence: 0.86 },
    { capability: "household",      verb: "read",   parameters: { scope: "household" },       confidence: 0.84 },
  ];
};

/** Diet compatibility check: "can I eat lasagne?" / "can my family eat cheese?" /
 *  "can I eat chicken on my diet?" — see `extractCanEatFood()`'s doc comment for
 *  why the trailing-clause stripping lives there and nowhere else. */
const DIET_COMPATIBILITY_COMPOUND: CompoundMatcher = (u, _lower, _hints) => {
  const entity = extractCanEatFood(u);
  if (!entity) return null;
  const slug = toSlug(entity);
  if (!slug) return null;
  // Route to nutrition-knowledge read with the food slug
  // The handler will search if exact slug doesn't match, and household enrichment will add dietary context
  return [
    { capability: "nutrition-knowledge", verb: "read", parameters: { scope: "food", slug }, confidence: 0.82 },
  ];
};

/**
 * 2026-11-22 — Planner diet audit: "is there anything on this week's planner
 * that conflicts with our household dietary requirements?" / "does next
 * week's plan work for my diet?" / "any allergy issues on my meal plan?"
 *
 * Requires BOTH a planner-ish term (planner/plan/meal plan/week's) AND a
 * diet/conflict-ish term, so a bare "what's on my planner this week?" (no
 * diet framing at all) keeps routing to the existing week-read matchers
 * instead of this one.
 *
 * "next week" steps from the active Planner week when a surface hint names
 * one (hints.activePlannerWeekId — same convention every other "this/next
 * week" matcher in this file already uses); with no hint at all (asked from
 * the floating Companion, no Planner screen open), the handler itself falls
 * back to the ONE canonical "this week" resolver (household-planner-week.ts)
 * — "next week" specifically still needs an anchor to step from, so it stays
 * an honest gap without one rather than guessing.
 */
const PLANNER_DIET_AUDIT_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPlannerSignal = /\b(?:planner|meal\s+plan|plan(?:ned)?|this\s+week'?s?|next\s+week'?s?)\b/.test(lower);
  const hasDietSignal = /\b(?:diet(?:ary)?|conflict|suitable|allerg(?:y|ies)|restrictions?|requirements?|keto|vegan|vegetarian|paleo|carnivore)\b/.test(lower);
  if (!hasPlannerSignal || !hasDietSignal) return null;

  const wantsNextWeek = /\bnext\s+week\b/.test(lower);
  const parameters: Record<string, unknown> = { scope: "diet-audit" };
  if (hints.activePlannerWeekId != null) {
    parameters.weekId = hints.activePlannerWeekId;
    if (wantsNextWeek) parameters.direction = "next";
  }
  // No active surface hint at all: leave weekId/weekNumber unset. The handler
  // (auditWeekDiet → resolveWeekForAuditDiet) falls back to the household's
  // resolved "this week" — honest gap if that household is unanchored, never
  // a guessed week. "Next week" with no hint to step from stays unsupported
  // here (the same constraint resolveOwnedWeek's own direction branch has).

  return [
    { capability: "planner", verb: "read", parameters, confidence: 0.85 },
  ];
};

/**
 * 2026-11-26 — Journal diet audit: "is there anything I've eaten today that
 * conflicts with my diet?" / "did I log anything today that breaks my restrictions?"
 *
 * Requires BOTH a diary-ish term (same vocabulary DIARY_NUTRITION_COMPOUND already
 * uses) AND a diet/conflict-ish term, so a bare "what did I eat today?" (no diet
 * framing at all) keeps routing to the existing diary day-read matchers instead of
 * this one — the same two-signal shape as PLANNER_DIET_AUDIT_COMPOUND above.
 *
 * Diary has no "this week" concept (the handler scope takes a single `date`, never
 * a range) — the date resolves via the same `diaryDateFor()` helper every other
 * diary matcher uses, which recognises "yesterday" and otherwise defaults to today
 * (`hints.temporalAnchor`).
 */
const JOURNAL_DIET_AUDIT_COMPOUND: CompoundMatcher = (u, lower, hints) => {
  const hasDiarySignal = /\b(?:diary|logged|tracked|eaten|had\s+today|my\s+(?:food\s+)?diary|intake)\b/.test(lower);
  const hasDietSignal = /\b(?:diet(?:ary)?|conflict|suitable|allerg(?:y|ies)|restrictions?|requirements?|keto|vegan|vegetarian|paleo|carnivore)\b/.test(lower);
  if (!hasDiarySignal || !hasDietSignal) return null;

  return [
    {
      capability: "diary",
      verb: "read",
      parameters: { scope: "diet-audit", date: diaryDateFor(u, hints.temporalAnchor) },
      confidence: 0.85,
    },
  ];
};

/**
 * 2026-11-26 — Shopping diet audit: "is anything on my shopping list incompatible
 * with my diet?" / "are there any allergy items I'm about to buy?"
 *
 * Requires BOTH a shopping-ish term AND a diet/conflict-ish term — same two-signal
 * shape as PLANNER_DIET_AUDIT_COMPOUND/JOURNAL_DIET_AUDIT_COMPOUND above, so a bare
 * "what's on my shopping list?" (no diet framing) keeps routing to the plain list-read.
 */
const SHOPPING_DIET_AUDIT_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasShoppingSignal = /\b(?:shopping\s+list|groceries|basket|buy(?:ing)?|shop(?:ping)?)\b/.test(lower);
  const hasDietSignal = /\b(?:diet(?:ary)?|conflict|suitable|allerg(?:y|ies)|restrictions?|requirements?|keto|vegan|vegetarian|paleo|carnivore)\b/.test(lower);
  if (!hasShoppingSignal || !hasDietSignal) return null;

  return [
    { capability: "shopping", verb: "read", parameters: { scope: "diet-audit" }, confidence: 0.85 },
  ];
};

/**
 * 2026-11-26 — Cookbook diet audit: "which recipes in my cookbook work for a vegan
 * household?" / "are any of my recipes not keto-friendly?"
 *
 * Requires BOTH a cookbook-ish term (same "my meals/cookbook/recipes" vocabulary
 * MEALS_MATCHERS already uses) AND a diet/conflict-ish term — same two-signal shape
 * as the Planner/Journal/Shopping diet-audits above, so a bare "what's in my
 * cookbook?" (no diet framing) keeps routing to the plain meals search/list.
 */
const COOKBOOK_DIET_AUDIT_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasCookbookSignal = /\bmy\s+(?:meals?|cookbook|recipes?)\b/.test(lower);
  const hasDietSignal = /\b(?:diet(?:ary)?|conflict|suitable|allerg(?:y|ies)|restrictions?|requirements?|keto|vegan|vegetarian|paleo|carnivore|friendly)\b/.test(lower);
  if (!hasCookbookSignal || !hasDietSignal) return null;

  return [
    { capability: "meals", verb: "read", parameters: { scope: "diet-audit" }, confidence: 0.85 },
  ];
};

/**
 * BENCHINT4 (RC1, T2.6) — Meal Discovery + Profile: a meal recommended against stored goals.
 * "Recommend one meal that fits my goals and explain why." (CB-021).
 *
 * This implements the routing the resolver has DOCUMENTED since BENCH3 and never performed.
 * PROFILE_MATCHERS' own comment names this utterance and deliberately withholds a bare
 * "my goals" profile route from it, on the grounds that CB-021 "is a meal-discovery question
 * that merely mentions goals" — and then no meal-discovery matcher implemented it. The
 * comment named the destination and the code never went there; this is that code.
 *
 * The verb is `search`, NOT the `recommend` the utterance literally asks for: `recommend` is
 * declared but unbound on `meal-discovery` (bindings/meal-discovery.ts) and would return an
 * honest gap. `profile:read` is emitted NON-baseline so the personalisation read is a routed
 * intent this turn — the fixture names `profile` as its secondary, and a baseline read is
 * stripped from `resolvedIntent` by design (conversation-gateway.ts).
 */
const MEAL_GOAL_FIT_COMPOUND: CompoundMatcher = (u, _lower, _hints) => {
  if (!/\b(?:recommend|suggest|pick|choose|find|give\s+me)\b/i.test(u)) return null;
  if (!/\b(?:meals?|recipes?|dish(?:es)?)\b/i.test(u)) return null;
  if (!/\b(?:fits?|matches?|suits?|aligns?\s+with)\s+(?:my|our)\s+(?:health\s+|nutrition\s+|dietary\s+)?goals?\b/i.test(u)) return null;
  return [
    // COMP-DET4 — same browseAll opt-in as HOUSEHOLD_MEAL_SUITABILITY_COMPOUND above.
    { capability: "meal-discovery", verb: "search", parameters: { query: "", browseAll: true }, confidence: 0.86 },
    { capability: "profile",        verb: "read",   parameters: { scope: "profile" },   confidence: 0.84 },
  ];
};

/**
 * 2026-12-02 (owner-approved — "may have strayed" audit, item #3, extended to every
 * sibling of the same shape): COMP-DET5 (comment below) threaded `activePlannerWeekId`
 * through so a planner secondary reads the REAL active week when one exists — but
 * every site still fell back to a bare `{ scope: "week" }` with no weekId when there
 * is NO active week, which planner-read-handler.ts always honestly gaps on ("needs an
 * identifier"). That gap is harmless to the end user (caught cleanly by intent-engine.ts,
 * contributes nothing to context, never surfaces in the reply) — but it is a DB round-
 * trip and a "routed" telemetry entry spent on a query known in advance to fail. This
 * omits the planner secondary entirely when there is no active week, instead of firing
 * one that cannot do anything but gap.
 */
function plannerWeekSecondaryOrNone(
  hints: IntentResolutionHints,
  confidence: number,
): ResolvedIntent[] {
  if (hints.activePlannerWeekId == null) return [];
  return [{ capability: "planner", verb: "read", parameters: { scope: "week", weekId: hints.activePlannerWeekId }, confidence }];
}

/**
 * Priority 7 (CG-085, 2026-11-09) — Nutrition Knowledge + Profile + Planner: a compound health goal
 * closed with a planning question. "I want to build muscle but also lower cholesterol. How
 * should I plan?"
 *
 * BENCHINT4 already fixed the harmful half of this question's defect (see
 * PLANNER_FALLBACK_PATTERN and NUTRIENT_BENEFIT_VOCABULARY_PATTERN below): it no longer
 * misroutes to the planner, and "cholesterol" now reaches `nutrition-knowledge` via the
 * 0.49 vocabulary floor. What that floor cannot fix: `profile` only reaches this turn through
 * the always-on BASELINE read, which is stripped from `resolvedIntent` by design
 * (conversation-gateway.ts) — identical to the gap `MEAL_GOAL_FIT_COMPOUND` above closes for
 * CB-021. This compound closes it the same way, at a confidence that supersedes the 0.49
 * floor: an explicit, non-baseline `profile:read` paired with the `nutrition-knowledge:read`
 * the question's content already earns. The question explicitly asks "How should I plan?" so
 * `planner` is also a genuine secondary here (CG-085).
 *
 * Guarded on BOTH a compound-goal frame ("I want to X but also Y") AND a planning question,
 * so this does not fire on an unrelated "but" clause with no closing "how should I plan" —
 * the vocabulary floor alone still covers a bare nutrition mention with no planning question.
 */
const COMPOUND_HEALTH_GOAL_PLANNING_COMPOUND: CompoundMatcher = (u, _lower, hints) => {
  if (!/\bi\s+want\s+to\b.*\bbut\s+(?:also\s+)?\b/i.test(u)) return null;
  if (!/\bhow\s+should\s+i\s+plan\b/i.test(u)) return null;
  return [
    { capability: "nutrition-knowledge", verb: "read", parameters: { scope: "foods" },   confidence: 0.86 },
    { capability: "profile",             verb: "read", parameters: { scope: "profile" }, confidence: 0.85 },
    // COMP-DET5 (2026-11-21) — live-caught: every planner compound matcher below this
    // point emitted a bare { scope: "week" } with no weekId, which planner-read-handler.ts
    // ALWAYS gaps on ("needs an identifier"). The original PLANNER_MATCHERS (PL-023/024
    // style) thread hints.activePlannerWeekId through for exactly this reason; none of
    // these newer compounds ever did, so every one of them has gapped unconditionally
    // since the day it was added, regardless of whether a real active week exists.
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.84),
  ];
};

/** SH-038: Planner + Shopping: "What do I need to buy for this week's plan?" */
const PLANNER_SHOPPING_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPlannerSignal = /\b(?:plan(?:ned|ner)?|this\s+week|my\s+(?:meal\s+)?plan|week'?s?\s+meals?|scheduled)\b/.test(lower);
  const hasBuySignal     = /\b(?:buy|shop(?:ping)?|need\s+to\s+(?:get|buy)|should\s+(?:i\s+)?get|what\s+(?:do\s+i\s+need|to\s+buy|to\s+get))\b/.test(lower);
  if (!hasPlannerSignal || !hasBuySignal) return null;
  return [
    // COMP-DET5 — see COMPOUND_HEALTH_GOAL_PLANNING_COMPOUND above.
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.86),
    // COMP-DET5 — plain "shopping" has no "search" verb at all (that's shopping-
    // discovery's); this always hit unsupported_intent. "read scope:list" is real.
    { capability: "shopping",  verb: "read",   parameters: { scope: "list" },   confidence: 0.84 },
  ];
};

/** PL-026: Planner + Nutrition Knowledge: "How balanced is this week's plan?" */
const PLANNER_NUTRITION_BALANCE_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPlannerSignal = /\b(?:plan(?:ned|ner)?|this\s+week|my\s+(?:meal\s+)?plan|week'?s?\s+meals?|scheduled)\b/.test(lower);
  const hasBalanceSignal = /\b(?:balanced?|nutrition(?:al)?|healthy|nutritious|macro|nutrient|diet(?:ary)?|adequate)\b/.test(lower);
  if (!hasPlannerSignal || !hasBalanceSignal) return null;
  // 2026-11-22 (live-caught) — "is there anything on this week's planner that
  // CONFLICTS WITH our DIETARY requirements?" matched here too (bare "dietary"
  // is in the balance signal above) and WON the "planner" capability slot over
  // PLANNER_DIET_AUDIT_COMPOUND's more specific match (0.86 beat 0.85 by 0.01),
  // so the household's actual diet-audit answer never ran — the question went
  // to full LLM synthesis instead, over "how balanced is this week nutritionally"
  // data that doesn't even contain restriction/pattern info, and the model
  // fabricated a wrong answer ("no restrictions recorded") a 400ms deterministic
  // DB read would have answered correctly. "Dietary" alone is genuinely
  // ambiguous between "nutritionally balanced" (this matcher's real target,
  // PL-026: "how balanced is this week's plan?") and "respects dietary
  // RESTRICTIONS" (PLANNER_DIET_AUDIT_COMPOUND's territory) — defer to the more
  // specific matcher whenever conflict/restriction framing is present, which
  // "how balanced..." never uses.
  if (/\b(?:conflict|suitable|allerg(?:y|ies)|restrictions?|requirements?)\b/.test(lower)) return null;
  return [
    // COMP-DET5 — weekId threaded (see COMPOUND_HEALTH_GOAL_PLANNING_COMPOUND above).
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.86),
    // COMP-DET8 (2026-11-21) — "summary" then "categories" were both stand-ins for data
    // that genuinely didn't exist as a reachable capability yet. It now does:
    // nutrition-report (wired tonight) computes the household's REAL category/nutrient/
    // benefit coverage from its own planner history — exactly "how balanced" asks for,
    // not a generic food-category listing with no connection to this household at all.
    {
      capability: "nutrition-report", verb: "read",
      parameters: hints.activePlannerWeekId != null ? { window: "this-week", weekId: hints.activePlannerWeekId } : { window: "all-time" },
      confidence: 0.84,
    },
  ];
};

/** PL-028: Planner + Food Intelligence: "Where can I add more vegetables, legumes, or fermented foods this week?" */
const PLANNER_FOOD_INTELLIGENCE_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPlannerSignal  = /\b(?:plan(?:ned|ner)?|this\s+week|my\s+(?:meal\s+)?plan|week'?s?\s+meals?)\b/.test(lower);
  const hasImprovementSignal = /\b(?:add|more|increase|include|vegetables?|legumes?|fermented|foods?)\b/.test(lower);
  if (!hasPlannerSignal || !hasImprovementSignal) return null;
  return [
    // COMP-DET5 — weekId threaded.
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.86),
    // COMP-DET8 — "where can I add more X" is asking exactly what nutrition-report's
    // `categories` array answers (enjoyed < total = real room to grow), computed from
    // the household's own history — not food-intelligence's single-entity `recommend`
    // (needs one named benefit/nutrient slug this open-ended question has none of) nor
    // nutrition-knowledge's generic, household-blind category listing.
    {
      capability: "nutrition-report", verb: "read",
      parameters: hints.activePlannerWeekId != null ? { window: "this-week", weekId: hints.activePlannerWeekId } : { window: "all-time" },
      confidence: 0.84,
    },
  ];
};

/** PL-033: Household + Planner: "What adaptations are needed for each household member?" */
const HOUSEHOLD_PLANNER_ADAPTATIONS_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPerMemberSignal  = /\b(?:each|every|per)\s+.*\bmembers?\b|\bhousehold\s+members?\b/i.test(lower);
  const hasAdaptationSignal = /\b(?:adaptation|adapt|change|adjust(?:ment)?|modify|personali[sz]e|tailor|fit|suitable|needed)\b/.test(lower);
  if (!hasPerMemberSignal || !hasAdaptationSignal) return null;
  return [
    { capability: "household", verb: "read", parameters: { scope: "household" }, confidence: 0.86 },
    // COMP-DET5 — weekId threaded.
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.84),
  ];
};

// 2026-12-02 (owner-reported — "may have strayed" audit, item #2): "which household
// members are eating this week?" / "who's eating what this week?" never routed to
// household-discovery at all. HOUSEHOLD_MEMBER_PLANNER_COMPOUND above only fires for a
// SPECIFIC NAMED individual ("can Lilly eat dinner tonight?") — extractPersonName()
// returns null for a group-level question with no proper name, so that compound
// declines, and nothing else in this file connects "who's in my household" to "what's
// planned this week." The turn fell through to the generic always-on planner/profile
// baselines, neither of which answers the question asked.
//
// THA does not store which individual household member is assigned to which planner
// entry (no per-person meal-assignment data exists) — so this cannot honestly answer
// "which members are eating THIS specific meal." What it CAN honestly do is surface
// both real facts side by side: who is in the household, and what is planned this
// week — the same "list two real things, let the Companion compose from both" pattern
// HOUSEHOLD_PLANNER_ADAPTATIONS_COMPOUND already uses above.
const HOUSEHOLD_MEMBERS_EATING_WEEK_COMPOUND: CompoundMatcher = (u, lower, hints) => {
  const hasGroupWord = /\b(?:household|family|everyone|everybody)\b/i.test(lower);
  const hasEatingWord = /\beat(?:ing|s)?\b/i.test(lower);
  const hasWhosEatingPhrase = /\bwho'?s\s+eating\b|\bwho\s+is\s+eating\b/i.test(lower);
  const hasWeekSignal = /\b(?:this\s+week|next\s+week|planned|planner|meal\s+plan)\b/i.test(lower);
  if (!hasWeekSignal) return null;
  if (!hasWhosEatingPhrase && !(hasGroupWord && hasEatingWord)) return null;
  // A specific named individual ("Lilly") is the more specific question and already
  // has its own compound above — decline here so that one owns it cleanly.
  if (extractPersonName(u)) return null;
  return [
    { capability: "household-discovery", verb: "search", parameters: { query: "" }, confidence: 0.86 },
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.84),
  ];
};

/** PL-034: Planner + Nutrition Knowledge + Shopping: "What are the top three opportunities in my planner?" */
const PLANNER_NUTRITION_SHOPPING_OPPORTUNITIES_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasPlannerSignal     = /\b(?:plan(?:ned|ner)?|my\s+(?:meal\s+)?plan)\b/.test(lower);
  const hasOpportunitiesSignal = /\b(?:opportunities|top\s+(?:three|suggestions?)|best|improve|optimize|enhance)\b/.test(lower);
  if (!hasPlannerSignal || !hasOpportunitiesSignal) return null;
  return [
    // COMP-DET5 — weekId threaded.
    // 2026-12-02 (item #3) — omitted entirely, not fired-to-gap, when there is none.
    ...plannerWeekSecondaryOrNone(hints, 0.86),
    // COMP-DET8 — "top three opportunities" is nutrition-report's `categories` (room to
    // grow) and `benefits` (coverage gaps) arrays, computed from real household history —
    // see PLANNER_NUTRITION_BALANCE_COMPOUND above for why this replaced nutrition-knowledge.
    {
      capability: "nutrition-report", verb: "read",
      parameters: hints.activePlannerWeekId != null ? { window: "this-week", weekId: hints.activePlannerWeekId } : { window: "all-time" },
      confidence: 0.85,
    },
    // COMP-DET5 — plain "shopping" does not support a "search" verb at all (only
    // read/explain/add/delete/generate — "search" belongs to shopping-discovery); this
    // always hit unsupported_intent. "read scope:list" is shopping's own real read op.
    { capability: "shopping",            verb: "read",    parameters: { scope: "list" },   confidence: 0.83 },
  ];
};

/** SH-040: Shopping + Analyser: "Which items are whole foods and which are more processed?" */
const SHOPPING_ANALYSER_PROCESSING_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  // COMP-DET1 (2026-11-20) — live-caught regression: "products?" here matched
  // PR-071 ("suggest a less processed swap for this product") too, since
  // "processed" + "product" both appear there — but PR-071 is a single-product
  // analysis question, not a shopping-list one, and has nothing to do with
  // this compound. SH-040 itself never says "product" at all (just "items"),
  // so "products?" was never needed for the intended match — removed.
  const hasShoppingSignal = /\b(?:items?|basket|list|shop(?:ping)?)\b/.test(lower);
  const hasProcessingSignal = /\b(?:whole\s+foods?|processed|ultra-processed|upf|processing|additives?|ingredients?|natural)\b/.test(lower);
  if (!hasShoppingSignal || !hasProcessingSignal) return null;
  return [
    // COMP-DET5 (2026-11-21) — "shopping" has no "search" verb; always hit
    // unsupported_intent. "read scope:list" is shopping's own real read op.
    { capability: "shopping", verb: "read",   parameters: { scope: "list" },    confidence: 0.86 },
    { capability: "analyser", verb: "read",   parameters: { scope: "additives" }, confidence: 0.84 },
  ];
};

/** PA-047: Pantry + Meal Discovery: "What can I cook with what I have in my pantry?" */
const PANTRY_MEAL_DISCOVERY_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  // Must explicitly mention pantry/fridge/freezer OR a phrase about ingredients/items on hand
  const hasPantrySignal = /\b(?:pantry|fridge|freezer|larder|cupboard|(?:ingredient|item|food)s?\s+(?:in|on\s+hand|at\s+home|i\s+have|(?:i\s+)?(?:have|got)))\b/.test(lower);
  const hasCookingSignal = /\b(?:cook|make|prep(?:are)?|create)\b/.test(lower);
  if (!hasPantrySignal || !hasCookingSignal) return null;
  return [
    // COMP-DET5 (2026-11-21) — plain "pantry" has no "search" verb (read-only: read/explain
    // only, per pantry-read-handler.ts's own readOnlyVerbGuard); always hit a gap. "read
    // scope:list" is pantry's real read op (the only pantry-discovery is "search").
    { capability: "pantry",          verb: "read", parameters: { scope: "list" },    confidence: 0.86 },
    // COMP-DET5 — "what can I cook with what I have" names no specific food, so the whole
    // utterance was being passed as a literal name/ingredient-text search (matchesMeal),
    // which matches nothing and always returned 0 results. browseAll surfaces real,
    // safety-filtered candidates instead of a guaranteed-empty search.
    { capability: "meal-discovery",  verb: "search", parameters: { query: "", browseAll: true }, confidence: 0.84 },
  ];
};

/** ND-056: Nutrition Knowledge + Profile: "Am I getting enough protein?" */
const NUTRITION_PROFILE_GOALS_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasNutritionSignal = /\b(?:protein|calor(?:ie)?s?|carbs?|fats?|fiber|fibre|vitamin|mineral|nutrient)\b/.test(lower);
  const hasPersonalGoalSignal = /\b(?:enough|getting|reaching|meeting|my\s+(?:goal|target|intake|needs?))\b/.test(lower);
  if (!hasNutritionSignal || !hasPersonalGoalSignal) return null;
  return [
    { capability: "nutrition-knowledge", verb: "read", parameters: { scope: "nutrients" }, confidence: 0.86 },
    { capability: "profile",             verb: "read", parameters: { scope: "profile" },   confidence: 0.84 },
  ];
};

/** ND-061: Diary + Nutrition Knowledge: "What did I eat yesterday and was it balanced?" */
const DIARY_NUTRITION_ANALYSIS_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasDiarySignal = /\b(?:eat|ate|yesterday|today|(?:did|have)\s+i\s+(?:eat|eat|consume|log))\b/.test(lower);
  const hasAnalysisSignal = /\b(?:balanced?|healthy|nutritious|nutrition|good|well)\b/.test(lower);
  if (!hasDiarySignal || !hasAnalysisSignal) return null;
  return [
    // COMP-DET5 (2026-11-21) — plain "diary" has no "search" verb (only
    // read/explain/add/delete/import, and "read" needs a specific { scope: "day" }
    // date this matcher has no date to supply) — always hit unsupported_intent.
    // diary-discovery owns "search" by design; empty query = browse everything.
    { capability: "diary-discovery",     verb: "search", parameters: { query: "" },    confidence: 0.86 },
    { capability: "nutrition-knowledge", verb: "read",   parameters: { scope: "categories" }, confidence: 0.84 },
  ];
};

/** PA-048: Pantry + Nutrition Report: "Which pantry foods help my plant diversity?" */
const PANTRY_NUTRITION_DIVERSITY_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasPantrySignal = /\b(?:pantry|fridge|freezer|stock|have|what\s+(?:i\s+)?(?:have|got))\b/.test(lower);
  const hasDiversitySignal = /\b(?:plant|diversity|variety|different|colorful|variety|nutrient(?:s)?)\b/.test(lower);
  if (!hasPantrySignal || !hasDiversitySignal) return null;
  return [
    // COMP-DET5 — see PANTRY_MEAL_DISCOVERY_COMPOUND above.
    { capability: "pantry",              verb: "read", parameters: { scope: "list" },    confidence: 0.86 },
    // COMP-DET8 (2026-11-21) — "diversity" is nutrition-report's own overview.
    // plantDiversity figure plus the categories the household is lacking, computed
    // from real history — not nutrition-knowledge's generic, household-blind listing.
    // "all-time" (not this-week): a long-term diversity GAP is the question, not one
    // week's snapshot.
    { capability: "nutrition-report", verb: "read",   parameters: { window: "all-time" }, confidence: 0.84 },
  ];
};

/** ND-054: Diary + Nutrition Report (supplement): "How many plants have I eaten this week?" */
const DIARY_NUTRITION_PLANTS_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasDiarySignal = /\b(?:eaten|this\s+week|this\s+past\s+week|how\s+many)\b/.test(lower);
  const hasPlantsSignal = /\bplants?\b/.test(lower);
  if (!hasDiarySignal || !hasPlantsSignal) return null;
  return [
    // COMP-DET5 — see DIARY_NUTRITION_ANALYSIS_COMPOUND above.
    { capability: "diary-discovery",     verb: "search", parameters: { query: "" },       confidence: 0.85 },
    // COMP-DET8 — "how many plants have I eaten THIS WEEK" is, word for word,
    // nutrition-report's own overview.plantDiversity for window "this-week" — not a
    // generic category listing with no connection to what the household actually ate.
    {
      capability: "nutrition-report", verb: "read",
      parameters: hints.activePlannerWeekId != null ? { window: "this-week", weekId: hints.activePlannerWeekId } : { window: "all-time" },
      confidence: 0.84,
    },
  ];
};

/** ND-060: Food Intelligence + Nutrition Knowledge: "How has my nutrition improved compared with last week?" */
const FOOD_INTELLIGENCE_NUTRITION_COMPARISON_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  // COMP-DET5 (2026-11-21) — live-caught misfire: "changed?|improved?|progress|trend" alone
  // (no actual time-comparison term) also matched PL-032 ("which meal should I swap to
  // improve nutrition this week?") — a recommendation question, not a week-over-week
  // comparison, so food-intelligence's `compare` verb correctly gapped ("needs { items }").
  // Narrowed to require an explicit comparison anchor; ND-060 itself keeps "compared" AND
  // "last week" either way, so this costs it nothing.
  const hasComparisonSignal = /\b(?:compared|vs\.?|versus|last\s+week|week\s+ago)\b/.test(lower);
  const hasNutritionSignal = /\b(?:nutrition|nutrition\s+(?:improved?|changed?)|improved?.*nutrition)\b/.test(lower);
  if (!hasComparisonSignal || !hasNutritionSignal) return null;
  return [
    { capability: "food-intelligence",   verb: "compare", parameters: { scope: "nutrition" }, confidence: 0.86 },
    { capability: "nutrition-knowledge", verb: "read",    parameters: { scope: "categories" },   confidence: 0.84 },
  ];
};

/** CB-020: Meal Discovery + Planner: "What can I cook tonight from meals I already have?" */
const MEAL_DISCOVERY_PLANNER_TONIGHT_COMPOUND: CompoundMatcher = (_u, lower, hints) => {
  const hasTonightSignal = /\b(?:tonight|today|this\s+evening|dinner\s+(?:tonight|today))\b/.test(lower);
  const hasMealSignal = /\b(?:meals?|cook|make|prep(?:are)?|recipe|dish)\b/.test(lower);
  if (!hasTonightSignal || !hasMealSignal) return null;
  return [
    // COMP-DET5 (2026-11-21) — live-caught (CG-088): "from meals I already have"/"tonight"
    // names no specific food, so the whole utterance (including an unrelated "Answer as
    // Chef, Coach, Friend..." preamble on CG-088) was being passed as a literal search
    // term — always 0 matches. browseAll surfaces real, safety-filtered candidates.
    { capability: "meal-discovery", verb: "search", parameters: { query: "", browseAll: true }, confidence: 0.86 },
    // COMP-DET5 — scope "today" ALWAYS gaps by explicit, correct design (planner-read-
    // handler.ts: no ordinal "today" inference without a dated anchor — Principle 6). That
    // is honest, not a bug, but when a real active week IS known this question's "tonight"
    // falls inside it, so give the real week instead of a guaranteed gap; only fall back to
    // the (correctly gapping) "today" scope when there is truly no week to anchor to.
    { capability: "planner",        verb: "read",   parameters: hints.activePlannerWeekId != null ? { scope: "week", weekId: hints.activePlannerWeekId } : { scope: "today" }, confidence: 0.84 },
    // COMP-DET9 (2026-11-21) — live-caught (CG-083): the drink-exclusion fix above fixed
    // the wrong-recommendation problem, but exposed a separate one underneath it — the
    // response asserted "your household's gluten-free and keto restrictions" even though
    // NO capability this turn actually supplied that fact (meal-discovery's own safety
    // gate resolves it internally for filtering, but never surfaces WHICH restriction to
    // the LLM, by design — household-withholding.ts deliberately never names one). The
    // model was asserting a real-world-true fact it was never actually given this turn,
    // which is exactly the "sounds right, isn't grounded" failure Principle 6 exists to
    // catch. household's own "dietary-context" scope (same one PH-004/005 use) gives it
    // the real, per-member data to ground the answer in instead of guessing.
    { capability: "household",      verb: "read",   parameters: { scope: "dietary-context" }, confidence: 0.82 },
  ];
};

/** PR-066: Analyser + Household: "Is this cereal a good choice for my family?" */
const ANALYSER_HOUSEHOLD_SUITABILITY_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  // 2026-11-21 (owner-reported): bare "food" used to sit in this alternation and matched
  // ANY question containing that extremely common word (e.g. "what food restrictions does
  // my family have?" — no product in sight), spuriously invoking the analyser alongside
  // the correct household route. Neither benchmark question this compound targets
  // (PR-066 "cereal", PR-070 "product") ever needed it — both are already covered by a
  // real product noun or the demonstrative "this".
  //
  // 2026-11-22 (live-caught) — bare "this" had the SAME over-matching defect "food" did:
  // "is there anything on THIS week's planner..." names no product at all, but "this"
  // alone satisfied the alternation and spuriously fired this compound (alongside
  // PLANNER_DIET_AUDIT_COMPOUND's genuine route) for a question about a WEEK, not a
  // product. Narrowed the demonstrative to "this" immediately followed by a product
  // noun — both benchmark fixtures ("this cereal", "this product") still match exactly;
  // "this week" no longer does.
  const hasProductSignal = /\b(?:this\s+(?:product|item|cereal|ingredient|brand)|product|item|cereal|ingredient|brand)\b/.test(lower);
  const hasHouseholdSignal = /\b(?:my\s+family|my\s+household|(?:everyone|my\s+(?:kids|children|members?)))\b/.test(lower);
  if (!hasProductSignal || !hasHouseholdSignal) return null;
  return [
    { capability: "analyser",  verb: "read", parameters: { scope: "additives" },   confidence: 0.86 },
    { capability: "household", verb: "read", parameters: { scope: "household" }, confidence: 0.84 },
  ];
};

/** PR-070: Household + Analyser: "Does this product fit my household restrictions?" */
const HOUSEHOLD_ANALYSER_RESTRICTIONS_COMPOUND: CompoundMatcher = (_u, lower, _hints) => {
  const hasHouseholdSignal = /\b(?:household|family|restrictions?|allergies?|preferences?|diet(?:ary)?)\b/.test(lower);
  // 2026-11-21 (owner-reported) — same fix as ANALYSER_HOUSEHOLD_SUITABILITY_COMPOUND
  // above: bare "food" spuriously matched "what food restrictions does my family have?",
  // which names no product at all. The PR-070 fixture it targets says "product", already
  // covered below.
  //
  // 2026-11-22 (live-caught) — same defect, bare "this": "is there anything on THIS
  // week's planner that conflicts with our dietary requirements?" has `hasHouseholdSignal`
  // true (via "dietary") and bare "this" satisfied this guard too, spuriously firing
  // alongside the real route (PLANNER_DIET_AUDIT_COMPOUND) for a week question, not a
  // product. Narrowed exactly as the sibling compound above — "this" only counts when
  // immediately followed by a product noun, which the PR-070 fixture ("this product")
  // already is.
  const hasProductSignal = /\b(?:this\s+(?:product|item|cereal|ingredient|brand)|product|item|ingredient|cereal|brand)\b/.test(lower);
  if (!hasHouseholdSignal || !hasProductSignal) return null;
  return [
    { capability: "household", verb: "read", parameters: { scope: "household" }, confidence: 0.86 },
    { capability: "analyser",  verb: "read", parameters: { scope: "additives" },   confidence: 0.84 },
  ];
};


const ALL_COMPOUND_MATCHERS: CompoundMatcher[] = [
  DIET_COMPATIBILITY_COMPOUND,
  PLANNER_DIET_AUDIT_COMPOUND,
  JOURNAL_DIET_AUDIT_COMPOUND,
  SHOPPING_DIET_AUDIT_COMPOUND,
  COOKBOOK_DIET_AUDIT_COMPOUND,
  NUTRITION_DISCOVERY_PLANNER_COMPOUND,
  HOUSEHOLD_MEMBER_PLANNER_COMPOUND,
  HOUSEHOLD_MEAL_SUITABILITY_COMPOUND,
  MEAL_GOAL_FIT_COMPOUND,
  COMPOUND_HEALTH_GOAL_PLANNING_COMPOUND,
  PLANNER_PANTRY_COMPOUND,
  PLANNER_SHOPPING_COMPOUND,
  PLANNER_NUTRITION_BALANCE_COMPOUND,
  PLANNER_FOOD_INTELLIGENCE_COMPOUND,
  HOUSEHOLD_PLANNER_ADAPTATIONS_COMPOUND,
  HOUSEHOLD_MEMBERS_EATING_WEEK_COMPOUND,
  PLANNER_NUTRITION_SHOPPING_OPPORTUNITIES_COMPOUND,
  MEAL_DISCOVERY_PLANNER_TONIGHT_COMPOUND,
  SHOPPING_ANALYSER_PROCESSING_COMPOUND,
  PANTRY_MEAL_DISCOVERY_COMPOUND,
  NUTRITION_PROFILE_GOALS_COMPOUND,
  DIARY_NUTRITION_ANALYSIS_COMPOUND,
  PANTRY_NUTRITION_DIVERSITY_COMPOUND,
  DIARY_NUTRITION_PLANTS_COMPOUND,
  FOOD_INTELLIGENCE_NUTRITION_COMPARISON_COMPOUND,
  ANALYSER_HOUSEHOLD_SUITABILITY_COMPOUND,
  HOUSEHOLD_ANALYSER_RESTRICTIONS_COMPOUND,
  NUTRITION_SHOPPING_PANTRY_COMPOUND,
  PANTRY_NUTRITION_COMPOUND,
  PANTRY_ADD_RECOMMENDATION_COMPOUND,
  DIARY_NUTRITION_COMPOUND,
  // COMP2 — conversational statements. Each is anchored to a statement frame or a
  // money/dislike signal no question-shaped matcher above claims, so none of them
  // can poach an existing route; where they do overlap a capability, deduplication
  // keeps whichever intent carries the higher confidence, exactly as before.
  ON_HAND_COMPOUND,
  DISLIKE_COMPOUND,
  BUDGET_COMPOUND,
];

// ---------------------------------------------------------------------------
// PRODUCT KNOWLEDGE (PHASE5A) — questions about THA ITSELF
// ---------------------------------------------------------------------------
//
// These matchers route on the SHAPE of a product question, and NEVER on THA's
// own vocabulary. There is deliberately no list of page names, feature names or
// capability names anywhere below.
//
// That restraint is Rule PKR27, and it is not a stylistic choice. A list of
// THA's nouns sitting in this file would be a SECOND OWNER of product knowledge
// (Rule PKR13): it would drift the moment a page was renamed or retired, nothing
// would point at it to keep it true, and the failure would surface as the
// Companion confidently routing a household to a surface that no longer exists.
//
// So the matcher extracts the SUBJECT the person asked about and hands it to the
// registry as a search query. The registry — the single owner — decides whether
// THA has such a thing. If it does not, the household gets an honest gap rather
// than an invented answer. The router asks; it never knows.
//
// Placed FIRST in the priority order below. They cannot poach a food question,
// because every one of them requires an explicit product marker ("you", "this
// app", "page", "feature", "setting") that a nutrition question never carries.
// ---------------------------------------------------------------------------

/** Read the map of what can be answered at this caller's tier. */
function productSections(confidence = 0.88): ResolvedIntent {
  return {
    capability: "product-knowledge",
    verb: "read",
    parameters: {},
    confidence,
  };
}

/** Ask the registry whether THA has the thing the person named. */
function productSearch(subject: string, confidence = 0.84): ResolvedIntent | null {
  const q = subject.trim().replace(/[?.!]+$/, "").trim();
  if (!q || q.length < 2) return null;
  return {
    capability: "product-knowledge",
    verb: "search",
    parameters: { query: q },
    confidence,
  };
}

const PRODUCT_KNOWLEDGE_MATCHERS: Matcher[] = [
  // "what can you do?" / "what can you help me with?" / "what are you able to do?"
  (u) => (/\bwhat\s+(?:can|could)\s+you\s+(?:do|help)\b/i.test(u) ? productSections(0.9) : null),

  // "what features does THA have?" / "what can this app do?"
  (u) =>
    /\bwhat\s+(?:features|capabilities)\b/i.test(u) ||
    /\bwhat\s+(?:can|does)\s+(?:this\s+app|the\s+app|tha|the\s+healthy\s+apples)\s+(?:do|offer)\b/i.test(u)
      ? productSections(0.88)
      : null,

  // "what is THA?" / "what does the healthy apples do?"
  (u) =>
    /\bwhat\s+(?:is|are|does)\s+(?:tha|the\s+healthy\s+apples|this\s+app)\b/i.test(u)
      ? productSections(0.86)
      : null,

  // "does THA have a shopping list?" / "does this app support barcode scanning?"
  (u) => {
    const m = u.match(
      /\bdoes\s+(?:tha|the\s+healthy\s+apples|this\s+app|the\s+app)\s+(?:have|support|offer|do|include)\s+(.+?)[\?.!]?\s*$/i,
    );
    return m?.[1] ? productSearch(m[1], 0.86) : null;
  },

  // "what is the planner page?" / "what's the pantry feature for?"
  (u) => {
    const m = u.match(
      /\bwhat(?:'s|\s+is|\s+are)\s+(?:the\s+)?(.+?)\s+(?:page|screen|tab|feature|section|setting|dialog|wizard)\b/i,
    );
    return m?.[1] ? productSearch(m[1], 0.84) : null;
  },

  // "how do I use the planner?" / "how can I get to my cookbook?"
  (u) => {
    const m = u.match(
      /\bhow\s+(?:do|can)\s+i\s+(?:use|find|get\s+to|access|open|turn\s+on|turn\s+off)\s+(?:the\s+|my\s+)?(.+?)[\?.!]?\s*$/i,
    );
    return m?.[1] ? productSearch(m[1], 0.82) : null;
  },
];

// ---------------------------------------------------------------------------
// PREPARATION KNOWLEDGE (PHASE5A) — "does how I cook it change anything?"
// ---------------------------------------------------------------------------
//
// Routes to the nutrition-knowledge owner's `preparations` read scope. The owner
// answers with the three honest states, and the honest state is very often
// "unreviewed" — THA does not know whether that preparation changes that food.
//
// These sit inside the nutrition group and therefore BEFORE meal-discovery, so
// "how should I cook broccoli?" (a knowledge question about broccoli) is not
// poached by "what can I cook?" (a meal-discovery question). The two are
// different questions and only one of them is about a food.
// ---------------------------------------------------------------------------

function preparationRead(entity: string, confidence = 0.84): ResolvedIntent | null {
  const slug = toSlug(entity);
  if (!slug) return null;
  return {
    capability: "nutrition-knowledge",
    verb: "read",
    parameters: { scope: "preparations", slug },
    confidence,
  };
}

const PREPARATION_MATCHERS: Matcher[] = [
  // "how should I cook broccoli?" / "how do I prepare kale?" / "best way to cook salmon"
  (u) => {
    const m = u.match(
      /\b(?:how\s+(?:should|do|can)\s+i\s+(?:cook|prepare)|(?:the\s+)?best\s+way\s+to\s+(?:cook|prepare))\s+(.+?)[\?.!]?\s*$/i,
    );
    return m?.[1] ? preparationRead(m[1], 0.86) : null;
  },

  // "does cooking tomatoes change the nutrition?" / "does roasting broccoli affect its vitamins?"
  (u) => {
    const m = u.match(
      /\bdoes\s+\w+ing\s+(.+?)\s+(?:change|affect|reduce|increase|destroy|lose)\b/i,
    );
    return m?.[1] ? preparationRead(m[1], 0.85) : null;
  },

  // "is frozen spinach as good as fresh?" / "is tinned salmon as healthy as fresh?"
  (u) => {
    const m = u.match(
      /\bis\s+(?:frozen|tinned|canned|dried|smoked|raw|cooked)\s+(.+?)\s+as\s+(?:good|healthy|nutritious)\b/i,
    );
    return m?.[1] ? preparationRead(m[1], 0.85) : null;
  },

  // "what preparations of oats are there?" / "how is salmon usually prepared?"
  (u) => {
    const m =
      u.match(/\bwhat\s+preparations?\s+(?:of|for)\s+(.+?)[\?.!]?\s*$/i) ??
      u.match(/\bhow\s+is\s+(.+?)\s+(?:usually\s+)?(?:prepared|cooked)[\?.!]?\s*$/i);
    return m?.[1] ? preparationRead(m[1], 0.84) : null;
  },
];

// ---------------------------------------------------------------------------
// All specific matchers in priority order
// ---------------------------------------------------------------------------

// A request for an ingredient amount is an analysis of recipe lines in one
// planner week, not a meal-name search. The displayed week is the only trusted
// week pointer; without it, planner:read reports its normal honest gap.
const PLANNER_INGREDIENT_QUANTITY_MATCHERS: Matcher[] = [
  (u, _l, hints) => {
    if (!/\bthis\s+week\b/i.test(u)) return null;
    const match = u.match(
      /\bhow\s+(?:much|many)\s+(.+?)\s+(?:(?:is|are)\s+)?(?:needed|required|do\s+(?:i|we)\s+need|will\s+(?:i|we)\s+need)\b/i,
    );
    if (!match?.[1]) return null;
    const ingredientQuery = cleanFoodTerm(match[1]);
    if (!ingredientQuery) return null;
    return {
      capability: "planner",
      verb: "read",
      parameters: {
        scope: "week",
        ...(hints.activePlannerWeekId != null ? { weekId: hints.activePlannerWeekId } : {}),
        ingredientQuery,
      },
      confidence: 0.97,
    };
  },
];

const ALL_SPECIFIC_MATCHERS: Matcher[] = [
  // PHASE5A — Product Knowledge FIRST. Every matcher requires an explicit product
  // marker ("you", "this app", "page", "feature", "setting"), which no food or
  // planner question carries — so it can neither poach nor be poached.
  ...PRODUCT_KNOWLEDGE_MATCHERS,
  // PHASE5A — Preparation questions, before the generic food routes below (a
  // preparation question names a food AND an act done to it; the food routes
  // would otherwise claim it and answer the wrong question).
  ...PREPARATION_MATCHERS,
  // Nutrition knowledge — most specific first (nutrient/benefit guards fire before foodExplain)
  ...NUTRITION_NUTRIENT_MATCHERS,          // INT26: nutrient-named queries (read/search)
  ...NUTRITION_BENEFIT_EXPLAIN_MATCHERS,   // INT26: benefit concept queries (explain {benefitSlug})
  ...NUTRITION_EXPLAIN_MATCHERS,           // existing: food-benefit explain (explain {foodSlug})
  ...NUTRITION_DIETARY_ATTRIBUTE_MATCHERS, // 2026-11-21: dietary attr (vegan, gluten-free, etc.)
  ...NUTRITION_BENEFIT_FOODS_MATCHERS,     // existing: benefit→foods search
  ...NUTRITION_FOOD_DETAIL_MATCHERS,       // existing: food detail read (scope:food)
  ...NUTRITION_GENERAL_EXPLAIN_MATCHERS,   // INT26: generic "tell me about food" (lowest confidence)
  ...NUTRITION_KNOWLEDGE_SEARCH_MATCHERS,  // INT26: open nutrient/benefit search
  ...NUTRITION_CONCEPT_MATCHERS,           // BENCH3: food-category / concept search ("healthy fats")
  // Nutrition discovery — macro-filtered meal search (INT27)
  ...NUTRITION_DISCOVERY_MATCHERS,
  // Planned ingredient amounts are calculated from the selected week's recipe lines.
  ...PLANNER_INGREDIENT_QUANTITY_MATCHERS,
  // Planner discovery — search for meals within the planner (INT28)
  ...PLANNER_DISCOVERY_MATCHERS,
  // Household discovery — search members, dietary preferences, allergens (INT29)
  ...HOUSEHOLD_DISCOVERY_MATCHERS,
  // Shopping discovery — search shopping list items by name or category (INT30)
  ...SHOPPING_DISCOVERY_MATCHERS,
  // Pantry discovery — search pantry items by name or ingredient key (INT31)
  ...PANTRY_DISCOVERY_MATCHERS,
  // Diary discovery — search food diary entries by food name (INT32)
  ...DIARY_DISCOVERY_MATCHERS,
  // All other capabilities
  ...PLANNER_MATCHERS,
  ...SHOPPING_MATCHERS,
  ...PANTRY_MATCHERS,
  ...NUTRITION_REPORT_MATCHERS,
  ...DIARY_MATCHERS,
  ...HOUSEHOLD_MATCHERS,
  ...PROFILE_MATCHERS,                     // BENCH3: first utterance-derived route to profile
  ...FOOD_INTELLIGENCE_MATCHERS,           // BENCH4: first utterance-derived route to food-intelligence
  ...CONVERSATIONAL_MATCHERS,              // COMP2: time/effort-pressure statements
  ...MEAL_DISCOVERY_MATCHERS,
  ...MEALS_MATCHERS,
  ...TEMPLATES_MATCHERS,
  ...NUTRITION_KNOWLEDGE_CONCEPT_MATCHERS,  // COMP-DET2 (2026-11-20) — generic food concepts
  ...ANALYSER_MATCHERS,
  ...PARTNERS_MATCHERS,
];

// ---------------------------------------------------------------------------
// Keyword fallbacks (lower confidence, vocabulary-only signals)
// ---------------------------------------------------------------------------

interface KeywordFallback {
  readonly pattern: RegExp;
  readonly capability: string;
  /**
   * Static parameters, or a function of the surface hints. Needed by the planner
   * fallback: a static `{}` can never carry `activePlannerWeekId`, so a planner
   * question that only this (lower-confidence, vocabulary-only) entry recognises
   * — e.g. "how much chicken do I have on the planner this week", which names no
   * phrasing any PLANNER_MATCHERS/PLANNER_DISCOVERY_MATCHERS entry covers — would
   * silently read whatever week the handler defaults to, never the week on screen.
   */
  readonly parameters:
    | Readonly<Record<string, unknown>>
    | ((hints: IntentResolutionHints) => Readonly<Record<string, unknown>>);
  readonly confidence: number;
}

/**
 * BENCHINT4 (RC2, T2.3) — the planner fallback matched the VERB "plan".
 *
 * `/(?:meal\s+)?plan/` fired on CG-085 ("I want to build muscle but also lower
 * cholesterol. How should I plan?"), routing a nutrition question to the planner and
 * producing `gap / no-knowledge` — the most harmful of the twelve R2 misroutes, because
 * the user asked about health goals and was told the platform knows nothing about their
 * meal plan. Nothing else was proposed, so a coverage floor became the routing decision.
 *
 * The lookbehind admits `plan` only as a NOUN — preceded by a determiner, possessive,
 * adjective or the noun-modifiers `meal` / `week's` — and rejects it after a pronoun or
 * `to`, which is where the verb lives ("should I plan", "help me plan", "I plan to").
 *
 * `week` / `weekly` are deliberately RETAINED. BENCHINT3 T2.3 proposed removing the bare
 * noun `week` as well (on ND-054's "How many plants have I eaten this week?"), but that
 * token is the ONLY planner route for PL-027 ("Have I repeated too many meals this week?",
 * fixture `planner.read`): strip it and the utterance proposes no planner intent at all,
 * demoting PL-027 from `reached-intended` to `capability-miss` — gate R1, which caps at 40,
 * BELOW R2's 55. The measured cost of the removal is strictly worse than the defect it closes.
 *
 * PL-028 ("Where can I add more vegetables to my plan this week?") does NOT depend on it: its
 * planner route comes from a noun-phrase matcher at 0.75, on "my plan", and survives the token's
 * removal. That distinction is measured, not assumed — an earlier draft of this comment claimed
 * both questions depended on `week`, and only one does.
 *
 * ND-054's planner route is a CONTRIBUTING cause there (its primary root cause is RC4, a missing
 * capability surface), never a gate.
 * Evidence: `docs/implementation/benchmarking/BENCHINT4_INTENT_ROUTING_CONVERGENCE.md` §4.2.
 */
const PLANNER_FALLBACK_PATTERN =
  /\b(?:planner|schedule|week(?:ly)?)\b|(?<!\b(?:to|i|we|you|they|he|she|me|us)\s)\bplans?\b/i;

/**
 * BENCHINT4 (RC2, T2.1) — the nutrition NOUN fallback.
 *
 * `nutrition(?:al)?\b` could not match "nutritionally": the optional group ends at
 * `nutritional` and the trailing `ly` defeats the `\b`. ND-058 ("Which meals were strongest
 * nutritionally this week?") therefore never proposed `nutrition-knowledge` at all — the one
 * adverbial form a person is most likely to say was the one form the fallback could not see.
 * `nutrition(?:al(?:ly)?)?` closes it. Confidence and every other token are unchanged.
 */
const NUTRITION_NOUN_FALLBACK_PATTERN =
  /\b(?:nutrients?|vitamins?|minerals?|nutrition(?:al(?:ly)?)?|(?:health\s+)?benefits?)\b/i;

/**
 * BENCHINT4 (RC2, T2.2) — the nutrient / benefit VOCABULARY floor.
 *
 * The noun fallback above contained NO nutrient names and NO benefit names, though both
 * canonical vocabularies sit 2,100 lines above it: `KNOWN_NUTRIENT_TERMS` could not see
 * "protein" (CB-016) and `KNOWN_BENEFIT_TERMS` could not see "cholesterol" or "muscle"
 * (CG-085), so neither question ever proposed a nutrition capability. This entry consults
 * those two vocabularies DIRECTLY rather than restating their words in a third list: a term
 * added to either now reaches routing with no edit here, and the two can never drift.
 *
 * WHY IT IS A SEPARATE ENTRY, AND WHY ITS CONFIDENCE IS 0.49.
 *
 * A nutrient word is weaker evidence of a nutrition-knowledge question than the word
 * "nutrition" itself: "high-protein meals I have planned" is a planner question that merely
 * names a nutrient. Folding this vocabulary into the 0.58 noun fallback made it fire on such
 * turns and, at 0.58, it OUTRANKED the 0.50 personalisation baseline — displacing `profile`
 * from the `MAX_INTENTS` cap on exactly the compound turns INT33's tests pin. It also handed
 * the Context Composition Engine `nutrition-knowledge:read {scope:"foods"}` — the entire
 * 611-food registry, whose eight guaranteed core seats crowd out real evidence (INT17 §8
 * open item 7) — on turns that never asked for it.
 *
 * So this is a COVERAGE FLOOR, and it takes the coverage-floor band the `meals` entry below
 * already documents: strictly beneath the always-on `profile` baseline (0.50), which it must
 * never displace, and above the `meals` floor (0.48) so the two never tie. When a nutrition
 * noun IS present the 0.58 entry fires too, and deduplication keeps the higher confidence —
 * so no turn that routed nutrition-knowledge before routes it more weakly now.
 */
const NUTRIENT_BENEFIT_VOCABULARY_PATTERN = new RegExp(
  `${KNOWN_NUTRIENT_TERMS.source}|${KNOWN_BENEFIT_TERMS.source}`,
  "i",
);

const KEYWORD_FALLBACKS: KeywordFallback[] = [
  {
    pattern: PLANNER_FALLBACK_PATTERN,
    capability: "planner",
    // The week on screen, when the surface published one — same shape the
    // dedicated PLANNER_MATCHERS pass, so this low-confidence vocabulary-only
    // route never answers about a different week than the household is looking at.
    parameters: (hints) =>
      hints.activePlannerWeekId != null ? { scope: "week", weekId: hints.activePlannerWeekId } : {},
    confidence: 0.60,
  },
  {
    // COMP-DET1 (2026-11-20) — "shopping\s+list" DELIBERATELY removed from
    // this alternation (same bug/fix as the pantry keyword fallback below).
    // shopping-discovery's own dedicated matchers already own every "shopping
    // list" phrasing at higher confidence (0.88-0.92); this fallback firing
    // too, unconditionally, created the same false two-capability duplicate.
    // basket/grocery/groceries stay — shopping-discovery's matchers don't use
    // those words, so there is no equivalent overlap for them.
    pattern: /\b(?:basket|grocery|groceries)\b/i,
    capability: "shopping",
    parameters: { scope: "list" },
    confidence: 0.62,
  },
  // COMP-DET1 (2026-11-20) — "pantry" DELIBERATELY removed from this keyword
  // fallback's alternation (third duplicate-match source found, same bug as
  // PANTRY_MATCHERS/PANTRY_DISCOVERY_MATCHERS above). Keyword fallbacks run
  // unconditionally regardless of whether a higher-confidence specific
  // matcher already fired for this utterance, and per-capability dedup never
  // catches it because "pantry" (this fallback) and "pantry-discovery" (the
  // specific matcher) are different capability ids. fridge/freezer/larder/
  // cupboard/food-stock stay — pantry-discovery's matchers only ever use the
  // literal word "pantry", so there is no equivalent overlap for those words.
  {
    pattern: /\b(?:fridge|freezer|larder|cupboard|food\s+stock)\b/i,
    capability: "pantry",
    parameters: { scope: "list" },
    confidence: 0.60,
  },
  {
    pattern: /\b(?:food\s+diary|(?:my\s+)?(?:food\s+)?log|logged|tracked|food\s+mood|food\s+energy)\b/i,
    capability: "diary",
    parameters: {},
    confidence: 0.55,
  },
  {
    // COMP-DET1 (2026-11-29) — "household" DELIBERATELY removed from this
    // alternation, same bug/fix as the shopping-list and pantry removals
    // above. "household" is a common QUALIFIER inside otherwise single-
    // capability questions ("can my household eat brisket?", "is this safe
    // for my household?") — the dedicated compound/specific matchers that
    // genuinely answer a household-primary question already return
    // `capability: "household"` at 0.84+ confidence, so removing the bare
    // word from this 0.60 catch-all loses no real coverage. Leaving it in
    // added a spurious second resolved intent to every such question,
    // pushing `routedQueried.length` to 2 and skipping the precise
    // handler-computed `deterministicAnswer` short-circuit in favour of
    // full LLM generation — live-caught: "can my household eat brisket?"
    // got "conflicts with your household's vegetarian restriction, which
    // applies to everyone at the table" (wrong — only one member is
    // vegetarian) instead of the handler's own correct, per-member answer.
    // family members?/housemates?/everyone in stay — none of those appear
    // as a stray qualifier inside an unrelated single-capability question
    // the way the bare word "household" does.
    pattern: /\b(?:family\s+members?|housemates?|everyone\s+in)\b/i,
    capability: "household",
    parameters: { scope: "household" },
    confidence: 0.60,
  },
  {
    pattern: NUTRITION_NOUN_FALLBACK_PATTERN,
    capability: "nutrition-knowledge",
    parameters: { scope: "foods" },
    confidence: 0.58,
  },
  {
    // BENCHINT4 (T2.2) — coverage floor. Same capability as the entry above; deduplication
    // keeps the higher confidence when both fire. Must never displace the 0.50 baseline.
    pattern: NUTRIENT_BENEFIT_VOCABULARY_PATTERN,
    capability: "nutrition-knowledge",
    parameters: { scope: "foods" },
    confidence: 0.49,
  },
  {
    pattern: /\b(?:plan\s+)?templates?\b/i,
    capability: "templates",
    parameters: { scope: "plan-templates" },
    confidence: 0.60,
  },
  {
    pattern: /\b(?:additives?|e[-. ]?number|upf|ultra[-. ]?processed|nova)\b/i,
    capability: "analyser",
    parameters: { scope: "additives" },
    confidence: 0.62,
  },
  // COMP-DET1 (2026-11-20) — fourth instance tonight of the same duplicate-
  // match bug (pantry/shopping, then PARTNERS_MATCHERS' own specific matcher
  // just above, now this keyword fallback too): a bare "retailers|supermarkets"
  // keyword fires unconditionally alongside PH-006's profile match for the
  // self-referential "what supermarkets have I selected?" phrasing. Keyword
  // fallbacks are plain {pattern} objects, not functions, so the exclusion has
  // to live inside the regex itself — a negative lookahead checking the whole
  // utterance for PH-006's owned phrasing before allowing the keyword match.
  {
    pattern: /^(?!.*\bhave\s+i\s+(?:selected|chosen|picked|set)\b).*\b(?:retailers?|supermarkets?)\b/i,
    capability: "partners",
    parameters: { scope: "retailers" },
    confidence: 0.62,
  },
  {
    // INT35 (INT34 G1/G2): "meal(s)" added — it was absent from every fallback, so
    // any meal-noun query without a specific pattern match had zero capability coverage.
    // Confidence sits BELOW the profile always-on (0.50): this entry is a coverage
    // floor for otherwise-unmatched meal queries, and must never displace the
    // personalisation baseline from the MAX_INTENTS cap when specific matchers fired.
    //
    // COMP-DET3 (2026-11-21) — the comment above always SAID this must defer to a
    // specific matcher that already fired, but the regex never actually enforced
    // that: the bare word "meal(s)" in "what's on my meal plan this week?" (PL-023)
    // or "what meals are missing from my plan?" (PL-025) matched unconditionally,
    // adding a second (noise) "meals" capability alongside PLANNER_MATCHERS' own
    // high-confidence match of the exact same utterance (same duplicate-routing
    // bug pattern as PA-045/SH-035/PH-006 — dedup is per-capability-id only, so a
    // different capability's lower-confidence match is never caught). PL-023's own
    // fixture expectation is "planner.read" alone. Fixed by excluding PLANNER_
    // MATCHERS' own first-entry phrasing (verbatim) before the bare keyword test —
    // every other "recipe/cook/dish/ingredient" phrasing this floor exists for is
    // untouched. This ALSO re-enables the single-capability deterministic-answer
    // short-circuit for the planner "week" read (see planner-read-handler.ts).
    pattern: /^(?!.*\b(?:what(?:'s|\s+is)\s+on\s+(?:my\s+)?(?:meal\s+)?plan(?:ner)?|what\s+meals?\s+do\s+(?:I|we)\s+have|what\s+do\s+(?:I|we)\s+have\s+planned)\b).*\b(?:recipes?|meals?|cook|dish(?:es)?|ingredients?)\b/i,
    capability: "meals",
    parameters: { scope: "summary" },
    confidence: 0.48,
  },
];

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

function dedupe(intents: ResolvedIntent[]): ResolvedIntent[] {
  const best = new Map<string, ResolvedIntent>();
  for (const intent of intents) {
    const existing = best.get(intent.capability);
    if (!existing || intent.confidence > existing.confidence) {
      best.set(intent.capability, intent);
    }
  }
  return Array.from(best.values());
}

// ---------------------------------------------------------------------------
// Surface primary builder
// ---------------------------------------------------------------------------

function buildSurfacePrimary(
  capId: string,
  hints: IntentResolutionHints,
): ResolvedIntent {
  let params: Record<string, unknown> = {};
  switch (capId) {
    case "planner":
      params = hints.activePlannerWeekId != null
        ? { scope: "week", weekId: hints.activePlannerWeekId }
        : {};
      break;
    case "nutrition-knowledge":
      params = hints.currentFoodSlug
        ? { scope: "food", slug: hints.currentFoodSlug }
        : { scope: "foods" };
      break;
    case "pantry":    params = { scope: "list" };           break;
    case "diary":     params = { scope: "day", date: hints.temporalAnchor }; break;
    case "shopping":  params = { scope: "list" };           break;
    case "household": params = { scope: "household" };      break;
    case "partners":  params = { scope: "retailers" };      break;
    case "templates": params = { scope: "plan-templates" }; break;
    case "analyser":  params = { scope: "additives" };      break;
    // PHASE5D — Conversational Cookbook. `meals.read` has always supported
    // scope "detail" (meals-read-handler.ts:342), and this is the one surface
    // that never used its pointer: planner reads its week and nutrition reads its
    // food, but meals hard-coded the LIST. So on an open meal, "is it good for the
    // kids?" was answered about the household's whole cookbook. Now it is answered
    // about the meal on screen — when there is one, and about the list when there
    // is not, which is what a Cookbook with nothing open honestly is.
    case "meals":
      params = hints.selectedMealId != null
        ? { scope: "detail", mealId: hints.selectedMealId }
        : { scope: "list" };
      break;
  }
  return { capability: capId, verb: "read", parameters: params, confidence: 0.65 };
}

// ---------------------------------------------------------------------------
// PatternIntentResolver
// ---------------------------------------------------------------------------

/**
 * The production pattern-based implementation of IIntentResolver.
 * Exported as a singleton via `patternIntentResolver` for injection into the
 * Conversation Gateway and any future input adapter.
 */
// ---------------------------------------------------------------------------
// PHASE5E — THE OPPORTUNITY EXPLAIN PATH (a deliberate short-circuit)
// ---------------------------------------------------------------------------
//
// This is the ONLY `opportunity-delivery` matcher on the platform, and it is
// deliberately not a matcher in the ordinary sense: it SHORT-CIRCUITS `resolve()`
// before any other matcher runs. Three reasons, and the first is the one that matters.
//
//  1. THE INT42 "DOUBLE DELIVERY PATH" WARNING IS HONOURED STRUCTURALLY, NOT BY CARE.
//     The FOOD_INTELLIGENCE matchers above carry an explicit note: "If a future
//     workstream ever adds OPPORTUNITY_DELIVERY_MATCHERS, these two matchers MUST be
//     revisited so the two never co-fire on one turn." A short-circuit makes co-firing
//     IMPOSSIBLE rather than merely unlikely — nothing else runs. The note's constraint
//     is met by construction, so no future edit to those matchers can silently break it.
//
//     Note also that `explain` is not a delivery verb: it neither collects nor resolves.
//     It reads ONE already-delivered card. So even if it did co-fire, it would not be a
//     second delivery path — but "would not be" is a weaker guarantee than "cannot be",
//     and this seam is load-bearing for trust.
//
//  2. IT IS THE WHOLE ANSWER. The household clicked "Why this?" on one specific card.
//     There is exactly one honest response and it is grounded in that card's evidence.
//     Letting `planner.read` or `profile.read` into the pool would spend the Context
//     Composition Engine's budget (INT17) grounding the model on things the household
//     did not ask about — and it is precisely that dilution ("answer about the DOMAIN
//     under a button that promised to explain THAT CARD") that PHASE5D §9.1 named a
//     trust defect and withdrew the affordance rather than ship.
//
//  3. IT CANNOT FIRE BY ACCIDENT. It requires BOTH a pointer the surface explicitly
//     published (`selectedOpportunityId` — set only by the "Why this?" affordance, never
//     by merely viewing a page) AND a why-shaped utterance. A household typing "what's
//     for dinner?" with a card on screen is completely unaffected.
//
// The verb is `explain` — a READ verb (permissions.ts READ_ONLY_VERBS → ConfirmationTier
// "none"). No write verb on this capability is resolver-reachable, so `detectWriteIntent`'s
// advisory-frame escape hatch (ND-059) remains safe, exactly as the FOOD_INTELLIGENCE note
// requires.
// ---------------------------------------------------------------------------

/**
 * "Why this?", "why are you suggesting this", "explain this", "how do you know", "why?".
 * Deliberately narrow: this only ever runs when a card pointer is already present, so it
 * does not need to defend against poaching a neighbouring capability's questions.
 */
const OPPORTUNITY_EXPLAIN_PATTERN =
  /\b(why|explain|reason|how do you know|what makes you|where.{0,12}from|says who|justify)\b/i;

function resolveOpportunityExplain(
  lower: string,
  hints: IntentResolutionHints,
): ResolvedIntent | null {
  const opportunityId = hints.selectedOpportunityId?.trim();
  if (!opportunityId) return null;
  if (!OPPORTUNITY_EXPLAIN_PATTERN.test(lower)) return null;

  return {
    capability: "opportunity-delivery",
    verb: "explain",
    parameters: { opportunityId },
    // High, but not certain: the pointer is unambiguous, so the only residual doubt is
    // whether the household meant THIS card — and they clicked its own button.
    confidence: 0.95,
  };
}

/**
 * COMP4 — the planner twin of `resolveOpportunityExplain`, and deliberately its
 * mirror image rather than a new mechanism.
 *
 * Before this, "why is this meal in my plan?" matched no `explain` matcher at
 * all. It fell through to the planner keyword fallback and resolved to
 * `planner.read`, which returns the plan's CONTENTS — so the language model was
 * handed a list of meals and a prompt telling it to "explain the why", and it
 * obliged. The explanation a household read was the model's, not THA's.
 *
 * Same narrowness as the opportunity twin: this only fires when a surface has
 * pointed at one specific entry, so it cannot poach a neighbouring capability's
 * questions.
 */
function resolvePlannerExplain(
  lower: string,
  hints: IntentResolutionHints,
): ResolvedIntent | null {
  const entryId = hints.selectedPlannerEntryId;
  if (entryId === undefined || !Number.isFinite(entryId)) return null;
  // The same question vocabulary the opportunity twin answers — one wording
  // list, so "why this?" cannot mean different things on two surfaces.
  if (!OPPORTUNITY_EXPLAIN_PATTERN.test(lower)) return null;

  return {
    capability: "planner",
    verb: "explain",
    parameters: { entryId },
    confidence: 0.95,
  };
}

export class PatternIntentResolver implements IIntentResolver {
  async resolve(
    utterance: string,
    hints: IntentResolutionHints,
  ): Promise<ResolvedIntent[]> {
    return (await this.resolveWithProvenance(utterance, hints)).intents;
  }

  async resolveWithProvenance(
    rawUtterance: string,
    hints: IntentResolutionHints,
  ): Promise<IntentResolutionWithProvenance> {
    // COMP_SC1 — deterministic typo correction against the verb/benefit/nutrient
    // vocabulary the matchers below key off (e.g. "boot" → "boost"), applied once
    // here so every matcher in this file benefits without being touched individually.
    // See intent-spellcheck.ts for why this exists and why it is NOT the food
    // spellchecker. Everything downstream in this function uses the corrected text;
    // callers outside this method still hold their own original utterance.
    const utterance = correctUtteranceForIntentMatching(rawUtterance);
    const lower = utterance.toLowerCase();

    // PHASE5E — see the block comment above. This returns before every other matcher,
    // by design: one card was asked about, one card is answered about.
    const explainOpportunity = resolveOpportunityExplain(lower, hints);
    if (explainOpportunity) return { intents: [explainOpportunity], matcherTier: "strong" };

    // COMP4 — the planner twin, same rule: one entry was asked about, one entry
    // is answered about. Ordered after the opportunity pointer because a card
    // is the more specific thing to have clicked when both are somehow present.
    const explainPlannerEntry = resolvePlannerExplain(lower, hints);
    if (explainPlannerEntry) return { intents: [explainPlannerEntry], matcherTier: "strong" };

    const collected: ResolvedIntent[] = [];

    // INT35: true once any UTTERANCE-DERIVED signal fires (steps 0, 1, 3). The
    // surface-primary (step 2) and profile always-on (step 4) are context, not
    // understanding — when nothing utterance-derived fires, the resolution is
    // marked unrecognised so the gateway can respond "did not understand"
    // instead of a generic non-answer.
    let understood = false;
    let strongMatcherFired = false;
    let weakMatcherFired = false;

    // 0. Compound matchers (INT33) — cross-domain questions, run before single-domain.
    //    Each matcher returns 2–3 intents for distinct capabilities; all enter the pool.
    //    Deduplication (step 5) keeps the highest-confidence intent per capability, so
    //    a higher-confidence single-domain match below will override a compound match
    //    for the same capability when the question is genuinely single-domain.
    for (const matcher of ALL_COMPOUND_MATCHERS) {
      const results = matcher(utterance, lower, hints);
      if (results !== null) {
        understood = true;
        strongMatcherFired = true;
        for (const r of results) collected.push(r);
      }
    }

    // 1. Specific pattern matchers (high confidence)
    for (const matcher of ALL_SPECIFIC_MATCHERS) {
      const result = matcher(utterance, lower, hints);
      if (result !== null) {
        understood = true;
        strongMatcherFired = true;
        collected.push(result);
      }
    }

    // Generic overview phrasing contributes a useful deterministic read but is
    // weak evidence about the actual question. It does not prevent the model
    // fallback unless a compound/specific matcher above also fired.
    for (const matcher of PLANNER_OVERVIEW_FALLBACKS) {
      const result = matcher(utterance, lower, hints);
      if (result !== null) {
        understood = true;
        weakMatcherFired = true;
        collected.push(result);
      }
    }

    // 3. Keyword fallbacks (lower confidence)
    for (const fb of KEYWORD_FALLBACKS) {
      if (fb.pattern.test(lower)) {
        understood = true;
        weakMatcherFired = true;
        collected.push({
          capability: fb.capability,
          verb: "read",
          parameters: typeof fb.parameters === "function" ? fb.parameters(hints) : fb.parameters,
          confidence: fb.confidence,
        });
      }
    }

    // COMP2: a recognised conversational statement that named no groundable entity.
    // Only genuinely required when NOTHING utterance-derived routed — a question the
    // platform can answer is answered, never asked back. Evaluated after steps 0/1/3
    // for exactly that reason, which is why step 2 now follows rather than precedes
    // them (deduplication and sorting make the collection order irrelevant: no
    // surface-primary confidence, 0.65, collides with a keyword fallback's).
    let clarificationPrompt: string | null = null;
    if (!understood) {
      for (const clarify of CONVERSATIONAL_CLARIFIERS) {
        clarificationPrompt = clarify(utterance, lower);
        if (clarificationPrompt !== null) break;
      }
    }

    // 2. Surface-based primary capability (medium confidence). Suppressed while a
    //    clarification is pending: surface primary is a ROUTED intent, so leaving it
    //    in would ground the turn on whatever page the user is looking at and the
    //    gateway would never reach the "no-route" branch that voices the prompt.
    const primaryCap = SURFACE_CAP[hints.surface];
    if (primaryCap && clarificationPrompt === null) {
      collected.push(buildSurfacePrimary(primaryCap, hints));
    }

    // 4. Profile — always included for personalisation context. Marked baseline
    //    (INT35): it never counts as understanding the question. When NO
    //    utterance-derived matcher fired, it also carries a gap so the gateway
    //    knows the utterance itself was not answered: "needs-clarification" with a
    //    prompt when COMP2 recognised the shape but not the entity, "unknown"
    //    otherwise.
    collected.push({
      capability: "profile",
      verb: "read",
      parameters: {},
      confidence: 0.50,
      baseline: true,
      ...(understood
        ? {}
        : clarificationPrompt !== null
          ? { gap: { kind: "needs-clarification" as const, clarificationPrompt } }
          : { gap: { kind: "unknown" as const } }),
    });

    // 5. Deduplicate (keep highest confidence per capability), sort, cap
    const intents = dedupe(collected)
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, MAX_INTENTS);
    return {
      intents,
      matcherTier: strongMatcherFired ? "strong" : weakMatcherFired ? "weak" : "none",
    };
  }
}

/** Production singleton. Inject via constructor for tests. */
export const patternIntentResolver = new PatternIntentResolver();
