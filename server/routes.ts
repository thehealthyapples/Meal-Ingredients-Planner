import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { setupAuth, hashPassword } from "./auth";
import { api } from "@shared/routes";
import { scaleIngredient, hasScalableQuantity } from "@shared/scale-ingredient";
import { planServings } from "@shared/serving-plan";
import { PERSONALITY_IDS } from "@shared/companion-personality";
import {
  withheldClause,
  withheldNote,
  nothingSuitableNote,
  safetyUnavailableNote,
} from "@shared/explanations/household-withholding";
import { z } from "zod";
import axios from "axios";
import * as cheerio from "cheerio";
import { parseIngredient, consolidateIngredients, formatQuantityMetric, formatQuantityImperial, detectIngredientCategory, isGarbageIngredient, INGREDIENT_CATEGORIES } from "./lib/ingredient-utils";
import { lookupPricesForIngredient } from "./lib/price-lookup";
import { consolidateAndNormalize, normalizeIngredient, convertToGrams } from "./lib/ingredient-normalization-service";
import { matchProductsForIngredient } from "./lib/product-matching-service";
import { analyzeProduct } from "./lib/product-analysis";
import { sendBasketToSupermarket, getSupportedSupermarkets } from "./lib/grocery-integration";
import { analyzeProductUPF, buildTHAExplanation } from "./lib/upf-analysis-service";
import { isWholeFoodIngredient } from "./lib/smp-rating-service";
import {
  searchKnowledgeRegistry,
  listFoodCategories,
  listFoodCards,
  getFoodDetailView,
  getNutrientDetailView,
  getBenefitDetailView,
  resolveIngredientsToKnowledgeSummary,
  getFoodsForNutrient,
  getFoodsForNutrients,
  getSimilarFoodsByNutrients,
  findBestFoodMatch,
} from "./services/nutrition-knowledge-registry";
import { searchPixabayFoodImage } from "./services/food-image-search";
// BENCHINT2 — meal derivation (nutrition + allergens) and the recipe-page extraction helpers it
// uses were route-local functions in this file. They are now services, so the ONE derivation path
// is reachable by every producer of a meal — this route, and the Benchmark World seeder — instead
// of being duplicated or silently skipped. Behaviour is unchanged: this is an extraction, not a
// rewrite. See docs/implementation/benchmarking/BENCHINT2_BENCHMARK_RUNTIME_CONVERGENCE.md.
import {
  autoAnalyzeMeal,
  forgetAnalyzedMeal,
  scrapeNutritionFromSource,
  cleanIngredientForLookup,
  isDescriptiveUnitIngredient,
  parseIngredientGrams,
  fallbackIngredientGrams,
} from "./services/meal-analysis";
import {
  isMacroLine,
  extractNutritionFromText,
  extractJsonLdRecipe,
  extractJsonLdNutrition,
  type JsonLdRecipe,
} from "./services/recipe-scraping";
import { createBasket, getBasketSupermarkets } from "./lib/supermarket-basket-service";
import { generateSmartSuggestion, type SmartSuggestSettings, type LockedEntry } from "./lib/smart-suggest-service";
import { rankMealsByIngredients } from "./lib/smart-meal-creation-engine";
import { searchAllRecipes, searchJamieOliver, searchSeriousEats, searchEdamam, searchApiNinjas, searchBigOven, searchFatSecret, type ExternalMealCandidate } from "./lib/external-meal-service";
import { seedSourceSettings, isSourceCallable, getSourceKeyForUrl, logAuditEvent, getAllSourceSettings, updateSourceSettings, getAuditLogs } from "./lib/recipe-source-gate";
import { shouldExcludeRecipe, scoreRecipeForDiet } from "@shared/dietRules";
import { resolvePlannerComplianceContext, isComplianceActive, isMealCompliantForUser } from "./lib/planner-compliance";
import { expandSearchQuery, correctFoodSpelling, conservativeSpellCorrect, suggestSpellings } from "@shared/food-synonyms";
import { parseIngredient as parseIngredientShared } from "@shared/parse-ingredient";
import { INGREDIENT_TAXONOMY } from "@shared/ingredient-taxonomy";
import { normalizeIngredientKey, singularizeIngredientKey } from "@shared/normalize";
import { nutritionFocusLabel } from "@shared/nutrition-focus";
import { discover } from "../shared/discovery/engine";
import { alternatives } from "../shared/alternatives/engine";
import { stories } from "../shared/stories/engine";
import { seasonalStories } from "../shared/seasonal/engine";
import { deriveHouseholdCompanionFields } from "./lib/household-companion-fields";
import type { HouseholdHistory, MealEntry } from "../shared/stories/types";
import type { AlternativeContext, Diet as AlternativeDiet } from "../shared/alternatives/types";
import { lookupFoodConstruct, isLikelyFoodConstruct, logUnrecognisedConstruct, logConstructMappingFailure } from "@shared/food-constructs";
import { insertMealTemplateSchema, insertFreezerMealSchema, updateMealSchema, householdMembers, users, type InsertProductMatch } from "@shared/schema";
import { importGlobalMeals, getImportStatus } from "./lib/openfoodfacts-importer";
import { sanitizeUser } from "./lib/sanitizeUser";
import { classifyAndEnrich, lookupClassification, updateClassification, applyClassificationToItems } from "./lib/classification-store";
import { runBackfill } from "./lib/backfill-classifier";
import { runCategoryNormalisation } from "./lib/normalise-categories";
import { matchSubstitutionRules, collectProhibitedPhrases } from "@shared/substitution-rules";
import { runAmbiguousCategoryBackfill } from "./lib/backfill-ambiguous-categories";
import { isAdmin, hasPremiumAccess, hasFeatureAccess, assertAdmin } from "./lib/access";
import { fetchBridgeActivity } from "./lib/bridge-activity-client";
import { entitlementsFromUser } from "./commerce/entitlement-service";
import { limitFor } from "@shared/commerce";
import {
  summarizeOverview,
  summarizeCapabilities,
  summarizeIntents,
  summarizeContext,
  summarizeCompanion,
  summarizeKnowledge,
  summarizePlanner,
  summarizeBenchmarks,
  summarizeBehaviour,
} from "./intelligence/observation/observation-engine";
import {
  describeBehaviourRegistry,
  resolveBehaviour,
  sealBehaviourDecision,
  buildCompanionExperience,
  // PHASE5E (NTC-P1) — the notice voice seam, dormant since EWX1 until this workstream.
  phraseNotice,
} from "./intelligence/conversation/behaviour-engine";
import {
  buildExecutionTimeline,
  summarizeTimelineSessions,
  timelineToCsv,
} from "./intelligence/observation/execution-timeline";
// COACH1 — the Companion Notice Engine's pure producers + the Silence Rules. This
// route is the ONE governed proactive channel named by
// docs/architecture/THA_COMPANION_NOTICE_ENGINE_ARCHITECTURE.md §7 as missing.
import {
  noticeNutritionTrend,
  noticeOpportunities,
  noticeSeasonal,
  // PRESENCE2 — the household's own eating, from the Story Engine via PHASE5B's
  // one derivation. Replaces `noticeStreak` and `noticeDiversity`, retired under
  // GEA13 (see the notices route below).
  noticeHouseholdStory,
  // PHASE5E (NTC-P4) — confirmed household learning as the eighth notice source.
  noticeLearning,
  applySilenceRules,
  MAX_NOTICES_PER_MOMENT,
  type Notice,
  type OpportunityLike,
  type ConfirmedLearningLike,
} from "./intelligence/conversation/notice-engine";
import { enrichRetailData, STORE_TAG_MAP, UK_RETAILER_STORE_TAGS } from "./lib/retailIntelligence";
import { getCanonicalProduct, isCompatibleSwap } from "./lib/productCanonicaliser";
import { getHouseholdForUser } from "./lib/household";
import * as community from "./lib/community";
import * as householdInvitation from "./lib/household-invitation";
import * as referral from "./lib/referral";
import { sendHouseholdInvitationEmail } from "./email";
// CONV1 P9 / BEH-5 — the one household-history owner. This file used to carry a private
// copy of it (a closure inside registerRoutes), which is exactly the duplication the
// module was extracted to prevent.
import { buildHouseholdHistory } from "./lib/household-history";
// CONV1 P8 / READ-3 — the one answer to "which planner week is this household living in?".
// This route used to compute its own (max(weekNumber) ≡ 6, the constant wearing the costume
// of a computation). It asks the owner now.
import { resolveHouseholdPlannerWeek } from "./lib/household-planner-week";
import { householdDayOfWeek, householdWeekOf, parseCivilDate, formatCivilDate } from "@shared/time/household-time";
import { assembleNutritionCentre } from "./lib/nutrition-centre-assembler";
import { pool } from "./db";
import { db } from "./db";
import { shoppingFulfilmentMemory } from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import multer from "multer";
import { intelligencePlatform } from "./intelligence/index.js";

import { extractDestination, type ScanMode, type ExtractionMethod, type ExtractionConfidence } from "./services/recipeParser";
import { saveMediaFile, deleteMediaFile, MediaStorageUnavailableError } from "./lib/media-storage";
import { isLikelyNonEnglishIngredients, hasEnglishIngredients } from "./lib/ingredient-language";
import { logProductEvent, extractDomain } from "./lib/product-event-logger";
import { EventTypes, CLIENT_TRACKABLE_EVENTS } from "@shared/product-events";
import { RECIPE_IMPORT_MEASUREMENT_REGEX } from "./lib/recipe-import-units";
import { getUserRouting } from "./lib/routing";
import { buildRuleIndex, batchMatchUplift } from "./lib/uplift-engine.js";
import UPLIFT_RULES from "./lib/uplift-rules.js";
import type { BatchUpliftInput } from "./lib/uplift-types.js";
import { mergeUpliftIngredients, removeUpliftIngredient, buildForkName, resolveAcceptedSuggestions, type AcceptedSuggestion } from "./lib/uplift-persistence.js";
import {
  resolveActiveRestrictions,
  resolveIngredientRestrictions,
  unenforceableRestrictions,
  listRestrictionIds,
} from "../shared/restrictions/restriction-resolver.js";
import { promoteSoftAllergies } from "../shared/onboarding-restrictions.js";
import { plantGroupsForIngredientLines } from "../shared/canonical/plant-classifier.js";
import {
  resolveHouseholdSafetyContext,
  requireHardRestrictions,
  isMealSafeForHousehold,
  HouseholdSafetyUnavailableError,
  // PROD6 — the adaptation gate. Every food-producing route reaches these.
  validateAdaptationSafety,
  refuseAdaptation,
  unionHardRestrictions,
  renderRestrictionReferenceForPrompt,
} from "./lib/household-dietary-safety.js";

// Singleton index built once at startup — all rules are stateless
const UPLIFT_INDEX = buildRuleIndex(UPLIFT_RULES);

// ─── Hard restriction write doors (SURF1B2) ───────────────────────────────────
//
// THA MAY NOT STORE A HARD RESTRICTION IT CANNOT ENFORCE.
//
// Before SURF1B2 exactly one of the six doors that write a hard restriction
// validated its input (`PUT /api/profile`, against a hand-written literal array).
// The other five took `z.array(z.string())` — free text — so a household could
// declare a restriction, see it saved, see it rendered back to them, and have it
// reach no gate in the platform. That is precisely how `meat`, `fish` and `honey`
// came to live in the database with no canonical definition behind them.
//
// The rule is now structural rather than remembered: a restriction is accepted if
// and only if the canonical library can resolve it. "Accepted" and "enforceable"
// are the same set by construction, and cannot drift apart again.
//
// This delegates every judgement to the canonical library. It defines no food and
// no allergen of its own.
const hardRestrictionsSchema = z.array(z.string()).superRefine((values, ctx) => {
  const unenforceable = unenforceableRestrictions(values);
  if (unenforceable.length === 0) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message:
      `Cannot enforce ${unenforceable.map(v => `"${v}"`).join(", ")}. ` +
      `A dietary restriction THA cannot enforce must not be stored, because the ` +
      `household would believe they were protected by it. ` +
      `Enforceable restrictions: ${listRestrictionIds().join(", ")} ` +
      `(aliases such as "coeliac", "Nuts" and "Dairy-Free" also resolve).`,
  });
});

// ─── Household hard restriction helpers ───────────────────────────────────────

/**
 * Collects the household's hard restrictions — every allergen and restriction that
 * binds every meal this household may be offered.
 *
 * Delegates to the canonical household safety resolver (SURF1B). It reads no diet
 * table itself.
 *
 * Before SURF1B this read `household_eaters.hard_restrictions` alone. Adult eater
 * rows store `[]` by design — the profile (`users.diet_restrictions`) is their
 * authoritative source — so for 10 of the 21 households carrying a live restriction
 * this returned an empty array, and the "HOUSEHOLD HARD RESTRICTIONS — these must
 * never be violated" block was silently omitted from the AI prompt that followed.
 *
 * Fail-safe: THROWS `HouseholdSafetyUnavailableError` when the context cannot be
 * resolved. Callers must fail closed. An empty array now means "this household has
 * declared no restrictions", and nothing else.
 */
async function collectHouseholdHardRestrictions(userId: number): Promise<string[]> {
  const safety = await resolveHouseholdSafetyContext(userId);
  return requireHardRestrictions(safety);
}

/**
 * Returns true if an uplift suggestion ingredient conflicts with any household hard restriction.
 *
 * Uses the canonical restriction resolver (Phase 3) as the primary check:
 * - Resolves raw hardRestriction strings to canonical definitions (with legacy expansion,
 *   so "nut_free" → peanut + tree_nut, "coeliac" → gluten, etc.)
 * - Checks the ingredient against those definitions using word-boundary alias matching
 *   and forward-substring derived/hidden ingredient matching.
 *
 * Fallback: for restriction strings not covered by the canonical library (e.g. future
 * allergens not yet added), performs a direct case-insensitive substring check to
 * preserve Phase 1 conservative behaviour. This fallback will shrink as the library grows.
 *
 * Conservative: suppresses when uncertain rather than risk surfacing restricted food.
 */
function upliftIngredientConflictsWithRestrictions(
  ingredient: string,
  hardRestrictions: string[],
  activeRestrictionDefs: ReturnType<typeof resolveActiveRestrictions>,
): boolean {
  // Primary: canonical resolver (word-boundary + derived/hidden matching)
  if (resolveIngredientRestrictions(ingredient, activeRestrictionDefs).length > 0) return true;

  // Fallback: direct substring for restrictions not yet in the canonical library.
  // Intentionally simple — catches "fish oil" for restriction "fish" even before
  // a fish definition is added in Phase 4.
  const normIng = ingredient.toLowerCase().trim();
  for (const restriction of hardRestrictions) {
    const normR = restriction.toLowerCase().trim().replace(/[-_]/g, ' ');
    // Skip if the resolver already handled this restriction (avoid double-counting)
    if (activeRestrictionDefs.some(d =>
      d.id.replace(/_/g, ' ') === normR ||
      d.aliases.some(a => a.toLowerCase() === normR)
    )) continue;
    if (normIng.includes(normR)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------

function ingredientMatchesMeal(consolidatedName: string, mealIngredients: string[]): boolean {
  const target = consolidatedName.toLowerCase().trim();
  if (target.length < 2) return false;

  for (const ing of mealIngredients) {
    const parsed = parseIngredient(ing);
    const norm = (parsed.normalizedName || parsed.name).toLowerCase().trim();
    if (norm.length < 2) continue;

    if (norm === target) return true;

    if (target.length >= 6 && norm.length >= 6) {
      if (norm.includes(target) || target.includes(norm)) return true;
    }

    const targetTokens = target.split(/\s+/).filter(t => t.length > 2);
    const normTokens = norm.split(/\s+/).filter(t => t.length > 2);
    if (targetTokens.length > 0 && normTokens.length > 0) {
      const commonCount = targetTokens.filter(t => normTokens.some(n => n === t)).length;
      const matchRatio = commonCount / Math.min(targetTokens.length, normTokens.length);
      if (matchRatio >= 0.6 && commonCount >= 1) return true;
    }
  }
  return false;
}

// Conservative spelling dictionary for the import pipeline.
// Union of curated taxonomy keys + categorisation keyword lists. Built once.
const SPELLFIX_DICTIONARY: string[] = (() => {
  const set = new Set<string>();
  for (const k of Object.keys(INGREDIENT_TAXONOMY)) set.add(k.toLowerCase());
  for (const arr of Object.values(INGREDIENT_CATEGORIES)) {
    for (const w of arr) set.add(String(w).toLowerCase());
  }
  return Array.from(set);
})();

interface NormalizedRecipe {
  id: string;
  name: string;
  image: string | null;
  url: string | null;
  category: string | null;
  cuisine: string | null;
  ingredients: string[];
  instructions: string[];
  source: string;
}

async function searchBBCGoodFood(query: string): Promise<NormalizedRecipe[]> {
  try {
    const response = await fetch(
      `https://www.bbcgoodfood.com/search?q=${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!response.ok) return [];
    const html = await response.text();

    const $ = cheerio.load(html);
    const recipes: NormalizedRecipe[] = [];
    const seen = new Set<string>();

    $('article.card').each((_, el) => {
      const card = $(el);
      const titleLink = card.find('a[href*="/recipes/"]').filter((__, a) => {
        const href = $(a).attr('href') || '';
        return href.match(/\/recipes\/[a-z0-9-]+$/) !== null && !href.includes('collection');
      }).first();

      const href = titleLink.attr('href');
      if (!href || seen.has(href)) return;
      seen.add(href);

      const name = card.find('h2').first().text().trim().replace(/^App only/i, '').trim();
      if (!name) return;

      const img = card.find('img').first();
      let imageUrl = img.attr('src') || '';
      if (imageUrl) {
        imageUrl = imageUrl.split('?')[0] + '?quality=90&resize=440,400';
      }

      const fullUrl = href.startsWith('http') ? href : `https://www.bbcgoodfood.com${href}`;

      recipes.push({
        id: `bbcgf-${href.split('/').pop()}`,
        name,
        image: imageUrl || null,
        url: fullUrl,
        category: null,
        cuisine: 'British',
        ingredients: [],
        instructions: [],
        source: 'BBC Good Food',
      });
    });

    return recipes.slice(0, 10);
  } catch {
    return [];
  }
}

function candidateToRecipe(c: ExternalMealCandidate): NormalizedRecipe {
  return {
    id: c.externalId,
    name: c.name,
    image: c.image,
    url: c.sourceUrl,
    category: c.category,
    cuisine: c.cuisine,
    ingredients: c.ingredients,
    instructions: c.instructions,
    source: c.source,
  };
}

function extractMealDbIngredients(meal: any): string[] {
  const ingredients: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const ingredient = (meal[`strIngredient${i}`] || '').trim();
    const measure = (meal[`strMeasure${i}`] || '').trim();
    if (ingredient) {
      ingredients.push(measure ? `${measure} ${ingredient}` : ingredient);
    }
  }
  return ingredients;
}

function parseSocialCaption(rawText: string): {
  title: string;
  ingredients: string[];
  instructions: string[];
  servings: number;
} {
  // Strip Instagram/TikTok metadata prefixes before parsing:
  //   "6,068 likes, 166 comments - quotidianrecipes on March 7, 2026: \"..."
  //   "accountname on Instagram: \"..."
  let text = rawText
    // Remove engagement counts: "6,068 likes, 166 comments - "
    .replace(/^[\d,]+\s+likes?,\s+[\d,]+\s+comments?\s*[-–]\s*/i, '')
    // Remove "username on Instagram:", "username on TikTok:", "username on Month D, YYYY:"
    .replace(/^[^\n:]+\bon\s+(?:instagram|tiktok|[A-Za-z]+\s+\d{1,2},\s+\d{4})\s*:\s*["""\u201c\\]?\s*/i, '')
    // Remove any remaining leading quote or escaped quote
    .replace(/^["""\u201c\\]/, '')
    .replace(/["""\u201d]\s*$/, '')
    .trim();

  const lines = text.split(/\r?\n/).map(l => l.trim());

  // Stop before hashtag footer or promotional lines
  const stopRe = [/^#\w/, /^follow\b/i, /^save\b.*(?:recipe|this)/i, /^tag\b.*friend/i, /^link in bio/i];
  const stopIdx = lines.findIndex(l => stopRe.some(p => p.test(l)));
  const workLines = stopIdx > -1 ? lines.slice(0, stopIdx) : lines;

  const ingredientsHeaderRe = /^(ingredients?|what\s+you(?:'ll)?\s+need|you(?:'ll)?\s+need)\s*:?\s*$/i;
  const instructionsHeaderRe = /^(instructions?|method|directions?|steps?|how\s+to(?:\s+make)?|to\s+make|preparation)\s*:?\s*$/i;
  const metaLineRe = /^(?:prep|cook|total)\s*time\s*:|^servings?\s*:|^serves?\s*:|^makes?\s*:/i;

  let ingredientsIdx = -1;
  let instructionsIdx = -1;
  workLines.forEach((line, i) => {
    if (ingredientsIdx === -1 && ingredientsHeaderRe.test(line)) ingredientsIdx = i;
    if (instructionsIdx === -1 && instructionsHeaderRe.test(line)) instructionsIdx = i;
  });

  // Title: first substantive non-meta line before any section header
  const firstHeaderIdx = [ingredientsIdx, instructionsIdx]
    .filter(i => i > 0)
    .sort((a, b) => a - b)[0] ?? workLines.length;
  const rawTitle = workLines
    .slice(0, firstHeaderIdx)
    .find(l => l.length > 2 && !metaLineRe.test(l)) ?? '';
  // Strip leading bullets/quotes, then strip emojis — keep emoji-free version if still meaningful
  const stripped = rawTitle
    .replace(/^[\-\*•·]\s*/, '')
    .replace(/^[""\\]/, '').replace(/[""\\]$/, '')
    .trim();
  // Strip emoji via surrogate pairs (ES5-compatible, no u flag needed)
  const noEmoji = stripped.replace(/[\uD800-\uDFFF]|[\u2600-\u27FF]/g, '').trim();
  const title = (noEmoji.length > 2 ? noEmoji : stripped) || 'Imported Recipe';

  // Ingredients: from header+1 to instructions header (or end)
  const ingredientsEnd = instructionsIdx > ingredientsIdx && instructionsIdx > -1
    ? instructionsIdx
    : workLines.length;
  const ingredients: string[] = ingredientsIdx > -1
    ? workLines
        .slice(ingredientsIdx + 1, ingredientsEnd)
        .filter(l => l.length > 1 && !metaLineRe.test(l))
        .map(l => l.replace(/^[\-\*•·]\s*/, '').replace(/^\d+[.\)]\s*/, '').trim())
        .filter(l => l.length > 1)
    : [];

  // Instructions: from header+1 to end
  const instructions: string[] = instructionsIdx > -1
    ? workLines
        .slice(instructionsIdx + 1)
        .filter(l => l.length > 3 && !metaLineRe.test(l))
        .map(l => l.replace(/^\d+[.\)]\s*/, '').trim())
        .filter(l => l.length > 3)
    : [];

  // Servings
  let servings = 1;
  const servingsLine = workLines.find(l => /^(?:servings?|serves?|makes?)\s*:?\s*\d+/i.test(l));
  if (servingsLine) {
    const m = servingsLine.match(/\d+/);
    if (m) servings = parseInt(m[0], 10) || 1;
  }

  return { title, ingredients, instructions, servings };
}

function extractJsonLdInstructions(instructions: any): string[] {
  if (!instructions) return [];

  const processItem = (item: any): string[] => {
    if (typeof item === 'string') {
      const cleaned = item.replace(/<[^>]+>/g, '').trim();
      return cleaned ? [cleaned] : [];
    }
    if (item && typeof item === 'object') {
      if (item['@type'] === 'HowToSection' && Array.isArray(item.itemListElement)) {
        const results: string[] = [];
        for (const subStep of item.itemListElement) {
          results.push(...processItem(subStep));
        }
        return results;
      }
      const text = (item.text || item.name || '').replace(/<[^>]+>/g, '').trim();
      return text ? [text] : [];
    }
    return [];
  };

  if (Array.isArray(instructions)) {
    const result: string[] = [];
    for (const step of instructions) {
      result.push(...processItem(step));
    }
    return result;
  }

  return processItem(instructions);
}

function extractJsonLdImage(recipe: JsonLdRecipe): string | null {
  if (!recipe.image) return null;
  if (typeof recipe.image === 'string') return recipe.image;
  if (Array.isArray(recipe.image)) {
    const first = recipe.image[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && 'url' in first) return first.url;
  }
  if (typeof recipe.image === 'object' && 'url' in (recipe.image as any)) {
    return (recipe.image as any).url;
  }
  return null;
}

import { APP_VERSION } from "./app-version";
import { registerTrustRoutes } from "./trust-routes";
import { registerCommerceRoutes } from "./commerce-routes";
import { upliftSuggestionText } from "@shared/nutrition/uplift-phrasing";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  setupAuth(app);

  // BUS1 — legal documents, the Help Centre, support requests, and the GDPR
  // rights surface (consent, export, erasure, correction). Registered here in
  // the same way setupAuth registers the auth endpoints: a bounded domain owns
  // its own module rather than appending to this file.
  registerTrustRoutes(app);

  // BUS2A — the commercial domain: the plan catalogue, the entitlement
  // projection, and the billing webhook door. Takes no payments and activates
  // no subscriptions; the provider boundary is server/commerce/billing-provider.ts
  // and the registered provider is NoBillingProvider in every environment.
  registerCommerceRoutes(app);

  app.get('/api/version', (_req, res) => {
    res.json({ version: APP_VERSION });
  });

  // Seed default recipe source settings (idempotent)
  seedSourceSettings().catch(e => console.warn("[recipe-source-gate] Seed failed:", e));

  // CONV1 P4 (OWN-1): the API shape keeps `dietPattern` / `dietRestrictions`, but they
  // are read from the canonical owner — the caller's eater row — not from the retired
  // users.diet* shadow columns. Callers pass `storage.getPersonDiet(userId)`.
  function buildProfileResponse(
    user: any,
    prefs: any,
    personDiet: { dietPattern: string | null; dietPatterns?: string[]; hardRestrictions: string[] },
    reportedHealthContext: readonly { id: string; fact: string; reportedAt: string }[] = [],
    nutritionFocuses: readonly { id: string; focus: string; reportedAt: string }[] = [],
  ) {
    const heightCm = prefs?.heightCm || null;
    const weightKg = prefs?.weightKg || null;
    let bmi: number | null = null;
    let bmiCategory = "";
    if (heightCm && weightKg && heightCm > 0) {
      bmi = Math.round((weightKg / Math.pow(heightCm / 100, 2)) * 10) / 10;
      if (bmi < 18.5) bmiCategory = "Underweight";
      else if (bmi < 25) bmiCategory = "Healthy";
      else if (bmi < 30) bmiCategory = "Overweight";
      else bmiCategory = "Obese";
    }

    // LIFE2 — THA does not estimate calorie targets, and now says so.
    //
    // This block ran Mifflin–St Jeor with two fabricated inputs: an age hardcoded to 30
    // (`- 5 * 30`) and `- 78`, the midpoint of the male (+5) and female (-161) sex
    // constants — a sex nobody is. Every household was handed a number computed for a
    // 30-year-old of no particular sex, presented as personalised (LIFE1 § 1).
    //
    // Mifflin–St Jeor needs weight, height, age and sex. THA stores the first two and
    // holds neither of the last two — LIFE1 § 12.4 defers both, because a new fact is a
    // governed act. So this is not a degraded estimate: it is impossible, for every
    // household, always. `calorieEstimate` says that explicitly rather than leaving a bare
    // null, which is indistinguishable from "not computed yet" (Core Principle 6).
    const calorieEstimate = {
      available: false as const,
      reason: "age-and-sex-unknown" as const,
    };

    // Only a target the household declared themselves may be reported. `auto` has no honest
    // answer now that nothing is computed, and the seeded `calorieTarget` must not leak
    // through it (storage.ts:3405 seeds 2000 alongside mode `auto`) — that would replace one
    // fabrication with another.
    const dailyCalories = prefs?.calorieMode === "manual"
      ? (prefs?.calorieTarget || null)
      : null;

    return {
      id: user.id,
      username: user.username,
      firstName: user.firstName ?? null,
      displayName: user.displayName || user.username,
      profilePhotoUrl: user.profilePhotoUrl,
      measurementPreference: user.measurementPreference,
      isBetaUser: user.isBetaUser,
      role: user.role ?? "user",
      subscriptionTier: user.subscriptionTier ?? "free",
      hasPremiumAccess: hasPremiumAccess(user),
      dietPattern: personDiet.dietPattern,
      dietPatterns: personDiet.dietPatterns ?? (personDiet.dietPattern ? [personDiet.dietPattern] : []),
      dietRestrictions: personDiet.hardRestrictions,
      // This is the caller's own reported information only. The household
      // projection below deliberately excludes account-backed adult records.
      reportedHealthContext,
      nutritionFocuses,
      eatingSchedule: user.eatingSchedule ?? null,
      customMetricDefs: (user.customMetricDefs as Array<{ id: string; name: string; unit: string }> | null) ?? [],
      diaryExtraMetrics: (user.diaryExtraMetrics as string[] | null) ?? [],
      preferences: prefs || {},
      health: {
        bmi,
        bmiCategory,
        dailyCalories,
        calorieEstimate,
        heightCm,
        weightKg,
        activityLevel: prefs?.activityLevel || "moderate",
        goalType: prefs?.goalType || "maintain",
      },
      household: {
        adultsCount: prefs?.adultsCount ?? 1,
        childrenCount: prefs?.childrenCount ?? 0,
        babiesCount: prefs?.babiesCount ?? 0,
        mealMode: prefs?.mealMode ?? "exact",
        maxExtraPrepMinutes: prefs?.maxExtraPrepMinutes ?? null,
        maxTotalCookTime: prefs?.maxTotalCookTime ?? null,
        preferLessProcessed: prefs?.preferLessProcessed ?? false,
      },
    };
  }

  app.get('/api/profile', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = await storage.getUser(req.user!.id);
    if (!user) return res.status(404).json({ message: "User not found" });
    const prefs = await storage.getUserPreferences(req.user!.id);
    const personDiet = await storage.getPersonDiet(req.user!.id);
    const { hasCurrentHealthContextConsent } = await import("./privacy/health-context-consent.js");
    const mayReadHealthContext = await hasCurrentHealthContextConsent(req.user!.id);
    const reportedHealthContext = mayReadHealthContext
      ? await storage.getPersonReportedHealthContext(req.user!.id)
      : [];
    const nutritionFocuses = mayReadHealthContext
      ? await storage.getPersonNutritionFocuses(req.user!.id)
      : [];
    res.json(buildProfileResponse(user, prefs, personDiet, reportedHealthContext, nutritionFocuses));
  });

  const ALLOWED_DIET_PATTERNS = ["Mediterranean", "DASH", "MIND", "Flexitarian", "Vegetarian", "Vegan", "Keto", "Low-Carb", "Paleo", "Carnivore"] as const;
  const ALLOWED_EATING_SCHEDULES = ["None", "Intermittent Fasting"] as const;

  // SURF1B3 — the profile's hand-written seven-literal enum (`ALLOWED_DIET_RESTRICTIONS`)
  // is retired. It was the last write door still answering "can we enforce this?" from a
  // list rather than from the canonical library, and it had already drifted out of step
  // with the platform in a way that was costing real households:
  //
  //   4 live users hold `meat` / `fish` / `honey` — restrictions SURF1B2 made fully
  //   enforceable — and the enum rejected every one of them. Those users could not save
  //   their own profile: any edit, to any field, 400'd on a value THA itself had stored.
  //
  // It would also have made onboarding's fix unshippable. An allergy routed to the
  // canonical owner in the library's vocabulary must survive the household's next visit
  // to the Profile page, and under the enum it did not.
  //
  // The door now asks the library, exactly as the other five doors have since SURF1B2:
  // accepted and enforceable are the same set, and they cannot drift apart again.
  const profileUpdateSchema = z.object({
    firstName: z.string().nullable().optional(),
    displayName: z.string().optional(),
    profilePhotoUrl: z.string().nullable().optional(),
    dietPattern: z.enum(ALLOWED_DIET_PATTERNS).nullable().optional(),
    // 2026-11-22 — plural counterpart: a person may hold more than one simultaneous
    // hard pattern (Vegetarian AND Keto). Takes priority over `dietPattern` when both
    // are sent; `dietPattern` stays for callers that only ever handled one.
    dietPatterns: z.array(z.enum(ALLOWED_DIET_PATTERNS)).max(ALLOWED_DIET_PATTERNS.length).optional(),
    dietRestrictions: hardRestrictionsSchema.optional(),
    nutritionFocuses: z.array(z.string().refine((focus) => Boolean(nutritionFocusLabel(focus)))).max(20).optional(),
    eatingSchedule: z.enum(ALLOWED_EATING_SCHEDULES).nullable().optional(),
    customMetricDefs: z.array(z.object({ id: z.string(), name: z.string(), unit: z.string() })).optional(),
    diaryExtraMetrics: z.array(z.string()).optional(),
    preferences: z.object({
      calorieMode: z.enum(["auto", "manual"]).optional(),
      calorieTarget: z.number().optional(),
      heightCm: z.number().nullable().optional(),
      weightKg: z.number().nullable().optional(),
      activityLevel: z.enum(["low", "moderate", "high"]).optional(),
      goalType: z.enum(["lose", "maintain", "build", "health"]).optional(),
      adultsCount: z.number().int().min(1).optional(),
      childrenCount: z.number().int().min(0).optional(),
      babiesCount: z.number().int().min(0).optional(),
      dietTypes: z.array(z.string()).optional(),
      healthGoals: z.array(z.string()).optional(),
      budgetLevel: z.string().optional(),
      preferredStores: z.array(z.string()).optional(),
      upfSensitivity: z.string().optional(),
      qualityPreference: z.string().optional(),
      soundEnabled: z.boolean().optional(),
      eliteTrackingEnabled: z.boolean().optional(),
      healthTrendEnabled: z.boolean().optional(),
      barcodeScannerEnabled: z.boolean().optional(),
      mealMode: z.enum(["exact", "shared-with-swaps"]).optional(),
      maxExtraPrepMinutes: z.number().int().min(0).nullable().optional(),
      maxTotalCookTime: z.number().int().min(0).nullable().optional(),
      preferLessProcessed: z.boolean().optional(),
      // CP2 — the user's Companion voice. Validated against the ONE closed set
      // (shared/companion-personality.ts), so an unregistered voice is rejected
      // at the write rather than silently normalised at every later read. The
      // Behaviour Engine's fail-safe default still covers rows written before
      // this validation existed.
      companionPersonality: z.enum(PERSONALITY_IDS).optional(),
    }).optional(),
  });

  app.put('/api/profile', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = profileUpdateSchema.parse(req.body);

      const profileFields: Partial<Parameters<typeof storage.updateUserProfile>[1]> = {};
      if (parsed.firstName !== undefined) profileFields.firstName = parsed.firstName;
      if (parsed.displayName !== undefined) profileFields.displayName = parsed.displayName;
      if (parsed.profilePhotoUrl !== undefined) profileFields.profilePhotoUrl = parsed.profilePhotoUrl;
      if (parsed.eatingSchedule !== undefined) profileFields.eatingSchedule = parsed.eatingSchedule;
      if (parsed.customMetricDefs !== undefined) profileFields.customMetricDefs = parsed.customMetricDefs;
      if (parsed.diaryExtraMetrics !== undefined) profileFields.diaryExtraMetrics = parsed.diaryExtraMetrics;
      if (Object.keys(profileFields).length > 0) {
        await storage.updateUserProfile(req.user!.id, profileFields);
      }

      // CONV1 P4 (WRITE-2) — the diet write door. A person's diet pattern(s) and hard
      // restrictions are written to their eater row, the canonical owner (Register
      // Domain 16; Principle 2) — never to the retired users.diet* shadow columns.
      // `dietPatterns` (plural) takes priority when sent — see storage.updatePersonDiet.
      if (parsed.dietPattern !== undefined || parsed.dietPatterns !== undefined || parsed.dietRestrictions !== undefined) {
        await storage.updatePersonDiet(req.user!.id, {
          ...(parsed.dietPattern !== undefined ? { dietPattern: parsed.dietPattern } : {}),
          ...(parsed.dietPatterns !== undefined ? { dietPatterns: parsed.dietPatterns } : {}),
          ...(parsed.dietRestrictions !== undefined ? { hardRestrictions: parsed.dietRestrictions } : {}),
        });
      }

      if (parsed.nutritionFocuses !== undefined) {
        const { hasCurrentHealthContextConsent } = await import("./privacy/health-context-consent.js");
        if (!(await hasCurrentHealthContextConsent(req.user!.id))) {
          return res.status(403).json({ message: "Review and grant the current health-data consent in Privacy Settings before saving nutrition focuses." });
        }
        await storage.setPersonNutritionFocuses(req.user!.id, parsed.nutritionFocuses);
      }

      // CP2 — the Companion voice the user is replacing, read BEFORE the write
      // so the selection observation can name both ends honestly. Only read
      // when the request actually carries a voice change.
      const requestedVoice = parsed.preferences?.companionPersonality;
      const previousVoice =
        requestedVoice !== undefined
          ? (await storage.getUserPreferences(req.user!.id))?.companionPersonality ?? null
          : null;

      if (parsed.preferences) {
        await storage.upsertUserPreferences(req.user!.id, parsed.preferences as any);
      }

      // CP2 — record the SELECTION, at the one place a voice is chosen.
      //
      // This is the other half of the behaviour telemetry BEH1 began: a
      // `behaviour-decision` says which voice SPOKE an interaction; a
      // `behaviour-selection` says when a user CHOSE one. Captured by the route
      // (which already performs I/O), never by the Behaviour Engine, which is
      // pure and records nothing (Observation Engine §4 rule 4). Nothing reads
      // this back — no voice, threshold, or default adapts to it.
      //
      // A no-op re-selection (same voice) is still recorded: "the user opened
      // the picker and confirmed their voice" is a different fact from "the
      // user never looked", and inferring one from the other would be a guess.
      if (requestedVoice !== undefined) {
        const { recordObservation } = await import("./intelligence/observation/observation-engine.js");
        recordObservation({
          kind: "behaviour-selection",
          severity: "info",
          outcome: previousVoice === requestedVoice ? "unchanged" : "changed",
          userId: req.user!.id,
          surface: "settings",
          metadata: {
            personalityId: requestedVoice,
            previousPersonality: previousVoice,
          },
        });
      }

      // CONV1 P4 (WRITE-1): the self-declared "Bridge" that synced
      // users.diet_pattern → user_preferences.diet_types is DELETED — the platform's
      // only self-confessed permanent synchronisation bridge (Principle 7). The diet
      // pattern now has exactly one owner (the eater row, written above) and needs
      // no mirror; user_preferences.diet_types remains Domain 27's own soft
      // preference list, written only by its own doors.

      const user = await storage.getUser(req.user!.id);
      const prefs = await storage.getUserPreferences(req.user!.id);
      const personDiet = await storage.getPersonDiet(req.user!.id);
      const { hasCurrentHealthContextConsent } = await import("./privacy/health-context-consent.js");
      const mayReadHealthContext = await hasCurrentHealthContextConsent(req.user!.id);
      const reportedHealthContext = mayReadHealthContext
        ? await storage.getPersonReportedHealthContext(req.user!.id)
        : [];
      const nutritionFocuses = mayReadHealthContext
        ? await storage.getPersonNutritionFocuses(req.user!.id)
        : [];
      const profileResponse = buildProfileResponse(user!, prefs, personDiet, reportedHealthContext, nutritionFocuses);
      res.json(profileResponse);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid profile data", errors: err.errors });
      }
      console.error("Error updating profile:", err);
      res.status(500).json({ message: "Failed to update profile" });
    }
  });

  // 2026-11-21 (household relations): fetch household data including all members
  // Used by the family members UI to display and edit relationships
  app.get('/api/household', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const userId = req.user!.id;

    try {
      const householdData = await storage.getHouseholdByUser(userId);
      if (!householdData) {
        return res.status(404).json({ message: "User not in a household" });
      }

      const { household, members } = householdData;
      const eaters = await storage.getHouseholdEaters(household.id);
      const { deriveEaterCategory } = await import("@shared/household-eater.js");

      // Map eaters by userId for quick lookup
      const eatersByUserId = new Map();
      eaters.forEach(eater => {
        if (eater.userId) eatersByUserId.set(eater.userId, eater);
      });

      // Include all household members, with eater data where available
      const enrichedMembers = members.map(async (member) => {
        const eater = eatersByUserId.get(member.userId);
        let displayName = eater?.displayName;

        if (!displayName) {
          // Fetch user's username as fallback
          const user = await db.select({ username: users.username }).from(users).where(eq(users.id, member.userId)).limit(1);
          displayName = user[0]?.username || `User ${member.userId}`;
        }

        return {
          id: member.id,
          userId: member.userId,
          eaterId: eater?.id ?? null,
          displayName,
          role: member.role,
          relationshipLabel: member.relationshipLabel || null,
          dietTypes: eater?.defaultDietTypes || [],
          hardRestrictions: eater?.hardRestrictions || [],
          dateOfBirth: eater?.dateOfBirth ?? null,
          ageYears: eater?.ageYears ?? null,
          manualCategory: eater?.manualCategory ?? null,
          category: deriveEaterCategory({
            dateOfBirth: eater?.dateOfBirth ?? null,
            ageYears: eater?.ageYears ?? null,
            manualCategory: (eater?.manualCategory ?? null) as "adult" | "child" | "baby" | null,
          }),
        };
      });

      const members_resolved = await Promise.all(enrichedMembers);

      // 2026-11-28 — no-account eaters (e.g. children with no login) were never
      // represented here before: this GET only ever enriched account-linked
      // members. Append one row per no-account eater so they appear in the
      // Household page at all, not just in planner/diet-restriction flows.
      const noAccountEaters = eaters
        .filter(eater => eater.userId == null)
        .map(eater => ({
          id: null,
          userId: null,
          eaterId: eater.id,
          displayName: eater.displayName,
          role: "no-account",
          relationshipLabel: null,
          dietTypes: eater.defaultDietTypes || [],
          hardRestrictions: eater.hardRestrictions || [],
          dateOfBirth: eater.dateOfBirth ?? null,
          ageYears: eater.ageYears ?? null,
          manualCategory: eater.manualCategory ?? null,
          category: deriveEaterCategory({
            dateOfBirth: eater.dateOfBirth ?? null,
            ageYears: eater.ageYears ?? null,
            manualCategory: (eater.manualCategory ?? null) as "adult" | "child" | "baby" | null,
          }),
        }));

      res.json({
        id: household.id,
        name: household.name,
        members: [...members_resolved, ...noAccountEaters],
      });
    } catch (err) {
      console.error("Error fetching household:", err);
      res.status(500).json({ message: "Failed to fetch household" });
    }
  });

  // 2026-11-21 (household relations): update household member relationship label
  // e.g., mark a family member as "spouse", "child", etc. for natural-language queries
  app.patch('/api/household/member/:memberId/relationship', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const userId = req.user!.id;
    const memberId = parseInt(req.params.memberId, 10);
    const { relationshipLabel } = req.body;

    // Validate relationshipLabel is one of the known types
    const validLabels = ["owner", "spouse", "child", "parent", "sibling", "other", null];
    if (!validLabels.includes(relationshipLabel)) {
      return res.status(400).json({ message: "Invalid relationship label" });
    }

    try {
      // Verify the user is in this household member's household
      const household = await storage.getHouseholdByUser(userId);
      if (!household) {
        return res.status(403).json({ message: "User not in a household" });
      }

      // Verify the memberId is in the same household
      const member = await db.query.householdMembers.findFirst({
        where: eq(householdMembers.id, memberId),
      });
      if (!member || member.householdId !== household.household.id) {
        return res.status(403).json({ message: "Member not in your household" });
      }

      // Update the relationship label
      await db.update(householdMembers)
        .set({ relationshipLabel: relationshipLabel || null })
        .where(eq(householdMembers.id, memberId));

      res.json({ success: true, memberId, relationshipLabel });
    } catch (err) {
      console.error("Error updating household member relationship:", err);
      res.status(500).json({ message: "Failed to update relationship" });
    }
  });

  app.patch('/api/user/preferences', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { measurementPreference } = req.body;
    if (!measurementPreference || !['metric', 'imperial'].includes(measurementPreference)) {
      return res.status(400).json({ message: 'Invalid preference. Must be "metric" or "imperial".' });
    }
    const user = await storage.updateUserPreference(req.user!.id, measurementPreference);
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ measurementPreference: user.measurementPreference });
  });

  app.get(api.categories.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const categories = await storage.getAllCategories();
    res.json(categories);
  });

  app.get(api.basket.supermarkets.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    res.json(getSupportedSupermarkets());
  });

  app.post(api.basket.send.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = api.basket.send.input.parse(req.body);
      const whiskApiKey = process.env.WHISK_API_KEY;
      const result = await sendBasketToSupermarket(parsed.supermarket, parsed.items, whiskApiKey);
      res.json(result);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      res.status(500).json({ message: "Failed to send basket" });
    }
  });

  app.post(api.basket.checkout.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = api.basket.checkout.input.parse(req.body);
      const items = await storage.getShoppingListItems(req.user!.id);
      if (items.length === 0) {
        return res.status(400).json({ message: "Basket is empty" });
      }

      const basketItems = items.map(item => ({
        name: item.productName,
        quantity: item.quantityValue || 1,
        unit: item.unit || 'unit',
      }));

      const { generateCheckoutUrls } = await import("./lib/price-lookup");
      const urls = generateCheckoutUrls(basketItems, parsed.supermarket);

      res.json({
        success: true,
        supermarket: parsed.supermarket,
        checkoutUrls: urls,
        itemCount: items.length,
        message: urls.length < items.length
          ? `Opening ${urls.length} of ${items.length} items on ${parsed.supermarket}`
          : `Opening ${urls.length} items on ${parsed.supermarket}`,
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      res.status(500).json({ message: "Failed to create checkout session" });
    }
  });

  app.post('/api/basket/create', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { supermarket } = req.body;
      if (!supermarket || typeof supermarket !== 'string') {
        return res.status(400).json({ message: "Supermarket name is required" });
      }

      const items = await storage.getShoppingListItems(req.user!.id);
      if (items.length === 0) {
        return res.status(400).json({ message: "Basket is empty" });
      }

      const allMatches = await storage.getProductMatchesForUser(req.user!.id);
      const tier = req.user!.preferredPriceTier || 'standard';
      const result = createBasket(supermarket, items, allMatches, tier);

      res.json(result);
    } catch (err) {
      console.error("Error creating basket:", err);
      res.status(500).json({ message: "Failed to create basket" });
    }
  });

  app.post(api.basket.updateStore.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { store } = api.basket.updateStore.input.parse(req.body);
      await storage.batchUpdateShoppingListStore(req.user!.id, store);
      res.json({ success: true, store });
    } catch (err) {
      console.error("Error updating global store:", err);
      res.status(500).json({ message: "Failed to update store" });
    }
  });

  app.get('/api/basket/supermarkets-enhanced', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    res.json(getBasketSupermarkets());
  });

  app.get(api.supermarkets.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const supermarkets = await storage.getAllSupermarkets();
      res.json(supermarkets);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch supermarkets" });
    }
  });

  app.get(api.supermarkets.byCountry.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const country = req.params.country.toUpperCase();
      const supermarkets = await storage.getSupermarketsByCountry(country);
      res.json(supermarkets);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch supermarkets" });
    }
  });

  app.get(api.meals.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    // TODO [PREMIUM]: hasPremiumAccess(user) — enforce >3 meals limit for free users
    const [userMeals, systemMeals] = await Promise.all([
      storage.getMeals(req.user!.id),
      storage.getSystemMeals(),
    ]);
    res.json([...userMeals, ...systemMeals]);
  });

  app.get("/api/meals/summary", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const [userMeals, systemMeals] = await Promise.all([
      storage.getMealsSummary(req.user!.id),
      storage.getSystemMealsSummary(),
    ]);
    res.json([...userMeals, ...systemMeals]);
  });

  app.get(api.meals.get.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const meal = await storage.getMeal(Number(req.params.id));
    
    if (!meal || (meal.userId !== req.user!.id && !meal.isSystemMeal)) {
      return res.status(404).json({ message: "Meal not found" });
    }
    
    res.json(meal);
  });

  app.post(api.meals.create.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    
    try {
      const input = api.meals.create.input.parse(req.body);
      const { nutrition: nutritionData, ...mealData } = input;
      if ((mealData as any).kind === 'component' && req.user!.role !== 'admin') {
        (mealData as any).kind = 'meal';
      }

      // RM2A — a barcode-bearing OpenFoodFacts product resolves to one canonical
      // meal identity per household member. Re-saving the same product (e.g. adding
      // it to the Planner again) reuses that identity instead of multiplying
      // cookbook rows. All other meal creates keep their existing insert behaviour.
      const _isProductSave = (mealData as any).mealSourceType === 'openfoodfacts' && !!(mealData as any).barcode;
      let meal;
      let created = true;
      if (_isProductSave) {
        const resolved = await storage.resolveOrCreateProductMeal(req.user!.id, mealData);
        meal = resolved.meal;
        created = resolved.created;
      } else {
        meal = await storage.createMeal(req.user!.id, mealData);
      }

      if (created && nutritionData && Object.values(nutritionData).some(v => v)) {
        await storage.createNutrition({
          mealId: meal.id,
          ...nutritionData,
          source: 'recipe_source',
        });
      }

      res.status(created ? 201 : 200).json(meal);

      // On reuse there is nothing new to record or analyse — the identity and its
      // nutrition/score already exist. Only fire telemetry and auto-analysis when a
      // new identity was actually created.
      if (created) {
        const _userId = req.user!.id;
        const _mealId = meal.id;
        const _sourceType: string = (mealData as any).mealSourceType ?? "scratch";
        const _sourceUrl: string | undefined = (mealData as any).sourceUrl;
        const _isImport = _sourceType !== "scratch" && _sourceType !== "openfoodfacts";
        getHouseholdForUser(_userId).then(hid =>
          logProductEvent({
            eventType: _isImport ? EventTypes.MEAL_IMPORTED : EventTypes.MEAL_SAVED,
            userId: _userId,
            householdId: hid,
            mealId: _mealId,
            metadata: _isImport && _sourceUrl
              ? { inputType: "url", domain: extractDomain(_sourceUrl) ?? undefined }
              : undefined,
          })
        ).catch(() => {});

        if (!nutritionData || !Object.values(nutritionData).some(v => v)) {
          autoAnalyzeMeal(meal.id).catch(() => {});
        }
      }
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.post(api.meals.saveProduct.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const input = api.meals.saveProduct.input.parse(req.body);

      const audience = input.isBabyFood ? 'baby' : 'adult';
      // RM2A — resolve the product to one canonical meal identity per household
      // member by barcode; re-saving the same product reuses it rather than
      // creating a duplicate cookbook row.
      const { meal, created } = await storage.resolveOrCreateProductMeal(req.user!.id, {
        name: input.name,
        ingredients: [],
        instructions: input.quantity ? [`Product: ${input.quantity}`] : [],
        imageUrl: input.imageUrl,
        servings: 1,
        categoryId: input.categoryId ?? null,
        isDrink: input.isDrink,
        isReadyMeal: input.isReadyMeal,
        audience,
        barcode: input.barcode,
        brand: input.brand,
        mealSourceType: 'openfoodfacts',
        isFreezerEligible: false,
      });

      if (created && input.nutrition && Object.values(input.nutrition).some(v => v)) {
        await storage.createNutrition({
          mealId: meal.id,
          ...input.nutrition,
          source: 'openfoodfacts_product',
        });
      }

      res.status(created ? 201 : 200).json(meal);

      if (created) {
        const _spUserId = req.user!.id;
        const _spMealId = meal.id;
        getHouseholdForUser(_spUserId).then(hid =>
          logProductEvent({ eventType: EventTypes.MEAL_SAVED, userId: _spUserId, householdId: hid, mealId: _spMealId })
        ).catch(() => {});
      }
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.delete(api.meals.delete.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    
    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }
    if (meal.isSystemMeal) {
      return res.status(403).json({ message: "Cannot delete system meals" });
    }

    await storage.deleteMeal(meal.id);
    res.sendStatus(204);
  });

  app.post(api.meals.copy.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }

    const existingEdited = (await storage.getMeals(req.user!.id)).find(
      m => m.originalMealId === meal.id
    );
    if (existingEdited) {
      return res.status(200).json(existingEdited);
    }

    const newMeal = await storage.createMeal(req.user!.id, {
      name: meal.name + " (Edited)",
      ingredients: meal.ingredients,
      instructions: meal.instructions,
      imageUrl: meal.imageUrl,
      servings: meal.servings,
      categoryId: meal.categoryId,
      sourceUrl: meal.sourceUrl,
      originalMealId: meal.id,
      variantKind: "edit_copy",
    });

    const mealDiets = await storage.getMealDiets(meal.id);
    if (mealDiets.length > 0) {
      await storage.setMealDiets(newMeal.id, mealDiets.map(d => d.dietId));
    }

    const existingNutrition = await storage.getNutrition(meal.id);
    if (existingNutrition) {
      await storage.createNutrition({
        mealId: newMeal.id,
        calories: existingNutrition.calories,
        protein: existingNutrition.protein,
        carbs: existingNutrition.carbs,
        fat: existingNutrition.fat,
        sugar: existingNutrition.sugar,
        salt: existingNutrition.salt,
      });
    }

    res.status(201).json(newMeal);
  });

  app.put(api.meals.update.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }

    const parsed = updateMealSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid data", errors: parsed.error.flatten() });
    }

    const updateData: Partial<{ name: string; ingredients: string[]; instructions: string[]; servings: number; kind: string }> = {};
    if (parsed.data.name !== undefined) updateData.name = parsed.data.name;
    if (parsed.data.ingredients !== undefined) updateData.ingredients = parsed.data.ingredients;
    if (parsed.data.instructions !== undefined && parsed.data.instructions !== null) updateData.instructions = parsed.data.instructions;
    if (parsed.data.servings !== undefined) updateData.servings = parsed.data.servings;
    if (parsed.data.kind !== undefined) {
      updateData.kind = (parsed.data.kind === 'component' && req.user!.role !== 'admin') ? 'meal' : parsed.data.kind;
    }

    // Delete stale nutrition before responding so the client never fetches old values.
    const servingsChanged = updateData.servings !== undefined && updateData.servings !== meal.servings;
    const ingredientsChanged = updateData.ingredients !== undefined;
    if (servingsChanged || ingredientsChanged) {
      await storage.deleteNutrition(meal.id);
      forgetAnalyzedMeal(meal.id);
    }

    const updated = await storage.updateMeal(meal.id, updateData);
    res.json(updated);

    // Re-run analysis after responding (fire-and-forget).
    if (servingsChanged || ingredientsChanged) {
      autoAnalyzeMeal(meal.id).catch(() => {});
    }
  });

  app.get(api.meals.getEditedCopy.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const originalId = Number(req.params.id);
    const userMeals = await storage.getMeals(req.user!.id);
    const editedCopy = userMeals.find(m => m.originalMealId === originalId);

    if (editedCopy) {
      return res.json({ exists: true, meal: editedCopy });
    }
    return res.json({ exists: false });
  });

  // ── Generate AI meal image ──────────────────────────────────────────────────
  app.post(api.meals.generateImage.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }

    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ message: "Image generation is not configured on this server." });
    }

    try {
      const { default: OpenAI } = await import("openai");
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

      // Build a short ingredient list for the prompt (top 8, skip amounts/units)
      const ingredientNames = meal.ingredients
        .slice(0, 8)
        .map(ing => {
          // Strip leading amounts/units — keep only the ingredient name portion
          const parts = ing.trim().split(/\s+/);
          // Skip the first token if it looks like a number or fraction
          const nameStart = /^[\d¼½¾⅓⅔]+/.test(parts[0]) ? 1 : 0;
          // Also skip a common unit token immediately after the number
          const units = new Set(["g", "kg", "ml", "l", "tsp", "tbsp", "cup", "cups", "oz", "lb", "lbs", "pinch", "handful", "piece", "pieces", "slice", "slices", "clove", "cloves"]);
          const nameFrom = nameStart < parts.length && units.has(parts[nameStart]?.toLowerCase()) ? nameStart + 1 : nameStart;
          return parts.slice(nameFrom).join(" ").replace(/[,;.]+$/, "").trim();
        })
        .filter(Boolean);

      const ingredientList = ingredientNames.length > 0
        ? ingredientNames.join(", ")
        : "assorted fresh ingredients";

      const prompt = `Professional food photography of ${meal.name}. ` +
        `Key ingredients: ${ingredientList}. ` +
        `Shot from above or slight angle, natural daylight, shallow depth of field, ` +
        `rustic wooden or marble surface, garnished and ready to eat. ` +
        `No text, no watermarks, no people. Appetising, magazine-quality.`;

      const response = await client.images.generate({
        model: "dall-e-3",
        prompt,
        n: 1,
        size: "1024x1024",
        quality: "standard",
        style: "natural",
        response_format: "url",
      });

      const imageUrl = response.data?.[0]?.url;
      if (!imageUrl) {
        return res.status(500).json({ message: "No image was returned. Please try again." });
      }

      const updated = await storage.updateMealImageUrl(meal.id, imageUrl);
      res.json(updated);
    } catch (err: any) {
      console.error("[generate-meal-image] error:", err?.message ?? err);
      const msg = err?.status === 400
        ? "The AI couldn't generate an image for this meal. Please try again."
        : "We couldn't generate an image right now. Try again.";
      res.status(500).json({ message: msg });
    }
  });

  // ── Meal image management ────────────────────────────────────────────────────

  // Infer MIME type from filename extension (used when iOS sends empty mimetype).
  function inferMimeFromFilename(name: string): string | null {
    const ext = (name.split(".").pop() ?? "").toLowerCase();
    switch (ext) {
      case "jpg":
      case "jpeg": return "image/jpeg";
      case "png":  return "image/png";
      case "webp": return "image/webp";
      case "heic": return "image/heic";
      case "heif": return "image/heif";
      default:     return null;
    }
  }

  // Multer for user-uploaded meal photos (separate from barcode/recipe scan).
  // Limit is 15 MB to accommodate uncompressed originals on the compression-
  // fallback path (the client tries to compress first; falls back if it fails).
  // We do NOT rely solely on file.mimetype — iOS often sends empty string.
  const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB — covers uncompressed originals
    fileFilter: (_req, file, cb) => {
      const displayable = ["image/jpeg", "image/png", "image/webp"];
      const heic        = ["image/heic", "image/heif"];

      // Resolve effective type: prefer stated mimetype, fall back to filename.
      const effective = file.mimetype || inferMimeFromFilename(file.originalname) || "";

      if (displayable.includes(effective)) {
        cb(null, true);
      } else if (heic.includes(effective)) {
        // HEIC can't be displayed by most browsers; reject with a helpful message.
        cb(new Error("HEIC_NOT_SUPPORTED"));
      } else if (!file.mimetype && effective === "") {
        // Completely unknown — still let it through; handler will re-validate
        // using file magic if needed, or save as JPEG (safe default for iOS).
        cb(null, true);
      } else {
        cb(new Error("INVALID_TYPE"));
      }
    },
  });

  // POST /api/media/upload — upload a meal display photo, return its URL.
  // This endpoint is for display images only; it has no effect on recipe parsing.
  // Multer is invoked manually so we can return JSON errors instead of relying
  // on the global Express error handler (which would return plain text).
  app.post("/api/media/upload", (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    photoUpload.single("image")(req, res, async (multerErr: any) => {
      if (multerErr) {
        if (multerErr.message === "HEIC_NOT_SUPPORTED") {
          return res.status(415).json({
            message:
              "This photo format is not supported yet. Please choose a JPEG/PNG photo " +
              "or take a new photo using 'Most Compatible' camera settings.",
          });
        }
        if (multerErr.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({ message: "Image is too large. Please choose a photo under 15 MB." });
        }
        return res.status(415).json({ message: "Invalid file type. Please upload a JPEG, PNG, or WebP image." });
      }

      if (!req.file) return res.status(400).json({ message: "No image provided." });

      // Normalise the MIME type — iOS sometimes delivers valid JPEGs with empty mimetype.
      const effectiveMime =
        req.file.mimetype ||
        inferMimeFromFilename(req.file.originalname) ||
        "image/jpeg";

      console.log(
        `[media-upload] file: originalname="${req.file.originalname}" ` +
        `mimetype="${req.file.mimetype}" effective="${effectiveMime}" ` +
        `size=${req.file.size}B userId=${(req as any).user?.id}`
      );

      try {
        const url = await saveMediaFile(req.file.buffer, effectiveMime, (req as any).user!.id);
        return res.json({ url });
      } catch (err) {
        // OPS1 — media storage is not configured in this environment. Decline
        // the upload honestly rather than writing bytes that will not survive.
        // The household is told to try later; nothing is half-saved, because the
        // meal row is only updated by the separate PATCH below, once a URL exists.
        if (err instanceof MediaStorageUnavailableError) {
          console.error(`[media-upload] storage unavailable: ${err.reason}`);
          return res.status(503).json({
            message: "Photo storage is temporarily unavailable. Your recipe is safe — please try adding the photo again shortly.",
          });
        }
        console.error("[media-upload] save error:", err);
        return res.status(500).json({ message: "Failed to save image. Please try again." });
      }
    });
  });

  // PATCH /api/meals/:id/image — set or clear a meal's display image URL.
  // Accepts { imageUrl: string | null }.  Deletes the previously-uploaded media
  // when the URL changes, from whichever provider is active (OPS1). Media THA
  // did not upload — DALL·E images, publisher recipe photos — is left alone, and
  // a failed delete never blocks the row update.
  app.patch("/api/meals/:id/image", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const mealId = Number(req.params.id);
    if (!Number.isFinite(mealId)) return res.status(400).json({ message: "Invalid meal id." });

    const meal = await storage.getMeal(mealId);
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found." });
    }

    const { imageUrl } = req.body;
    if (imageUrl !== null && imageUrl !== undefined && typeof imageUrl !== "string") {
      return res.status(400).json({ message: "imageUrl must be a string or null." });
    }

    // Delete the previous locally-uploaded file if being replaced or removed.
    await deleteMediaFile(meal.imageUrl);

    const updated = await storage.updateMealImageUrl(mealId, imageUrl ?? null);
    return res.json(updated);
  });

  app.patch(api.meals.reimportInstructions.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }

    const parsed = api.meals.reimportInstructions.input.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Please provide a valid URL" });
    }

    try {
      const response = await axios.get(parsed.data.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        timeout: 10000,
      });
      const $ = cheerio.load(response.data);

      const instructions: string[] = [];
      const methodSelectors = [
        '.method-steps__list-item p',
        '.method-steps__list-item > div p',
        '.recipe-method li p',
        '.recipe-method li', '.method-steps li', '.recipe-steps li',
        '.instructions li', '.method li', '.steps li', '.directions li',
        '.recipe-method ol li', '.recipe-directions li',
        '[class*="instruction"] li', '[class*="method"] li', '[class*="step"] li', '[class*="direction"] li',
        '.recipe-method p', '.method-steps p',
      ];

      for (const sel of methodSelectors) {
        $(sel).each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 5 && text.length <= 1000 && !instructions.includes(text)) {
            instructions.push(text);
          }
        });
        if (instructions.length > 0) break;
      }

      if (instructions.length === 0) {
        $('ol li').each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 10 && text.length <= 1000 && !instructions.includes(text)) {
            instructions.push(text);
          }
        });
      }

      const cleanedInstructions = instructions.map(text =>
        text.replace(/^step\s*\d+\s*/i, '').trim()
      ).filter(text => text.length >= 5);

      if (cleanedInstructions.length === 0) {
        return res.status(400).json({ message: "Could not find any instructions on that page." });
      }

      const cleanedIngredients = meal.ingredients.filter(ing =>
        !(/^step\s*\d+/i.test(ing))
      );

      const needsIngredientCleanup = cleanedIngredients.length !== meal.ingredients.length;

      const updatedMeal = await storage.updateMealInstructions(
        meal.id,
        cleanedInstructions,
        needsIngredientCleanup ? cleanedIngredients : undefined
      );

      res.json(updatedMeal);
    } catch (err) {
      console.error('Reimport instructions error:', err);
      res.status(500).json({ message: "Failed to fetch instructions from that URL." });
    }
  });

  app.get(api.nutrition.get.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    
    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || (meal.userId !== req.user!.id && meal.userId !== 0)) {
      return res.status(404).json({ message: "Meal not found" });
    }

    let n = await storage.getNutrition(meal.id);

    const hasNoNutrition = !n || !n.calories;
    // 'openfoodfacts' (no suffix) is the pre-fix format: re-run so quantities are applied correctly.
    const isOldBuggyFormat = n?.source === 'openfoodfacts';
    // If we only have estimated data but a source URL exists, try to scrape authoritative values.
    const hasEstimatedAndSourceAvailable = !!(n?.calories && meal.sourceUrl &&
      (n.source === 'openfoodfacts_estimated' || n.source === 'openfoodfacts_quantities'));

    if (hasNoNutrition || isOldBuggyFormat || hasEstimatedAndSourceAvailable) {
      (async () => {
        try {
          // Clear session-level cache so old-format meals are not skipped inside autoAnalyzeMeal.
          if (isOldBuggyFormat) forgetAnalyzedMeal(meal.id);
          if (meal.sourceUrl && (hasEstimatedAndSourceAvailable || isOldBuggyFormat)) {
            await scrapeNutritionFromSource(meal);
          }
          if (hasNoNutrition || isOldBuggyFormat) {
            await autoAnalyzeMeal(meal.id);
          }
        } catch {}
      })();
    }
    res.json(n || null);
  });

  app.post("/api/nutrition/bulk", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { mealIds } = req.body;
      if (!Array.isArray(mealIds)) return res.status(400).json({ message: "mealIds must be an array" });
      const numericIds = (mealIds as number[]).filter(id => typeof id === "number" && id > 0);
      if (numericIds.length === 0) return res.json([]);
      const results = await storage.getNutritionBulk(numericIds);
      const missingIds = numericIds.filter(id => !results.some((r: any) => r.mealId === id && r.calories));
      if (missingIds.length > 0) {
        for (const id of missingIds.slice(0, 10)) {
          autoAnalyzeMeal(id).catch(() => {});
        }
      }
      res.json(results);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch bulk nutrition" });
    }
  });

  app.get(api.search.products.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const q = (req.query.q as string || '').trim();
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const includeRegulatoryInScoring = req.query.includeRegulatoryInScoring !== 'false';
      const perPage = 12;
      // Fetch more records than we display so that retailer-specific barcodes
      // (which are separate OFF entries for the same physical product) are
      // included in the deduplication/merge step even if they rank lower.
      // 4x: canonical grouping can collapse many naming/size variants into 1-2
      // results — we need enough raw records to cover all the naming variants.
      const offFetchSize = perPage * 4; // 48

      if (!q) {
        return res.json({ products: [], hasMore: false });
      }

      const offFields = 'code,product_name,product_name_en,brands,image_url,image_front_url,image_front_small_url,nutriments,nutriscore_grade,nova_group,categories_tags,ingredients_text,ingredients_text_en,quantity,serving_size,categories,stores_tags,stores,purchase_places_tags,countries_tags,languages_tags';
      const offHeaders = { timeout: 20000, headers: { 'User-Agent': 'TheHealthyApples/1.0 (+https://thehealthyapples.com; support@thehealthyapples.com)' } };

      const ukParams = new URLSearchParams({
        search_terms: q,
        json: '1',
        page: String(page),
        page_size: String(offFetchSize + 1),
        tagtype_0: 'countries',
        tag_contains_0: 'contains',
        tag_0: 'united-kingdom',
        fields: offFields,
      });

      const globalParams = new URLSearchParams({
        search_terms: q,
        json: '1',
        page: String(page),
        page_size: String(offFetchSize + 1),
        fields: offFields,
      });

      const ukUrl = `https://world.openfoodfacts.org/cgi/search.pl?${ukParams.toString()}`;
      const globalUrl = `https://world.openfoodfacts.org/cgi/search.pl?${globalParams.toString()}`;

      const [ukResult, globalResult] = await Promise.allSettled([
        axios.get(ukUrl, offHeaders),
        axios.get(globalUrl, offHeaders),
      ]);

      const ukProducts: any[] = ukResult.status === 'fulfilled' ? (ukResult.value.data.products || []) : [];
      const globalProducts: any[] = globalResult.status === 'fulfilled' ? (globalResult.value.data.products || []) : [];

      const ENGLISH_COUNTRY_TAGS = new Set([
        'united-kingdom', 'en:united-kingdom', 'en:uk',
        'united-states', 'en:united-states', 'en:us',
        'canada', 'en:canada', 'australia', 'en:australia',
        'ireland', 'en:ireland', 'new-zealand', 'en:new-zealand',
      ]);

      const isEnglishProduct = (p: any, isUK: boolean): boolean => {
        const langTags: string[] = p.languages_tags || [];
        // Explicitly tagged as English → always include
        if (langTags.some((t: string) => t.toLowerCase() === 'en:english')) return true;
        // UK product: keep unless the only available ingredient text is clearly non-English
        if (isUK) {
          if (p.ingredients_text_en) return true; // English field exists
          if (p.ingredients_text && isLikelyNonEnglishIngredients(p.ingredients_text)) return false;
          return true;
        }
        // Global products: must be from an English-speaking country
        const countryTags: string[] = p.countries_tags || [];
        if (countryTags.some((t: string) => ENGLISH_COUNTRY_TAGS.has(t.toLowerCase()))) return true;
        return false;
      };

      const ukCodes = new Set(ukProducts.map((p: any) => p.code || p.product_name).filter(Boolean));

      // DEBUG: trace store data for key products
      const _debugNairns = q.toLowerCase().includes('nairn');
      const _qLower = q.toLowerCase();
      const _debugCoke = _qLower.includes('cherry') || _qLower.includes('coke') || _qLower.includes('coca');
      const _debugBenJerry = _qLower.includes('ben') && _qLower.includes('jerr');
      const _debugDD = _qLower.includes('double') && _qLower.includes('decker');

      if (_debugNairns) {
        console.log(`[DEBUG-NAIRNS] Query: "${q}" | UK results: ${ukProducts.length} | Global results: ${globalProducts.length}`);
        for (const p of [...ukProducts, ...globalProducts]) {
          const isUK = ukCodes.has(p.code || p.product_name);
          console.log(`[DEBUG-NAIRNS] RAW | barcode:${p.code} | name:"${p.product_name}" | brand:"${p.brands}" | qty:"${p.quantity}" | isUK:${isUK} | stores_tags:${JSON.stringify(p.stores_tags)} | purchase_places_tags:${JSON.stringify(p.purchase_places_tags)} | stores:"${p.stores}"`);
        }
      }
      if (_debugCoke) {
        console.log(`[DEBUG-COKE] Query: "${q}" | UK results: ${ukProducts.length} | Global results: ${globalProducts.length}`);
        for (const p of [...ukProducts, ...globalProducts]) {
          const isUK = ukCodes.has(p.code || p.product_name);
          console.log(`[DEBUG-COKE] RAW | barcode:${p.code} | name:"${p.product_name}" | brand:"${p.brands}" | qty:"${p.quantity}" | isUK:${isUK} | countries_tags:${JSON.stringify(p.countries_tags)} | languages_tags:${JSON.stringify(p.languages_tags)} | stores_tags:${JSON.stringify(p.stores_tags)} | purchase_places_tags:${JSON.stringify(p.purchase_places_tags)} | stores:"${p.stores}"`);
        }
      }

      const seen = new Set<string>();
      const merged: any[] = [];
      for (const p of [...ukProducts, ...globalProducts]) {
        const key = p.code || p.product_name;
        if (!key || seen.has(key)) continue;
        const isUK = ukCodes.has(key);
        // Primary gate: product must have usable English ingredient text.
        // Products with foreign-only or missing ingredients are excluded entirely —
        // they must not appear in results, affect rankings, or influence grouping.
        if (!hasEnglishIngredients(p)) {
          console.log(`[LANG-FILTER] Excluded (no English ingredients): barcode:${p.code} | name:"${p.product_name}"`);
          continue;
        }
        // Secondary gate: product must be from an English-speaking country or
        // carry an English language tag (reduces noise from off-market products).
        if (!isEnglishProduct(p, isUK)) {
          if (_debugNairns && (p.product_name || '').toLowerCase().includes('nairn')) {
            console.log(`[DEBUG-NAIRNS] FILTERED OUT (non-English country): barcode:${p.code} | name:"${p.product_name}"`);
          }
          if (_debugCoke) {
            const pn = (p.product_name || '').toLowerCase();
            if (pn.includes('cherry') || pn.includes('coke') || pn.includes('coca')) {
              console.log(`[DEBUG-COKE] FILTERED OUT (non-English country): barcode:${p.code} | name:"${p.product_name}" | languages:${JSON.stringify(p.languages_tags)}`);
            }
          }
          continue;
        }
        seen.add(key);
        merged.push(p);
      }

      // Don't slice here — pass all fetched records through enrichment and
      // canonical grouping so retailer duplicates (different barcodes for the
      // same product) can be merged before we apply the user-facing page limit.
      const products = merged;

      if (_debugDD) {
        const ddRaw = products.filter((p: any) => (p.product_name || '').toLowerCase().includes('decker'));
        console.log(`[DEBUG-DD] AFTER-LANG-GATE | ${ddRaw.length} double-decker product(s) survived:`);
        for (const p of ddRaw) {
          console.log(`[DEBUG-DD]   barcode:${p.code} | name:"${p.product_name}" | brand:"${p.brands}"`);
        }
      }

      const additiveDb = await storage.getAllAdditives();

      const results = products
        .filter((p: any) => p.product_name)
        .map((p: any) => {
          const n = p.nutriments || {};
          const nutrition = {
            calories: n['energy-kcal_100g'] ? `${Math.round(n['energy-kcal_100g'])} kcal` : null,
            protein: n.proteins_100g != null ? `${Math.round(n.proteins_100g * 10) / 10}g` : null,
            carbs: n.carbohydrates_100g != null ? `${Math.round(n.carbohydrates_100g * 10) / 10}g` : null,
            fat: n.fat_100g != null ? `${Math.round(n.fat_100g * 10) / 10}g` : null,
            sugar: n.sugars_100g != null ? `${Math.round(n.sugars_100g * 10) / 10}g` : null,
            salt: n.salt_100g != null ? `${Math.round(n.salt_100g * 10) / 10}g` : null,
          };

          // Prefer the dedicated English field; fall back to the generic field only
          // when it is actually English.  Non-English text (German, French, etc.)
          // is passed to the scoring function so E-number detection still works,
          // but is never sent to the client for display.
          const ingredientsTextRaw = p.ingredients_text_en || p.ingredients_text || '';
          const ingredientsTextForeign =
            !p.ingredients_text_en &&
            isLikelyNonEnglishIngredients(p.ingredients_text || '');
          // Full text used for scoring (E-numbers are language-agnostic)
          const ingredientsText = ingredientsTextRaw;
          // Display text — null when foreign so UI shows a fallback
          const ingredientsTextDisplay = ingredientsTextForeign ? null : (ingredientsTextRaw || null);
          const categoriesTags = p.categories_tags || [];
          const novaGroup = p.nova_group || null;
          const productNameDisplay = p.product_name_en || p.product_name;

          const upfResult = (ingredientsText || novaGroup)
            ? analyzeProductUPF(
                ingredientsText,
                additiveDb,
                50,
                { productName: p.product_name, categoriesTags, novaGroup: novaGroup ? Number(novaGroup) : null },
                undefined,
                !includeRegulatoryInScoring,
              )
            : null;

          const thaRating = upfResult?.thaRating ?? null;

          const rawStoreTags: string[] = [
            ...(p.stores_tags || []),
            ...(p.purchase_places_tags || []),
            ...((p.stores || '').split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean)),
          ];
          const retailEnrichment = enrichRetailData({
            storeTags: rawStoreTags,
            brand: p.brands,
            categoryTags: categoriesTags,
            barcode: p.code || null,
          });
          const availableStores = retailEnrichment.availableStores;
          const storeConfidence = retailEnrichment.storeConfidence;
          const confirmedStores = retailEnrichment.confirmedStores;
          const inferredStores = retailEnrichment.inferredStores;

          // DEBUG: store enrichment stage for Nairn's investigation
          if (_debugNairns && (productNameDisplay || p.product_name || '').toLowerCase().includes('nairn')) {
            console.log(`[DEBUG-NAIRNS] STORE-ENRICH | barcode:${p.code} | name:"${productNameDisplay}" | qty:"${p.quantity}" | rawStoreTags:${JSON.stringify(rawStoreTags)} | unmappedTags:${JSON.stringify(rawStoreTags.filter((s: string) => !STORE_TAG_MAP[s.toLowerCase()]))} | availableStores:${JSON.stringify(availableStores)} | source:${retailEnrichment.inferenceSource}`);
          }
          // DEBUG: store enrichment stage for Cherry Coke investigation
          if (_debugCoke) {
            const pnl = (productNameDisplay || p.product_name || '').toLowerCase();
            if (pnl.includes('cherry') || pnl.includes('coke') || pnl.includes('coca')) {
              console.log(`[DEBUG-COKE] STORE-ENRICH | barcode:${p.code} | name:"${productNameDisplay}" | brand:"${p.brands}" | qty:"${p.quantity}" | rawStoreTags:${JSON.stringify(rawStoreTags)} | unmappedTags:${JSON.stringify(rawStoreTags.filter((s: string) => !STORE_TAG_MAP[s.toLowerCase()]))} | availableStores:${JSON.stringify(availableStores)} | source:${retailEnrichment.inferenceSource}`);
            }
          }

          return {
            barcode: p.code || null,
            product_name: productNameDisplay,
            brand: p.brands || null,
            image_url: p.image_front_url || p.image_front_small_url || p.image_url || null,
            ingredients_text: ingredientsTextDisplay,
            ingredientsUnavailable: ingredientsTextForeign,
            nutriments: nutrition,
            nutriscore_grade: p.nutriscore_grade || null,
            nova_group: novaGroup ? Number(novaGroup) : null,
            categories_tags: categoriesTags,
            availableStores,
            storeConfidence,
            confirmedStores,
            inferredStores,
            isUK: ukProducts.some((up: any) => (up.code || up.product_name) === (p.code || p.product_name)),
            nutriments_raw: p.nutriments || null,
            analysis: ingredientsTextDisplay ? {
              ingredients: ingredientsTextDisplay.split(',').map((ing: string) => {
                const trimmed = ing.trim();
                const isENumber = /e\s?\d{3}/i.test(trimmed);
                return {
                  name: trimmed,
                  percent: null,
                  isUPF: isENumber || /modified|hydrogenated|emulsifier|stabiliser|flavouring|sweetener/i.test(trimmed),
                  isENumber,
                };
              }),
              novaGroup: novaGroup ? Number(novaGroup) : 4,
              healthScore: thaRating != null ? Math.max(0, 100 - thaRating * 20) : null,
              isUltraProcessed: novaGroup === 4 || (thaRating != null && thaRating <= 2),
              warnings: [],
              upfCount: upfResult?.upfIngredientCount || 0,
              totalIngredients: ingredientsTextDisplay.split(',').length,
            } : null,
            upfAnalysis: upfResult ? {
              upfScore: upfResult.upfScore,
              thaRating: upfResult.thaRating,
              additiveCount: upfResult.additiveCount,
              regulatoryCount: upfResult.regulatoryCount,
              additiveMatches: upfResult.additiveMatches.map(m => ({
                name: m.additive.name,
                type: m.additive.type,
                riskLevel: m.additive.riskLevel,
                description: m.additive.description,
                foundIn: m.foundIn,
                isRegulatory: m.isRegulatory,
              })),
              processingIndicators: upfResult.processingIndicators || [],
              ingredientCount: upfResult.ingredientCount || 0,
              upfIngredientCount: upfResult.upfIngredientCount || 0,
              riskBreakdown: upfResult.riskBreakdown || { additiveRisk: 0, processingRisk: 0, ingredientComplexityRisk: 0 },
              thaExplanation: buildTHAExplanation(upfResult, novaGroup ? Number(novaGroup) : null),
              scoringExcludesRegulatory: upfResult.scoringExcludesRegulatory ?? false,
            } : null,
            quantity: p.quantity || null,
            servingSize: p.serving_size || null,
            categories: p.categories || null,
          };
        });

      // ── Canonical product grouping ────────────────────────────────────────
      // The same physical product (e.g. Heinz Ketchup 570g) can exist in OFF
      // under multiple barcodes — one per retailer submission. Group them into
      // a single canonical entry and merge retailer lists.
      //
      // Identity key: normalised(brand) | normalised(name) | normalised(size)
      // Size must match so that 342g and 570g are never merged.
      // Products with empty name or brand still get their own distinct key.
      const _norm = (s: string | null | undefined) =>
        (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

      // Normalise quantity strings so unit-spelling variants don't split groups.
      // "200 g", "200g", "200 gr", "200 grams" all become "200g".
      // "500 ml", "500ml", "500 millilitres" all become "500ml".
      // This only touches unit labels — the numeric part is untouched, so
      // genuinely different sizes (200g vs 400g) will still produce distinct keys.
      const _normQty = (s: string | null | undefined): string => {
        if (!s) return '';
        return s
          .toLowerCase()
          .trim()
          // collapse internal whitespace
          .replace(/\s+/g, ' ')
          // weight: grams variants → g
          .replace(/\b(\d+)\s*(?:grams?|grammes?|gr)\b/g, '$1g')
          // weight: kilograms variants → kg
          .replace(/\b(\d+)\s*(?:kilograms?|kilogrammes?|kgs?)\b/g, '$1kg')
          // volume: millilitres variants → ml
          .replace(/\b(\d+)\s*(?:millilitres?|milliliters?|mls?)\b/g, '$1ml')
          // volume: litres variants → l
          .replace(/\b(\d+)\s*(?:litres?|liters?|lts?)\b/g, '$1l')
          // strip remaining non-alphanumeric so "200 g" → "200g"
          .replace(/[^a-z0-9]/g, '');
      };

      // Strip the brand token from the start or end of the product name before
      // building the key.  This collapses retailer-submitted name variants like
      // "Coca-Cola Cherry" and "Cherry Coca-Cola" into the same bucket while
      // keeping genuinely different products (e.g. "Cherry Zero") distinct.
      // Falls back to the full normalised name if stripping would empty it.
      const _normNameForKey = (brand: string | null, name: string | null): string => {
        const nb = _norm(brand);
        const nn = _norm(name);
        if (!nb) return nn;
        if (nn.startsWith(nb)) return nn.slice(nb.length) || nn;
        if (nn.endsWith(nb)) return nn.slice(0, nn.length - nb.length) || nn;
        return nn;
      };

      const _canonicalKey = (p: any) =>
        `${_norm(p.brand)}|${_normNameForKey(p.brand, p.product_name)}|${_normQty(p.quantity)}`;

      // Score a product entry for use as the "best" representative of a group.
      // Higher = preferred. Criteria in order of weight:
      //   1. UK-sourced product (most likely to have clean, English-market data)
      //   2. Has usable English ingredient text (displayable, not withheld as foreign)
      //   3. Has a product image
      //   4. Title is clean (mixed-case, reasonable length) vs garbled/ALL-CAPS
      const _titleScore = (p: any): number => {
        let score = 0;
        if (p.isUK) score += 8;
        // Prefer products with displayable English ingredient text.
        // ingredientsUnavailable is set when the only available text is non-English;
        // ingredients_text is null in that case. Both checks guard the same condition
        // but are explicit for clarity.
        if (p.ingredients_text && !p.ingredientsUnavailable) score += 5;
        if (p.image_url) score += 4;
        const name: string = p.product_name || '';
        if (name.length >= 3 && name.length <= 80) score += 2;
        // Penalise ALL-CAPS-heavy titles (OCR garble / bad OFF submissions)
        const alphaWords = name.split(/\s+/).filter((w: string) => /[a-zA-Z]{3,}/.test(w));
        if (alphaWords.length > 0) {
          const capsRatio = alphaWords.filter(
            (w: string) => w === w.toUpperCase() && /[A-Z]/.test(w)
          ).length / alphaWords.length;
          if (capsRatio <= 0.35) score += 2; // mostly lower/mixed-case → clean
        }
        return score;
      };

      const _groups = new Map<string, any[]>();
      for (const p of results) {
        const key = _canonicalKey(p);
        if (!_groups.has(key)) _groups.set(key, []);
        _groups.get(key)!.push(p);
      }

      // DEBUG: canonical grouping stage for Nairn's investigation
      if (_debugNairns) {
        for (const [key, group] of Array.from(_groups.entries())) {
          if (group.some((p: any) => (p.product_name || '').toLowerCase().includes('nairn'))) {
            console.log(`[DEBUG-NAIRNS] CANONICAL-GROUP key:"${key}" | members:${group.length}`);
            for (const p of group) {
              console.log(`[DEBUG-NAIRNS]   -> barcode:${p.barcode} | name:"${p.product_name}" | qty:"${p.quantity}" | stores:${JSON.stringify(p.availableStores)}`);
            }
          }
        }
      }
      // DEBUG: canonical grouping stage for Cherry Coke investigation
      if (_debugCoke) {
        for (const [key, group] of Array.from(_groups.entries())) {
          const isCokeGroup = group.some((p: any) => {
            const pn = (p.product_name || '').toLowerCase();
            return pn.includes('cherry') || pn.includes('coke') || pn.includes('coca');
          });
          if (isCokeGroup) {
            console.log(`[DEBUG-COKE] CANONICAL-GROUP key:"${key}" | members:${group.length}`);
            for (const p of group) {
              console.log(`[DEBUG-COKE]   -> barcode:${p.barcode} | name:"${p.product_name}" | brand:"${p.brand}" | qty:"${p.quantity}" | isUK:${p.isUK} | stores:${JSON.stringify(p.availableStores)}`);
            }
          }
        }
      }

      const grouped = Array.from(_groups.values()).map(group => {
        if (group.length === 1) return group[0];
        // Pick the highest-scored representative (UK + image + clean title).
        const best = [...group].sort((a: any, b: any) => _titleScore(b) - _titleScore(a))[0];
        // Merge store arrays across all entries for this canonical product
        const mergedAvailable = Array.from(new Set(group.flatMap((p: any) => p.availableStores || [])));
        const mergedConfirmed = Array.from(new Set(group.flatMap((p: any) => p.confirmedStores || [])));
        const mergedInferred = Array.from(new Set(
          group.flatMap((p: any) => p.inferredStores || []).filter((s: string) => !mergedConfirmed.includes(s))
        ));
        return { ...best, availableStores: mergedAvailable, confirmedStores: mergedConfirmed, inferredStores: mergedInferred };
      });

      // ── Stage 1.5: Canonical product identity ────────────────────────────────
      // Build a lookup Map from each product's stable identity → canonical
      // product descriptor.  Using a Map (rather than mutating the objects)
      // makes the lookup explicit, avoids accidental property shadowing, and
      // works correctly even if the Stage-1 objects come from frozen spreads.
      //
      // Key: barcode when present, otherwise "brand|name" composite.
      // Value: { name, brand } canonical descriptor from the rule matcher.
      //
      // Collapses naming/word-order variations (Cherry Coke / Coke Cherry /
      // Coca-Cola Cherry / Cherry cola / Coca-ColaCherry) into the same canonical
      // identity so Stage-2 groups them under a single consumable key.
      //
      // Diet/Zero/No-Sugar formulations map to a SEPARATE canonical identity
      // ("Cherry Coke Zero") and are never merged with full-sugar variants.
      //
      // Only soft drinks currently matched — no regression for other categories.
      const _canonicalLookup = new Map<string, { name: string; brand: string }>();
      const _productIdent = (p: any): string =>
        p.barcode ? `b:${p.barcode}` : `n:${_norm(p.brand)}|${_norm(p.product_name)}`;

      for (const p of grouped) {
        const canonical = getCanonicalProduct(p.product_name, p.brand);
        if (canonical) {
          _canonicalLookup.set(_productIdent(p), canonical);
        }
      }

      if (_debugDD) {
        const ddGrouped = grouped.filter((p: any) => (p.product_name || '').toLowerCase().includes('decker'));
        console.log(`[DEBUG-DD] STAGE-1 | ${ddGrouped.length} double-decker group(s) after canonical grouping:`);
        for (const p of ddGrouped) {
          const ident = _productIdent(p);
          const canonical = _canonicalLookup.get(ident);
          console.log(`[DEBUG-DD]   ident:"${ident}" | name:"${p.product_name}" | brand:"${p.brand}" | canonical:${JSON.stringify(canonical)}`);
        }
      }

      if (_debugCoke) {
        const canonicalEntries = Array.from(_canonicalLookup.entries());
        console.log(`[DEBUG-COKE] STAGE-1.5 | ${canonicalEntries.length} product(s) resolved to canonical identity:`);
        for (const [ident, can] of canonicalEntries) {
          const p = grouped.find((x: any) => _productIdent(x) === ident);
          console.log(`[DEBUG-COKE]   ident:"${ident}" | raw:"${p?.product_name}" | brand:"${p?.brand}" → canonical:"${can.name}" / "${can.brand}"`);
        }
        const ungrouped = grouped.filter((p: any) => !_canonicalLookup.has(_productIdent(p)));
        console.log(`[DEBUG-COKE] STAGE-1.5 | ${ungrouped.length} product(s) NOT matched by any canonical rule`);
        for (const p of ungrouped) {
          console.log(`[DEBUG-COKE]   not-matched | name:"${p.product_name}" | brand:"${p.brand}"`);
        }
      }

      // ── Stage 2: Consumable grouping ────────────────────────────────────────
      // Collapse pack-size variants of the same consumable product into a single
      // result with merged retailer availability and a packVariants list.
      // e.g. Cherry Coke 330ml / 500ml / 2L → one result with packVariants.
      //
      // Crucially, formulation variants (Zero / Diet / No Sugar / Light) are kept
      // separate — they are genuinely different products.
      //
      // Key: normBrandConsumable(brand) | consumableNameKey(brand, name)
      // Corporate suffixes (Ltd, PLC, GB, UK, Foods…) stripped from brand.
      // Size and pack-count tokens stripped from name.
      const _CORP_RE = /\s+(?:ltd\.?|plc\.?|inc\.?|llc\.?|gb|uk|group|foods|beverages?|company|co\.?)(?:\s|$)/gi;
      const _normBrandConsumable = (brand: string | null | undefined, productName: string): string => {
        const tokens = (brand ?? '')
          .split(',')
          .map(b => _norm(b.replace(_CORP_RE, '').trim()))
          .filter(Boolean);
        if (tokens.length <= 1) return tokens[0] ?? '';
        const nameNorm = _norm(productName);
        const matched = tokens.find(t => t.length > 3 && nameNorm.includes(t));
        return matched ?? tokens[0];
      };

      const _SIZE_RE = /\b[\d.]+\s*(?:x\s*[\d.]+\s*)?(?:m(?:illilitres?|illiliters?|ls?)?|cl|litres?|liters?|l|g(?:rams?|rammes?|r)?|kg(?:ilograms?|ilogrammes?)?|mg|oz)\b/gi;
      // Matches pack-count, container-format and packaging-descriptor tokens that
      // do not carry product identity.  Stripping these before the consumable key
      // is built allows pack/format variants of the same product to collapse into
      // one group.
      //
      // Digit-preceded counts:  "4 bars", "9pk", "16pk", "6 cans", "4 fingers"
      // Named pack descriptors: "multipack", "pack of 12", "twin", "single"
      // Standalone format words: "Fingers", "Bar", "Sticks" (confectionery shape)
      // Packaging language:     "individually wrapped", "4 individually wrapped"
      // Size-tier words:        "mini", "minis", "miniatures", "snack size",
      //                         "fun size", "sharing bag"
      //
      // NOT stripped: flavour/formulation signals — white, dark, salted caramel,
      // gluten free, protein, vegan, zero, diet, original, extra (kept as-is).
      const _PACK_RE = /\b(?:\d+\s*(?:pk|pack|packs?|cans?|bottles?|cartons?|bars?|fingers?|sticks?|pieces?|pouches?|bags?)|pack\s+of\s+\d+|multipack|multi-pack|(?:\d+\s*)?individually\s+wrapped|twin|single|mini(?:atures?|s)?|snack\s+size|fun\s+size|sharing\s+bag|fingers?|bars?|sticks?)\b/gi;
      // Strips common merchandising / sourcing suffixes that vary across retailer
      // submissions of the same product:
      //   "Sustainably Sourced", "Sustainably Sourced Cocoa", "Sourced Cocoa",
      //   "Responsibly Sourced", "Rainforest Alliance Certified", etc.
      const _MERCH_RE = /\b(?:sustainably[\s-]*sourced?(?:\s+cocoa)?|responsibly[\s-]*sourced?(?:\s+cocoa)?|sourced?\s+cocoa|rainforest\s+alliance(?:\s+certified)?|sustainably|responsibly)\b/gi;

      const _consumableNameKey = (brand: string | null, name: string | null): string => {
        const cleaned = (name ?? '')
          .replace(_SIZE_RE, '')
          .replace(_PACK_RE, '')
          .replace(_MERCH_RE, '')
          .replace(/\s+/g, ' ')
          .trim();
        return _normNameForKey(brand, cleaned || name);
      };

      const _consumableKey2 = (p: any): string => {
        // Canonical identity takes priority: all variants of e.g. "Cherry Coke"
        // share a stable key regardless of word order, brand spelling, or size.
        // Look up via the Map built in Stage 1.5 (Map-based, no object mutation).
        // The "_c:" prefix prevents accidental collisions with organic keys.
        const canonical = _canonicalLookup.get(_productIdent(p));
        if (canonical) {
          const cb = _norm(canonical.brand);
          const cn = _norm(canonical.name);
          return `_c:${cb}|${cn}`;
        }
        const b = _normBrandConsumable(p.brand, p.product_name);
        const n = _consumableNameKey(b, p.product_name);
        if (!b && !n) return _norm(p.product_name) || `_unknown_${p.barcode ?? ''}`;
        return `${b}|${n}`;
      };

      const _consumableGroups2 = new Map<string, any[]>();
      for (const p of grouped) {
        const ck = _consumableKey2(p);
        if (!_consumableGroups2.has(ck)) _consumableGroups2.set(ck, []);
        _consumableGroups2.get(ck)!.push(p);
      }

      // DEBUG: consumable grouping for Cherry Coke
      if (_debugCoke) {
        for (const [ck, cgroup] of Array.from(_consumableGroups2.entries())) {
          const isCokeGroup = cgroup.some((p: any) => {
            const pn = (p.product_name || '').toLowerCase();
            return pn.includes('cherry') || pn.includes('coke') || pn.includes('coca');
          });
          if (isCokeGroup) {
            console.log(`[DEBUG-COKE] CONSUMABLE-GROUP key:"${ck}" | members:${cgroup.length}`);
            for (const p of cgroup) {
              console.log(`[DEBUG-COKE]   -> barcode:${p.barcode} | name:"${p.product_name}" | qty:"${p.quantity}"`);
            }
          }
        }
      }

      const consumableGrouped = Array.from(_consumableGroups2.values()).map(cgroup => {
        // Pick the highest-scored representative (UK + image + clean title).
        const best = [...cgroup].sort((a: any, b: any) => _titleScore(b) - _titleScore(a))[0];

        // Resolve canonical identity for this group via the Stage-1.5 Map.
        // All members of a canonical group share the same canonical key, so
        // checking the first member is sufficient.
        const canonicalInfo = _canonicalLookup.get(_productIdent(cgroup[0]));
        const canonicalName: string | undefined = canonicalInfo?.name;
        const canonicalBrand: string | undefined = canonicalInfo?.brand;

        const mergedAvailable = Array.from(new Set(cgroup.flatMap((p: any) => p.availableStores || [])));
        const mergedConfirmed = Array.from(new Set(cgroup.flatMap((p: any) => p.confirmedStores || [])));
        const mergedInferred = Array.from(new Set(
          cgroup.flatMap((p: any) => p.inferredStores || []).filter((s: string) => !mergedConfirmed.includes(s))
        ));
        const mergedStoreConfidence: Record<string, number> = {};
        for (const p of cgroup) {
          for (const [store, conf] of Object.entries(p.storeConfidence || {})) {
            mergedStoreConfidence[store] = Math.max(mergedStoreConfidence[store] ?? 0, conf as number);
          }
        }
        const packVariants = cgroup
          .map((p: any) => p.quantity as string | null)
          .filter((q): q is string => !!q)
          .filter((v, i, arr) => arr.indexOf(v) === i)
          .sort();

        // Collect the original naming variants for provenance / client display.
        // Deduplicate; these are the raw OFF product names before canonicalisation.
        const nameVariants: string[] = canonicalName
          ? Array.from(new Set(cgroup.map((p: any) => p.product_name).filter(Boolean)))
          : [];

        return {
          ...best,
          // Apply canonical name+brand so the client always receives a clean,
          // consistent product title regardless of which OFF entry won "best".
          ...(canonicalName ? {
            product_name: canonicalName,
            brand: canonicalBrand ?? best.brand,
            canonicalProductName: canonicalName,
          } : {}),
          quantity: packVariants.length > 1 ? null : best.quantity,
          availableStores: mergedAvailable,
          confirmedStores: mergedConfirmed,
          inferredStores: mergedInferred,
          storeConfidence: mergedStoreConfidence,
          packVariants: packVariants.length > 1 ? packVariants : [],
          // Variant provenance — useful for detail views and debugging
          nameVariants: nameVariants.length > 1 ? nameVariants : [],
          variantCount: cgroup.length,
        };
      });

      if (_debugDD) {
        const ddFinal = consumableGrouped.filter((p: any) =>
          (p.product_name || '').toLowerCase().includes('decker') ||
          (p.canonicalProductName || '').toLowerCase().includes('decker')
        );
        console.log(`[DEBUG-DD] STAGE-2 FINAL | ${ddFinal.length} double-decker result(s) after consumable grouping:`);
        for (const p of ddFinal) {
          console.log(`[DEBUG-DD]   name:"${p.product_name}" | brand:"${p.brand}" | canonical:"${p.canonicalProductName}" | variants:${p.variantCount} | nameVariants:${JSON.stringify(p.nameVariants)}`);
        }
      }

      // Apply the user-facing page limit after merging so retailer duplicates
      // don't consume slots before they get a chance to be consolidated.
      const hasMore = consumableGrouped.length > perPage;
      const pagedProducts = hasMore ? consumableGrouped.slice(0, perPage) : consumableGrouped;

      // DEBUG: final response shape — confirmed+inferred stores for key test products
      const _logFinalStores = (label: string, p: any) => {
        console.log(`[DEBUG-${label}] FINAL | barcode:${p.barcode} | name:"${p.product_name}" | brand:"${p.brand}" | inferenceSource:${p.storeConfidence ? 'present' : 'absent'}`);
        console.log(`[DEBUG-${label}]   confirmedStores:${JSON.stringify(p.confirmedStores ?? [])} (${(p.confirmedStores ?? []).length})`);
        console.log(`[DEBUG-${label}]   inferredStores:${JSON.stringify(p.inferredStores ?? [])} (${(p.inferredStores ?? []).length})`);
        console.log(`[DEBUG-${label}]   availableStores:${JSON.stringify(p.availableStores ?? [])} (${(p.availableStores ?? []).length})`);
      };
      if (_debugNairns) {
        const hits = pagedProducts.filter((p: any) => (p.product_name || '').toLowerCase().includes('nairn'));
        console.log(`[DEBUG-NAIRNS] FINAL | ${hits.length} Nairn's product(s) in response:`);
        hits.forEach((p: any) => _logFinalStores('NAIRNS', p));
      }
      if (_debugCoke) {
        const hits = pagedProducts.filter((p: any) => {
          const pn = (p.product_name || '').toLowerCase();
          return pn.includes('cherry') || pn.includes('coke') || pn.includes('coca');
        });
        console.log(`[DEBUG-COKE] FINAL | ${hits.length} Cherry Coke product(s) in response:`);
        hits.forEach((p: any) => _logFinalStores('COKE', p));
      }
      if (_debugBenJerry) {
        const hits = pagedProducts.filter((p: any) => (p.product_name || '').toLowerCase().includes('ben'));
        console.log(`[DEBUG-BENJERRY] FINAL | ${hits.length} Ben & Jerry's product(s) in response:`);
        hits.forEach((p: any) => _logFinalStores('BENJERRY', p));
      }

      // Whole food analysis — detected from the search query itself, not from
      // any product record. Returned as a separate field so the client can
      // render a clearly-labelled Whole Food Analysis mode without fabricating
      // a product search result.
      // FOODUI3 (2026-10-29) — also resolve the canonical slug via the same
      // resolver every other free-text food lookup already uses (comparison
      // engine, meal ingredients), so the client can link straight to the
      // real Food Intelligence page (/foods/:slug) instead of duplicating a
      // thinner, generic summary of what that page already knows properly.
      let wholeFoodAnalysis: { isWholeFood: true; query: string; thaRating: number; slug: string | null } | null = null;
      if (isWholeFoodIngredient(q)) {
        const { resolveCanonicalFood } = await import("@shared/canonical/resolver");
        const resolution = resolveCanonicalFood(q);
        wholeFoodAnalysis = { isWholeFood: true, query: q, thaRating: 5, slug: resolution.canonicalSlug ?? null };
      }

      res.json({ products: pagedProducts, hasMore, wholeFoodAnalysis });

      // Track search performed — no query text stored
      if (pagedProducts.length > 0) {
        const _asUserId = req.user!.id;
        const _asCount = pagedProducts.length;
        getHouseholdForUser(_asUserId).then(hid =>
          logProductEvent({
            eventType: EventTypes.ANALYSER_SEARCH,
            userId: _asUserId,
            householdId: hid,
            metadata: { itemCount: _asCount },
          })
        ).catch(() => {});
      }
    } catch (error) {
      console.error('Product search error:', error);
      res.json({ products: [], hasMore: false });
    }
  });

  app.get(api.search.recipes.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const householdSafety = await resolveHouseholdSafetyContext(req.user!.id);
      if (householdSafety.status === "unavailable") {
        return res.status(503).json({
          code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
          message: "Recipe search is temporarily unavailable until household safety can be confirmed.",
        });
      }
      const q = (req.query.q as string || '').trim();
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      // Diet filtering: explicit query param > user profile > no filter
      // If the query param is absent (undefined) we fall back to the logged-in user's
      // saved preferences. If it is present (even empty string) it acts as an override.
      const queryDietPattern = req.query.dietPattern as string | undefined;
      const queryDietRestrictions = req.query.dietRestrictions as string | undefined;

      // CONV1 P4 (OWN-1): the profile fallback reads the caller's eater row — the
      // canonical owner of a person's diet — not the retired users.diet* columns.
      const personDiet = (queryDietPattern === undefined || queryDietRestrictions === undefined)
        ? await storage.getPersonDiet(req.user!.id)
        : null;

      const effectiveDietPattern: string | null =
        queryDietPattern !== undefined
          ? queryDietPattern.trim() || null          // explicit param (empty string → null)
          : (personDiet?.dietPattern ?? null);       // fall back to declared diet

      const effectiveDietRestrictions: string[] =
        queryDietRestrictions !== undefined
          ? queryDietRestrictions.trim()             // explicit param provided
            ? queryDietRestrictions.split(',').map(s => s.trim()).filter(Boolean)
            : []
          : (personDiet?.hardRestrictions.filter(Boolean) ?? []);  // fall back to declared diet

      console.log("[search-recipes] Effective dietPattern:", effectiveDietPattern);
      console.log("[search-recipes] Effective dietRestrictions:", effectiveDietRestrictions);
      const perPage = 9;

      if (!q) {
        return res.json({ recipes: [], hasMore: false });
      }

      // Expand query: correct obvious misspellings + add UK/US synonyms.
      // expandedQueries[0] is always the corrected/canonical form of the user input.
      // Additional entries are synonym variants (e.g. "aubergine" → also "eggplant").
      const expandedQueries = expandSearchQuery(q);
      const primaryQuery = expandedQueries[0]; // corrected canonical form
      const allQueryTerms = expandedQueries.join(' ');

      const keywords = allQueryTerms.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      const lowerKeywords = Array.from(new Set(keywords.map(k => k.toLowerCase())));

      const filters = { query: primaryQuery };
      const [
        mealDbResults, bbcResults,
        arResults, joResults, seResults,
        edamamResults, apiNinjasResults, bigOvenResults, fatSecretResults,
      ] = await Promise.all([
        // TheMealDB — official API
        (async () => {
          if (!(await isSourceCallable('themealdb'))) return [];
          try {
            if (keywords.length > 1) {
              const keywordResults = await Promise.all(
                keywords.map(async (kw) => {
                  try {
                    const r = await axios.get(
                      `https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(kw)}`,
                      { timeout: 10000 }
                    );
                    return (r.data.meals || []) as any[];
                  } catch { return [] as any[]; }
                })
              );
              const mealMap = new Map<string, { meal: any; score: number }>();
              for (const meals of keywordResults) {
                for (const m of meals) {
                  const id = m.idMeal as string;
                  if (!mealMap.has(id)) {
                    const nameLower = (m.strMeal || '').toLowerCase();
                    const ingText = extractMealDbIngredients(m).join(' ').toLowerCase();
                    const fullText = nameLower + ' ' + ingText;
                    const matchCount = lowerKeywords.filter(kw => fullText.includes(kw)).length;
                    mealMap.set(id, { meal: m, score: matchCount });
                  }
                }
              }
              return Array.from(mealMap.values()).sort((a, b) => b.score - a.score).map(e => e.meal);
            } else {
              // Single-term: use corrected/canonical query; also try synonym if different
              const responses = await Promise.all(
                Array.from(new Set([primaryQuery, q])).map(term =>
                  axios.get(
                    `https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(term)}`,
                    { timeout: 10000 }
                  ).then(r => r.data.meals || []).catch(() => [] as any[])
                )
              );
              const seen = new Set<string>();
              const merged: any[] = [];
              for (const batch of responses) {
                for (const m of batch) {
                  if (!seen.has(m.idMeal)) { seen.add(m.idMeal); merged.push(m); }
                }
              }
              return merged;
            }
          } catch { return []; }
        })(),
        // BBC Good Food — scraped
        (async () => (await isSourceCallable('bbcgoodfood')) ? searchBBCGoodFood(primaryQuery) : [])(),
        // AllRecipes — scraped
        (async () => (await isSourceCallable('allrecipes')) ? (await searchAllRecipes(filters)).map(candidateToRecipe) : [])(),
        // Jamie Oliver — scraped
        (async () => (await isSourceCallable('jamieoliver')) ? (await searchJamieOliver(filters)).map(candidateToRecipe) : [])(),
        // Serious Eats — scraped
        (async () => (await isSourceCallable('seriouseats')) ? (await searchSeriousEats(filters)).map(candidateToRecipe) : [])(),
        // Edamam — official API
        (async () => (await isSourceCallable('edamam')) ? (await searchEdamam(primaryQuery)).map(candidateToRecipe) : [])(),
        // API-Ninjas — official API
        (async () => (await isSourceCallable('apininjas')) ? (await searchApiNinjas(primaryQuery)).map(candidateToRecipe) : [])(),
        // BigOven — official API
        (async () => (await isSourceCallable('bigoven')) ? (await searchBigOven(primaryQuery)).map(candidateToRecipe) : [])(),
        // FatSecret — official API
        (async () => (await isSourceCallable('fatsecret')) ? (await searchFatSecret(primaryQuery)).map(candidateToRecipe) : [])(),
      ]);

      const mealDbMapped: NormalizedRecipe[] = mealDbResults.map((m: any) => ({
        id: m.idMeal,
        name: m.strMeal,
        image: m.strMealThumb,
        url: m.strSource || null,
        category: m.strCategory || null,
        cuisine: m.strArea || null,
        ingredients: extractMealDbIngredients(m),
        instructions: m.strInstructions ? m.strInstructions.split(/\r?\n/).filter((s: string) => s.trim().length > 0) : [],
        source: 'TheMealDB',
      }));

      const seenNames = new Set<string>();
      const dedup = (arr: NormalizedRecipe[]): NormalizedRecipe[] => {
        const result: NormalizedRecipe[] = [];
        for (const r of arr) {
          const key = r.name.toLowerCase();
          if (!seenNames.has(key)) {
            seenNames.add(key);
            result.push(r);
          }
        }
        return result;
      };

      const sources = [
        dedup(mealDbMapped),
        dedup(bbcResults),
        dedup(arResults),
        dedup(joResults),
        dedup(seResults),
        dedup(edamamResults),
        dedup(apiNinjasResults),
        dedup(bigOvenResults),
        dedup(fatSecretResults),
      ];

      let interleaved: NormalizedRecipe[] = [];
      const maxLen = Math.max(...sources.map(s => s.length));
      for (let i = 0; i < maxLen; i++) {
        for (const source of sources) {
          if (i < source.length) {
            interleaved.push(source[i]);
          }
        }
      }

      // Canonical household safety is the primary gate for every external
      // candidate. Explicit diet query preferences remain secondary.
      interleaved = interleaved.filter(recipe => isMealSafeForHousehold({
        name: recipe.name,
        ingredients: recipe.ingredients,
        category: recipe.category,
        cuisine: recipe.cuisine,
      }, householdSafety).safe);

      if (effectiveDietPattern || effectiveDietRestrictions.length > 0) {
        const ctx = { dietPattern: effectiveDietPattern, dietRestrictions: effectiveDietRestrictions };

        const scored = interleaved.map(recipe => {
          // Fields, not a joined blob (SURF1B4) — the canonical library's plant-based
          // markers must stay scoped to the item that carries them.
          const fields = {
            name: recipe.name,
            category: recipe.category,
            cuisine: recipe.cuisine,
            ingredients: recipe.ingredients,
          };

          return {
            recipe,
            excluded: shouldExcludeRecipe(fields, ctx),
            score: scoreRecipeForDiet(fields, effectiveDietPattern),
          };
        });

        interleaved = scored
          .filter(e => !e.excluded)
          .sort((a, b) => b.score - a.score)
          .map(e => e.recipe);
      }

      const PREMIUM_MARKER = "This is a premium piece of content available to subscribed users.";
      interleaved = interleaved.filter(recipe => {
        const allText = [recipe.name, recipe.category, recipe.cuisine, ...(recipe.ingredients || []), ...(recipe.instructions || [])].filter(Boolean).join("\0");
        return !allText.includes(PREMIUM_MARKER);
      });

      const start = (page - 1) * perPage;
      const end = start + perPage;
      const recipes = interleaved.slice(start, end);
      const hasMore = end < interleaved.length;

      res.json({ recipes, hasMore });
    } catch (err) {
      console.error('Search error:', err);
      res.status(500).json({ message: 'Failed to search recipes' });
    }
  });

  app.post(api.import.recipe.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const { url } = api.import.recipe.input.parse(req.body);
      const _importUserId = req.user!.id;
      const _importDomain = extractDomain(url);

      const _trackImportFailure = (stage: string) => {
        getHouseholdForUser(_importUserId).then(hid =>
          logProductEvent({
            eventType: EventTypes.MEAL_IMPORT_FAILED,
            userId: _importUserId,
            householdId: hid,
            metadata: {
              reasonCode: "parse_error",
              failureStage: stage,
              inputType: "url",
              domain: _importDomain ?? undefined,
            },
          })
        ).catch(() => {});
      };

      // Detect source platform from hostname
      const urlHostname = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
      const sourcePlatform: 'instagram' | 'tiktok' | 'website' =
        urlHostname.includes('instagram.com') ? 'instagram' :
        urlHostname.includes('tiktok.com') ? 'tiktok' :
        'website';

      // Source gate — check if this domain's source is enabled
      const importSourceKey = getSourceKeyForUrl(url);
      if (importSourceKey && !(await isSourceCallable(importSourceKey))) {
        await logAuditEvent({
          userId: (req.user as any)?.id ?? null,
          action: "import",
          sourceName: importSourceKey,
          urlOrQuery: url,
          reason: "source_disabled",
        });
        // 2026-12-01 (P2 truthful-copy follow-up, live-caught) — every domain
        // getSourceKeyForUrl maps is one of the four scraped sources with no
        // lawful licensing lane yet (recipe-source-gate.ts's ALL_SOURCES,
        // FS2/FS3), not a preference an admin could just flip on. The old
        // wording ("disabled by the administrator") implied the opposite —
        // that this was a settings toggle, not a structural limitation — and
        // gave no path forward. This names the real fallback instead, which
        // the paste-text extraction fix (2f0b1dc5) now actually completes.
        return res.status(403).json({
          message: "THA can't read this site automatically yet. Paste the recipe text instead and we'll extract it for you.",
        });
      }

      const browserHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      };

      let html = '';

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const nativeRes = await fetch(url, {
          headers: browserHeaders,
          signal: controller.signal,
          redirect: 'follow',
        });
        clearTimeout(timeout);
        if (nativeRes.ok) {
          html = await nativeRes.text();
        }
      } catch {
        clearTimeout(timeout);
      }

      if (!html) {
        try {
          const axiosRes = await axios.get(url, {
            headers: browserHeaders,
            timeout: 15000,
            maxContentLength: 5 * 1024 * 1024,
            maxRedirects: 5,
            responseType: 'text',
          });
          // Only accept text/html responses — reject JSON, binary, or bot-challenge pages
          const ct = String(axiosRes.headers['content-type'] || '');
          if (typeof axiosRes.data === 'string' && (ct.includes('text/html') || ct.includes('text/plain') || ct === '')) {
            html = axiosRes.data;
          }
        } catch {}
      }

      if (!html) {
        const cleanUrl = url.replace(/#.*$/, '').replace(/\/$/, '') + '/';
        const parsedUrl = new URL(cleanUrl);
        const slug = parsedUrl.pathname.split('/').filter(Boolean).pop();
        if (slug) {
          try {
            const wpApiUrl = `${parsedUrl.origin}/wp-json/wp/v2/posts?slug=${slug}&_fields=title,content`;
            const wpRes = await fetch(wpApiUrl, {
              headers: { 'User-Agent': browserHeaders['User-Agent'] },
            });
            if (wpRes.ok) {
              const wpData = await wpRes.json() as any[];
              if (wpData && wpData.length > 0) {
                const postHtml = wpData[0].content?.rendered || '';
                const postTitle = wpData[0].title?.rendered || '';
                html = `<html><head><title>${postTitle}</title></head><body>${postHtml}</body></html>`;
              }
            }
          } catch {}
        }
      }

      if (!html) {
        _trackImportFailure("parse");
        // Social platforms failing to load is expected — return structured failure
        if (sourcePlatform === 'instagram' || sourcePlatform === 'tiktok') {
          const platformName = sourcePlatform === 'instagram' ? 'Instagram' : 'TikTok';
          return res.json({
            confidence: 'failed' as const,
            sourcePlatform,
            failureReason: `This ${platformName} post is not publicly accessible. Try pasting the recipe text instead.`,
            title: '', ingredients: [], instructions: [], imageUrl: null, nutrition: {}, servings: 1, extractedText: null,
          });
        }
        // Return as structured failure rather than HTTP 403 so the UI shows the inline error message
        return res.json({
          confidence: 'failed' as const,
          sourcePlatform,
          failureReason: "We couldn't load this page. The site may be blocking automated access. Try copying and pasting the recipe text instead.",
          title: '', ingredients: [], instructions: [], imageUrl: null, nutrition: {}, servings: 1, extractedText: null,
        });
      }

      const $ = cheerio.load(html);

      // ── Social platform extraction (og:meta only — no JSON-LD on these platforms) ──
      if (sourcePlatform === 'instagram' || sourcePlatform === 'tiktok') {
        const platformName = sourcePlatform === 'instagram' ? 'Instagram' : 'TikTok';
        const ogTitle = $('meta[property="og:title"]').attr('content')?.trim() || '';
        // og:description tends to be the fuller caption; prefer it as parsing source
        const ogDescription = $('meta[property="og:description"]').attr('content')?.trim() || '';
        const rawOgImage = $('meta[property="og:image"]').attr('content') || null;
        // Only use image URL if it's a valid absolute URL — never block import if absent
        const ogImage: string | null = rawOgImage && rawOgImage.startsWith('http') ? rawOgImage : null;
        // Use og:description as primary caption source; fall back to og:title stripped of prefix
        const captionSource = ogDescription || ogTitle;
        const extractedText = [ogTitle, ogDescription].filter(Boolean).join('\n').trim();

        if (!captionSource) {
          return res.json({
            confidence: 'failed' as const,
            sourcePlatform,
            failureReason: `This ${platformName} post is not publicly accessible. Copy the recipe text and paste it manually.`,
            title: '', ingredients: [], instructions: [], imageUrl: null, nutrition: {}, servings: 1, extractedText: null,
          });
        }

        const parsed = parseSocialCaption(captionSource);

        const hasTitle = parsed.title && parsed.title !== 'Imported Recipe';
        const hasIngredients = parsed.ingredients.length > 0;
        const hasInstructions = parsed.instructions.length > 0;

        const confidence =
          hasTitle && hasIngredients && hasInstructions ? 'high' as const
          : hasIngredients || hasInstructions ? 'partial' as const
          : 'partial' as const; // text present but unstructured — let AI handle in Step 5

        const missingParts: string[] = [];
        if (!hasIngredients) missingParts.push('ingredients');
        if (!hasInstructions) missingParts.push('method');
        const failureReason = missingParts.length > 0
          ? `Recipe text was found but ${missingParts.join(' and ')} could not be fully extracted. Please review before saving.`
          : null;

        return res.json({
          confidence,
          sourcePlatform,
          failureReason,
          extractedText,
          title: parsed.title,
          ingredients: parsed.ingredients,
          instructions: parsed.instructions,
          imageUrl: ogImage,
          nutrition: {},
          servings: parsed.servings,
        });
      }

      const jsonLdRecipe = extractJsonLdRecipe($);

      const IMPORT_PREMIUM_MARKER = "This is a premium piece of content available to subscribed users.";

      if (jsonLdRecipe && jsonLdRecipe.recipeIngredient && jsonLdRecipe.recipeIngredient.length > 0) {
        const title = jsonLdRecipe.name || $('h1').first().text().trim() || $('title').text().trim() || 'Imported Recipe';
        const ingredients = jsonLdRecipe.recipeIngredient.map(i => i.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
        const instructions = extractJsonLdInstructions(jsonLdRecipe.recipeInstructions);
        const finalInstructions = instructions.length > 0 ? instructions : ["No instructions available"];
        const imageUrl = extractJsonLdImage(jsonLdRecipe) || $('meta[property="og:image"]').attr('content') || null;
        const nutrition = extractJsonLdNutrition(jsonLdRecipe.nutrition);

        const importAllText = [title, ...ingredients, ...finalInstructions].join("\0");
        if (importAllText.includes(IMPORT_PREMIUM_MARKER)) {
          return res.status(403).json({ message: "This recipe is behind a paywall and cannot be imported." });
        }

        let servings = 1;
        if (jsonLdRecipe.recipeYield) {
          const yieldVal = Array.isArray(jsonLdRecipe.recipeYield) ? jsonLdRecipe.recipeYield[0] : jsonLdRecipe.recipeYield;
          const yieldStr = String(yieldVal);
          const numMatch = yieldStr.match(/(\d+)/);
          if (numMatch) servings = parseInt(numMatch[1], 10) || 1;
        }

        return res.json({
          title, ingredients, instructions: finalInstructions, imageUrl, nutrition, servings,
          confidence: 'high' as const,
          sourcePlatform,
          failureReason: null,
          extractedText: null,
        });
      }

      let title = $('h1').first().text().trim();
      if (!title) title = $('title').text().trim();
      if (!title) title = 'Imported Recipe';

      let imageUrl: string | null = null;
      imageUrl = $('meta[property="og:image"]').attr('content') || null;
      if (!imageUrl) {
        const imgSelectors = [
          'img[class*="recipe"]', 'img[class*="hero"]', 'img[class*="main"]',
          'img[class*="featured"]', 'img[id*="recipe"]', 'img[id*="hero"]',
          '.recipe-image img', '.hero-image img', 'article img',
        ];
        for (const sel of imgSelectors) {
          const src = $(sel).first().attr('src');
          if (src) {
            imageUrl = src.startsWith('http') ? src : new URL(src, url).href;
            break;
          }
        }
      }

      const ingredients: string[] = [];
      const macroTexts: string[] = [];
      const measurementRegex = RECIPE_IMPORT_MEASUREMENT_REGEX;

      $('li').each((_, el) => {
        const text = $(el).text().trim();
        if (text.length < 3 || text.length > 100) return;
        
        if (isMacroLine(text)) {
          macroTexts.push(text);
          return;
        }

        const isIngredient = 
          measurementRegex.test(text) || 
          $(el).attr('class')?.toLowerCase().includes('ingredient') || 
          $(el).parent().attr('class')?.toLowerCase().includes('ingredient');

        if (isIngredient && !ingredients.includes(text)) {
          ingredients.push(text);
        }
      });

      if (ingredients.length === 0) {
        $('p, div').each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 3 && text.length <= 100 && !isMacroLine(text) && measurementRegex.test(text) && !ingredients.includes(text)) {
            ingredients.push(text);
          }
        });
      }

      $('*').each((_, el) => {
        const text = $(el).text().trim();
        if (text.length > 0 && text.length < 200 && isMacroLine(text)) {
          macroTexts.push(text);
        }
      });

      const nutritionData = extractNutritionFromText(macroTexts);

      const instructions: string[] = [];
      const methodSelectors = [
        '.method-steps__list-item p',
        '.method-steps__list-item > div p',
        '.recipe-method li p',
        '.recipe-method li', '.method-steps li', '.recipe-steps li',
        '.instructions li', '.method li', '.steps li', '.directions li',
        '.recipe-method ol li', '.recipe-directions li',
        '[class*="instruction"] li', '[class*="method"] li', '[class*="step"] li', '[class*="direction"] li',
        '.recipe-method p', '.method-steps p',
      ];

      for (const sel of methodSelectors) {
        $(sel).each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 5 && text.length <= 1000 && !instructions.includes(text)) {
            instructions.push(text);
          }
        });
        if (instructions.length > 0) break;
      }

      if (instructions.length === 0) {
        $('ol li').each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 10 && text.length <= 1000 && !measurementRegex.test(text) && !isMacroLine(text) && !ingredients.includes(text) && !instructions.includes(text)) {
            instructions.push(text);
          }
        });
      }

      const cleanedInstructions = instructions.map(text => 
        text.replace(/^step\s*\d+\s*/i, '').trim()
      ).filter(text => text.length >= 5);
      const finalInstructions = cleanedInstructions.length > 0 ? cleanedInstructions : ["No instructions available"];

      let servings = 1;
      const servingsSelectors = [
        '.recipe-serving', '.recipe-servings', '.serves', '.servings',
        '[class*="serving"]', '[class*="yield"]', '[itemprop="recipeYield"]',
      ];
      for (const sel of servingsSelectors) {
        const text = $(sel).first().text().trim();
        if (text) {
          const numMatch = text.match(/(\d+)/);
          if (numMatch) { servings = parseInt(numMatch[1], 10) || 1; break; }
        }
      }

      const fallbackAllText = [title, ...ingredients, ...finalInstructions].join("\0");
      if (fallbackAllText.includes(IMPORT_PREMIUM_MARKER)) {
        return res.status(403).json({ message: "This recipe is behind a paywall and cannot be imported." });
      }

      const fallbackConfidence =
        title && title !== 'Imported Recipe' && ingredients.length >= 2 && finalInstructions[0] !== 'No instructions available'
          ? 'high' as const
          : (title !== 'Imported Recipe' || ingredients.length > 0)
          ? 'partial' as const
          : 'failed' as const;

      if (fallbackConfidence === 'failed') _trackImportFailure("match");

      res.json({
        title, ingredients, instructions: finalInstructions, imageUrl, nutrition: nutritionData, servings,
        confidence: fallbackConfidence,
        sourcePlatform,
        failureReason: fallbackConfidence === 'failed' ? 'No recipe content found on this page.' : null,
        extractedText: null,
      });
    } catch (err) {
      console.error('Import error:', err);
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: 'Invalid URL' });
      }
      // Surface as a structured failure so the UI shows the inline error, not a raw error state
      res.json({
        confidence: 'failed' as const,
        sourcePlatform: 'website' as const,
        failureReason: "Something went wrong while importing this recipe. Please try a different URL or paste the recipe text instead.",
        title: '', ingredients: [], instructions: [], imageUrl: null, nutrition: {}, servings: 1, extractedText: null,
      });
    }
  });

  // ── Import recipe from pasted text ──────────────────────────────────────────
  app.post(api.import.recipeFromText.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    // ── TEMP DIAG: IRT_DEBUG_2026_04_15 ──────────────────────────────────────
    const irtLog = (msg: string) => console.log(`[IRT_DIAG] ${msg}`);
    const sawOpenAIKey = !!process.env.OPENAI_API_KEY;
    let branch: 'openai_success' | 'openai_error' | 'heuristic_fallback' | 'failed_before_openai' | 'failed_after_openai' = 'failed_before_openai';
    const BUILD_MARKER = 'IRT_DEBUG_2026_04_15';
    irtLog('route hit');
    // ── END TEMP DIAG HEADER ─────────────────────────────────────────────────

    const parseResult = api.import.recipeFromText.input.safeParse(req.body);
    if (!parseResult.success) {
      irtLog(`validation failed — returning failed_before_openai`);
      return res.status(400).json({ message: 'Invalid request body' });
    }

    const { text } = parseResult.data;
    irtLog(`text length: ${text.length}`);
    irtLog(`openai key present: ${sawOpenAIKey}`);

    // Fast path: if no OpenAI key, fall back to deterministic heuristic parser
    if (!process.env.OPENAI_API_KEY) {
      console.warn("[import-recipe-from-text] OPENAI_API_KEY not set — using heuristic parser");
      branch = 'heuristic_fallback';
      irtLog(`returning heuristic_fallback (no key)`);
      const parsed = parseSocialCaption(text);
      const hasTitle = parsed.title && parsed.title !== 'Imported Recipe';
      const hasIngredients = parsed.ingredients.length > 0;
      const hasInstructions = parsed.instructions.length > 0;
      const confidence =
        hasTitle && hasIngredients && hasInstructions ? 'high' as const
        : hasIngredients || hasInstructions ? 'partial' as const
        : 'failed' as const;
      if (confidence === 'failed') {
        const _tirtUserId = req.user!.id;
        getHouseholdForUser(_tirtUserId).then(hid =>
          logProductEvent({
            eventType: EventTypes.MEAL_IMPORT_FAILED,
            userId: _tirtUserId,
            householdId: hid,
            metadata: { reasonCode: "parse_error", failureStage: "parse", inputType: "text" },
          })
        ).catch(() => {});
      }
      return res.json({
        title: parsed.title,
        ingredients: parsed.ingredients,
        instructions: parsed.instructions,
        servings: parsed.servings,
        imageUrl: null,
        sourcePlatform: 'manual' as const,
        confidence,
        parsedBy: 'heuristic' as const,
        failureReason: confidence === 'failed'
          ? "We couldn't extract a recipe from this text. Please edit and try again."
          : null,
        extractedText: text,
        nutrition: {},
        buildMarker: BUILD_MARKER,
        debug: { sawOpenAIKey, branch },
      });
    }

    irtLog('entering openai branch');

    try {
      const { default: OpenAI } = await import("openai");
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

      const systemPrompt = `You are a recipe extraction assistant. Given raw text (e.g. a TikTok caption, blog post, or pasted recipe), extract the recipe structure.

Return ONLY valid JSON in this exact shape:
{
  "title": string or null,
  "ingredients": string[],
  "instructions": string[],
  "servings": number or null
}

Rules:
- Extract only what is clearly present in the text. Do NOT invent, guess, or hallucinate.
- ingredients: each item as a single line (e.g. "2 cups flour"). Empty array if not found.
- instructions: each step as a single sentence or short paragraph. Empty array if not found.
- servings: a number if mentioned, otherwise null.
- title: the recipe name if present, otherwise null.
- No markdown, no explanation, no extra keys. Just the JSON object.`;

      irtLog('sending openai request');
      // 2026-12-01 (live-caught, P2 import fallback) — gpt-6-luna rejects
      // `max_tokens` and any temperature other than 1 (JUDGE_LIVE6, see
      // llm-provider.ts's OpenAIProvider.complete). This call used the legacy
      // params for BOTH, so every single request here threw a 400 and silently
      // fell through to the much weaker heuristic parser below — the AI path
      // for text recipe extraction had never actually run.
      const completion = await client.chat.completions.create({
        model: 'gpt-6-luna',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: text },
        ],
        temperature: 1,
        max_completion_tokens: 1500,
        response_format: { type: 'json_object' },
      });
      irtLog('openai request succeeded');

      let extracted: { title: string | null; ingredients: string[]; instructions: string[]; servings: number | null } = {
        title: null, ingredients: [], instructions: [], servings: null,
      };

      try {
        const raw = completion.choices[0]?.message?.content?.trim() ?? '{}';
        const parsed = JSON.parse(raw);

        // Post-process ingredients: must be short single-line strings, trimmed, non-empty
        const rawIngredients: string[] = Array.isArray(parsed.ingredients)
          ? parsed.ingredients.filter((s: any) => typeof s === 'string')
          : [];
        const ingredients = rawIngredients
          .flatMap(s => s.split('\n'))           // split any newline-concatenated items
          .map(s => s.replace(/\s+/g, ' ').trim()) // collapse internal whitespace
          .filter(s => s.length > 0 && s.length <= 200); // remove empty and absurdly long lines

        // Post-process instructions: split long paragraphs into individual steps,
        // strip leading step numbers/bullets, trim, remove empty strings
        const rawInstructions: string[] = Array.isArray(parsed.instructions)
          ? parsed.instructions.filter((s: any) => typeof s === 'string')
          : [];
        const instructions = rawInstructions
          .flatMap(s => s.split(/\n+/))                          // split on newlines
          .flatMap(s => s.split(/(?<=\.)\s+(?=[A-Z])/))          // split "Sentence. Next sentence."
          .map(s => s.replace(/^\s*(?:\d+[\.\)]|[-•*])\s*/, '')) // strip "1." "1)" "-" "•" prefixes
          .map(s => s.replace(/\s+/g, ' ').trim())               // collapse whitespace
          .filter(s => s.length > 0);                            // remove empty strings

        extracted = {
          title: typeof parsed.title === 'string' ? parsed.title.trim() || null : null,
          ingredients,
          instructions,
          servings: typeof parsed.servings === 'number' ? parsed.servings : null,
        };
      } catch (parseErr) {
        console.error('[import-recipe-from-text] Failed to parse AI JSON response:', parseErr instanceof Error ? parseErr.message : parseErr);
      }

      const hasTitle = !!extracted.title;
      const hasIngredients = extracted.ingredients.length > 0;
      const hasInstructions = extracted.instructions.length > 0;

      const confidence =
        hasTitle && hasIngredients && hasInstructions ? 'high' as const
        : hasIngredients || hasInstructions ? 'partial' as const
        : 'failed' as const;

      branch = confidence === 'failed' ? 'failed_after_openai' : 'openai_success';
      irtLog(`returning ${branch}`);

      return res.json({
        title: extracted.title || 'Imported Recipe',
        ingredients: extracted.ingredients,
        instructions: extracted.instructions,
        servings: extracted.servings ?? 1,
        imageUrl: null,
        sourcePlatform: 'manual' as const,
        confidence,
        parsedBy: 'openai' as const,
        failureReason: confidence === 'failed'
          ? "We couldn't extract a recipe from this text. Please edit and try again."
          : null,
        extractedText: text,
        nutrition: {},
        buildMarker: BUILD_MARKER,
        debug: { sawOpenAIKey, branch },
      });
    } catch (err) {
      branch = 'openai_error';
      irtLog(`openai error: ${err instanceof Error ? err.message : String(err)}`);
      console.error('[import-recipe-from-text] AI error — falling back to heuristic parser:', err);
      const parsed = parseSocialCaption(text);
      const hasIngredients = parsed.ingredients.length > 0;
      const hasInstructions = parsed.instructions.length > 0;
      const confidence =
        hasIngredients && hasInstructions ? 'partial' as const
        : hasIngredients || hasInstructions ? 'partial' as const
        : 'failed' as const;
      irtLog(`returning heuristic_fallback (after openai_error)`);
      return res.json({
        title: parsed.title || 'Imported Recipe',
        ingredients: parsed.ingredients,
        instructions: parsed.instructions,
        servings: parsed.servings ?? 1,
        imageUrl: null,
        sourcePlatform: 'manual' as const,
        confidence,
        parsedBy: 'heuristic' as const,
        failureReason: confidence === 'failed'
          ? "We couldn't extract a recipe from this text. Please edit and try again."
          : null,
        extractedText: text,
        nutrition: {},
        buildMarker: BUILD_MARKER,
        debug: { sawOpenAIKey, branch },
      });
    }
  });

  app.post(api.import.parse.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const parseResult = api.import.parse.input.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({ message: 'Invalid request body', errors: parseResult.error.flatten() });
    }

    const { rawText, source } = parseResult.data;
    const startMs = Date.now();

    // Split on newlines, commas, and conjunctions ("and", "plus")
    const lines = rawText
      .split(/[\n,]|\s+and\s+|\s+plus\s+/i)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    // ── Deterministic parse ──────────────────────────────────────────────────
    const items = lines.map((line) => {
      const parsed = parseIngredientShared(line);
      const hasQuantityOrUnit = parsed.quantity !== null || parsed.unit !== null;

      // Apply CONSERVATIVE word-level food spelling correction (deterministic, no AI).
      // Only corrects when:
      //   - similarity ≥ 0.85
      //   - exactly one clear best match exists
      //   - target is a known food term (FOOD_TERM_DICTIONARY ∪ taxonomy keys)
      //   - input is ≥ 4 chars
      // Otherwise leaves the word unchanged so ⚠ Review can handle it.
      const correctedName = parsed.productName
        .split(/\s+/)
        .map(w => conservativeSpellCorrect(w, SPELLFIX_DICTIONARY))
        .join(' ');
      const correctedNormalized = correctedName !== parsed.productName
        ? normalizeIngredientKey(correctedName)
        : parsed.normalizedName;

      // ── Food constructs layer ─────────────────────────────────────────────
      // Runs after spelling correction + normalisation, before taxonomy lookup.
      // Resolves colloquial / composite inputs ("chip butty", "round of
      // sandwiches", "slice of pizza") to canonical ingredient representations.
      const construct = lookupFoodConstruct(correctedNormalized);
      if (construct) {
        if (!construct.resolvedName) {
          logConstructMappingFailure(construct, "resolvedName is empty");
        } else {
          const resolvedNormalized = normalizeIngredientKey(construct.resolvedName);
          const resolvedCategory =
            construct.category ??
            INGREDIENT_TAXONOMY[resolvedNormalized] ??
            'uncategorised';
          console.log(
            `[food-constructs] resolved: "${line}" → "${construct.resolvedName}"` +
              (construct.unit !== undefined ? ` unit="${construct.unit}"` : "") +
              (construct.quantityMultiplier !== undefined ? ` qty×${construct.quantityMultiplier}` : "")
          );
          return {
            productName: construct.resolvedName,
            normalizedName: resolvedNormalized,
            quantity: construct.quantityMultiplier != null
              ? String(construct.quantityMultiplier)
              : parsed.quantity,
            unit: construct.unit !== undefined ? construct.unit : parsed.unit,
            confidence: 'high' as const,   // constructs are deterministic
            ambiguous: false,
            category: resolvedCategory,
            ...(construct.components ? { components: construct.components } : {}),
          };
        }
      } else if (isLikelyFoodConstruct(correctedNormalized)) {
        // Input looks construct-like but we don't have a mapping for it yet —
        // log so it can be added to EXACT_CONSTRUCTS in the next pass.
        logUnrecognisedConstruct(line, correctedNormalized);
      }

      const category = INGREDIENT_TAXONOMY[correctedNormalized] ?? INGREDIENT_TAXONOMY[parsed.normalizedName] ?? 'uncategorised';
      return {
        productName: correctedName,
        normalizedName: correctedNormalized,
        quantity: parsed.quantity,
        unit: parsed.unit,
        confidence: (hasQuantityOrUnit ? 'high' : 'low') as 'high' | 'low',
        ambiguous: false,
        category,
      };
    });

    // ── AI enhancement for genuinely ambiguous items only ───────────────────
    // Simple 1-3 word inputs that are already clean ingredient names skip AI.
    // Only send inputs that contain filler/informal language suggesting the
    // deterministic result may not reflect what the user actually meant.
    const FILLER_WORDS = new Set([
      'some', 'bit', 'cheeky', 'nice', 'fresh', 'few', 'handful',
      'dash', 'drizzle', 'optional', 'little', 'large', 'big', 'good',
    ]);

    function isClearlySimpleIngredient(raw: string, normalizedName: string): boolean {
      const words = raw.trim().toLowerCase().split(/\s+/);
      if (words.length > 3) return false;
      if (!/^[a-z\s]+$/.test(raw.trim().toLowerCase())) return false;
      if (words.some(w => FILLER_WORDS.has(w))) return false;
      // If the normalized name isn't in the taxonomy and any word is longer than
      // 3 characters, treat as a likely misspelling and send to AI.
      if (!(normalizedName in INGREDIENT_TAXONOMY) && words.some(w => w.length > 3)) return false;
      return true;
    }

    let aiUsed = false;
    const lowIndices = items
      .map((item, i) =>
        item.confidence === 'low' && !isClearlySimpleIngredient(lines[i], item.normalizedName) ? i : -1
      )
      .filter(i => i >= 0);

    console.log('[parse] key present:', !!process.env.OPENAI_API_KEY, '| lowIndices:', lowIndices);

    if (lowIndices.length > 0 && process.env.OPENAI_API_KEY) {
      console.log('[parse] AI branch entered');
      try {
        const ambiguousLines = lowIndices.map(i => lines[i]);
        const { default: OpenAI } = await import("openai");
        const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

        const systemPrompt = `You are an ingredient extractor for a UK grocery app. Given a JSON array of informal or messy ingredient descriptions, return a JSON array of the same length with structured items in the same order.

For each item extract:
- productName: clean ingredient name, title case, no quantities or prep notes (e.g. "Chicken breast")
- quantity: numeric string only (e.g. "2", "500"), or null
- unit: unit string only (e.g. "cloves", "g", "ml"), or null

Return ONLY a valid JSON array, no markdown, no explanation, no extra fields.

Example input: ["cheeky chicken breast","some greek yoghurt","a bit of olive oil"]
Example output: [{"productName":"Chicken breast","quantity":null,"unit":null},{"productName":"Greek yoghurt","quantity":null,"unit":null},{"productName":"Olive oil","quantity":null,"unit":null}]`;

        // 2026-12-01 — same gpt-6-luna param bug as import-recipe-from-text
        // above (rejects max_tokens and any temperature other than 1).
        const response = await client.chat.completions.create({
          model: 'gpt-6-luna',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(ambiguousLines) },
          ],
          temperature: 1,
          max_completion_tokens: 800,
        });

        const raw = response.choices[0]?.message?.content?.trim() ?? '';
        console.log('[parse] AI raw response:', raw);
        // Strip markdown code fences that some models add despite instructions
        const cleanedRaw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        const aiResults: Array<{ productName: string; quantity: string | null; unit: string | null } | null> = JSON.parse(cleanedRaw);
        console.log('[parse] aiResults length:', aiResults?.length, 'expected:', lowIndices.length);

        if (Array.isArray(aiResults) && aiResults.length === lowIndices.length) {
          for (let j = 0; j < lowIndices.length; j++) {
            const aiItem = aiResults[j];
            if (aiItem && typeof aiItem.productName === 'string' && aiItem.productName.trim()) {
              const idx = lowIndices[j];
              const resolvedName = aiItem.productName.trim();
              const resolvedNormalized = normalizeIngredientKey(resolvedName);
              const resolvedCategory = INGREDIENT_TAXONOMY[resolvedNormalized] ?? 'uncategorised';
              items[idx] = {
                ...items[idx],
                productName: resolvedName,
                normalizedName: resolvedNormalized,
                quantity: aiItem.quantity ?? items[idx].quantity,
                unit: aiItem.unit ?? items[idx].unit,
                ambiguous: false,
                category: resolvedCategory,
              };
            }
          }
          aiUsed = true;
        }
      } catch (aiErr) {
        console.error('[parse] AI call failed:', aiErr instanceof Error ? aiErr.message : aiErr);
      }
    }

    console.log('[parse] returning aiUsed:', aiUsed, '| items:', items.map(it => it.productName));
    return res.json({
      // Attach needsReview to each item so the client can surface unrecognised
      // items visibly instead of silently adding them with invented prices.
      items: items.map(item => ({
        ...item,
        needsReview: item.category === 'uncategorised',
      })),
      meta: {
        source,
        aiUsed,
        processingMs: Date.now() - startMs,
      },
    });
  });

  app.post('/api/preview-recipe', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const householdSafety = await resolveHouseholdSafetyContext(req.user!.id);
      if (householdSafety.status === "unavailable") {
        return res.status(503).json({
          code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
          message: "Recipe preview is temporarily unavailable until household safety can be confirmed.",
        });
      }
      const { url } = z.object({ url: z.string().url() }).parse(req.body);

      const sendSafePreview = (ingredients: string[], instructions: string[], error?: string) => {
        if (ingredients.length > 0 || instructions.length > 0) {
          const verdict = isMealSafeForHousehold({ name: url, ingredients }, householdSafety);
          if (!verdict.safe) {
            return res.status(422).json({
              code: "RECIPE_UNSAFE_FOR_HOUSEHOLD",
              message: "This recipe preview was withheld because it conflicts with household dietary safety.",
            });
          }
        }
        return res.json({ ingredients, instructions, ...(error ? { error } : {}) });
      };

      const browserHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Sec-Ch-Ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      };

      let html = '';
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const nativeRes = await fetch(url, { headers: browserHeaders, signal: controller.signal, redirect: 'follow' });
        clearTimeout(timeout);
        if (nativeRes.ok) {
          html = await nativeRes.text();
        } else {
          console.warn(`[preview-recipe] fetch returned non-OK status ${nativeRes.status} for ${url}`);
        }
      } catch (fetchErr) {
        clearTimeout(timeout);
        console.warn(`[preview-recipe] native fetch failed for ${url}:`, fetchErr instanceof Error ? fetchErr.message : fetchErr);
      }

      if (!html) {
        try {
          const axiosRes = await axios.get(url, { headers: browserHeaders, timeout: 15000, maxContentLength: 5 * 1024 * 1024, maxRedirects: 5 });
          html = axiosRes.data;
        } catch (axiosErr) {
          console.warn(`[preview-recipe] axios fallback also failed for ${url}:`, axiosErr instanceof Error ? axiosErr.message : axiosErr);
        }
      }

      if (!html) {
        console.error(`[preview-recipe] all fetch methods failed for ${url} — returning empty result`);
        return sendSafePreview([], [], 'Could not access this recipe page');
      }

      const $ = cheerio.load(html);
      const jsonLdRecipe = extractJsonLdRecipe($);

      if (jsonLdRecipe && jsonLdRecipe.recipeIngredient && jsonLdRecipe.recipeIngredient.length > 0) {
        const ingredients = jsonLdRecipe.recipeIngredient.map(i => i.replace(/<[^>]+>/g, '').trim()).filter(Boolean);
        const instructions = extractJsonLdInstructions(jsonLdRecipe.recipeInstructions);
        return sendSafePreview(ingredients, instructions.length > 0 ? instructions : []);
      }

      const ingredients: string[] = [];
      const measurementRegex = RECIPE_IMPORT_MEASUREMENT_REGEX;

      $('li').each((_, el) => {
        const text = $(el).text().trim();
        if (text.length < 3 || text.length > 100) return;
        if (isMacroLine(text)) return;
        const isIngredient = measurementRegex.test(text) || $(el).attr('class')?.toLowerCase().includes('ingredient') || $(el).parent().attr('class')?.toLowerCase().includes('ingredient');
        if (isIngredient && !ingredients.includes(text)) ingredients.push(text);
      });

      if (ingredients.length === 0) {
        $('p, div').each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 3 && text.length <= 100 && !isMacroLine(text) && measurementRegex.test(text) && !ingredients.includes(text)) {
            ingredients.push(text);
          }
        });
      }

      const instructions: string[] = [];
      const methodSelectors = [
        '.method-steps__list-item p', '.method-steps__list-item > div p', '.recipe-method li p',
        '.recipe-method li', '.method-steps li', '.recipe-steps li',
        '.instructions li', '.method li', '.steps li', '.directions li',
        '.recipe-method ol li', '.recipe-directions li',
        '[class*="instruction"] li', '[class*="method"] li', '[class*="step"] li', '[class*="direction"] li',
        '.recipe-method p', '.method-steps p',
      ];

      for (const sel of methodSelectors) {
        $(sel).each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 5 && text.length <= 1000 && !instructions.includes(text)) instructions.push(text);
        });
        if (instructions.length > 0) break;
      }

      if (instructions.length === 0) {
        $('ol li').each((_, el) => {
          const text = $(el).text().trim();
          if (text.length >= 10 && text.length <= 1000 && !measurementRegex.test(text) && !isMacroLine(text) && !ingredients.includes(text) && !instructions.includes(text)) {
            instructions.push(text);
          }
        });
      }

      const cleanedInstructions = instructions.map(text => text.replace(/^step\s*\d+\s*/i, '').trim()).filter(text => text.length >= 5);

      return sendSafePreview(ingredients, cleanedInstructions);
    } catch (err) {
      console.error('Preview recipe error:', err);
      res.json({ ingredients: [], instructions: [], error: 'Failed to fetch recipe details' });
    }
  });

  app.get('/api/product-alternatives', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const q = (req.query.q as string || '').trim();
      const category = (req.query.category as string || '').trim();

      if (!q) return res.json({ alternatives: [] });

      const allAdditives = await storage.getAllAdditives();

      const searchTerms = category
        ? `${q} organic natural`
        : `${q} organic natural`;

      const altFields = 'code,product_name,product_name_en,brands,image_front_url,image_url,ingredients_text,ingredients_text_en,nutriments,nova_group,nutriscore_grade,countries_tags,categories_tags';
      const altHeaders = { timeout: 15000, headers: { 'User-Agent': 'TheHealthyApples/1.0 (+https://thehealthyapples.com; support@thehealthyapples.com)' } };

      const [ukAltRes, globalAltRes] = await Promise.allSettled([
        axios.get(`https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(searchTerms)}&json=1&page_size=12&fields=${altFields}&tagtype_0=countries&tag_contains_0=contains&tag_0=united-kingdom`, altHeaders),
        axios.get(`https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(searchTerms)}&json=1&page_size=12&fields=${altFields}`, altHeaders),
      ]);

      const ukAltProducts: any[] = ukAltRes.status === 'fulfilled' ? (ukAltRes.value.data.products || []) : [];
      const globalAltProducts: any[] = globalAltRes.status === 'fulfilled' ? (globalAltRes.value.data.products || []) : [];

      const altSeen = new Set<string>();
      const mergedAlts: any[] = [];
      for (const p of [...ukAltProducts, ...globalAltProducts]) {
        const key = `${p.code || ''}:${(p.product_name || '').toLowerCase()}:${(p.brands || '').toLowerCase()}`;
        if (altSeen.has(key)) continue;
        // Exclude products without usable English ingredient text — they must not
        // appear as recommended alternatives or affect swap rankings.
        if (!hasEnglishIngredients(p)) continue;
        altSeen.add(key);
        mergedAlts.push(p);
      }

      const alternatives = mergedAlts
        .map((p: any) => {
          const ingredientsText = p.ingredients_text_en || p.ingredients_text || '';
          // TODO [PREMIUM]: hasPremiumAccess(user) — enforce analysis limit for free users
          const analysis = ingredientsText ? analyzeProduct(ingredientsText, p.nutriments || null, p.nova_group || null) : null;
          const altUpf = ingredientsText && analysis ? analyzeProductUPF(ingredientsText, allAdditives, analysis.healthScore, {
            productName: p.product_name || p.product_name_en || '',
            categoriesTags: p.categories_tags || [],
            novaGroup: p.nova_group || null,
          }, analysis.ingredients) : null;
          const altCountries: string[] = p.countries_tags || [];
          const altIsUK = altCountries.some((c: string) => c === 'en:united-kingdom' || c === 'en:uk');

          return {
            barcode: p.code || null,
            product_name: p.product_name || p.product_name_en || 'Unknown Product',
            brand: p.brands || null,
            image_url: p.image_front_url || p.image_url || null,
            ingredients_text: ingredientsText || null,
            nova_group: p.nova_group || (analysis?.novaGroup ?? null),
            nutriscore_grade: p.nutriscore_grade || null,
            isUK: altIsUK,
            nutriments: p.nutriments ? {
              calories: p.nutriments['energy-kcal_100g'] ? `${p.nutriments['energy-kcal_100g']} kcal` : null,
              protein: p.nutriments.proteins_100g ? `${p.nutriments.proteins_100g}g` : null,
              carbs: p.nutriments.carbohydrates_100g ? `${p.nutriments.carbohydrates_100g}g` : null,
              fat: p.nutriments.fat_100g ? `${p.nutriments.fat_100g}g` : null,
              sugar: p.nutriments.sugars_100g ? `${p.nutriments.sugars_100g}g` : null,
              salt: p.nutriments.salt_100g ? `${p.nutriments.salt_100g}g` : null,
            } : null,
            analysis: analysis || null,
            upfAnalysis: altUpf ? {
              upfScore: altUpf.upfScore,
              thaRating: altUpf.thaRating,
              additiveCount: altUpf.additiveCount,
              regulatoryCount: altUpf.regulatoryCount,
              additiveMatches: altUpf.additiveMatches.map(m => ({
                name: m.additive.name,
                type: m.additive.type,
                riskLevel: m.additive.riskLevel,
                description: m.additive.description,
                foundIn: m.foundIn,
                isRegulatory: m.isRegulatory,
              })),
              processingIndicators: altUpf.processingIndicators,
              ingredientCount: altUpf.ingredientCount,
              upfIngredientCount: altUpf.upfIngredientCount,
              riskBreakdown: altUpf.riskBreakdown,
              thaExplanation: buildTHAExplanation(altUpf, p.nova_group || null),
            } : null,
          };
        })
        .filter((alt: any) => {
          if (!alt.analysis) return false;
          return alt.analysis.novaGroup <= 2 || alt.analysis.healthScore >= 60;
        })
        .sort((a: any, b: any) => (b.analysis?.healthScore ?? 0) - (a.analysis?.healthScore ?? 0))
        .slice(0, 5);

      res.json({ alternatives });
    } catch (err) {
      console.error('Product alternatives error:', err);
      res.status(500).json({ message: 'Failed to find alternatives' });
    }
  });

  const COMMON_ALLERGENS = [
    { name: 'milk', keywords: ['milk', 'cream', 'cheese', 'butter', 'yogurt', 'yoghurt', 'whey', 'casein', 'lactose', 'ghee', 'curd'] },
    { name: 'eggs', keywords: ['egg', 'eggs', 'mayonnaise', 'meringue', 'albumin'] },
    { name: 'fish', keywords: ['fish', 'salmon', 'tuna', 'cod', 'anchovy', 'anchovies', 'sardine', 'mackerel', 'trout', 'bass', 'haddock', 'halibut'] },
    { name: 'shellfish', keywords: ['shrimp', 'prawn', 'crab', 'lobster', 'clam', 'mussel', 'oyster', 'scallop', 'squid', 'calamari', 'crawfish', 'crayfish'] },
    { name: 'nuts', keywords: ['almond', 'cashew', 'walnut', 'pecan', 'pistachio', 'macadamia', 'hazelnut', 'brazil nut', 'pine nut'] },
    { name: 'peanuts', keywords: ['peanut', 'peanuts', 'groundnut'] },
    { name: 'soy', keywords: ['soy', 'soya', 'tofu', 'tempeh', 'edamame', 'miso', 'soy sauce'] },
    { name: 'wheat', keywords: ['wheat', 'flour', 'bread', 'pasta', 'noodle', 'couscous', 'semolina', 'breadcrumb'] },
    { name: 'gluten', keywords: ['gluten', 'wheat', 'barley', 'rye', 'oat', 'flour', 'bread', 'pasta', 'noodle', 'couscous', 'semolina'] },
  ];

  function detectAllergens(ingredients: string[]): string[] {
    const found = new Set<string>();
    const combined = ingredients.join(' ').toLowerCase();
    for (const allergen of COMMON_ALLERGENS) {
      for (const keyword of allergen.keywords) {
        if (combined.includes(keyword)) {
          found.add(allergen.name);
          break;
        }
      }
    }
    return Array.from(found);
  }

  function calculateHealthScore(nutrition: { sugar?: string | null; salt?: string | null; protein?: string | null }): number {
    let score = 50;
    const parseVal = (v: string | null | undefined) => {
      if (!v) return null;
      const match = v.match(/([\d.]+)/);
      return match ? parseFloat(match[1]) : null;
    };

    const sugar = parseVal(nutrition.sugar);
    const salt = parseVal(nutrition.salt);
    const protein = parseVal(nutrition.protein);

    if (sugar !== null) {
      if (sugar < 5) score += 20;
      else if (sugar < 15) score += 10;
      else if (sugar > 30) score -= 15;
      else if (sugar > 20) score -= 5;
    }

    if (salt !== null) {
      if (salt < 0.5) score += 15;
      else if (salt < 1.5) score += 5;
      else if (salt > 3) score -= 15;
      else if (salt > 2) score -= 5;
    }

    if (protein !== null) {
      if (protein > 30) score += 15;
      else if (protein > 15) score += 10;
      else if (protein > 5) score += 5;
    }

    return Math.max(0, Math.min(100, score));
  }

  app.post(api.analyze.meal.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const { mealId } = api.analyze.meal.input.parse(req.body);
      const meal = await storage.getMeal(mealId);
      if (!meal || meal.userId !== req.user!.id) {
        return res.status(404).json({ message: "Meal not found" });
      }

      let savedNutrition = null;
      
      if (meal.sourceUrl) {
        const scraped = await scrapeNutritionFromSource(meal);
        if (scraped) {
          savedNutrition = await storage.getNutrition(mealId);
        }
      }

      if (!savedNutrition) {
        const nutritionTotals = { calories: 0, protein: 0, carbs: 0, fat: 0, sugar: 0, salt: 0 };
        let validResults = 0;
        let anyEstimated = false;

        await Promise.all(
          meal.ingredients.map(async (ingredient) => {
            try {
              const cleanIngredient = cleanIngredientForLookup(ingredient);
              const response = await axios.get(
                `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(cleanIngredient)}&json=1&page_size=3`,
                { timeout: 8000, headers: { 'User-Agent': 'TheHealthyApples/1.0 (+https://thehealthyapples.com; support@thehealthyapples.com)' } }
              );

              const products = response.data.products || [];
              if (products.length === 0) return;

              let count = 0;
              let totals = { calories: 0, protein: 0, carbs: 0, fat: 0, sugar: 0, salt: 0 };

              for (const p of products) {
                const n = p.nutriments;
                if (!n) continue;
                const cal = n['energy-kcal_100g'];
                if (cal) {
                  totals.calories += Number(cal) || 0;
                  totals.protein += Number(n.proteins_100g) || 0;
                  totals.carbs += Number(n.carbohydrates_100g) || 0;
                  totals.fat += Number(n.fat_100g) || 0;
                  totals.sugar += Number(n.sugars_100g) || 0;
                  totals.salt += Number(n.salt_100g) || 0;
                  count++;
                }
              }

              if (count > 0) {
                // Descriptive units (pinch, dash, handful, splash, drizzle, knob)
                // cannot be reliably converted to grams — exclude from totals.
                if (isDescriptiveUnitIngredient(ingredient)) return;

                const quantityGrams = parseIngredientGrams(ingredient);
                if (quantityGrams === null) anyEstimated = true;
                const grams = quantityGrams ?? fallbackIngredientGrams(ingredient);
                const scale = grams / 100;

                nutritionTotals.calories += (totals.calories / count) * scale;
                nutritionTotals.protein += (totals.protein / count) * scale;
                nutritionTotals.carbs += (totals.carbs / count) * scale;
                nutritionTotals.fat += (totals.fat / count) * scale;
                nutritionTotals.sugar += (totals.sugar / count) * scale;
                nutritionTotals.salt += (totals.salt / count) * scale;
                validResults++;
              }
            } catch {
            }
          })
        );

        const analyzeServings = meal.servings && meal.servings > 0 ? meal.servings : 1;
        if (validResults > 0) {
          const nutritionData = {
            mealId,
            calories: `${Math.round(nutritionTotals.calories / analyzeServings)} kcal`,
            protein: `${Math.round(nutritionTotals.protein / analyzeServings * 10) / 10}g`,
            carbs: `${Math.round(nutritionTotals.carbs / analyzeServings * 10) / 10}g`,
            fat: `${Math.round(nutritionTotals.fat / analyzeServings * 10) / 10}g`,
            sugar: `${Math.round(nutritionTotals.sugar / analyzeServings * 10) / 10}g`,
            salt: `${Math.round(nutritionTotals.salt / analyzeServings * 10) / 10}g`,
            source: anyEstimated ? 'openfoodfacts_estimated' : 'openfoodfacts_quantities',
          };
          savedNutrition = await storage.upsertNutrition(nutritionData);
        } else {
          savedNutrition = await storage.getNutrition(mealId);
        }
      }

      const allergens = detectAllergens(meal.ingredients);
      await storage.setMealAllergens(mealId, allergens);

      const allSwaps = await storage.getAllSwaps();
      const applicableSwaps: { ingredient: string; original: string; healthier: string }[] = [];
      for (const ing of meal.ingredients) {
        const ingLower = ing.toLowerCase();
        for (const swap of allSwaps) {
          if (
            ingLower.includes(swap.original.toLowerCase()) &&
            isCompatibleSwap(ing, swap.healthier)
          ) {
            applicableSwaps.push({ ingredient: ing, original: swap.original, healthier: swap.healthier });
          }
        }
      }

      const healthScore = calculateHealthScore(savedNutrition ?? {});

      res.json({
        nutrition: savedNutrition,
        servings: meal.servings || 1,
        allergens,
        healthScore,
        swaps: applicableSwaps,
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      console.error('Analyze meal error:', err);
      res.status(500).json({ message: 'Failed to analyze meal' });
    }
  });

  app.get(api.allergens.get.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }
    const allergens = await storage.getMealAllergens(meal.id);
    res.json(allergens);
  });

  app.get(api.swaps.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const swaps = await storage.getAllSwaps();
    res.json(swaps);
  });

  app.get(api.diets.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const allDiets = await storage.getAllDiets();
    res.json(allDiets);
  });

  app.get(api.diets.getMealDiets.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const meal = await storage.getMeal(Number(req.params.id));
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }
    const mealDiets = await storage.getMealDiets(meal.id);
    res.json(mealDiets);
  });

  app.post(api.diets.setMealDiets.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const meal = await storage.getMeal(Number(req.params.id));
      if (!meal || meal.userId !== req.user!.id) {
        return res.status(404).json({ message: "Meal not found" });
      }
      const { dietIds } = api.diets.setMealDiets.input.parse(req.body);
      const result = await storage.setMealDiets(meal.id, dietIds);
      res.json(result);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  app.get(api.shoppingList.list.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const items = await storage.getShoppingListItemsWithAttribution(req.user!.id);
      res.json(items);
    } catch (err) {
      console.error("[ShoppingList] GET error:", err);
      res.status(500).json({ message: "Failed to fetch shopping list" });
    }
  });

  app.post(api.shoppingList.add.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const input = api.shoppingList.add.input.parse(req.body);
      // ── Shared Item Resolution Layer ───────────────────────────────────────
      // Every item entering the shopping list goes through resolveItem() so that
      // resolution_state, canonical_name, category enforcement, and ambiguity
      // detection are applied consistently regardless of source.
      const { resolveItem } = await import('./lib/item-resolver');
      let resolved: Awaited<ReturnType<typeof resolveItem>>;
      try {
        resolved = resolveItem(input.productName, {
          callerCategory: input.category ?? null,
        });
      } catch (resolverErr) {
        console.error('[ShoppingList] resolveItem failed — falling back to raw entry:', resolverErr);
        const safeName = (input.productName ?? '').trim();
        const safeNorm = safeName.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
        resolved = {
          originalText: safeName,
          productName: safeName,
          normalizedName: safeNorm,
          canonicalName: null,
          category: input.category && input.category !== 'uncategorised' ? input.category : 'other',
          subcategory: null,
          resolutionState: 'needs_review',
          reviewReason: 'unrecognised_item',
          reviewSuggestions: null,
          validationNote: 'Item could not be resolved — please verify',
          needsReview: true,
        };
      }

      // Override productName / normalizedName with resolved values so leading
      // quantities are stripped and the name is clean.
      input.productName = resolved.productName;

      // Build the final insert payload explicitly rather than mutating the Zod
      // result, which is unreliable with Drizzle's default-column handling.
      const insertPayload: Record<string, unknown> = { ...input };

      // Apply resolution fields — these always come from the resolver, not the client
      insertPayload.originalText     = resolved.originalText;
      insertPayload.normalizedName   = resolved.normalizedName;
      insertPayload.canonicalName    = resolved.canonicalName;
      insertPayload.category         = resolved.category;
      insertPayload.subcategory      = resolved.subcategory;
      insertPayload.resolutionState  = resolved.resolutionState;
      insertPayload.reviewReason     = resolved.reviewReason;
      insertPayload.reviewSuggestions= resolved.reviewSuggestions;
      insertPayload.needsReview      = resolved.needsReview;
      insertPayload.validationNote   = resolved.validationNote ?? (input.validationNote as string | undefined) ?? null;

      // Extract quantity from original text if the caller didn't send one
      if (!input.quantityValue) {
        const leadingQtyMatch = resolved.originalText.match(/^(\d+(?:\.\d+)?)\s+/);
        if (leadingQtyMatch) {
          insertPayload.quantityValue = parseFloat(leadingQtyMatch[1]);
        }
      }

      // ── Purchase-intent inference (Domain 15 owns quantity) ─────────────────
      // A Living Home add communicates INTENT ("I need to buy this"), never a
      // literal quantity. When the caller signals purchaseIntent and gave no
      // quantity, the Shopping domain infers the most likely purchase: household
      // history → common retail packaging → sensible default. The caller (the
      // Living Home) never owns quantity; this keeps ownership where it belongs.
      if (req.body?.purchaseIntent === true && !insertPayload.quantityValue) {
        const { inferPurchaseIntent } = await import("./lib/shopping-purchase-intent");
        let history: { quantityValue: number; unit: string } | null = null;
        try {
          const current = await storage.getShoppingListItems(req.user!.id);
          const prior = current.find(i =>
            i.normalizedName === resolved.normalizedName &&
            i.quantityValue != null && i.unit && i.unit !== "unit");
          if (prior && prior.quantityValue != null && prior.unit) {
            history = { quantityValue: prior.quantityValue, unit: prior.unit };
          }
        } catch { /* history is best-effort; retail packaging / default still apply */ }
        const inferred = inferPurchaseIntent(resolved.productName, resolved.normalizedName, resolved.category, history);
        insertPayload.quantityValue = inferred.quantityValue;
        insertPayload.unit = inferred.unit;
      }

      if (input.quantityValue && input.unit) {
        const grams = convertToGrams(input.quantityValue, input.unit);
        if (grams !== null) insertPayload.quantityInGrams = grams;
      }

      // Create / fetch the normalised ingredient record for deduplication
      const ingredient = await storage.getOrCreateNormalizedIngredient(
        resolved.productName, resolved.normalizedName, resolved.category
      );
      insertPayload.ingredientId = ingredient.id;

      // Tag origin explicitly. Quick-List path sets basketLabel='quick_list_*'
      // and storage will derive 'quick_list' from that; otherwise this is a
      // direct basket add.
      if ((insertPayload as any).source == null) {
        (insertPayload as any).source = (insertPayload as any).basketLabel?.startsWith("quick_list_")
          ? "quick_list"
          : "manual";
      }
      // FNDFIX3 (2026-11-03) — this was the plain, non-merging insert, so every
      // Quick Add submission landed as permanent new rows with zero awareness
      // of what the list already held (only the Planner's meal-ingredient path
      // called the consolidating variant). addOrConsolidateShoppingListItem
      // already does the correct (householdId, normalizedName, unit) match —
      // reused here rather than inventing a second matching path.
      const item = await storage.addOrConsolidateShoppingListItem(
        req.user!.id,
        insertPayload as typeof input,
      );

      // Fire-and-forget AI classification for items the deterministic resolver
      // could not place. Runs after the response is sent; never blocks the caller.
      if (resolved.resolutionState === 'needs_review' && resolved.reviewReason === 'unrecognised_item') {
        setImmediate(async () => {
          try {
            await classifyAndEnrich(item.id, resolved.normalizedName);
          } catch (e) {
            console.error('[Classifier] background enrichment error:', e instanceof Error ? e.message : e);
          }
        });
      }

      res.status(201).json(item);

      // Track pantry-to-basket adds (source tag set by pantry page)
      const _slSource: string | undefined = (insertPayload as any).source;
      if (_slSource === "pantry") {
        const _slUserId = req.user!.id;
        getHouseholdForUser(_slUserId).then(hid =>
          logProductEvent({
            eventType: EventTypes.PANTRY_SENT_TO_BASKET,
            userId: _slUserId,
            householdId: hid,
            metadata: { itemCount: 1, source: "pantry" },
          })
        ).catch(() => {});
      }
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      console.error("[ShoppingList] POST /api/shopping-list error:", err);
      return res.status(500).json({ message: err instanceof Error ? err.message : "Failed to add item" });
    }
  });

  app.patch(api.shoppingList.update.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const id = Number(req.params.id);
    const items = await storage.getShoppingListItems(req.user!.id);
    if (!items.find(i => i.id === id)) {
      return res.status(404).json({ message: 'Item not found' });
    }

    const updates: Record<string, any> = {};
    if (req.body.quantity !== undefined) {
      const quantity = Number(req.body.quantity);
      if (isNaN(quantity) || quantity < 1) {
        return res.status(400).json({ message: 'Invalid quantity' });
      }
      updates.quantity = quantity;
    }
    if (req.body.productName !== undefined) {
      // Re-resolve whenever the name changes so resolution state stays accurate
      const { resolveItem } = await import('./lib/item-resolver');
      const resolved = resolveItem(String(req.body.productName).trim(), {
        callerCategory: req.body.category ?? null,
      });
      updates.productName      = resolved.productName;
      updates.originalText     = resolved.originalText;
      updates.normalizedName   = resolved.normalizedName;
      updates.canonicalName    = resolved.canonicalName;
      updates.category         = resolved.category;
      updates.subcategory      = resolved.subcategory;
      updates.resolutionState  = resolved.resolutionState;
      updates.reviewReason     = resolved.reviewReason;
      updates.reviewSuggestions= resolved.reviewSuggestions;
      updates.needsReview      = resolved.needsReview;
      updates.validationNote   = resolved.validationNote;
      if (req.body.matchedProductId === undefined) {
        updates.matchedProductId = null;
        updates.matchedStore = null;
        updates.matchedPrice = null;
        updates.availableStores = null;
        updates.imageUrl = null;
      }
    }
    if (req.body.quantityValue !== undefined) {
      const qv = Number(req.body.quantityValue);
      if (!isNaN(qv)) updates.quantityValue = qv;
    }
    if (req.body.unit !== undefined) {
      updates.unit = String(req.body.unit).trim();
    }
    if (req.body.category !== undefined) {
      updates.category = String(req.body.category).trim();
    }
    if (req.body.selectedTier !== undefined) {
      updates.selectedTier = req.body.selectedTier === null ? null : String(req.body.selectedTier).trim();
    }
    if (req.body.checked !== undefined) {
      updates.checked = Boolean(req.body.checked);
    }
    if (req.body.selectedStore !== undefined) {
      const validStores = ['Tesco', "Sainsbury's", 'Asda', 'Morrisons', 'Aldi', 'Lidl', 'Ocado', 'Waitrose', 'Marks & Spencer', 'Amazon Fresh'];
      const storeVal = req.body.selectedStore === null ? null : String(req.body.selectedStore).trim();
      if (storeVal !== null && !validStores.includes(storeVal)) {
        return res.status(400).json({ message: 'Invalid store selection' });
      }
      updates.selectedStore = storeVal;
    }
    if (req.body.matchedProductId !== undefined) {
      updates.matchedProductId = req.body.matchedProductId === null ? null : String(req.body.matchedProductId);
    }
    if (req.body.matchedStore !== undefined) {
      updates.matchedStore = req.body.matchedStore === null ? null : String(req.body.matchedStore).trim();
    }
    if (req.body.matchedPrice !== undefined) {
      updates.matchedPrice = req.body.matchedPrice === null ? null : Number(req.body.matchedPrice);
    }
    if (req.body.availableStores !== undefined) {
      updates.availableStores = req.body.availableStores === null ? null : String(req.body.availableStores);
    }
    if (req.body.thaRating !== undefined) {
      updates.thaRating = req.body.thaRating === null ? null : Number(req.body.thaRating);
    }
    if (req.body.itemType !== undefined) {
      updates.itemType = req.body.itemType === null ? null : String(req.body.itemType).trim();
    }
    if (req.body.variantSelections !== undefined) {
      updates.variantSelections = req.body.variantSelections === null ? null : String(req.body.variantSelections);
    }
    if (req.body.attributePreferences !== undefined) {
      updates.attributePreferences = req.body.attributePreferences === null ? null : String(req.body.attributePreferences);
    }
    if (req.body.confidenceLevel !== undefined) {
      updates.confidenceLevel = req.body.confidenceLevel === null ? null : String(req.body.confidenceLevel).trim();
    }
    if (req.body.confidenceReason !== undefined) {
      updates.confidenceReason = req.body.confidenceReason === null ? null : String(req.body.confidenceReason).trim();
    }
    if (req.body.shopStatus !== undefined) {
      const validStatuses = ['pending', 'already_got', 'need_to_buy', 'in_basket', 'alternate_selected', 'deferred'];
      const val = req.body.shopStatus === null ? null : String(req.body.shopStatus);
      if (val !== null && !validStatuses.includes(val)) {
        return res.status(400).json({ message: 'Invalid shop status' });
      }
      updates.shopStatus = val;
    }
    if (req.body.cupboardQuantity !== undefined) {
      const val = req.body.cupboardQuantity;
      if (val === null) {
        updates.cupboardQuantity = null;
      } else {
        const num = Number(val);
        if (isNaN(num) || num < 0) {
          return res.status(400).json({ message: 'Invalid cupboard quantity' });
        }
        updates.cupboardQuantity = num;
      }
    }
    if (updates.quantityValue !== undefined && updates.unit !== undefined) {
      const grams = convertToGrams(updates.quantityValue, updates.unit);
      if (grams !== null) updates.quantityInGrams = grams;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    const item = await storage.updateShoppingListItem(id, updates);
    res.json(item);
  });

  // Correct a basket item: update name/qty/unit/category and optionally
  // rewrite the matching ingredient in every source recipe.
  app.post('/api/shopping-list/:id/correct', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = Number(req.params.id);
      const allItems = await storage.getShoppingListItems(req.user!.id);
      const item = allItems.find(i => i.id === id);
      if (!item) return res.status(404).json({ message: 'Item not found' });

      const { productName, quantityValue, unit, category, updateRecipe } = req.body;

      // Build basket update — clear cached price matches when name changes
      const updates: Record<string, any> = { thaRating: null };
      if (productName !== undefined) {
        const cleanName = String(productName).trim();
        // Re-run the resolution layer so that correcting "berries" → "strawberries"
        // clears needsReview, updates category, and stamps resolutionState correctly.
        const { resolveItem } = await import('./lib/item-resolver');
        let resolved: Awaited<ReturnType<typeof resolveItem>>;
        try {
          resolved = resolveItem(cleanName, { callerCategory: category ?? item.category ?? null });
        } catch {
          resolved = {
            originalText: cleanName,
            productName: cleanName,
            normalizedName: cleanName.toLowerCase(),
            canonicalName: null,
            category: category ?? item.category ?? 'other',
            subcategory: null,
            resolutionState: 'resolved',
            reviewReason: null,
            reviewSuggestions: null,
            validationNote: null,
            needsReview: false,
          };
        }
        updates.productName = resolved.productName;
        updates.normalizedName = resolved.normalizedName;
        updates.category = resolved.category;
        updates.resolutionState = resolved.resolutionState;
        updates.reviewReason = resolved.reviewReason;
        updates.reviewSuggestions = resolved.reviewSuggestions;
        updates.needsReview = resolved.needsReview;
        updates.matchedProductId = null;
        updates.matchedStore = null;
        updates.matchedPrice = null;
        updates.availableStores = null;
        updates.imageUrl = null;
      }
      if (quantityValue !== undefined) {
        const qv = Number(quantityValue);
        if (!isNaN(qv) && qv >= 0) updates.quantityValue = qv;
      }
      if (unit !== undefined) updates.unit = String(unit).trim() || null;
      if (category !== undefined && !updates.category) updates.category = String(category).trim() || null;

      const updatedItem = await storage.updateShoppingListItem(id, updates);

      let recipesUpdated = 0;

      if (updateRecipe) {
        const { parseIngredient, normalizeName } = await import('./lib/ingredient-utils');
        const currentNorm = normalizeName(item.normalizedName || item.productName || '').toLowerCase();
        const currentWords = new Set(currentNorm.split(/\s+/).filter(Boolean));

        const sources = await storage.getIngredientSources(id);
        for (const source of sources) {
          const meal = await storage.getMeal(source.mealId);
          // Safety: only update the authenticated user's own meals
          if (!meal || meal.userId !== req.user!.id) continue;

          // Find best-matching ingredient by normalized word overlap
          let bestIdx = -1;
          let bestScore = 0;
          meal.ingredients.forEach((ing, idx) => {
            const parsed = parseIngredient(ing);
            const parsedNorm = normalizeName(parsed.name || '').toLowerCase();
            const parsedWords = parsedNorm.split(/\s+/).filter(Boolean);
            const overlap = parsedWords.filter(w => currentWords.has(w)).length;
            const score = overlap / Math.max(currentWords.size, parsedWords.length, 1);
            if (score > bestScore) { bestScore = score; bestIdx = idx; }
          });

          if (bestIdx >= 0 && bestScore > 0.2) {
            const correctedName = (updates.productName ?? item.productName ?? '').trim();
            const correctedQty = updates.quantityValue ?? item.quantityValue;
            const correctedUnit = updates.unit !== undefined ? updates.unit : (item.unit ?? '');
            const unitStr = correctedUnit && correctedUnit !== 'unit' ? ` ${correctedUnit}` : '';
            const newIngText = correctedQty && Number(correctedQty) > 0
              ? `${correctedQty}${unitStr} ${correctedName}`
              : correctedName;

            const newIngredients = [...meal.ingredients];
            newIngredients[bestIdx] = newIngText;
            await storage.updateMeal(meal.id, { ingredients: newIngredients });
            recipesUpdated++;
          }
        }
      }

      res.json({ updated: true, recipesUpdated, item: updatedItem ?? null });
    } catch (err) {
      console.error('[correct-item] Error:', err);
      res.status(500).json({ message: 'Failed to save correction' });
    }
  });

  app.delete(api.shoppingList.remove.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const items = await storage.getShoppingListItems(req.user!.id);
    if (!items.find(i => i.id === Number(req.params.id))) {
      return res.status(404).json({ message: 'Item not found' });
    }
    await storage.removeShoppingListItem(Number(req.params.id));
    res.sendStatus(204);
  });

  // Top-N spelling suggestions for the manual ⚠ Review edit flow.
  // Read-only; never auto-applies. Uses the same SPELLFIX_DICTIONARY as the
  // import-time conservative correction, but with a lower similarity threshold
  // (0.75) so the user sees plausible candidates and decides for themselves.
  app.get(api.shoppingList.suggestSpellings.path, (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const term = String(req.query.term ?? '').trim();
    if (!term) return res.json({ suggestions: [] });

    // Suggest per-word; merge results so multi-word inputs ("brocoli rabe")
    // still surface candidates for each word. Cap at 3 overall.
    const seen = new Set<string>();
    const merged: { word: string; similarity: number }[] = [];
    for (const w of term.toLowerCase().split(/\s+/).filter(Boolean)) {
      for (const s of suggestSpellings(w, SPELLFIX_DICTIONARY, 3)) {
        if (seen.has(s.word)) continue;
        seen.add(s.word);
        merged.push(s);
      }
    }
    merged.sort((a, b) => b.similarity - a.similarity || a.word.localeCompare(b.word));
    res.json({ suggestions: merged.slice(0, 3) });
  });

  app.post(api.shoppingList.autoSmp.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      // force=true re-scores ALL items, not just those missing a rating
      const force = req.body?.force === true;
      const items = await storage.getShoppingListItems(req.user!.id);
      const needsSmp = force
        ? items
        : items.filter(i => i.thaRating === null || i.thaRating === undefined);
      console.log(`[auto-score] ${items.length} total items, ${needsSmp.length} to score (force=${force})`);
      if (needsSmp.length === 0) return res.json({ updated: [] });

      const allAdditives = await storage.getAllAdditives();
      const OFF_FIELDS = 'code,product_name,brands,ingredients_text,ingredients_text_en,nutriments,nova_group';
      const OFF_HEADERS = { timeout: 10000, headers: { 'User-Agent': 'TheHealthyApples/1.0 (+https://thehealthyapples.com; support@thehealthyapples.com)' } };
      const updated: { id: number; thaRating: number }[] = [];
      const skipped: string[] = [];

      // Matches items that might be in a packaged/processed form — these need
      // actual ingredient validation before we short-circuit to 5 apples.
      const PACKAGED_INDICATOR_RX = /\b(tinned|canned|jarred|bottled|in\s+brine|in\s+water|in\s+oil)\b/i;

      const batchSize = 3;
      for (let i = 0; i < needsSmp.length; i += batchSize) {
        const batch = needsSmp.slice(i, i + batchSize);
        await Promise.all(batch.map(async (item) => {
          try {
            const searchName = (item as any).ingredientName || (item as any).name || item.normalizedName || item.productName;
            const cleanName = searchName.replace(/^\d+[\.\d]*\s*(g|kg|ml|l|oz|lb)\s+/i, '').trim();

            // Whole-food short-circuit: for clearly raw/fresh items we can skip
            // the OpenFoodFacts lookup entirely — no ambiguity about additives.
            // Tinned/canned items still go through OFF so their ingredient list
            // can be validated before granting the override.
            if (isWholeFoodIngredient(cleanName) && !PACKAGED_INDICATOR_RX.test(cleanName)) {
              await storage.updateShoppingListItem(item.id, { thaRating: 5 });
              updated.push({ id: item.id, thaRating: 5 });
              console.log(`[auto-score] Whole-food short-circuit for "${cleanName}" → 5 apples`);
              return;
            }

            const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(cleanName)}&json=1&page_size=5&fields=${OFF_FIELDS}&tagtype_0=countries&tag_contains_0=contains&tag_0=united-kingdom`;
            const response = await axios.get(url, OFF_HEADERS);
            const products = response.data?.products || [];
            if (products.length === 0) {
              skipped.push(`${cleanName}: no OFF results`);
              return;
            }

            const bestProduct = products.find((p: any) => p.ingredients_text || p.ingredients_text_en) || products[0];
            const ingredientsText = bestProduct.ingredients_text || bestProduct.ingredients_text_en || '';
            if (!ingredientsText) {
              skipped.push(`${cleanName}: no ingredients text`);
              return;
            }

            const analysis = analyzeProduct(ingredientsText, bestProduct.nutriments || null, bestProduct.nova_group || null);
            const upfResult = analyzeProductUPF(ingredientsText, allAdditives, analysis.healthScore, {
              productName: bestProduct.product_name || '',
              categoriesTags: bestProduct.categories_tags || [],
              novaGroup: bestProduct.nova_group || null,
            }, analysis.ingredients);
            if (upfResult && upfResult.thaRating > 0) {
              await storage.updateShoppingListItem(item.id, { thaRating: upfResult.thaRating });
              updated.push({ id: item.id, thaRating: upfResult.thaRating });
            } else {
              skipped.push(`${cleanName}: thaRating=0`);
            }
          } catch (err: any) {
            skipped.push(`${item.productName}: error ${err.message || err}`);
          }
        }));
      }

      console.log(`[auto-score] Updated ${updated.length} items, skipped ${skipped.length}: ${skipped.slice(0, 5).join('; ')}`);
      res.json({ updated });
    } catch (err) {
      console.error('[auto-score] Error:', err);
      res.status(500).json({ message: 'Failed to calculate THA ratings' });
    }
  });

  app.delete(api.shoppingList.clear.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    await storage.clearShoppingList(req.user!.id);
    res.sendStatus(204);
  });


  app.post(api.shoppingList.generateFromMeals.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      type MealSelection = { mealId: number; count: number; servingsNeeded?: number; freezerEligibleServings?: number; eaterIds?: number[]; guestEaters?: { id: string; displayName: string; dietTypes: string[]; hardRestrictions: string[] }[] };
      let mealSelections: MealSelection[];

      if (req.body.mealIds) {
        mealSelections = (req.body.mealIds as number[]).map(id => ({ mealId: id, count: 1 }));
      } else {
        const parsed = api.shoppingList.generateFromMeals.input.parse(req.body);
        mealSelections = parsed.mealSelections;
      }

      const freezerMeals = await storage.getFreezerMeals(req.user!.id);
      const frozenPortionsByMeal = new Map<number, number>();
      for (const fm of freezerMeals) {
        const existing = frozenPortionsByMeal.get(fm.mealId) || 0;
        frozenPortionsByMeal.set(fm.mealId, existing + fm.remainingPortions);
      }

      // Build a per-mealId context map for later use when creating ingredient sources
      const mealContextMap = new Map<number, { eaterIds?: number[]; guestEaters?: MealSelection["guestEaters"] }>();
      for (const sel of mealSelections) {
        if (sel.eaterIds || sel.guestEaters) {
          mealContextMap.set(sel.mealId, { eaterIds: sel.eaterIds, guestEaters: sel.guestEaters });
        }
      }

      const allIngredients: string[] = [];
      const mealMap: { meal: { id: number; name: string }; count: number; ingredients: string[]; uncertainIngredients: string[] }[] = [];
      const freezerDeductions: { mealId: number; mealName: string; portionsRequested: number; portionsDeducted: number }[] = [];

      const readyMealItems: { mealId: number; name: string; count: number }[] = [];

      for (const sel of mealSelections) {
        const meal = await storage.getMeal(sel.mealId);
        if (meal && (meal.userId === req.user!.id || meal.isSystemMeal)) {
          const recipeServings = Math.max(1, meal.servings);
          const frozenPortions = frozenPortionsByMeal.get(meal.id) || 0;
          const servingPlan = planServings(recipeServings, sel.count, frozenPortions, sel.servingsNeeded, sel.freezerEligibleServings);
          if (servingPlan.deducted > 0) {
            freezerDeductions.push({ mealId: meal.id, mealName: meal.name, portionsRequested: servingPlan.requested, portionsDeducted: servingPlan.deducted });
            frozenPortionsByMeal.set(meal.id, servingPlan.frozenRemaining);
          }
          const servingsToCook = servingPlan.toCook;
          if (servingsToCook === 0) continue;
          const count = servingPlan.recipeMultiplier;
          if (meal.isReadyMeal) {
            readyMealItems.push({ mealId: meal.id, name: meal.name, count: Math.ceil(count) });
          } else if (meal.mealFormat === "grouped") {
            // Decode component meals and aggregate their ingredients
            let componentIngredients: string[] = [];
            try {
              const raw = (meal.instructions || [])[0];
              if (raw) {
                const gs = JSON.parse(raw) as { __v?: number; sources?: Record<string, { type: string; mealId?: number }> };
                if (gs.sources) {
                  for (const [label, src] of Object.entries(gs.sources)) {
                    if ((src.type === "web" || src.type === "my-meal") && src.mealId) {
                      const compMeal = await storage.getMeal(src.mealId);
                      if (compMeal && compMeal.ingredients && compMeal.ingredients.length > 0) {
                        componentIngredients.push(...compMeal.ingredients);
                      }
                    } else if (src.type === "fresh" || src.type === "frozen" || src.type === "basic") {
                      componentIngredients.push(label);
                    }
                  }
                }
              }
            } catch { /* fall back to meal.ingredients */ }
            const effectiveIngredients = componentIngredients.length > 0 ? componentIngredients : meal.ingredients;
            const scaledIngredients = effectiveIngredients.map(ingredient => scaleIngredient(ingredient, recipeServings, servingsToCook));
            allIngredients.push(...scaledIngredients);
            mealMap.push({ meal: { id: meal.id, name: meal.name }, count, ingredients: scaledIngredients, uncertainIngredients: count === 1 ? [] : effectiveIngredients.filter(ingredient => !hasScalableQuantity(ingredient)) });
          } else {
            const scaledIngredients = meal.ingredients.map(ingredient => scaleIngredient(ingredient, recipeServings, servingsToCook));
            allIngredients.push(...scaledIngredients);
            mealMap.push({ meal: { id: meal.id, name: meal.name }, count, ingredients: scaledIngredients, uncertainIngredients: count === 1 ? [] : meal.ingredients.filter(ingredient => !hasScalableQuantity(ingredient)) });
          }
        }
      }

      const items = [];

      for (const rm of readyMealItems) {
        const item = await storage.addOrConsolidateShoppingListItem(req.user!.id, {
          productName: rm.name,
          normalizedName: rm.name.toLowerCase().trim(),
          quantityValue: rm.count,
          unit: 'pack',
          quantityInGrams: null,
          quantity: rm.count,
          category: 'ready meals',
          ingredientId: null,
          needsReview: false,
          validationNote: null,
          source: 'planner',
        });
        items.push(item);
        const rmCtx = mealContextMap.get(rm.mealId);
        await storage.addIngredientSource({
          shoppingListItemId: item.id,
          mealId: rm.mealId,
          mealName: rm.name,
          quantityMultiplier: rm.count,
          eaterIds: rmCtx?.eaterIds ?? null,
          guestEaters: (rmCtx?.guestEaters ?? null) as any,
        });
      }

      const WHOLE_FOOD_CATS_SERVER2 = new Set(['produce', 'fruit', 'eggs']);
      const { resolveItem: resolveItem2 } = await import('./lib/item-resolver');
      const consolidated = consolidateAndNormalize(allIngredients);
      for (const c of consolidated) {
        const resolved = resolveItem2(c.displayName, { callerCategory: c.category || null });
        const uncertainQuantity = mealMap.some(mealInfo => ingredientMatchesMeal(c.normalizedName, mealInfo.uncertainIngredients));
        const ingredient = await storage.getOrCreateNormalizedIngredient(
          resolved.productName, resolved.normalizedName, resolved.category
        );
        const item = await storage.addOrConsolidateShoppingListItem(req.user!.id, {
          productName: resolved.productName,
          normalizedName: resolved.normalizedName,
          quantityValue: c.quantity,
          unit: c.unit,
          quantityInGrams: c.quantityInGrams,
          quantity: 1,
          category: resolved.category,
          ingredientId: ingredient.id,
          needsReview: resolved.needsReview || uncertainQuantity,
          validationNote: uncertainQuantity ? [resolved.validationNote, "Quantity could not be scaled for the requested servings; check this amount."].filter(Boolean).join(" ") : resolved.validationNote,
          originalText: resolved.originalText,
          canonicalName: resolved.canonicalName,
          subcategory: resolved.subcategory,
          resolutionState: resolved.resolutionState,
          reviewReason: resolved.reviewReason,
          reviewSuggestions: resolved.reviewSuggestions,
          source: 'planner',
        } as any);
        const inferredItemType2 = WHOLE_FOOD_CATS_SERVER2.has((resolved.category || '').toLowerCase()) ? 'whole_food' : 'packaged';
        if (!item.itemType) {
          await storage.updateShoppingListItem(item.id, { itemType: inferredItemType2 });
          item.itemType = inferredItemType2;
        }
        items.push(item);

        for (const mealInfo of mealMap) {
          if (ingredientMatchesMeal(c.normalizedName, mealInfo.ingredients)) {
            const mealCtx = mealContextMap.get(mealInfo.meal.id);
            await storage.addIngredientSource({
              shoppingListItemId: item.id,
              mealId: mealInfo.meal.id,
              mealName: mealInfo.meal.name,
              // The source column is integer recipe batches; fractional batch
              // quantities live on the shopping item, not in this provenance hint.
              quantityMultiplier: Number.isInteger(mealInfo.count) ? mealInfo.count : 1,
              eaterIds: mealCtx?.eaterIds ?? null,
              guestEaters: (mealCtx?.guestEaters ?? null) as any,
            });
          }
        }
      }

      res.status(201).json({ items, freezerDeductions });

      const _fmUserId = req.user!.id;
      const _fmItemCount = items.length;
      getHouseholdForUser(_fmUserId).then(hid =>
        logProductEvent({
          eventType: EventTypes.PLANNER_SENT_TO_BASKET,
          userId: _fmUserId,
          householdId: hid,
          metadata: { itemCount: _fmItemCount, source: "planner" },
        })
      ).catch(() => {});
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      console.error("[ShoppingList] from-meals error:", err);
      res.status(500).json({ message: "Failed to generate shopping list from meals" });
    }
  });

  app.post(api.shoppingList.lookupPrices.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      // Optional store filter: when provided, only match/clear that one store.
      // This is used by ShoppingListView for fast single-store matching.
      const { store } = req.body as { store?: string };

      const items = await storage.getShoppingListItems(req.user!.id);
      if (items.length === 0) {
        return res.json({ matches: [] });
      }

      // Scope the clear to just the requested store so existing data for other
      // stores is preserved when the user is only shopping one store.
      if (store) {
        await storage.clearProductMatchesForStore(req.user!.id, store);
      } else {
        await storage.clearAllProductMatchesForUser(req.user!.id);
      }

      const allStores = ['Tesco', "Sainsbury's", 'Asda', 'Morrisons', 'Aldi', 'Lidl', 'Waitrose', 'Ocado', 'Marks & Spencer'];

      // FNDFIX12 (2026-11-03) — this handler used to do one sequential
      // Spoonacular HTTP call per item AND one sequential single-row INSERT
      // per (item × store) pair, all inside one loop (findings 1c + 4a,
      // 2026-11-03 backend perf audit). Restructured in three phases: (1)
      // filter to eligible items, (2) run external lookups in
      // concurrency-capped parallel batches — same pattern as
      // enrichExternalCandidates in lib/external-meal-service.ts — (3) issue
      // every resulting product-match row as one batched INSERT. Filtering
      // and per-item business rules (garbage/category/needsReview gates, the
      // matched_to_product promotion conditions) are unchanged.
      const getSearchUrl = (productName: string, storeName: string) => {
        const q = encodeURIComponent(productName);
        const urls: Record<string, string> = {
          'Tesco': `https://www.tesco.com/groceries/en-GB/search?query=${q}`,
          "Sainsbury's": `https://www.sainsburys.co.uk/gol-ui/SearchResults/${q}`,
          'Asda': `https://groceries.asda.com/search/${q}`,
          'Morrisons': `https://groceries.morrisons.com/search?entry=${q}`,
          'Aldi': `https://groceries.aldi.co.uk/en-GB/Search?keywords=${q}`,
          'Lidl': `https://www.lidl.co.uk/q/search?q=${q}`,
          'Waitrose': `https://www.waitrose.com/ecom/shop/search?searchTerm=${q}`,
          'Ocado': `https://www.ocado.com/search?entry=${q}`,
          'Marks & Spencer': `https://www.ocado.com/search?entry=${q}&dnr=y&bof=marksandspencer`,
        };
        return urls[storeName] || null;
      };

      // HARD FAIL-SAFE: never look up prices for unrecognised items. Use
      // only the stored category — do NOT run keyword detection on the
      // product name here. The product name may have been assigned by AI
      // from a nonsense input (e.g. "Boorboans"→"Bourbon Biscuits"), and
      // keyword-matching it would silently grant it a real category and
      // trigger fake prices. Items that reached the DB as 'uncategorised'
      // or 'other' (or with no category) stay unmatched. Also skip any item
      // explicitly marked for review.
      const eligibleItems = items.filter((item) => {
        if (isGarbageIngredient(item.productName)) return false;
        const effectiveCategory = item.category;
        if (!effectiveCategory || effectiveCategory === 'other' || effectiveCategory === 'uncategorised') return false;
        if (item.needsReview === true) return false;
        return true;
      });

      const alreadyMatchedItems = eligibleItems.filter((item) => item.matchedProductId && item.matchedPrice);
      const needsLookupItems = eligibleItems.filter((item) => !(item.matchedProductId && item.matchedPrice));

      const pendingMatches: InsertProductMatch[] = [];

      for (const item of alreadyMatchedItems) {
        let knownStores: string[] = [];
        try {
          knownStores = item.availableStores ? JSON.parse(item.availableStores) : [];
        } catch { knownStores = []; }
        const storesToShow = knownStores.length > 0 ? knownStores.filter(s => allStores.includes(s)) : allStores;
        let finalStores = storesToShow.length > 0 ? storesToShow : allStores;
        // Scope to the requested store if one was specified
        if (store) finalStores = finalStores.filter(s => s === store);
        for (const storeName of finalStores) {
          pendingMatches.push({
            shoppingListItemId: item.id,
            supermarket: storeName,
            productName: item.productName,
            price: item.matchedPrice,
            pricePerUnit: null,
            productUrl: getSearchUrl(item.productName, storeName),
            imageUrl: item.imageUrl || null,
            currency: 'GBP',
            tier: 'standard',
            productWeight: null,
            thaRating: item.thaRating || null,
            priceSource: 'provider',
          });
        }
      }

      const LOOKUP_CONCURRENCY = 5;
      const priceResultsByItemId = new Map<number, Awaited<ReturnType<typeof lookupPricesForIngredient>>>();
      for (let i = 0; i < needsLookupItems.length; i += LOOKUP_CONCURRENCY) {
        const batch = needsLookupItems.slice(i, i + LOOKUP_CONCURRENCY);
        const results = await Promise.all(batch.map((item) =>
          lookupPricesForIngredient(
            item.productName,
            item.category as string,
            item.quantityValue || 1,
            item.unit || 'unit',
            store ? [store] : undefined
          )
        ));
        batch.forEach((item, idx) => priceResultsByItemId.set(item.id, results[idx]));
      }

      // ── Promote to matched_to_product ──────────────────────────────────
      // Only promote when ALL four conditions are true:
      // 1. Item is already confidently resolved (not raw / needs_review)
      // 2. Category is valid and not unresolved (already checked above)
      // 3. At least one match from a genuine lookup has a real price
      // 4. Price came from lookupPricesForIngredient, not legacy fallback data
      const promotions: number[] = [];
      for (const item of needsLookupItems) {
        const prices = priceResultsByItemId.get(item.id) ?? [];
        for (const p of prices) {
          pendingMatches.push({
            shoppingListItemId: item.id,
            supermarket: p.supermarket,
            productName: p.productName,
            price: p.price,
            pricePerUnit: p.pricePerUnit,
            productUrl: p.productUrl,
            imageUrl: p.imageUrl,
            currency: p.currency,
            tier: p.tier || 'standard',
            productWeight: p.productWeight || null,
            priceSource: p.priceSource,
          });
        }

        const genuinePriceMatches = prices.filter(p => p.price !== null && p.price !== undefined);
        if (
          genuinePriceMatches.length > 0 &&
          (item as any).resolutionState === 'resolved'
        ) {
          promotions.push(item.id);
        }
      }

      const allMatches = await storage.addProductMatches(pendingMatches);
      if (promotions.length > 0) {
        await Promise.all(promotions.map((id) => storage.updateShoppingListItem(id, { resolutionState: 'matched_to_product' })));
      }

      res.json({ matches: allMatches });
    } catch (err) {
      console.error('Price lookup error:', err);
      res.status(500).json({ message: 'Failed to lookup prices' });
    }
  });

  app.get(api.shoppingList.prices.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const matches = await storage.getProductMatchesForUser(req.user!.id);
      res.json(matches);
    } catch (err) {
      console.error('Get prices error:', err);
      res.status(500).json({ message: 'Failed to get prices' });
    }
  });

  app.get(api.shoppingList.totalCost.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const allMatches = await storage.getProductMatchesForUser(req.user!.id);
      const items = await storage.getShoppingListItems(req.user!.id);
      const user = await storage.getUser(req.user!.id);
      const preferredTier = (req.query.tier as string) || user?.preferredPriceTier || 'standard';

      const getItemTier = (item: typeof items[0]) => item.selectedTier || preferredTier;

      const customMatches = allMatches.filter(m => {
        const item = items.find(i => i.id === m.shoppingListItemId);
        if (!item) return false;
        return m.tier === getItemTier(item);
      });

      const byItem = new Map<number, { cheapest: number; supermarket: string }>();
      for (const match of customMatches) {
        if (match.price === null) continue;
        const existing = byItem.get(match.shoppingListItemId);
        if (!existing || match.price < existing.cheapest) {
          byItem.set(match.shoppingListItemId, { cheapest: match.price, supermarket: match.supermarket });
        }
      }

      let totalCheapest = 0;
      const breakdown: { itemId: number; name: string; cheapestPrice: number; supermarket: string }[] = [];
      for (const item of items) {
        const cheapest = byItem.get(item.id);
        if (cheapest) {
          const itemTotal = cheapest.cheapest * item.quantity;
          totalCheapest += itemTotal;
          breakdown.push({
            itemId: item.id,
            name: item.productName,
            cheapestPrice: itemTotal,
            supermarket: cheapest.supermarket,
          });
        }
      }

      const bySupermarket: Record<string, Map<number, number>> = {};
      for (const match of customMatches) {
        if (match.price === null) continue;
        const item = items.find(i => i.id === match.shoppingListItemId);
        const qty = item?.quantity || 1;
        const itemCost = match.price * qty;
        if (!bySupermarket[match.supermarket]) {
          bySupermarket[match.supermarket] = new Map();
        }
        const existing = bySupermarket[match.supermarket].get(match.shoppingListItemId);
        if (existing === undefined || itemCost < existing) {
          bySupermarket[match.supermarket].set(match.shoppingListItemId, itemCost);
        }
      }

      const supermarketTotals = Object.entries(bySupermarket).map(([name, itemMap]) => {
        let total = 0;
        itemMap.forEach(val => { total += val; });
        return { supermarket: name, total: Math.round(total * 100) / 100 };
      }).sort((a, b) => a.total - b.total);

      let customTotal = 0;
      for (const item of items) {
        const itemTier = getItemTier(item);
        const itemMatches = allMatches.filter(m => m.shoppingListItemId === item.id && m.tier === itemTier);
        if (item.selectedStore) {
          const storeMatch = itemMatches.find(m => m.supermarket === item.selectedStore);
          if (storeMatch?.price !== null && storeMatch?.price !== undefined) {
            customTotal += storeMatch.price * item.quantity;
            continue;
          }
        }
        let cheapestPrice = Infinity;
        for (const m of itemMatches) {
          if (m.price !== null && m.price < cheapestPrice) cheapestPrice = m.price;
        }
        if (cheapestPrice < Infinity) customTotal += cheapestPrice * item.quantity;
      }

      const tierTotals: Record<string, number> = {};
      for (const tier of ['budget', 'standard', 'premium', 'organic']) {
        const tierMatches = allMatches.filter(m => m.tier === tier);
        const tierByItem = new Map<number, number>();
        for (const match of tierMatches) {
          if (match.price === null) continue;
          const item = items.find(i => i.id === match.shoppingListItemId);
          const qty = item?.quantity || 1;
          const val = match.price * qty;
          const existing = tierByItem.get(match.shoppingListItemId);
          if (existing === undefined || val < existing) {
            tierByItem.set(match.shoppingListItemId, val);
          }
        }
        let cheapestForTier = 0;
        tierByItem.forEach(val => { cheapestForTier += val; });
        tierTotals[tier] = Math.round(cheapestForTier * 100) / 100;
      }

      res.json({
        totalCheapest: Math.round(totalCheapest * 100) / 100,
        customTotal: Math.round(customTotal * 100) / 100,
        supermarketTotals,
        breakdown,
        currency: 'GBP',
        preferredTier,
        tierTotals: {
          budget: tierTotals['budget'] || 0,
          standard: tierTotals['standard'] || 0,
          premium: tierTotals['premium'] || 0,
          organic: tierTotals['organic'] || 0,
        },
      });
    } catch (err) {
      console.error('Total cost error:', err);
      res.status(500).json({ message: 'Failed to calculate total cost' });
    }
  });

  app.get(api.shoppingList.sources.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const sources = await storage.getIngredientSourcesForUser(req.user!.id);
      res.json(sources);
    } catch (err) {
      console.error('Get sources error:', err);
      res.status(500).json({ message: 'Failed to get ingredient sources' });
    }
  });

  app.get(api.shoppingList.itemMatches.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const itemId = Number(req.params.id);
      const item = await storage.getShoppingListItems(req.user!.id);
      if (!item.find(i => i.id === itemId)) {
        return res.status(404).json({ message: 'Item not found' });
      }
      const matches = await storage.getProductMatches(itemId);
      res.json(matches);
    } catch (err) {
      console.error('Get item matches error:', err);
      res.status(500).json({ message: 'Failed to get item matches' });
    }
  });

  app.patch(api.priceTier.update.path, async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { tier } = api.priceTier.update.input.parse(req.body);
      const user = await storage.updateUserPriceTier(req.user!.id, tier);
      if (!user) return res.status(404).json({ message: 'User not found' });
      res.json({ preferredPriceTier: user.preferredPriceTier });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });


  app.post('/api/meal-plans/smart-suggest', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const body = req.body || {};
      let parsedLocked: LockedEntry[] | undefined;
      if (Array.isArray(body.lockedEntries)) {
        parsedLocked = body.lockedEntries.map((le: any) => ({
          dayOfWeek: Number(le.dayOfWeek),
          slot: String(le.slot),
          candidateId: le.candidateId,
          candidateName: String(le.candidateName || ''),
        }));
      }

      // CONV1 P4 (OWN-1): the requester's declared diet, from the eater row — the
      // canonical owner — not the retired users.diet* columns.
      const requesterDiet = await storage.getPersonDiet(req.user!.id);

      const settings: SmartSuggestSettings = {
        mealsPerDay: body.mealsPerDay ? Number(body.mealsPerDay) : 3,
        includeLeftovers: body.includeLeftovers === true,
        maxWeeklyBudget: body.maxWeeklyBudget ? Number(body.maxWeeklyBudget) : undefined,
        maxWeeklyUPF: body.maxWeeklyUPF ? Number(body.maxWeeklyUPF) : undefined,
        preferredCuisine: body.preferredCuisine || undefined,
        fishPerWeek: body.fishPerWeek !== undefined ? Number(body.fishPerWeek) : undefined,
        redMeatPerWeek: body.redMeatPerWeek !== undefined ? Number(body.redMeatPerWeek) : undefined,
        vegetarianDays: body.vegetarianDays === true,
        dietId: body.dietId ? Number(body.dietId) : undefined,
        calorieTarget: body.calorieTarget ? Number(body.calorieTarget) : undefined,
        peopleCount: body.peopleCount ? Number(body.peopleCount) : 1,
        lockedEntries: parsedLocked,
        // The requester's declared diet(s) — enforced as a hard filter by the shared
        // dietRules engine inside the planner (same source of truth as recipe search).
        // 2026-11-22 — `dietPatterns` (plural) is authoritative: a requester holding
        // BOTH Vegetarian and Keto needs every suggested meal to satisfy both, not
        // just whichever pattern happened to be first. `dietPattern` (singular) is
        // still sent too — the shared service derives `dietPatterns` from it when a
        // caller sends only that, so this is additive, not a breaking change.
        dietPattern: requesterDiet.dietPattern,
        dietPatterns: requesterDiet.dietPatterns,
        dietRestrictions: requesterDiet.hardRestrictions.filter(Boolean),
        // Tier-4 meal shell recovery — the matcher needs the generating user to
        // resolve the household; weekId (when supplied) applies weekly eater
        // diet overrides.
        userId: req.user!.id,
        weekId: body.weekId ? Number(body.weekId) : undefined,
      };

      let userMeals = await storage.getMeals(req.user!.id);

      if (settings.dietId) {
        const filtered = [];
        for (const meal of userMeals) {
          const mealDietEntries = await storage.getMealDiets(meal.id);
          if (mealDietEntries.some(md => md.dietId === settings.dietId)) {
            filtered.push(meal);
          }
        }
        if (filtered.length > 0) userMeals = filtered;
      }

      const prefs = await storage.getUserPreferences(req.user!.id);

      // P0: respect plannerEnableDrinks preference for user meals.
      // Alcoholic drinks are always excluded; non-alcoholic drinks only allowed when enabled.
      const plannerEnableDrinks = prefs?.plannerEnableDrinks ?? false;
      userMeals = userMeals.filter(meal => {
        if (meal.drinkType === "alcohol") return false; // always excluded
        if (!plannerEnableDrinks && meal.isDrink) return false;
        if (!plannerEnableDrinks && meal.kind === "drink") return false;
        return true;
      });

      settings.plannerEnableDrinks = plannerEnableDrinks;

      // Exclude operational template meals and barcode-scanned grocery products
      // from the recommendation candidate pool. Products (mealSourceType='openfoodfacts')
      // are grocery items without meal intent — they must never appear as Smart Planner
      // suggestions. This is the primary source-type gate; smart-suggest-service also
      // applies a defense-in-depth check on the same field.
      userMeals = userMeals.filter(meal =>
        meal.mealSourceType !== "starter" &&
        meal.mealSourceType !== "planner-placeholder" &&
        meal.mealSourceType !== "openfoodfacts"
      );

      // Exclude component recipes (sauces, bases, condiments, stuffings) — these are
      // cooking sub-components, not standalone meals. kind='component' is the shared
      // classification used by the UI's meal search filter and this pool gate.
      userMeals = userMeals.filter(meal => meal.kind !== "component");

      // Premium/subscriber-only content gate: remove saved meals whose name or
      // instructions contain paywall notices (e.g. BBC GoodFood premium recipes
      // seeded or imported before the import-path check existed). These meals
      // cannot be cooked or verified by the user and must not appear as
      // Smart Planner suggestions.
      const SMART_SUGGEST_PREMIUM_MARKERS = [
        "premium piece of content",
        "available to subscribed users",
        "subscribed users",
        "subscriber-only",
        "subscribers only",
        "premium content",
        "subscription required",
      ];
      userMeals = userMeals.filter(meal => {
        const nameLower = meal.name.toLowerCase();
        const instructionsText = (meal.instructions ?? []).join("\0").toLowerCase();
        return !SMART_SUGGEST_PREMIUM_MARKERS.some(
          m => nameLower.includes(m) || instructionsText.includes(m)
        );
      });

      // Household hard restrictions — the canonical resolver (SURF1B) is the source.
      // It reads every active member's `users.diet_restrictions` as well as every
      // eater's `hard_restrictions`, so a member's declared allergen now binds this
      // pool even when their eater-row mirror is empty (which, for 10 of the 21
      // restricted households, it is). Before SURF1B this loop saw only the mirror.
      //
      // FAIL CLOSED: an unresolved safety context refuses to generate a plan rather
      // than generating one filtered by an empty restriction set.
      const householdSafety = await resolveHouseholdSafetyContext(req.user!.id);
      if (householdSafety.status === "unavailable") {
        console.error('[SmartSuggest] Household safety context unresolved — refusing to generate a plan');
        return res.status(503).json({
          message: safetyUnavailableNote({
            subject: "meal suggestions",
            consequence: "we're not going to guess",
            retryable: true,
          }),
          code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
        });
      }

      // Load household eaters and merge their hard restrictions into the candidate pool filter.
      // Hard restrictions (severe allergies / intolerances) are always applied regardless of diet.
      // Eater diet types influence scoring via the merged prefs object.
      const hardRestrictedSet = new Set<string>([
        ...(prefs?.excludedIngredients ?? []).map(e => e.toLowerCase()),
        ...householdSafety.hardRestrictions.map(r => r.toLowerCase()),
      ]);
      // Seeded from the household-wide set, not from user prefs alone — a household
      // with no eater rows at all must still carry its members' profile restrictions.
      let mergedExcludedIngredients: string[] = Array.from(hardRestrictedSet);
      let mergedDietTypes: string[] = prefs?.dietTypes ?? [];

      // The Profile diet filter also runs household-wide on restrictions: another
      // member's Gluten-Free binds the shared plan exactly as the requester's does.
      // The requester's diet PATTERN stays their own (see household-dietary-safety.ts).
      settings.dietRestrictions = householdSafety.hardRestrictions;
      // Collects Vegetarian/Vegan strict diets from household eaters for hard enforcement.
      // Populated inside the eater loop; deduplicated against the request-user's dietPattern after.
      const householdEaterStrictDiets = new Set<string>();

      try {
        const householdId = await getHouseholdForUser(req.user!.id);
        const eaters = await storage.getHouseholdEaters(householdId);

        if (eaters.length > 0) {
          for (const eater of eaters) {
            for (const restriction of eater.hardRestrictions ?? []) {
              hardRestrictedSet.add(restriction.toLowerCase());
            }

            // CONV1 P4 (READ-1): the adult profile-derivation is deleted. The eater
            // row stores every member's diet types — it is the canonical owner.
            const eaterDietTypes: string[] = eater.defaultDietTypes ?? [];

            // Union eater diet types into the merged set for scoring influence
            for (const diet of eaterDietTypes) {
              if (!mergedDietTypes.includes(diet)) mergedDietTypes = [...mergedDietTypes, diet];
            }

            // Collect Vegetarian/Vegan strict diets for hard enforcement in the candidate pool.
            // These two diet patterns carry genuine food-group bans (meat, fish, dairy, eggs, honey).
            for (const diet of eaterDietTypes) {
              const norm = diet.toLowerCase().trim();
              if (norm === "vegan") householdEaterStrictDiets.add("Vegan");
              else if (norm === "vegetarian") householdEaterStrictDiets.add("Vegetarian");
            }
          }
          mergedExcludedIngredients = Array.from(hardRestrictedSet);

          if (process.env.NODE_ENV === 'development') {
            console.debug(`[SmartSuggest] Household eaters: ${eaters.length}`, eaters.map(e => ({
              name: e.displayName, diets: e.defaultDietTypes, restrictions: e.hardRestrictions,
            })));
            console.debug(`[SmartSuggest] Merged diet types: [${mergedDietTypes.join(', ')}]`);
            console.debug(`[SmartSuggest] Hard restrictions: [${mergedExcludedIngredients.join(', ')}]`);
          }
        }
      } catch (err) {
        // Non-fatal for DIET TYPES (scoring influence only). The hard restrictions
        // that gate the pool were already resolved above by the canonical resolver,
        // which fails closed — so a failure here can soften scoring, never safety.
        console.warn('[SmartSuggest] Eater diet-type enrichment failed — scoring only, hard restrictions unaffected', err);
      }

      // Build merged prefs: user prefs enriched with household eater constraints.
      const mergedPrefs = prefs ? {
        ...prefs,
        excludedIngredients: mergedExcludedIngredients,
        dietTypes: mergedDietTypes,
      } : null;

      settings.hardExcludedIngredients = mergedExcludedIngredients;

      // Household strict diet enforcement — remove any diet already covered by the
      // request user's own dietPattern(s) (isDietExcluded already handles those), then
      // pass the remainder to the generator so it applies them as additional hard gates.
      // Vegan subsumes Vegetarian, so a Vegan request-user removes both from the set.
      // 2026-11-22 — scans EVERY pattern the requester holds, not just the first
      // (singular `dietPattern`): a requester who is Vegetarian AND Keto must still
      // dedupe the Vegetarian household-strict-diet gate, even though "Vegetarian"
      // is not necessarily the first entry in their pattern list.
      const userDietNorms = new Set(
        (settings.dietPatterns ?? (settings.dietPattern ? [settings.dietPattern] : [])).map((p) => p.toLowerCase()),
      );
      if (userDietNorms.has("vegan")) {
        householdEaterStrictDiets.delete("Vegan");
        householdEaterStrictDiets.delete("Vegetarian");
      } else if (userDietNorms.has("vegetarian")) {
        householdEaterStrictDiets.delete("Vegetarian");
      }
      if (householdEaterStrictDiets.size > 0) {
        settings.householdStrictDiets = Array.from(householdEaterStrictDiets);
        if (process.env.NODE_ENV === 'development') {
          console.debug(`[SmartSuggest] Household strict diets (hard enforced): [${settings.householdStrictDiets.join(', ')}]`);
        }
      }

      const mealNutrition = new Map<number, { calories?: string | null }>();
      for (const meal of userMeals) {
        const n = await storage.getNutrition(meal.id);
        if (n) mealNutrition.set(meal.id, { calories: n.calories });
      }

      const allCategories = await storage.getAllCategories();
      const categoryMap = new Map(allCategories.map(c => [c.id, c.name.toLowerCase()]));

      const result = await generateSmartSuggestion(
        userMeals,
        mergedPrefs,
        settings,
        mealNutrition,
        categoryMap,
      );

      res.json(result);
    } catch (err) {
      console.error('Smart suggest error:', err);
      res.status(500).json({ message: 'Failed to generate smart meal plan suggestion' });
    }
  });

  app.post('/api/smart-suggest/auto-import', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const candidateSchema = z.object({
        candidate: z.object({
          id: z.union([z.string(), z.number()]).optional(),
          name: z.string().min(1),
          image: z.string().nullable().optional(),
          imageUrl: z.string().nullable().optional(),
          ingredients: z.array(z.string()).optional(),
          instructions: z.array(z.string()).optional(),
          dietTypes: z.array(z.string()).optional(),
          estimatedCost: z.number().nullable().optional(),
          estimatedUPFScore: z.number().nullable().optional(),
          source: z.string().optional(),
          sourceUrl: z.string().nullable().optional(),
          category: z.string().nullable().optional(),
          cuisine: z.string().nullable().optional(),
          primaryProtein: z.string().nullable().optional(),
        }),
      });
      const { candidate } = candidateSchema.parse(req.body);
      const { autoImportExternalMeal } = await import("./lib/auto-import-service");

      const externalCandidate = {
        externalId: candidate.id?.toString() || "",
        name: candidate.name,
        image: candidate.imageUrl || candidate.image || null,
        ingredients: candidate.ingredients || [],
        instructions: candidate.instructions || [],
        dietTypes: candidate.dietTypes || [],
        estimatedCost: candidate.estimatedCost || null,
        estimatedUPFScore: candidate.estimatedUPFScore || null,
        source: candidate.source || "Unknown",
        sourceUrl: candidate.sourceUrl || null,
        category: candidate.category || null,
        cuisine: candidate.cuisine || null,
        primaryProtein: candidate.primaryProtein || null,
      };

      // SYSTEM-PATH PROFILE COMPLIANCE GATE: this endpoint exists solely to persist
      // accepted Smart Suggest results (smart-apply). Generation already filters the
      // pool with the same rules, so this is defense-in-depth for a compromised pool.
      // Non-compliant candidates are skipped (not imported); the client skips the
      // planner add when no mealId is returned. Inactive for unrestricted users.
      const complianceCtx = await resolvePlannerComplianceContext(storage, req.user!.id);
      if (isComplianceActive(complianceCtx)) {
        const result = isMealCompliantForUser(
          {
            name: externalCandidate.name,
            ingredients: externalCandidate.ingredients,
            categoryName: externalCandidate.category,
            cuisine: externalCandidate.cuisine,
          },
          complianceCtx,
        );
        if (!result.compliant) {
          console.log(`[SmartApply] skipped non-compliant candidate "${externalCandidate.name}" (${result.reason})`);
          // PLAN2 — never present a withhold as a failure (PROD6). `reason` is
          // MACHINE-readable by contract (`planner-compliance.ts:53` — "diet:Vegan",
          // "household-hard-restriction"), so it is kept for callers that reason about
          // it and a HUMAN note is composed here, beside it.
          //
          // The note is written on the SERVER because the client authors no prose about
          // household data — the same seam `withheldNote` already uses for pairings and
          // for ingredient suggestions. It deliberately does NOT name the restriction or
          // the member who holds it: a toast is a broadcast surface, and whose allergy
          // this is is not something to announce there.
          return res.json({
            skipped: true,
            reason: result.reason,
            withheldNote: withheldClause(1),
          });
        }
      }

      const result = await autoImportExternalMeal(externalCandidate, req.user!.id);
      if (!result) {
        return res.status(500).json({ message: "Failed to auto-import meal" });
      }
      res.json(result);
    } catch (err) {
      console.error("Auto-import error:", err);
      res.status(500).json({ message: "Failed to auto-import meal" });
    }
  });

  app.get('/api/user-basket', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const items = await storage.getBasketItems(req.user!.id);
      res.json(items);
    } catch (err) {
      console.error('Get basket error:', err);
      res.status(500).json({ message: 'Failed to get basket' });
    }
  });

  app.post('/api/user-basket', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { mealId, quantity } = req.body;
      const item = await storage.addBasketItem(req.user!.id, Number(mealId), Number(quantity) || 1);
      res.json(item);

      const _ubUserId = req.user!.id;
      const _ubMealId = Number(mealId);
      const _ubItemId = item.id;
      getHouseholdForUser(_ubUserId).then(hid =>
        logProductEvent({
          eventType: EventTypes.MEAL_ADDED_TO_BASKET,
          userId: _ubUserId,
          householdId: hid,
          mealId: _ubMealId,
          basketItemId: _ubItemId,
        })
      ).catch(() => {});
    } catch (err) {
      console.error('Add basket item error:', err);
      res.status(500).json({ message: 'Failed to add to basket' });
    }
  });

  app.patch('/api/user-basket/:id', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { quantity } = req.body;
      const result = await storage.updateBasketItemQuantity(Number(req.params.id), Number(quantity));
      res.json(result || { removed: true });
    } catch (err) {
      console.error('Update basket error:', err);
      res.status(500).json({ message: 'Failed to update basket item' });
    }
  });

  app.delete('/api/user-basket/:id', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.removeBasketItem(Number(req.params.id));
      res.json({ success: true });
    } catch (err) {
      console.error('Remove basket item error:', err);
      res.status(500).json({ message: 'Failed to remove basket item' });
    }
  });

  app.delete('/api/user-basket', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.clearBasket(req.user!.id);
      res.json({ success: true });
    } catch (err) {
      console.error('Clear basket error:', err);
      res.status(500).json({ message: 'Failed to clear basket' });
    }
  });

  // ── Client-side event tracking ────────────────────────────────────────────
  // Accepts a restricted set of client-originated events (CYC, Quick List).
  // All writes go through logProductEvent() — no raw input is stored.
  app.post("/api/events/track", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const schema = z.object({
        eventType: z.string(),
        metadata: z.object({
          itemCount: z.number().int().optional(),
          source: z.string().optional(),
          retailer: z.string().optional(),
          destination: z.string().optional(),
        }).optional(),
      });
      const { eventType, metadata } = schema.parse(req.body);

      if (!CLIENT_TRACKABLE_EVENTS.has(eventType as any)) {
        return res.status(400).json({ error: "Event type not accepted via this endpoint" });
      }

      const userId = req.user!.id;
      const householdId = await getHouseholdForUser(userId);

      await logProductEvent({
        eventType: eventType as any,
        userId,
        householdId,
        metadata: metadata ?? undefined,
      });

      res.json({ ok: true });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0].message });
      console.error("[Events] track error:", err);
      res.status(500).json({ error: "Failed to record event" });
    }
  });

  // ── Hybrid routing ───────────────────────────────────────────────────────────
  // Returns the most relevant entry point for the authenticated user based on
  // session count, data state, and behaviour history.
  app.get("/api/routing", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const result = await getUserRouting(req.user!.id);
      res.json(result);
    } catch (err) {
      console.error("[Routing] error:", err);
      res.status(500).json({ error: "Failed to determine route" });
    }
  });

  app.get("/api/additives", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const allAdditives = await storage.getAllAdditives();
      res.json(allAdditives);
    } catch (err) {
      console.error("Error fetching additives:", err);
      res.status(500).json({ message: "Failed to fetch additives" });
    }
  });

  app.get("/api/meals/lookup", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
    if (!query) return res.json([]);
    try {
      const results = await storage.lookupMeals(query);
      res.json(results);
    } catch (err) {
      console.error("Meal lookup error:", err);
      res.status(500).json({ message: "Failed to look up meals" });
    }
  });

  // NUTPLAN2 — GET /api/meals/recommended is RETIRED (Principle 8).
  //
  // It recommended meals to a household and reached NO dietary gate of any kind.
  // Worse than ungated: when a household had no `user_preferences` row it returned
  // every meal stamped `compatible: true, score: 100, warnings: []` — an explicit
  // safety claim that nothing had checked, about people with real allergies.
  //
  // It had ZERO consumers: the only occurrence of the path in the repository was
  // its own registration. So it was dead but LIVE — authenticated, reachable, and
  // one wire-up away from shipping an ungated recommender.
  //
  // Deleted rather than gated, because gating it would have preserved a third
  // diet engine THA does not need: `recommendation-service.ts` (deleted with it)
  // carried its own DIET_EXCLUDED_KEYWORDS table naming 15 keywords for
  // "vegetarian", behind the canonical restriction library's thirteen resolved
  // restrictions (NUTPLAN1 finding D4). Retiring the route retires that rival
  // vocabulary with it.

  app.get("/api/user/preferences", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const prefs = await storage.getUserPreferences(req.user!.id);
    res.json(prefs || null);
  });

  const preferencesSchema = z.object({
    dietTypes: z.array(z.string()).optional().default([]),
    excludedIngredients: z.array(z.string()).optional().default([]),
    healthGoals: z.array(z.string()).optional().default([]),
    budgetLevel: z.string().optional().default("standard"),
    preferredStores: z.array(z.string()).optional().default([]),
    upfSensitivity: z.string().optional().default("moderate"),
    qualityPreference: z.string().optional().default("standard"),
    calorieTarget: z.number().nullable().optional(),
    // Tracking toggles — set during onboarding (all default OFF for new users)
    calorieMode: z.enum(["auto", "manual"]).optional(),
    eliteTrackingEnabled: z.boolean().optional(),
    healthTrendEnabled: z.boolean().optional(),
  });

  app.put("/api/user/preferences", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = preferencesSchema.parse(req.body);
      const prefs = await storage.upsertUserPreferences(req.user!.id, parsed);
      res.json(prefs);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid preferences data", errors: err.errors });
      }
      console.error("Error saving preferences:", err);
      res.status(500).json({ message: "Failed to save preferences" });
    }
  });

  app.post("/api/user/complete-onboarding", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      if (req.body && Object.keys(req.body).length > 0) {
        const onboardingSchema = preferencesSchema.extend({
          firstName: z.string().nullable().optional(),
          dietPattern: z.string().nullable().optional(),
          // SURF1B2: was `z.array(z.string())` — the free-text hole on the profile's
          // authoritative restriction column.
          dietRestrictions: hardRestrictionsSchema.optional(),
          eatingSchedule: z.string().nullable().optional(),
        });
        const parsed = onboardingSchema.parse(req.body);
        const { firstName, dietPattern, dietRestrictions, eatingSchedule, ...prefFields } = parsed;

        // ── SURF1B3 — allergies are routed to their canonical owner, at the door ──
        //
        // Onboarding's `excludedIngredients` has exactly one upstream: the "Allergies
        // or intolerances" screen. There is no dislikes input anywhere in the flow. So
        // an enforceable restriction arriving in that field at THIS door is a declared
        // allergy filed under the wrong heading — and the door corrects it rather than
        // storing a safety fact as a preference.
        //
        // The check is here, and not only in the client, because the client is not the
        // enforcement point: a browser still running the pre-SURF1B3 bundle sends its
        // allergy chips as soft exclusions, and would otherwise keep doing so for as
        // long as that tab stays open. The same function performs the live-data repair
        // (`scripts/repair-onboarding-allergy-routing.ts`), so the migration and the
        // runtime cannot disagree about what an allergy is.
        //
        // It applies to THIS door only. `PUT /api/user/preferences` collects genuine
        // dislikes, and a dislike is never promoted however enforceable it happens to
        // be: "I don't like eggs" is not "eggs will hurt me".
        const declaredHard = dietRestrictions ?? [];
        const routing = promoteSoftAllergies({
          softExclusions: prefFields.excludedIngredients ?? [],
          hardRestrictions: declaredHard,
        });
        if (routing.promote.length > 0) {
          console.warn(
            `[SURF1B3] user ${req.user!.id} submitted ${routing.promote.length} allergy value(s) ` +
              `as soft exclusions (pre-SURF1B3 client). Routed to users.diet_restrictions: ` +
              `${routing.promote.join(", ")}`,
          );
        }
        // `promote` is already canonically disjoint from `declaredHard`, so an exact
        // dedupe is enough to keep the stored array clean.
        const hardRestrictions = Array.from(new Set([...declaredHard, ...routing.promote]));
        prefFields.excludedIngredients = routing.remainingSoft;

        const goalsForGoalType: string[] = Array.isArray(prefFields.healthGoals) ? prefFields.healthGoals : [];
        const derivedGoalType = goalsForGoalType.includes("lose-weight") ? "lose"
          : (goalsForGoalType.includes("build-muscle") || goalsForGoalType.includes("put-on-weight")) ? "build"
          : goalsForGoalType.includes("improve-health") ? "health"
          : "maintain";

        await storage.upsertUserPreferences(req.user!.id, { ...prefFields, goalType: derivedGoalType });
        if (parsed.budgetLevel) {
          await storage.updateUserPriceTier(req.user!.id, parsed.budgetLevel);
        }

        const profileUpdate: any = {};
        if (firstName !== undefined && firstName !== null && firstName.trim()) profileUpdate.firstName = firstName.trim();
        if (eatingSchedule !== undefined) profileUpdate.eatingSchedule = eatingSchedule ?? null;
        if (Object.keys(profileUpdate).length > 0) {
          await storage.updateUserProfile(req.user!.id, profileUpdate);
        }

        // CONV1 P4 (WRITE-2) — diet declarations land on the eater row, the canonical
        // owner. Restrictions are written when the submission carried them OR when the
        // door routed some out of the soft list — a legacy client sends no
        // `dietRestrictions` at all, and its allergies must still reach the owner.
        const writeRestrictions = dietRestrictions !== undefined || routing.promote.length > 0;
        if (dietPattern !== undefined || writeRestrictions) {
          await storage.updatePersonDiet(req.user!.id, {
            ...(dietPattern !== undefined ? { dietPattern: dietPattern ?? null } : {}),
            ...(writeRestrictions ? { hardRestrictions } : {}),
          });
        }
      }
      const user = await storage.completeOnboarding(req.user!.id);

      try {
        const { preloadStarterMeals } = await import("./lib/meal-service");
        const count = await preloadStarterMeals(req.user!.id);
        if (count > 0) {
          console.log(`Preloaded ${count} starter meals for user ${req.user!.id}`);
        }
      } catch (preloadErr) {
        console.error("Error preloading starter meals:", preloadErr);
      }

      res.json(sanitizeUser(user!));
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid preferences data", errors: err.errors });
      }
      console.error("Error completing onboarding:", err);
      res.status(500).json({ message: "Failed to complete onboarding" });
    }
  });

  app.get("/api/starter-meals", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { getStarterMeals } = await import("./lib/meal-service");
      const starterMeals = await getStarterMeals(req.user!.id);
      res.json(starterMeals);
    } catch (err) {
      console.error("Error fetching starter meals:", err);
      res.status(500).json({ message: "Failed to fetch starter meals" });
    }
  });

  app.get("/api/meal-templates", async (_req, res) => {
    try {
      const templates = await storage.getMealTemplates();
      res.json(templates);
    } catch (err) {
      console.error("Error fetching meal templates:", err);
      res.status(500).json({ message: "Failed to fetch meal templates" });
    }
  });

  app.get("/api/meal-templates/:id", async (req, res) => {
    try {
      const template = await storage.getMealTemplate(parseInt(req.params.id));
      if (!template) return res.status(404).json({ message: "Template not found" });
      const implementations = await storage.getMealsForTemplate(template.id);
      // RM3: `products` (meal_template_products) retired — the canonical meal identity
      // is the `meals` row itself, resolved via implementations above.
      res.json({ ...template, implementations });
    } catch (err) {
      console.error("Error fetching meal template:", err);
      res.status(500).json({ message: "Failed to fetch meal template" });
    }
  });

  // TRUST1-S3: authenticated, not admin — generic meal-template (shell) creation on
  // the live `meal_templates` catalogue. Its original household caller, the Analyser's
  // "Link to template" flow, was retired under RM3 (it wrote the duplicate
  // `meal_template_products` representation); the route stays authenticated so any
  // future household-facing template authoring keeps working without an admin gate.
  app.post("/api/meal-templates", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const data = insertMealTemplateSchema.parse(req.body);
      const template = await storage.createMealTemplate(data);
      res.status(201).json(template);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: "Invalid data", errors: err.errors });
      console.error("Error creating meal template:", err);
      res.status(500).json({ message: "Failed to create meal template" });
    }
  });

  // TRUST1-S3: meal_templates is global platform content (no userId column,
  // shared/schema.ts:49). Mutating or destroying an existing row is an admin act.
  app.patch("/api/meal-templates/:id", assertAdmin, async (req, res) => {
    try {
      const updateSchema = z.object({
        name: z.string().min(1).optional(),
        category: z.string().optional(),
        description: z.string().nullable().optional(),
      });
      const data = updateSchema.parse(req.body);
      // String(): adding the middleware argument widens Express's inferred `req.params` to
      // ParamsDictionary | ParamsArray. Same idiom as every other assertAdmin route with an :id
      // (routes.ts:7150, :7430) — the guard is what changed the overload, not the parameter.
      const template = await storage.updateMealTemplate(parseInt(String(req.params.id), 10), data);
      if (!template) return res.status(404).json({ message: "Template not found" });
      res.json(template);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: "Invalid data", errors: err.errors });
      console.error("Error updating meal template:", err);
      res.status(500).json({ message: "Failed to update meal template" });
    }
  });

  app.delete("/api/meal-templates/:id", assertAdmin, async (req, res) => {
    try {
      await storage.deleteMealTemplate(parseInt(String(req.params.id), 10));
      res.sendStatus(204);
    } catch (err) {
      console.error("Error deleting meal template:", err);
      res.status(500).json({ message: "Failed to delete meal template" });
    }
  });

  // RM3 (2026-07-15): the meal_template_products routes —
  //   GET    /api/meal-templates/:id/products
  //   POST   /api/meal-templates/:id/products
  //   DELETE /api/meal-template-products/:id
  //   POST   /api/meal-templates/:id/resolve   (meal-resolution-service, now deleted)
  // were retired here. They were the read/write/scoring surface of the duplicate
  // ready-meal product representation, which had no live consumer (RM1 §3.3, §8).
  // Ready meals converge onto the canonical `meals` identity; the Analyser→Planner
  // journey (RM2A) uses resolve-or-create by barcode over `meals`, not these routes.

  // TRUST1-S3A: `meals` is user-owned (shared/schema.ts:98, userId NOT NULL), and this route
  // took a meal by sequential integer id with no session and no ownership check — so any
  // anonymous caller could mutate any household's meal by counting upwards. The guard is the
  // codebase's canonical ownership idiom, unchanged from its three sibling meal routes
  // (routes.ts:1251, :9983, :10420): authenticate, then require ownership.
  //
  // The non-owner case returns 404, NOT 403 — deliberately, and this is the whole
  // anti-enumeration property. A 403 would confirm the row exists, turning the guard into an
  // oracle that still leaks which meal ids are real. "Not yours" and "not there" must be
  // indistinguishable from outside.
  app.post("/api/meals/:id/link-template", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const linkSchema = z.object({
        templateId: z.number().int().positive().optional(),
        sourceType: z.enum(['scratch', 'ready_meal', 'hybrid']).optional(),
      });
      const body = linkSchema.parse(req.body);
      const mealId = Number(req.params.id);
      if (!Number.isInteger(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
      const meal = await storage.getMeal(mealId);
      if (!meal || meal.userId !== req.user!.id) return res.status(404).json({ message: "Meal not found" });

      let templateId = body.templateId;
      if (!templateId) {
        let existing = await storage.getMealTemplateByName(meal.name);
        if (!existing) {
          existing = await storage.createMealTemplate({
            name: meal.name,
            category: 'dinner',
          });
        }
        templateId = existing.id;
      }

      const updated = await storage.updateMealTemplateId(mealId, templateId);
      if (body.sourceType) {
        await storage.updateMealSourceType(mealId, body.sourceType);
      }
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: "Invalid data", errors: err.errors });
      console.error("Error linking meal to template:", err);
      res.status(500).json({ message: "Failed to link meal to template" });
    }
  });

  // Recipe adaptation
  app.post("/api/meals/:id/adapt", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { applyRecipeSwaps } = await import("./lib/recipe-swap-engine");
      const bodySchema = z.object({
        goal: z.enum(["vegetarian", "keto", "lower-cost", "less-processed", "under-time", "household"]),
        memberExclusions: z.array(z.string()).optional(),
      });
      const body = bodySchema.parse(req.body);
      const mealId = parseInt(req.params.id);
      const meal = await storage.getMeal(mealId);
      // TRUST1-S3A ownership idiom, matching this route's three siblings (:1251, :9983,
      // :10420) and its immediate neighbour link-template above. 404 not 403 — "not
      // yours" and "not there" must be indistinguishable from outside.
      if (!meal || meal.userId !== req.user!.id) return res.status(404).json({ message: "Meal not found" });

      // PROD6 — this route was restriction-blind by construction.
      //
      // Exclusions arrived as `req.body.memberExclusions`, i.e. the CLIENT decided what
      // the household must avoid — and the live client (meal-detail-page.tsx) sends only
      // `{ goal }`, so in practice the list was empty on every real call. Meanwhile the
      // swap tables in recipe-swap-engine.ts propose smoked tofu (soy), soy sauce (soy +
      // gluten) and almond flour (tree nut) with no reference to any restriction.
      //
      // The household is now resolved SERVER-SIDE from the canonical owner. The client's
      // `memberExclusions` is still honoured, but only ADDITIVELY — it can narrow what is
      // offered, never widen it. A safety input that the caller can set is not a safety
      // input; it is a suggestion, and it is treated as one.
      const swapSafetyCtx = await resolveHouseholdSafetyContext(req.user!.id);
      if (swapSafetyCtx.status === "unavailable") {
        return res.status(503).json({
          message: safetyUnavailableNote({
            subject: "these swaps",
            consequence: "we haven't suggested any",
          }),
          code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
        });
      }
      const swapRestrictions = swapSafetyCtx.hardRestrictions;

      const result = await applyRecipeSwaps(
        { name: meal.name, ingredients: meal.ingredients },
        body.goal,
        {
          // Server-resolved restrictions are unioned in, so the engine can no longer
          // propose a replacement the household cannot eat.
          hardRestrictions: swapRestrictions,
          memberExclusions: [...(body.memberExclusions ?? []), ...swapRestrictions],
        }
      );

      // Belt and braces: whatever survived the engine's own filter is re-checked
      // through the canonical gate before it is shown, so the engine's rule tables can
      // never be the last word on safety.
      const swapVerdict = validateAdaptationSafety(
        { ingredients: result.changedIngredients.map((c) => c.replacement) },
        swapRestrictions,
      );
      if (!swapVerdict.safe) {
        console.error(
          `[ADAPT_SAFETY] recipe-swap produced unsafe replacement(s) for meal ${mealId} —`,
          swapVerdict.violations.map((v) => `"${v.value}" → [${v.restrictionIds.join(", ") || "custom-restriction"}]`),
        );
        const unsafe = new Set(swapVerdict.violations.map((v) => v.value));
        const safeChanges = result.changedIngredients.filter((c) => !unsafe.has(c.replacement));
        return res.json({
          ...result,
          changedIngredients: safeChanges,
          basketChanges: safeChanges.map((c) => `Replace "${c.original}" with "${c.replacement}"`),
          explanation:
            safeChanges.length === 0
              ? nothingSuitableNote({
                  attempt: "suggest swaps for this recipe",
                  subjectIsPlural: true,
                })
              : result.explanation,
        });
      }
      res.json(result);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: "Invalid goal", errors: err.errors });
      console.error("Error adapting recipe:", err);
      res.status(500).json({ message: "Failed to adapt recipe" });
    }
  });

  // ── WS0X.6: Meal Detail Food Intelligence ────────────────────────────────────
  // Builds consolidated WS0 intelligence (nutrients, benefits, seasonality,
  // origin, availability, discovery) for a meal's ingredients.
  // Source of truth: WS0 knowledge registry + FOOD_CONTEXT_SEED + SEASON_SEED + WS8.
  // No new data is created; returns EMPTY when WS0 coverage is absent.
  app.get("/api/meals/:id/food-intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealId = parseInt(req.params.id, 10);
    if (isNaN(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
    const meal = await storage.getMeal(mealId);
    if (!meal || (meal.userId !== req.user!.id && !meal.isSystemMeal)) {
      return res.status(404).json({ message: "Meal not found" });
    }
    try {
      const { buildMealFoodIntelligence } = await import("./services/meal-food-intelligence");
      const intelligence = await buildMealFoodIntelligence(meal.ingredients ?? []);
      res.json(intelligence);
    } catch (err) {
      console.error("[WS0X6] food-intelligence error:", err);
      res.status(500).json({ message: "Failed to build food intelligence" });
    }
  });

  // ── WX1A: Cookbook Meal Intelligence Surface ──────────────────────────────────
  // Thin wrapper around MealIntelligenceAssembler. Returns assembled runtime
  // intelligence for a single meal. No data is written; all sections are optional.
  app.get("/api/meals/:id/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealId = parseInt(req.params.id, 10);
    if (isNaN(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const { getMealIntelligence } = await import("./lib/meal-intelligence-assembler");
      const intel = await getMealIntelligence(mealId, householdId ?? undefined);
      res.json(intel);
    } catch (err) {
      console.error("[WX1A] meal-intelligence error:", err);
      res.status(500).json({ message: "Failed to assemble meal intelligence" });
    }
  });

  // ── FI20: Food Comparison (activates COMP1) ───────────────────────────────────
  // Read-only projection of the already-built Food Comparison Engine
  // (server/intelligence/food-intelligence/comparison-engine.ts). Answers
  // "which of these foods is the better choice for us, and why?" from existing
  // owners only — canonical seed, the evidence-gated Food Knowledge Registry, the
  // caller's OWN scan history, and their household's restrictions/planner
  // familiarity. Owns nothing, writes nothing, adds no new nutrition knowledge
  // (Rule FI1). The engine was reachable via a Companion utterance but had no
  // HTTP surface and no UI; this route gives the built intelligence a way in.
  // Items are the caller's own two-to-four food/product names or canonical slugs,
  // taken as-said and passed verbatim to the engine (it resolves + gaps honestly).
  app.get("/api/foods/compare", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const raw = req.query.items;
    const items = (Array.isArray(raw) ? raw : String(raw ?? "").split(","))
      .map((i) => String(i).trim())
      .filter((i) => i.length > 0);
    if (items.length < 2) {
      return res.status(400).json({
        message: "A comparison needs at least two items (e.g. ?items=broccoli,spinach).",
      });
    }
    try {
      const { assembleFoodComparison } = await import(
        "./intelligence/food-intelligence/comparison-engine"
      );
      const bundle = await assembleFoodComparison({ items, userId: req.user!.id });
      res.json(bundle);
    } catch (err) {
      // The engine throws only for a structurally invalid request (fewer than two
      // non-empty items) — already guarded above — so this is an unexpected fault.
      console.error("[FI20] food-comparison error:", err);
      res.status(500).json({ message: "Failed to assemble food comparison" });
    }
  });

  // ── FOODUI7: Food Page search — foods OR nutrients ────────────────────────────
  // Backs the Food page's "Look up a food" search box. A query resolves to
  // AT MOST ONE of a nutrient match (with the foods that notably contribute
  // it) or a food match (with foods of similar nutrient makeup) — never both,
  // so the result is never ambiguous about what was found. Every knowledge-
  // space food is bridged to its canonical /foods/:slug page where one exists
  // (`canonicalSlugForKnowledgeSlug`); `canonicalSlug: null` means no page to
  // link to yet, never a broken link.
  app.get("/api/foods/lookup", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json({ query: q, nutrient: null, food: null });
    try {
      const { canonicalSlugForKnowledgeSlug } = await import("@shared/canonical/food-report-adapter");
      const results = await searchKnowledgeRegistry(q);

      if (results.nutrients.length > 0) {
        const match = results.nutrients[0];
        const foods = await getFoodsForNutrient(match.slug);
        return res.json({
          query: q,
          nutrient: {
            slug: match.slug,
            name: match.name,
            foods: foods.map((f) => ({
              knowledgeSlug: f.slug,
              name: f.name,
              canonicalSlug: canonicalSlugForKnowledgeSlug(f.slug),
            })),
          },
          food: null,
        });
      }

      const match = await findBestFoodMatch(q);
      if (match) {
        const similar = await getSimilarFoodsByNutrients(match.slug);
        return res.json({
          query: q,
          nutrient: null,
          food: {
            knowledgeSlug: match.slug,
            name: match.name,
            canonicalSlug: canonicalSlugForKnowledgeSlug(match.slug),
            similar: similar.map(({ food }) => ({
              knowledgeSlug: food.slug,
              name: food.name,
              canonicalSlug: canonicalSlugForKnowledgeSlug(food.slug),
            })),
          },
        });
      }

      res.json({ query: q, nutrient: null, food: null });
    } catch (err) {
      console.error("[FOODUI7] food-lookup error:", err);
      res.status(500).json({ message: "Failed to look up food" });
    }
  });

  // ── 2026-10-31: Food Page — foods with ALL of several selected nutrients ──────
  // "I want foods that have vitamin C AND vitamin K AND calcium", not "any one
  // of these" — intersection, via getFoodsForNutrients. Takes real nutrient
  // slugs directly (the client already resolves a display name to its slug via
  // the existing nutrientSlugForDisplayName helper before calling this), so no
  // search/matching happens here — just the lookup and the canonical bridge,
  // same posture as FOODUI7 just above.
  app.get("/api/foods/lookup-nutrients", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const slugs = String(req.query.slugs ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (slugs.length === 0) return res.json({ slugs: [], foods: [] });
    try {
      const { canonicalSlugForKnowledgeSlug } = await import("@shared/canonical/food-report-adapter");
      const foods = await getFoodsForNutrients(slugs);
      res.json({
        slugs,
        foods: foods.map((f) => ({
          knowledgeSlug: f.slug,
          name: f.name,
          canonicalSlug: canonicalSlugForKnowledgeSlug(f.slug),
        })),
      });
    } catch (err) {
      console.error("[2026-10-31] lookup-nutrients error:", err);
      res.status(500).json({ message: "Failed to look up foods for these nutrients" });
    }
  });

  // ── WX4: Food Intelligence Pages ──────────────────────────────────────────────
  // Thin wrapper around FoodIntelligenceAssembler. Returns assembled runtime
  // intelligence for a single canonical food. Computes nothing here; owns nothing;
  // writes nothing. Returns 404 when the slug is not a canonical food.
  app.get("/api/foods/:slug/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const slug = String(req.params.slug ?? "").trim().toLowerCase();
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
      return res.status(400).json({ message: "Invalid food slug" });
    }
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const { getFoodIntelligence } = await import("./lib/food-intelligence-assembler");
      const intel = await getFoodIntelligence(slug, householdId ?? undefined);
      if (!intel.food) {
        return res.status(404).json({ message: "Food not found" });
      }
      res.json(intel);
    } catch (err) {
      console.error("[WX4] food-intelligence error:", err);
      res.status(500).json({ message: "Failed to assemble food intelligence" });
    }
  });

  // ── WX5: Connected Food Intelligence ──────────────────────────────────────────
  // Thin wrapper around ConnectedFoodIntelligenceAssembler. Returns the assembled
  // relationship web (often-enjoyed-with, similar, appears-in, discover-next,
  // seasonal, household, simply-better) for a single canonical food. Reads only;
  // owns nothing; writes nothing. 404 when the slug is not a canonical food.
  app.get("/api/foods/:slug/connected", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const slug = String(req.params.slug ?? "").trim().toLowerCase();
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
      return res.status(400).json({ message: "Invalid food slug" });
    }
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const { getConnectedFoodIntelligence } = await import("./lib/connected-food-intelligence-assembler");
      const connected = await getConnectedFoodIntelligence(slug, householdId ?? undefined);
      if (!connected.food) {
        return res.status(404).json({ message: "Food not found" });
      }
      res.json(connected);
    } catch (err) {
      console.error("[WX5] connected-food-intelligence error:", err);
      res.status(500).json({ message: "Failed to assemble connected food intelligence" });
    }
  });

  // ── WX6: Shopping Intelligence ────────────────────────────────────────────────
  // A thin assembler/projection for the Shopping detail surface. It OWNS NOTHING:
  // it resolves a free-text shopping item name to a canonical food (via the shared
  // resolver) and then delegates to the EXISTING Food Intelligence and Connected
  // Food Intelligence assemblers — the same functions the Food page (WX4) and the
  // Connected panel (WX5) use. Nothing is computed, persisted, or cached here. The
  // Analyser (Apple Score / additives / healthier alternatives) is reused as-is in
  // the shopping UI and is intentionally NOT reproduced here.
  //
  // Trust & progressive enrichment: an item name that does not resolve to a
  // canonical food returns { resolved: false } and the panel disappears. Each
  // section is independently optional and traces to a canonical owner.
  app.get("/api/shopping/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const name = String(req.query.name ?? "").trim();
    if (!name) {
      return res.status(400).json({ message: "A food name is required" });
    }
    try {
      const { resolveCanonicalFood } = await import("@shared/canonical/resolver");
      const resolution = resolveCanonicalFood(name);

      // Not a recognised food (e.g. a packaged/branded product with no canonical
      // identity, or an unknown term) → nothing to assemble. Panel hides.
      if (!resolution.matched || !resolution.canonicalSlug) {
        return res.json({ resolved: false });
      }
      const slug = resolution.canonicalSlug;
      const householdId = await getHouseholdForUser(req.user!.id);

      const { getFoodIntelligence } = await import("./lib/food-intelligence-assembler");
      const { getConnectedFoodIntelligence } = await import("./lib/connected-food-intelligence-assembler");
      const [food, connected] = await Promise.all([
        getFoodIntelligence(slug, householdId ?? undefined),
        getConnectedFoodIntelligence(slug, householdId ?? undefined),
      ]);

      // Slug resolved but isn't actually a canonical food in the knowledge base.
      if (!food.food) {
        return res.json({ resolved: false });
      }

      // ── Project the assembled intelligence into a compact shopping shape ────────
      // Quality over quantity: one primary insight, one opportunity, one
      // celebration. Each field is null when its canonical source is empty.

      // Meal support — honest about the assembler's MAX_MEALS cap.
      const MEAL_CAP = 8;
      const mealSupport =
        food.meals.length > 0
          ? {
              count: food.meals.length,
              atCap: food.meals.length >= MEAL_CAP,
              meals: food.meals.slice(0, 4).map((m) => ({ mealId: m.mealId, name: m.name })),
            }
          : null;

      // Household — evidence-gated. "Regularly" only when planned ≥ 3 times.
      // "New discovery" only when the food is canonical but has zero history.
      let household:
        | { headline: string; isNewDiscovery: boolean }
        | null = null;
      if (food.household) {
        const n = food.household.plannerAppearanceCount;
        const headline =
          n >= 3
            ? "Your family enjoys this regularly."
            : food.household.mostCommonMeal
              ? `You've chosen this before, in ${food.household.mostCommonMeal.name}.`
              : "You've chosen this before.";
        household = { headline, isNewDiscovery: false };
      } else {
        household = {
          headline: "This would be a new discovery for your household.",
          isNewDiscovery: true,
        };
      }

      // Simply Better — at most one validated Nutrition Enhancement suggestion.
      const upliftMatch = food.nutritionEnhancement?.matches?.[0] ?? null;
      const upliftSuggestion = upliftMatch?.suggestions?.[0] ?? null;
      const simplyBetter = upliftSuggestion
        ? {
            suggestion: upliftSuggestionText(upliftSuggestion),
            why: upliftSuggestion.why,
          }
        : null;

      // Connected foods — "Often enjoyed with" only (one calm chip row).
      const oftenWith = connected.oftenEnjoyedWith;
      const connectedFoods =
        oftenWith && oftenWith.items.length > 0
          ? {
              title: oftenWith.title,
              items: oftenWith.items.slice(0, 6).map((i) => ({
                slug: i.slug,
                name: i.name,
                linkable: i.linkable,
              })),
            }
          : null;

      return res.json({
        resolved: true,
        slug,
        foodName: food.food.name,
        seasonal: food.seasonality ? { note: food.seasonality.note } : null,
        mealSupport,
        household,
        simplyBetter,
        connectedFoods,
      });
    } catch (err) {
      console.error("[WX6] shopping-intelligence error:", err);
      res.status(500).json({ message: "Failed to assemble shopping intelligence" });
    }
  });

  // ── WX7: Pantry Intelligence ──────────────────────────────────────────────────
  // The Pantry becomes the Household Food Library. This route OWNS NOTHING: it
  // resolves a pantry item's name to a canonical food (shared resolver) and then
  // delegates to the EXISTING Food Intelligence and Connected Food Intelligence
  // assemblers — the very functions the Food page (WX4), Connected panel (WX5) and
  // Shopping Intelligence (WX6) use. Nothing is computed, persisted, or cached here.
  //
  // The only WX7-specific assembly is "Pantry Opportunities": for Cookbook meals
  // that contain this food, find the meals the household is missing exactly ONE
  // other canonical ingredient for, and surface "adding X would unlock N meals you
  // have the rest of." This is an ephemeral assembly of Meal Intelligence
  // (ingredients) + Pantry (contents) + the shared resolver — evidence-gated and
  // never fabricated. When no real meal supports it, the section disappears.
  //
  // Trust & progressive enrichment: a name that does not resolve to a canonical
  // food returns { resolved: false } and the panel hides. Each section is
  // independently optional and traces to a canonical owner.
  app.get("/api/pantry/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const name = String(req.query.name ?? "").trim();
    if (!name) {
      return res.status(400).json({ message: "A food name is required" });
    }
    try {
      const { resolveCanonicalFood } = await import("@shared/canonical/resolver");
      const resolution = resolveCanonicalFood(name);

      // Not a recognised canonical food → nothing to assemble. Panel hides.
      if (!resolution.matched || !resolution.canonicalSlug) {
        return res.json({ resolved: false });
      }
      const slug = resolution.canonicalSlug;
      const householdId = await getHouseholdForUser(req.user!.id);

      const { getFoodIntelligence } = await import("./lib/food-intelligence-assembler");
      const { getConnectedFoodIntelligence } = await import("./lib/connected-food-intelligence-assembler");
      const [food, connected] = await Promise.all([
        getFoodIntelligence(slug, householdId ?? undefined),
        getConnectedFoodIntelligence(slug, householdId ?? undefined),
      ]);

      // Slug resolved but isn't actually a canonical food in the knowledge base.
      if (!food.food) {
        return res.json({ resolved: false });
      }

      // ── Meal connections (Meal Intelligence) ────────────────────────────────────
      const MEAL_CAP = 8;
      const mealSupport =
        food.meals.length > 0
          ? {
              count: food.meals.length,
              atCap: food.meals.length >= MEAL_CAP,
              meals: food.meals.slice(0, 4).map((m) => ({ mealId: m.mealId, name: m.name })),
            }
          : null;

      // ── Household (evidence-gated, same language family as WX6) ─────────────────
      let household:
        | { headline: string; isNewDiscovery: boolean }
        | null = null;
      if (food.household) {
        const n = food.household.plannerAppearanceCount;
        const headline =
          n >= 3
            ? "Your household reaches for this regularly."
            : food.household.mostCommonMeal
              ? `You've cooked with this before, in ${food.household.mostCommonMeal.name}.`
              : "You've cooked with this before.";
        household = { headline, isNewDiscovery: false };
      } else {
        household = {
          headline: "Your household hasn't cooked with this yet — a discovery waiting to happen.",
          isNewDiscovery: true,
        };
      }

      // ── Simply Better (one validated Nutrition Enhancement) ─────────────────────
      const upliftMatch = food.nutritionEnhancement?.matches?.[0] ?? null;
      const upliftSuggestion = upliftMatch?.suggestions?.[0] ?? null;
      const simplyBetter = upliftSuggestion
        ? {
            suggestion: upliftSuggestionText(upliftSuggestion),
            why: upliftSuggestion.why,
          }
        : null;

      // ── Connected foods (Connected Food Intelligence): two calm chip rows ───────
      const projectConnected = (
        section: typeof connected.oftenEnjoyedWith,
      ) =>
        section && section.items.length > 0
          ? {
              title: section.title,
              items: section.items.slice(0, 6).map((i) => ({
                slug: i.slug,
                name: i.name,
                linkable: i.linkable,
              })),
            }
          : null;
      const oftenEnjoyedWith = projectConnected(connected.oftenEnjoyedWith);
      const similarFoods = projectConnected(connected.similarFoods);

      // ── Discovery (one thoughtful suggestion — quality over quantity) ───────────
      // Skip "similar"/"cook_with" — the Connected Foods rows above already own
      // those relationships (same de-duplication the Food Page applies).
      const discoverySection =
        food.discovery?.sections?.find(
          (s) => s.type !== "similar" && s.type !== "cook_with",
        ) ?? null;
      const discoverySuggestion = discoverySection?.suggestions?.[0] ?? null;
      const discovery = discoverySuggestion
        ? {
            title: discoverySection!.title,
            slug: discoverySuggestion.slug,
            name: discoverySuggestion.name,
            reason: discoverySuggestion.reason,
            linkable: discoverySuggestion.linkable,
          }
        : null;

      // ── Pantry Opportunities (assembly: Meals + Pantry + resolver) ──────────────
      // For Cookbook meals containing this food, find meals the household is missing
      // exactly ONE other canonical ingredient for. Aggregate by that ingredient.
      let opportunity:
        | { ingredient: string; mealCount: number; meals: string[] }
        | null = null;
      try {
        const pantryItems = await storage.getPantryItems(req.user!.id);
        const pantrySlugs = new Set<string>();
        for (const it of pantryItems) {
          if (it.isDeleted) continue;
          const r = resolveCanonicalFood(it.displayName || it.ingredientKey);
          if (r.canonicalSlug) pantrySlugs.add(r.canonicalSlug);
        }

        const { meals: mealsTable } = await import("@shared/schema");
        const systemMeals = await db
          .select({ name: mealsTable.name, ingredients: mealsTable.ingredients })
          .from(mealsTable)
          .where(eq(mealsTable.isSystemMeal, true));

        // ingredientSlug → { count, meals[], displayName }
        const unlock = new Map<
          string,
          { count: number; meals: string[]; name: string }
        >();
        for (const m of systemMeals) {
          const slugs = new Set<string>();
          const slugName = new Map<string, string>();
          for (const ing of m.ingredients ?? []) {
            const r = resolveCanonicalFood(ing);
            if (r.canonicalSlug) {
              slugs.add(r.canonicalSlug);
              if (!slugName.has(r.canonicalSlug)) {
                slugName.set(r.canonicalSlug, r.canonicalName || ing);
              }
            }
          }
          // Must contain the viewed food, and the household must lack exactly one
          // other canonical ingredient.
          if (!slugs.has(slug)) continue;
          const missing = Array.from(slugs).filter(
            (s) => s !== slug && !pantrySlugs.has(s),
          );
          if (missing.length !== 1) continue;
          const missSlug = missing[0];
          const acc = unlock.get(missSlug);
          if (acc) {
            acc.count += 1;
            if (acc.meals.length < 3) acc.meals.push(m.name);
          } else {
            unlock.set(missSlug, {
              count: 1,
              meals: [m.name],
              name: slugName.get(missSlug) ?? missSlug,
            });
          }
        }

        // Pick the ingredient that unlocks the most meals.
        let best: { slug: string; count: number; meals: string[]; name: string } | null =
          null;
        for (const [missSlug, acc] of Array.from(unlock)) {
          if (!best || acc.count > best.count) {
            best = { slug: missSlug, ...acc };
          }
        }
        if (best) {
          opportunity = {
            ingredient: best.name,
            mealCount: best.count,
            meals: best.meals,
          };
        }
      } catch (oppErr) {
        // Opportunities are a bonus layer — never let them break the panel.
        console.error("[WX7] pantry opportunities error:", oppErr);
      }

      const hasAnySection =
        food.seasonality ||
        mealSupport ||
        household ||
        simplyBetter ||
        oftenEnjoyedWith ||
        similarFoods ||
        discovery ||
        opportunity;

      return res.json({
        resolved: true,
        slug,
        foodName: food.food.name,
        hasAnySection: !!hasAnySection,
        seasonal: food.seasonality ? { note: food.seasonality.note } : null,
        mealSupport,
        household,
        simplyBetter,
        oftenEnjoyedWith,
        similarFoods,
        discovery,
        opportunity,
      });
    } catch (err) {
      console.error("[WX7] pantry-intelligence error:", err);
      res.status(500).json({ message: "Failed to assemble pantry intelligence" });
    }
  });

  // ── WX7: Pantry Search Index ──────────────────────────────────────────────────
  // Projects each FOOD pantry item the user owns into a lightweight search record
  // of canonical TERMS (health benefits + key nutrients + attributes + seasonality)
  // so the Food panel search can match by food, benefit, nutrient, attribute and
  // season — not just by name. This OWNS NOTHING and is NOT a second search engine:
  // it is an index projection of the same canonical knowledge the Food page reads.
  //
  // KNOW4 — the benefit terms come from the evidence-gated report, so a user can
  // never find a food by a claim the platform is not allowed to make about it.
  // One gated read per DISTINCT canonical food, not one per pantry item.
  app.get("/api/pantry/search-index", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { resolveCanonicalFood } = await import("@shared/canonical/resolver");
      const { getEvidenceBackedFoodReport } = await import("./lib/food-report-evidence");
      const { CANONICAL_SEED } = await import("@shared/canonical/foods");
      const { seasonForDate, SEASON_SEED, SEASON_LABEL } = await import(
        "@shared/discovery/seasonal-map"
      );

      const now = new Date();
      const currentSeason = seasonForDate(now);
      const inSeasonNow = new Set(SEASON_SEED[currentSeason].map((f) => f.slug));

      const items = await storage.getPantryItems(req.user!.id);
      const index: Array<{ ingredientKey: string; terms: string[] }> = [];

      // Resolve every live item once, then fetch each distinct food's gated
      // report concurrently. A pantry of 200 items over 40 foods costs 40 reads.
      const resolved = items
        .filter((it) => !it.isDeleted)
        .map((it) => ({
          item: it,
          slug: resolveCanonicalFood(it.displayName || it.ingredientKey).canonicalSlug,
        }));
      const distinctSlugs = Array.from(
        new Set(resolved.map((r) => r.slug).filter((s): s is string => !!s)),
      );
      const reports = new Map(
        await Promise.all(
          distinctSlugs.map(
            async (slug) => [slug, await getEvidenceBackedFoodReport(slug)] as const,
          ),
        ),
      );

      for (const { item: it, slug } of resolved) {
        const terms = new Set<string>();
        if (!slug) {
          index.push({ ingredientKey: it.ingredientKey, terms: [] });
          continue;
        }
        const report = reports.get(slug) ?? null;
        if (report) {
          for (const b of report.healthBenefits) terms.add(b.toLowerCase());
          for (const n of report.keyNutrients) terms.add(n.toLowerCase());
          terms.add((report.overview.category || "").toLowerCase());
        }
        // Attributes from the canonical seed (e.g. fermented).
        const entry = CANONICAL_SEED.find((e) => e.food.slug === slug);
        if (entry?.food.fermented) terms.add("fermented");
        // Seasonality term — only when this food is at its UK best right now.
        if (inSeasonNow.has(slug)) {
          terms.add("in season");
          terms.add(SEASON_LABEL[currentSeason].toLowerCase());
          terms.add(currentSeason.toLowerCase());
        }
        terms.delete("");
        index.push({ ingredientKey: it.ingredientKey, terms: Array.from(terms) });
      }

      res.json({ index });
    } catch (err) {
      console.error("[WX7] pantry-search-index error:", err);
      res.status(500).json({ message: "Failed to build pantry search index" });
    }
  });

  // Save a single planner week as a private week template
  app.post("/api/planner/weeks/:weekId/save-week-template", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = parseInt(String(req.params.weekId), 10);
      if (isNaN(weekId)) return res.status(400).json({ message: "Invalid week id" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const { name } = z.object({ name: z.string().min(1).max(80) }).parse(req.body);
      const template = await storage.createPrivateTemplate(req.user!.id, { name, description: "__week_template__" });
      const { itemCount } = await storage.snapshotWeekToTemplate(template.id, weekId);
      res.status(201).json({ id: template.id, name: template.name, itemCount });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Planner] save-week-template error:", err);
      res.status(500).json({ message: "Failed to save week" });
    }
  });

  // Apply a week template to a specific planner week
  app.post("/api/plan-templates/:id/apply-to-week/:weekId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = parseInt(String(req.params.weekId), 10);
      if (isNaN(weekId)) return res.status(400).json({ message: "Invalid week id" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const template = await storage.getTemplateWithItems(req.params.id);
      if (!template) return res.status(404).json({ message: "Template not found" });
      const mode = req.query.mode === "keep" ? "keep" : "replace";
      const { createdCount, updatedCount, skippedCount } = await storage.applyWeekTemplate(template.id, weekId, mode, req.user!.id);
      res.json({ createdCount, updatedCount, skippedCount });
    } catch (err) {
      console.error("[Planner] apply-to-week error:", err);
      res.status(500).json({ message: "Failed to apply week template" });
    }
  });

  // Planner routes (6-week planner)
  app.get("/api/planner/weeks", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      let weeks = await storage.getPlannerWeeks(req.user!.id);
      if (weeks.length === 0) {
        weeks = await storage.createPlannerWeeks(req.user!.id);
      }
      res.json(weeks);
    } catch (err) {
      console.error("Error fetching planner weeks:", err);
      res.status(500).json({ message: "Failed to fetch planner weeks" });
    }
  });

  // ── The household's current planner week — CONV1 P8 / READ-3 ────────────────
  //
  // THE ONE DOOR to "which planner week is this household living in?", and the only
  // projection of that fact. Home and the Dashboard both read it through
  // `useCurrentPlannerWeek()`; nothing else may answer the question.
  //
  // It creates no fact and stores nothing: it is `resolvePlannerWeek` over the two
  // canonical facts (households.timeZone, planner_weeks.weekStartDate), composed by
  // server/lib/household-planner-week.ts.
  //
  // `anchored: false` is a 200, not a 404 (HT6). It is not an error and not an empty
  // result — it is THA saying truthfully "I do not know which week this is", which is
  // the honest answer for the 192 of 195 households whose weeks predate the anchor and
  // can never be back-filled (HT7). The client renders that state; it never fills it in.
  app.get("/api/planner/current-week", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const userId = req.user!.id;
      const weeks = await storage.getPlannerWeeks(userId);
      const resolved = await resolveHouseholdPlannerWeek(userId, weeks);
      res.json(
        resolved.anchored
          ? {
              anchored: true,
              weekId: resolved.week.id,
              weekNumber: resolved.week.weekNumber,
              weekName: resolved.week.weekName,
              weekStartDate: resolved.week.weekStartDate,
              relation: resolved.relation,
              // HT11 — all of it, or none of it. The day ships ONLY with the week, from
              // the SAME resolution, so a consumer cannot take the household's week and
              // then pick the day off the device (HT12). Home did exactly that with
              // `new Date().getDay()`. 0 = Sunday — the planner's declared key space
              // (HT8/R9), never renumbered.
              todayDayOfWeek: householdDayOfWeek(resolved.today),
            }
          : { anchored: false, reason: resolved.reason },
      );
    } catch (err) {
      console.error("[Planner] current-week error:", err);
      res.status(500).json({ message: "Failed to resolve the current planner week" });
    }
  });

  // ── The Continuous Timeline — PLANNER1 (2026-07-22) ─────────────────────────
  //
  // Governing architecture: THA_HOUSEHOLD_TIME_ARCHITECTURE.md § 13 (migration principle 3,
  // as amended); docs/implementation/PLANNER_CONTINUOUS_TIMELINE.md.
  //
  // `/timeline/current` is the Planner's LANDING view: the household's real current dated
  // week, CREATED on demand if it does not yet exist. It is distinct from `/current-week`
  // above — that one answers "which week is the household living in, honestly?" and may say
  // `anchored: false`; this one guarantees a dated week to plan in, by creating the present
  // one (an observation of NOW, never a back-fill of the past — HT7). The Monday it creates
  // comes from the owner's civil-week arithmetic, so it is not a rival "current week"
  // derivation (HT1); it is the ensure/declare write path.
  app.get("/api/planner/timeline/current", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const week = await storage.getCurrentDatedPlannerWeek(req.user!.id);
      res.json({
        weekId: week.id,
        weekNumber: week.weekNumber,
        weekName: week.weekName,
        weekStartDate: week.weekStartDate,
      });
    } catch (err) {
      console.error("[Planner] timeline/current error:", err);
      res.status(500).json({ message: "Failed to resolve the current planner week" });
    }
  });

  // `/timeline/week` — navigate the dated timeline to a specific Monday, creating that week
  // on demand (the household DECLARING that week — TIME1 § 6.2). Unbounded in both directions:
  // any real Monday is a valid target. The input is normalised to its week's Monday so the
  // anchor convention holds, and the anchor is INSERTed, never a back-fill of an existing row.
  app.post("/api/planner/timeline/week", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = parseCivilDate((req.body ?? {}).weekStartDate);
      if (parsed === null) {
        return res.status(400).json({ message: "weekStartDate must be a civil date (YYYY-MM-DD)" });
      }
      // Normalise any date to the Monday that opens its household week (the anchor convention).
      const monday = formatCivilDate(householdWeekOf(parsed).start);
      const week = await storage.ensureDatedPlannerWeek(req.user!.id, monday);
      res.json({
        weekId: week.id,
        weekNumber: week.weekNumber,
        weekName: week.weekName,
        weekStartDate: week.weekStartDate,
      });
    } catch (err) {
      console.error("[Planner] timeline/week error:", err);
      res.status(500).json({ message: "Failed to open the requested planner week" });
    }
  });

  app.get("/api/planner/weeks/:weekId/days", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const week = await storage.getPlannerWeek(Number(req.params.weekId));
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) {
        return res.status(404).json({ message: "Week not found" });
      }
      const days = await storage.getPlannerDays(week.id);
      res.json(days);
    } catch (err) {
      console.error("Error fetching planner days:", err);
      res.status(500).json({ message: "Failed to fetch planner days" });
    }
  });

  app.patch("/api/planner/weeks/:weekId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const week = await storage.getPlannerWeek(Number(req.params.weekId));
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) {
        return res.status(404).json({ message: "Week not found" });
      }
      const { updatePlannerWeekSchema } = await import("@shared/schema");
      const parsed = updatePlannerWeekSchema.parse(req.body);
      const updated = await storage.renamePlannerWeek(week.id, parsed.weekName.trim());
      res.json(updated);
    } catch (err: any) {
      if (err?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid input", errors: err.errors });
      }
      console.error("Error renaming planner week:", err);
      res.status(500).json({ message: "Failed to rename week" });
    }
  });

  app.put("/api/planner/days/:dayId/entries", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    // TODO [PREMIUM]: hasPremiumAccess(user) — enforce >2 days/week for free users
    try {
      const day = await storage.getPlannerDay(Number(req.params.dayId));
      if (!day) {
        return res.status(404).json({ message: "Day not found" });
      }
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) {
        return res.status(404).json({ message: "Day not found" });
      }
      const { upsertPlannerEntrySchema } = await import("@shared/schema");
      const parsed = upsertPlannerEntrySchema.parse({ ...req.body, dayId: day.id });

      if (parsed.mealId !== null) {
        const meal = await storage.getMeal(parsed.mealId);
        if (!meal || (!meal.isSystemMeal && meal.userId !== req.user!.id)) {
          return res.status(400).json({ message: "Invalid meal ID" });
        }
      }

      const result = await storage.upsertPlannerEntry(
        day.id,
        parsed.mealType,
        parsed.audience,
        parsed.mealId,
        parsed.calories,
        parsed.isDrink,
        parsed.drinkType ?? null,
      );
      res.json(result);
    } catch (err: any) {
      if (err?.name === "ZodError") {
        return res.status(400).json({ message: "Invalid input", errors: err.errors });
      }
      console.error("Error updating planner entry:", err);
      res.status(500).json({ message: "Failed to update planner entry" });
    }
  });

  app.get("/api/planner/days/:dayId/entries", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const day = await storage.getPlannerDay(Number(req.params.dayId));
      if (!day) {
        return res.status(404).json({ message: "Day not found" });
      }
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) {
        return res.status(404).json({ message: "Day not found" });
      }
      const entries = await storage.getPlannerEntriesForDay(day.id);
      res.json(entries);
    } catch (err) {
      console.error("Error fetching planner entries:", err);
      res.status(500).json({ message: "Failed to fetch planner entries" });
    }
  });

  app.post("/api/planner/days/:dayId/items", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const day = await storage.getPlannerDay(Number(req.params.dayId));
      if (!day) return res.status(404).json({ message: "Day not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Day not found" });

      const guestEaterSchema = z.object({
        id: z.string().min(1),
        displayName: z.string().min(1),
        dietTypes: z.array(z.string()).default([]),
        hardRestrictions: hardRestrictionsSchema.default([]),   // SURF1B2
      });
      const bodySchema = z.object({
        mealSlot: z.enum(["breakfast", "lunch", "dinner", "snacks"]),
        mealId: z.number().int(),
        position: z.number().int().min(0).optional(),
        audience: z.string().optional().default("adult"),
        calories: z.number().int().optional(),
        isDrink: z.boolean().optional().default(false),
        drinkType: z.string().nullable().optional(),
        // Phase 6: optional context captured at add-to-planner time
        eaterIds: z.array(z.number().int()).optional(),
        guestEaters: z.array(guestEaterSchema).optional(),
      });
      const parsed = bodySchema.parse(req.body);

      const meal = await storage.getMeal(parsed.mealId);
      if (!meal || (!meal.isSystemMeal && meal.userId !== req.user!.id)) {
        return res.status(400).json({ message: "Invalid meal ID" });
      }

      const entry = await storage.addPlannerEntry(
        day.id,
        parsed.mealSlot,
        parsed.audience,
        parsed.mealId,
        parsed.position ?? 0,
        parsed.calories ?? 0,
        parsed.isDrink,
        parsed.drinkType ?? null,
      );

      // Phase 6: persist eater/guest context if provided
      if (parsed.eaterIds && parsed.eaterIds.length > 0) {
        await storage.setPlannerEntryEaters(entry.id, parsed.eaterIds);
      }
      if (parsed.guestEaters && parsed.guestEaters.length > 0) {
        await storage.setEntryGuests(entry.id, parsed.guestEaters);
      }

      res.status(201).json(entry);

      const _pUserId = req.user!.id;
      const _pHid = householdId;
      const _pEntryId = entry.id;
      const _pMealId = parsed.mealId;
      logProductEvent({
        eventType: EventTypes.PLANNER_MEAL_ADDED,
        userId: _pUserId,
        householdId: _pHid,
        mealId: _pMealId,
        plannerEntryId: _pEntryId,
      }).catch(() => {});
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("Error adding planner item:", err);
      res.status(500).json({ message: "Failed to add planner item" });
    }
  });

  app.patch("/api/planner/entries/:entryId/meal", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const bodySchema = z.object({ mealId: z.number().int() });
      const { mealId } = bodySchema.parse(req.body);

      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });

      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });

      const meal = await storage.getMeal(mealId);
      if (!meal || (!meal.isSystemMeal && meal.userId !== req.user!.id)) {
        return res.status(400).json({ message: "Invalid meal ID" });
      }

      const updated = await storage.replacePlannerEntryMeal(entryId, mealId);
      if (!updated) return res.status(404).json({ message: "Entry not found" });

      res.json(updated);

      logProductEvent({
        eventType: EventTypes.PLANNER_MEAL_ADDED,
        userId: req.user!.id,
        householdId,
        mealId,
        plannerEntryId: entryId,
      }).catch(() => {});
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("Error replacing planner entry meal:", err);
      res.status(500).json({ message: "Failed to replace planner entry meal" });
    }
  });

  app.delete("/api/planner/entries/:entryId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });
      await storage.deletePlannerEntry(entryId);
      res.json({ success: true });
    } catch (err) {
      console.error("Error deleting planner entry:", err);
      res.status(500).json({ message: "Failed to delete planner entry" });
    }
  });

  app.delete("/api/planner/weeks/:weekId/entries", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      const week = await storage.getPlannerWeek(weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const entries = await storage.getPlannerEntriesForWeek(weekId);
      for (const entry of entries) {
        await storage.deletePlannerEntry(entry.id);
      }
      res.json({ success: true });

      const _pcUserId = req.user!.id;
      const _pcHid = householdId;
      logProductEvent({ eventType: EventTypes.PLANNER_CLEARED, userId: _pcUserId, householdId: _pcHid }).catch(() => {});
    } catch (err) {
      console.error("Error clearing planner week:", err);
      res.status(500).json({ message: "Failed to clear week" });
    }
  });

  // Phase 4B: batch reorder — must be registered before /:entryId to avoid param collision
  app.patch("/api/planner/entries/reorder", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { orderedIds } = z.object({ orderedIds: z.array(z.number().int()).min(2) }).parse(req.body);
      const householdId = await getHouseholdForUser(req.user!.id);
      // Validate all entries belong to this household
      const entries = await Promise.all(orderedIds.map((id) => storage.getPlannerEntryById(id)));
      for (const entry of entries) {
        if (!entry) return res.status(404).json({ message: "Entry not found" });
        const day = await storage.getPlannerDay(entry.dayId);
        const week = day ? await storage.getPlannerWeek(day.weekId) : null;
        if (!week || week.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });
      }
      await storage.reorderPlannerEntries(orderedIds);
      res.json({ ok: true });
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input" });
      console.error("Error reordering planner entries:", err);
      res.status(500).json({ message: "Failed to reorder entries" });
    }
  });

  app.patch("/api/planner/entries/:entryId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      const locationSchema = z.object({
        dayId: z.number().int(),
        mealType: z.enum(["breakfast", "lunch", "dinner", "snacks"]),
        position: z.number().int(),
      });
      const positionOnlySchema = z.object({ position: z.number().int() });

      const locationParse = locationSchema.safeParse(req.body);
      if (locationParse.success) {
        const { dayId: targetDayId, mealType: targetMealType, position } = locationParse.data;
        // Verify target day belongs to same household
        const targetDay = await storage.getPlannerDay(targetDayId);
        if (!targetDay) return res.status(404).json({ message: "Target day not found" });
        const targetWeek = await storage.getPlannerWeek(targetDay.weekId);
        if (!targetWeek || targetWeek.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });
        const updated = await storage.updatePlannerEntryLocation(entryId, targetDayId, targetMealType, position);
        return res.json(updated);
      }

      const { position } = positionOnlySchema.parse(req.body);
      const updated = await storage.updatePlannerEntryPosition(entryId, position);
      res.json(updated);
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input" });
      console.error("Error updating planner entry position:", err);
      res.status(500).json({ message: "Failed to update planner entry" });
    }
  });

  // Phase 5A: duplicate a single planner entry (same slot or different day, same slot)
  app.post("/api/planner/entries/:entryId/duplicate", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const bodySchema = z.object({ targetDayId: z.number().int().optional() });
      const { targetDayId } = bodySchema.parse(req.body ?? {});

      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });

      const destDayId = targetDayId ?? entry.dayId;
      if (destDayId !== entry.dayId) {
        const destDay = await storage.getPlannerDay(destDayId);
        if (!destDay) return res.status(404).json({ message: "Target day not found" });
        const destWeek = await storage.getPlannerWeek(destDay.weekId);
        if (!destWeek || destWeek.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });
      }

      const targetEntries = await storage.getPlannerEntriesForDay(destDayId);
      const slotEntries = targetEntries.filter(
        (e) => e.mealType === entry.mealType && e.audience === entry.audience && e.isDrink === entry.isDrink,
      );
      const nextPosition = slotEntries.length > 0 ? Math.max(...slotEntries.map((e) => e.position)) + 1 : 0;

      const newEntry = await storage.addPlannerEntry(
        destDayId, entry.mealType, entry.audience, entry.mealId,
        nextPosition, entry.calories ?? 0, entry.isDrink, entry.drinkType,
      );
      res.status(201).json(newEntry);
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input" });
      console.error("Error duplicating planner entry:", err);
      res.status(500).json({ message: "Failed to duplicate entry" });
    }
  });

  // Phase 5A: copy all entries from one planner day to another
  app.post("/api/planner/days/:dayId/copy", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const sourceDayId = Number(req.params.dayId);
      const bodySchema = z.object({ targetDayId: z.number().int() });
      const { targetDayId } = bodySchema.parse(req.body);
      if (sourceDayId === targetDayId) return res.status(400).json({ message: "Source and target day must differ" });

      const sourceDay = await storage.getPlannerDay(sourceDayId);
      if (!sourceDay) return res.status(404).json({ message: "Source day not found" });
      const sourceWeek = await storage.getPlannerWeek(sourceDay.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!sourceWeek || sourceWeek.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });

      const targetDay = await storage.getPlannerDay(targetDayId);
      if (!targetDay) return res.status(404).json({ message: "Target day not found" });
      const targetWeek = await storage.getPlannerWeek(targetDay.weekId);
      if (!targetWeek || targetWeek.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });

      const sourceEntries = await storage.getPlannerEntriesForDay(sourceDayId);
      const targetEntries = await storage.getPlannerEntriesForDay(targetDayId);

      const slotMaxPositions = new Map<string, number>();
      for (const e of targetEntries) {
        const key = `${e.mealType}-${e.audience}-${e.isDrink}`;
        const cur = slotMaxPositions.get(key) ?? -1;
        if (e.position > cur) slotMaxPositions.set(key, e.position);
      }

      const sorted = [...sourceEntries].sort((a, b) => a.position - b.position);
      let created = 0;
      for (const entry of sorted) {
        const key = `${entry.mealType}-${entry.audience}-${entry.isDrink}`;
        const maxPos = slotMaxPositions.get(key) ?? -1;
        const newPos = maxPos + 1;
        slotMaxPositions.set(key, newPos);
        await storage.addPlannerEntry(
          targetDayId, entry.mealType, entry.audience, entry.mealId,
          newPos, entry.calories ?? 0, entry.isDrink, entry.drinkType,
        );
        created++;
      }

      res.status(201).json({ created });
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input" });
      console.error("Error copying planner day:", err);
      res.status(500).json({ message: "Failed to copy day" });
    }
  });

  // Phase 5A: clear all entries in a specific day+slot
  app.delete("/api/planner/days/:dayId/slot", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const dayId = Number(req.params.dayId);
      const bodySchema = z.object({
        mealType: z.enum(["breakfast", "lunch", "dinner", "snacks"]).optional(),
        audience: z.string().default("adult"),
        isDrink: z.boolean().default(false),
      });
      const { mealType, audience, isDrink } = bodySchema.parse(req.body);

      const day = await storage.getPlannerDay(dayId);
      if (!day) return res.status(404).json({ message: "Day not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(403).json({ message: "Forbidden" });

      const entries = await storage.getPlannerEntriesForDay(dayId);
      const slotEntries = entries.filter((e) => {
        if (e.isDrink !== isDrink) return false;
        if (mealType !== undefined && e.mealType !== mealType) return false;
        if (e.audience !== audience) return false;
        return true;
      });

      for (const entry of slotEntries) {
        await storage.deletePlannerEntry(entry.id);
      }
      res.json({ deleted: slotEntries.length });
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input" });
      console.error("Error clearing planner slot:", err);
      res.status(500).json({ message: "Failed to clear slot" });
    }
  });

  app.get("/api/planner/full", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const userId = req.user!.id;
      const windowMode = typeof req.query.window === "string" ? req.query.window : "all";
      if (!["all", "current", "recent"].includes(windowMode)) {
        return res.status(400).json({ message: "window must be all, current, or recent" });
      }
      let weeks = await storage.getPlannerWeeks(userId);
      if (weeks.length === 0) {
        weeks = await storage.createPlannerWeeks(userId);
      }
      // PLANNER1 — guarantee the household's real current dated week exists, so the timeline
      // always has a present to land on and the six-slot window can never silently expire
      // (created on demand, an observation of now — never a back-fill; HT7). Idempotent: a
      // household whose current week already exists gets it back unchanged.
      const currentWeek = await storage.getCurrentDatedPlannerWeek(userId);
      weeks = await storage.getPlannerWeeks(userId);

      if (windowMode === "current") {
        weeks = [currentWeek];
      } else if (windowMode === "recent") {
        // The Planner's default view contains the current dated week and its three
        // latest predecessors. Older and undated weeks remain stored and are loaded
        // on demand from the archive menu; no planner state is pruned.
        const currentStart = currentWeek.weekStartDate ?? "";
        weeks = weeks
          .filter((week) => !!week.weekStartDate && week.weekStartDate <= currentStart)
          .sort((a, b) =>
            (b.weekStartDate ?? "").localeCompare(a.weekStartDate ?? "") || b.weekNumber - a.weekNumber,
          )
          .slice(0, 4)
          .sort((a, b) =>
            (a.weekStartDate ?? "").localeCompare(b.weekStartDate ?? "") || a.weekNumber - b.weekNumber,
          );

        if (!weeks.some((week) => week.id === currentWeek.id)) weeks.push(currentWeek);

        const includeWeekIdRaw = req.query.includeWeekId;
        if (includeWeekIdRaw !== undefined) {
          const includeWeekId = Number(includeWeekIdRaw);
          if (!Number.isSafeInteger(includeWeekId) || includeWeekId <= 0) {
            return res.status(400).json({ message: "includeWeekId must be a positive integer" });
          }
          const requestedWeek = await storage.getPlannerWeek(includeWeekId);
          const householdId = await getHouseholdForUser(userId);
          if (!requestedWeek || requestedWeek.householdId !== householdId) {
            return res.status(404).json({ message: "Week not found" });
          }
          if (!weeks.some((week) => week.id === requestedWeek.id)) weeks.push(requestedWeek);
        }
      }

      // PLANNER1 — batched, not one-query-per-week. A household's weeks now accrue
      // indefinitely (no history is pruned), so days + entries are fetched in two queries
      // total and stitched in memory, keeping `/full` flat regardless of timeline depth.
      const weekIds = weeks.map((w) => w.id);
      const allDays = await storage.getPlannerDaysByWeekIds(weekIds);
      const allEntries = await storage.getPlannerEntriesByDayIds(allDays.map((d) => d.id));
      const daysByWeek = new Map<number, typeof allDays>();
      for (const day of allDays) {
        const list = daysByWeek.get(day.weekId) ?? [];
        list.push(day);
        daysByWeek.set(day.weekId, list);
      }
      const entriesByDay = new Map<number, typeof allEntries>();
      for (const entry of allEntries) {
        const list = entriesByDay.get(entry.dayId) ?? [];
        list.push(entry);
        entriesByDay.set(entry.dayId, list);
      }
      const result = weeks.map((week) => ({
        ...week,
        days: (daysByWeek.get(week.id) ?? []).map((day) => ({
          ...day,
          entries: entriesByDay.get(day.id) ?? [],
        })),
      }));
      res.json(result);
    } catch (err) {
      console.error("Error fetching full planner:", err);
      res.status(500).json({ message: "Failed to fetch planner" });
    }
  });

  // RM4 — Planner Ready Meal Library: the member's previously added ready meals
  // (their existing `meals` identities), ordered most-recently-planned then
  // most-frequently-used, for one-tap reuse in the Planner. Read-only.
  app.get("/api/planner/ready-meal-library", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      res.json(await storage.getReadyMealLibrary(req.user!.id));
    } catch (err) {
      console.error("Error fetching ready meal library:", err);
      res.status(500).json({ message: "Failed to fetch ready meal library" });
    }
  });

  app.get("/api/products/barcode/:barcode", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    const userId = (req.user as any)?.id ?? null;

    async function logBarcodeEvent(opts: {
      barcode: string;
      status: string;
      httpStatus: number;
      offProductCode?: string | null;
      offProductName?: string | null;
      failureReason?: string | null;
      requestUrl?: string | null;
    }) {
      try {
        await pool.query(
          `INSERT INTO barcode_lookup_events
             (user_id, barcode, lookup_source, status, http_status, off_product_code, off_product_name, failure_reason, request_url)
           VALUES ($1, $2, 'off', $3, $4, $5, $6, $7, $8)`,
          [
            userId,
            opts.barcode,
            opts.status,
            opts.httpStatus,
            opts.offProductCode ?? null,
            opts.offProductName ?? null,
            opts.failureReason ?? null,
            opts.requestUrl ?? null,
          ]
        );
      } catch (logErr) {
        console.error("[BARCODE-LOG] Failed to write barcode_lookup_events:", logErr);
      }
    }

    const rawBarcode = req.params.barcode.trim();
    const includeRegulatoryInScoring = req.query.includeRegulatoryInScoring !== 'false';

    console.log(`[BARCODE-SCAN] attempt barcode=${rawBarcode} user=${userId}`);

    if (!rawBarcode || !/^\d{8,14}$/.test(rawBarcode)) {
      console.warn(`[BARCODE-SCAN] invalid format barcode=${rawBarcode}`);
      await logBarcodeEvent({ barcode: rawBarcode || 'EMPTY', status: 'invalid_format', httpStatus: 400, failureReason: 'Barcode did not match \\d{8,14}' });
      return res.status(400).json({ message: "Invalid barcode format" });
    }

    // If a 12-digit barcode arrives (UPC-A), also try the 13-digit EAN-13
    // equivalent (leading zero prepended). OFF stores all products under their
    // canonical EAN-13 code, so a raw UPC-A lookup will always miss.
    const barcode = rawBarcode.length === 12 ? '0' + rawBarcode : rawBarcode;
    if (barcode !== rawBarcode) {
      console.log(`[BARCODE-SCAN] UPC-A→EAN-13 expansion: "${rawBarcode}" → "${barcode}"`);
    }

    console.log(`[SCAN-BACKEND] received="${rawBarcode}" normalised="${barcode}" sent_to_off="${barcode}"`);

    const OFF_FIELDS = 'code,product_name,product_name_en,brands,image_front_url,image_url,ingredients_text,ingredients_text_en,nutriments,nova_group,categories_tags,nutriscore_grade,countries_tags,stores_tags,stores,purchase_places_tags';
    const offUrl = `https://world.openfoodfacts.org/api/v0/product/${barcode}.json?fields=${OFF_FIELDS}`;

    try {
      const response = await axios.get(offUrl, {
        timeout: 15000,
        headers: { 'User-Agent': 'TheHealthyApples/1.0 (+https://thehealthyapples.com; support@thehealthyapples.com)' },
      });

      const offHttpStatus = response.status;
      const offStatus = response.data?.status ?? 'no_data';
      const offCode = response.data?.product?.code ?? 'none';
      const offNameFinal = response.data?.product?.product_name ?? response.data?.product?.product_name_en ?? 'none';
      console.log(`[SCAN-OFF] http_status=${offHttpStatus} off_status=${offStatus} code="${offCode}" name="${offNameFinal}"`);

      if (!response.data || response.data.status !== 1 || !response.data.product) {
        console.warn(`[BARCODE-SCAN] OFF miss barcode=${barcode} off_status=${response.data?.status ?? 'no_data'}`);
        await logBarcodeEvent({ barcode, status: 'not_found_off', httpStatus: 404, failureReason: 'OFF returned status!=1 or no product', requestUrl: offUrl });
        return res.status(404).json({ message: "Product not found", scanStatus: 'not_found_off' });
      }

      const p = response.data.product;
      // offCode and offNameFinal already declared above from response.data — reuse below

      // Determine ingredient confidence for this barcode scan.
      //
      // Hard-block ONLY when the product is positively identified as non-English
      // (non-ASCII character density ≥ 2, or known German/French/Dutch lexical
      // markers). This is the only case we should return a 404.
      //
      // When the language check is inconclusive (e.g. "Free range eggs" — too
      // short to score confidently, but no negative signals), we return the
      // product with scanConfidence:"low" rather than silently 404-ing. This
      // prevents false negatives on simple whole foods.
      const ingredTextForLangCheck = p.ingredients_text_en || p.ingredients_text || '';
      const nonAsciiDensity = (ingredTextForLangCheck.match(/[àáâäæãåçćèéêëîïíìłńñôöòóœøśšûüùúÿžżÄÖÜß]/g) || []).length;
      const isConfirmedNonEnglish = nonAsciiDensity >= 2 || isLikelyNonEnglishIngredients(ingredTextForLangCheck);

      if (isConfirmedNonEnglish) {
        console.warn(`[BARCODE-SCAN] lang-filter BLOCKED barcode=${barcode} off_name="${offNameFinal}" non_ascii=${nonAsciiDensity} text="${ingredTextForLangCheck.slice(0,80)}"`);
        await logBarcodeEvent({ barcode, status: 'lang_filtered', httpStatus: 404, offProductCode: offCode, offProductName: offNameFinal, failureReason: 'Confirmed non-English: non-ASCII density or foreign lexical markers', requestUrl: offUrl });
        return res.status(404).json({ message: "Product not found", scanStatus: 'lang_blocked' });
      }

      const passesFullEnglishCheck = hasEnglishIngredients(p);
      const scanConfidence: 'high' | 'low' = passesFullEnglishCheck ? 'high' : 'low';

      if (scanConfidence === 'low') {
        console.log(`[BARCODE-SCAN] lang-filter LOW-CONFIDENCE barcode=${barcode} off_name="${offNameFinal}" text_len=${ingredTextForLangCheck.length} — returning product with warning`);
      }

      const ingredientsText = p.ingredients_text_en || p.ingredients_text || '';
      const analysis = ingredientsText ? analyzeProduct(ingredientsText, p.nutriments || null, p.nova_group || null) : null;
      const allAdditives = await storage.getAllAdditives();
      const upfAnalysis = ingredientsText && analysis ? analyzeProductUPF(ingredientsText, allAdditives, analysis.healthScore, {
        productName: p.product_name || p.product_name_en || '',
        categoriesTags: p.categories_tags || [],
        novaGroup: p.nova_group || null,
      }, analysis.ingredients, !includeRegulatoryInScoring) : null;

      const countriesTags: string[] = p.countries_tags || [];
      const isUK = countriesTags.some((c: string) => c === 'en:united-kingdom' || c === 'en:uk');

      const rawStores: string[] = [
        ...(p.stores_tags || []),
        ...(p.purchase_places_tags || []),
        ...((p.stores || '').split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean)),
      ];
      const barcodeRetail = enrichRetailData({
        storeTags: rawStores,
        brand: p.brands,
        categoryTags: p.categories_tags || [],
        barcode: p.code || barcode,
      });

      const product = {
        barcode: p.code || barcode,
        product_name: p.product_name || p.product_name_en || 'Unknown Product',
        brand: p.brands || null,
        image_url: p.image_front_url || p.image_url || null,
        ingredients_text: ingredientsText || null,
        nova_group: p.nova_group || (analysis?.novaGroup ?? null),
        nutriscore_grade: p.nutriscore_grade || null,
        categories_tags: p.categories_tags || [],
        isUK,
        nutriments: p.nutriments ? {
          calories: p.nutriments['energy-kcal_100g']?.toString() || null,
          protein: p.nutriments.proteins_100g?.toString() || null,
          carbs: p.nutriments.carbohydrates_100g?.toString() || null,
          fat: p.nutriments.fat_100g?.toString() || null,
          sugar: p.nutriments.sugars_100g?.toString() || null,
          salt: p.nutriments.salt_100g?.toString() || null,
        } : null,
        nutriments_raw: p.nutriments || null,
        analysis,
        upfAnalysis: upfAnalysis ? {
          upfScore: upfAnalysis.upfScore,
          thaRating: upfAnalysis.thaRating,
          additiveCount: upfAnalysis.additiveCount,
          regulatoryCount: upfAnalysis.regulatoryCount,
          additiveMatches: upfAnalysis.additiveMatches.map(m => ({
            name: m.additive.name,
            type: m.additive.type,
            riskLevel: m.additive.riskLevel,
            description: m.additive.description,
            foundIn: m.foundIn,
            isRegulatory: m.isRegulatory,
          })),
          processingIndicators: upfAnalysis.processingIndicators,
          ingredientCount: upfAnalysis.ingredientCount,
          upfIngredientCount: upfAnalysis.upfIngredientCount,
          riskBreakdown: upfAnalysis.riskBreakdown,
          thaExplanation: buildTHAExplanation(upfAnalysis, p.nova_group || null),
          scoringExcludesRegulatory: upfAnalysis.scoringExcludesRegulatory ?? false,
        } : null,
        availableStores: barcodeRetail.availableStores,
        storeConfidence: barcodeRetail.storeConfidence,
        confirmedStores: barcodeRetail.confirmedStores,
        inferredStores: barcodeRetail.inferredStores,
      };

      console.log(`[BARCODE-SCAN] success barcode=${barcode} off_name="${offNameFinal}" confidence=${scanConfidence} tha_rating=${upfAnalysis?.thaRating ?? 'n/a'} has_ingredients=${!!ingredientsText}`);
      await logBarcodeEvent({ barcode, status: 'found', httpStatus: 200, offProductCode: offCode, offProductName: offNameFinal, requestUrl: offUrl });

      res.json({
        product: {
          ...product,
          scanConfidence,
          ...(scanConfidence === 'low' ? { scanWarning: "Ingredient data is limited for this product; THA analysis may be incomplete." } : {}),
        },
      });
    } catch (err: any) {
      const isAxiosTimeout = err?.code === 'ECONNABORTED' || err?.message?.includes('timeout');
      const isOffNotFound = err?.response?.status === 404;

      if (isOffNotFound) {
        console.warn(`[BARCODE-SCAN] OFF 404 barcode=${barcode}`);
        await logBarcodeEvent({ barcode, status: 'not_found_off', httpStatus: 404, failureReason: 'OFF API returned 404', requestUrl: offUrl });
        return res.status(404).json({ message: "Product not found", scanStatus: 'not_found_off' });
      }

      if (isAxiosTimeout) {
        console.error(`[BARCODE-SCAN] timeout barcode=${barcode} url=${offUrl}`);
        await logBarcodeEvent({ barcode, status: 'timeout', httpStatus: 504, failureReason: `Axios timeout: ${err?.message}`, requestUrl: offUrl });
        return res.status(504).json({ message: "Barcode lookup timed out", scanStatus: 'timeout' });
      }

      console.error(`[BARCODE-SCAN] error barcode=${barcode}`, err?.message ?? err);
      await logBarcodeEvent({ barcode, status: 'error', httpStatus: 500, failureReason: err?.message ?? String(err), requestUrl: offUrl });
      res.status(500).json({ message: "Failed to look up barcode", scanStatus: 'error' });
    }
  });

  app.get("/api/user/streak", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const streak = await storage.getUserStreak(req.user!.id);
      res.json(streak || { currentEliteStreak: 0, bestEliteStreak: 0, weeklyEliteCount: 0, lastEliteDate: null });
    } catch (err) {
      console.error("Error fetching streak:", err);
      res.status(500).json({ message: "Failed to fetch streak" });
    }
  });

  app.post("/api/user/streak/record", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { thaRating } = req.body;
      if (typeof thaRating !== 'number' || thaRating < 1 || thaRating > 5) {
        return res.status(400).json({ message: "Invalid thaRating" });
      }

      const userId = req.user!.id;
      const today = new Date().toISOString().split('T')[0];
      const isElite = thaRating === 5;
      const isProcessed = thaRating <= 2;

      const prefs = await storage.getUserPreferences(userId);

      if (prefs?.eliteTrackingEnabled !== false) {
        const existing = await storage.getUserStreak(userId);
        const getWeekStart = (d: Date) => {
          const day = d.getDay();
          const diff = d.getDate() - day + (day === 0 ? -6 : 1);
          return new Date(d.setDate(diff)).toISOString().split('T')[0];
        };
        const currentWeekStart = getWeekStart(new Date());

        if (isElite) {
          let newStreak = 1;
          let weeklyCount = 1;

          if (existing) {
            if (existing.lastEliteDate === today) {
              newStreak = existing.currentEliteStreak;
              weeklyCount = existing.weeklyEliteCount;
            } else {
              const lastDate = existing.lastEliteDate ? new Date(existing.lastEliteDate) : null;
              const todayDate = new Date(today);
              if (lastDate) {
                const diffDays = Math.floor((todayDate.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));
                newStreak = diffDays <= 1 ? existing.currentEliteStreak + 1 : 1;
              }
              weeklyCount = existing.weekStartDate === currentWeekStart
                ? existing.weeklyEliteCount + 1 : 1;
            }
          }

          const bestStreak = Math.max(newStreak, existing?.bestEliteStreak ?? 0);
          await storage.upsertUserStreak(userId, {
            currentEliteStreak: newStreak,
            bestEliteStreak: bestStreak,
            lastEliteDate: today,
            weeklyEliteCount: weeklyCount,
            weekStartDate: currentWeekStart,
          });
        } else if (existing) {
          const lastDate = existing.lastEliteDate ? new Date(existing.lastEliteDate) : null;
          const todayDate = new Date(today);
          if (lastDate) {
            const diffDays = Math.floor((todayDate.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));
            if (diffDays > 1) {
              await storage.upsertUserStreak(userId, {
                currentEliteStreak: 0,
                weeklyEliteCount: existing.weekStartDate === currentWeekStart ? existing.weeklyEliteCount : 0,
                weekStartDate: currentWeekStart,
              });
            }
          }
        }
      }

      if (prefs?.healthTrendEnabled !== false) {
        await storage.upsertUserHealthTrend(userId, today, thaRating, isElite, isProcessed);
      }

      const updatedStreak = await storage.getUserStreak(userId);
      res.json({
        streak: updatedStreak || { currentEliteStreak: 0, bestEliteStreak: 0, weeklyEliteCount: 0 },
        isElite,
      });
    } catch (err) {
      console.error("Error recording streak:", err);
      res.status(500).json({ message: "Failed to record streak" });
    }
  });

  app.get("/api/user/health-trends", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const days = parseInt(req.query.days as string) || 30;
      const trends = await storage.getUserHealthTrends(req.user!.id, Math.min(days, 90));
      res.json(trends);
    } catch (err) {
      console.error("Error fetching health trends:", err);
      res.status(500).json({ message: "Failed to fetch health trends" });
    }
  });

  app.get("/api/user/intelligence-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const prefs = await storage.getUserPreferences(req.user!.id);
      res.json({
        soundEnabled: prefs?.soundEnabled ?? true,
        eliteTrackingEnabled: prefs?.eliteTrackingEnabled ?? true,
        healthTrendEnabled: prefs?.healthTrendEnabled ?? true,
        barcodeScannerEnabled: prefs?.barcodeScannerEnabled ?? true,
        includeRegulatoryAdditivesInScoring: prefs?.includeRegulatoryAdditivesInScoring ?? true,
      });
    } catch (err) {
      console.error("Error fetching intelligence settings:", err);
      res.status(500).json({ message: "Failed to fetch settings" });
    }
  });

  app.patch("/api/user/intelligence-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const allowedFields = ['soundEnabled', 'eliteTrackingEnabled', 'healthTrendEnabled', 'barcodeScannerEnabled', 'includeRegulatoryAdditivesInScoring'];
      const updates: Record<string, boolean> = {};
      for (const field of allowedFields) {
        if (typeof req.body[field] === 'boolean') {
          updates[field] = req.body[field];
        }
      }
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ message: "No valid fields to update" });
      }

      const existing = await storage.getUserPreferences(req.user!.id);
      if (existing) {
        const result = await storage.upsertUserPreferences(req.user!.id, {
          ...existing,
          ...updates,
        } as any);
        res.json(result);
      } else {
        const result = await storage.upsertUserPreferences(req.user!.id, updates as any);
        res.json(result);
      }
    } catch (err) {
      console.error("Error updating intelligence settings:", err);
      res.status(500).json({ message: "Failed to update settings" });
    }
  });

  // 2026-12-01 (owner-reported) — the remembered choice behind the recipe
  // edit Save prompt's "Remember my choice" checkbox, surfaced separately in
  // Profile so it can be reviewed/changed without re-triggering the prompt.
  app.get("/api/user/meal-edit-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const prefs = await storage.getUserPreferences(req.user!.id);
      res.json({ saveBehavior: prefs?.mealEditSaveBehavior ?? "ask" });
    } catch (err) {
      console.error("Error fetching meal edit settings:", err);
      res.status(500).json({ message: "Failed to fetch settings" });
    }
  });

  const mealEditSettingsSchema = z.object({
    saveBehavior: z.enum(["ask", "overwrite", "save-as"]),
  });

  app.patch("/api/user/meal-edit-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = mealEditSettingsSchema.parse(req.body);
      const existing = await storage.getUserPreferences(req.user!.id);
      const merged = { ...(existing || {}), mealEditSaveBehavior: parsed.saveBehavior };
      const result = await storage.upsertUserPreferences(req.user!.id, merged as any);
      res.json({ saveBehavior: result.mealEditSaveBehavior });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid settings" });
      }
      console.error("Error updating meal edit settings:", err);
      res.status(500).json({ message: "Failed to update settings" });
    }
  });

  app.get("/api/user/planner-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const prefs = await storage.getUserPreferences(req.user!.id);
      res.json({
        showCalories: prefs?.plannerShowCalories ?? true,
        enableBabyMeals: prefs?.plannerEnableBabyMeals ?? false,
        enableChildMeals: prefs?.plannerEnableChildMeals ?? false,
        enableDrinks: prefs?.plannerEnableDrinks ?? false,
      });
    } catch (err) {
      console.error("Error fetching planner settings:", err);
      res.status(500).json({ message: "Failed to fetch planner settings" });
    }
  });

  const plannerSettingsSchema = z.object({
    showCalories: z.boolean().optional(),
    enableBabyMeals: z.boolean().optional(),
    enableChildMeals: z.boolean().optional(),
    enableDrinks: z.boolean().optional(),
  }).refine(data => Object.values(data).some(v => v !== undefined), {
    message: "At least one setting must be provided",
  });

  app.patch("/api/user/planner-settings", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const parsed = plannerSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0]?.message || "Invalid settings" });
      }

      const fieldMap: Record<string, string> = {
        showCalories: 'plannerShowCalories',
        enableBabyMeals: 'plannerEnableBabyMeals',
        enableChildMeals: 'plannerEnableChildMeals',
        enableDrinks: 'plannerEnableDrinks',
      };
      const updates: Record<string, boolean> = {};
      for (const [apiField, dbField] of Object.entries(fieldMap)) {
        if (parsed.data[apiField as keyof typeof parsed.data] !== undefined) {
          updates[dbField] = parsed.data[apiField as keyof typeof parsed.data] as boolean;
        }
      }

      const existing = await storage.getUserPreferences(req.user!.id);
      const merged = { ...(existing || {}), ...updates };
      const result = await storage.upsertUserPreferences(req.user!.id, merged as any);
      res.json(result);
    } catch (err) {
      console.error("Error updating planner settings:", err);
      res.status(500).json({ message: "Failed to update planner settings" });
    }
  });

  app.get("/api/user/product-history", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const history = await storage.getProductHistory(req.user!.id, Math.min(limit, 100));
      res.json(history);
    } catch (err) {
      console.error("Error fetching product history:", err);
      res.status(500).json({ message: "Failed to fetch product history" });
    }
  });

  app.post("/api/user/product-history", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { barcode, productName, brand, imageUrl, novaGroup, nutriscoreGrade, thaRating, upfScore, healthScore, source } = req.body;
      if (!productName) return res.status(400).json({ message: "productName is required" });
      const result = await storage.addProductHistory(req.user!.id, {
        barcode: barcode || null,
        productName,
        brand: brand || null,
        imageUrl: imageUrl || null,
        novaGroup: novaGroup ?? null,
        nutriscoreGrade: nutriscoreGrade || null,
        thaRating: thaRating ?? null,
        upfScore: upfScore ?? null,
        healthScore: healthScore ?? null,
        scannedAt: new Date().toISOString(),
        source: source || "search",
      });
      res.json(result);
    } catch (err) {
      console.error("Error saving product history:", err);
      res.status(500).json({ message: "Failed to save product history" });
    }
  });

  app.delete("/api/user/product-history/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.deleteProductHistory(req.user!.id, parseInt(req.params.id));
      res.json({ success: true });
    } catch (err) {
      console.error("Error deleting product history:", err);
      res.status(500).json({ message: "Failed to delete product history" });
    }
  });

  app.delete("/api/user/product-history", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.clearProductHistory(req.user!.id);
      res.json({ success: true });
    } catch (err) {
      console.error("Error clearing product history:", err);
      res.status(500).json({ message: "Failed to clear product history" });
    }
  });

  app.get("/api/freezer", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const items = await storage.getFreezerMeals(req.user!.id);
      res.json(items);
    } catch (err) {
      console.error("Error getting freezer meals:", err);
      res.status(500).json({ message: "Failed to get freezer meals" });
    }
  });

  app.post("/api/freezer", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      // CONV1 P6 / BEH-6 — `frozenDate` is omitted from the accepted body and
      // stamped by the write funnel from the household's own clock (HT12: the
      // device may supply the instant, never the day). Zod strips it, so a client
      // that still sends its UTC guess is not broken — it is simply not believed.
      const data = insertFreezerMealSchema.omit({ frozenDate: true }).parse(req.body);
      const meal = await storage.getMeal(data.mealId);
      if (!meal) return res.status(404).json({ message: "Meal not found" });
      if (meal.userId !== req.user!.id && !meal.isSystemMeal) return res.status(404).json({ message: "Meal not found" });
      if (!meal.isFreezerEligible) return res.status(400).json({ message: "This meal is not marked as freezer eligible" });
      const totalPortions = data.totalPortions ?? 1;
      const remainingPortions = data.remainingPortions ?? totalPortions;
      if (!Number.isInteger(totalPortions) || totalPortions < 1 || !Number.isInteger(remainingPortions) || remainingPortions < 1 || remainingPortions > totalPortions) {
        return res.status(400).json({ message: "Freezer portions must be positive person servings" });
      }
      const item = await storage.addFreezerMeal(req.user!.id, { ...data, totalPortions, remainingPortions });
      res.json(item);

      const _fzUserId = req.user!.id;
      const _fzMealId = data.mealId;
      getHouseholdForUser(_fzUserId).then(hid =>
        logProductEvent({ eventType: EventTypes.MEAL_FROZEN, userId: _fzUserId, householdId: hid, mealId: _fzMealId })
      ).catch(() => {});
    } catch (err) {
      console.error("Error adding freezer meal:", err);
      res.status(500).json({ message: "Failed to add freezer meal" });
    }
  });

  app.patch("/api/freezer/:id/use-portion", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getFreezerMeal(id);
      if (!existing) return res.status(404).json({ message: "Freezer meal not found or empty" });
      const householdId = await getHouseholdForUser(req.user!.id);
      if (existing.householdId !== householdId) return res.status(403).json({ message: "Access denied" });
      const result = await storage.useFreezerMealPortion(id);
      if (!result) return res.status(404).json({ message: "Freezer meal not found or empty" });
      res.json(result);
    } catch (err) {
      console.error("Error using freezer portion:", err);
      res.status(500).json({ message: "Failed to use freezer portion" });
    }
  });

  app.patch("/api/freezer/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getFreezerMeal(id);
      if (!existing) return res.status(404).json({ message: "Freezer meal not found" });
      const householdId = await getHouseholdForUser(req.user!.id);
      if (existing.householdId !== householdId) return res.status(403).json({ message: "Access denied" });
      const { remainingPortions } = req.body;
      const result = await storage.updateFreezerMealPortions(id, remainingPortions);
      if (!result) return res.status(404).json({ message: "Freezer meal not found" });
      res.json(result);
    } catch (err) {
      console.error("Error updating freezer meal:", err);
      res.status(500).json({ message: "Failed to update freezer meal" });
    }
  });

  app.delete("/api/freezer/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getFreezerMeal(id);
      if (!existing) return res.status(404).json({ message: "Freezer meal not found" });
      const householdId = await getHouseholdForUser(req.user!.id);
      if (existing.householdId !== householdId) return res.status(403).json({ message: "Access denied" });
      await storage.deleteFreezerMeal(id);
      res.json({ success: true });
    } catch (err) {
      console.error("Error deleting freezer meal:", err);
      res.status(500).json({ message: "Failed to delete freezer meal" });
    }
  });

  app.patch("/api/meals/:id/freezer-eligible", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { eligible } = req.body;
      const result = await storage.updateMealFreezerEligible(parseInt(req.params.id), eligible);
      if (!result) return res.status(404).json({ message: "Meal not found" });
      res.json(result);
    } catch (err) {
      console.error("Error updating freezer eligibility:", err);
      res.status(500).json({ message: "Failed to update freezer eligibility" });
    }
  });

  app.get("/api/freezer/by-meal/:mealId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const items = await storage.getFreezerMealsByMealId(req.user!.id, parseInt(req.params.mealId));
      res.json(items);
    } catch (err) {
      console.error("Error getting freezer meals by meal:", err);
      res.status(500).json({ message: "Failed to get freezer meals" });
    }
  });

  app.post("/api/admin/import-global-meals", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = await storage.getUser(req.user!.id);
    if (!isAdmin(user)) return res.status(403).json({ message: "Admin access required" });
    try {
      const limits = req.body?.limits || undefined;
      const results = await importGlobalMeals(limits);
      res.json({ success: true, results });
    } catch (err) {
      console.error("Error importing global meals:", err);
      res.status(500).json({ message: "Failed to import global meals" });
    }
  });

  // ── Template Library (user-facing) ─────────────────────────────────────────

  app.get("/api/plan-templates/library", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user!;
      const tier = hasPremiumAccess(user) ? "premium" : "free";
      const [globalTemplates, myTemplates] = await Promise.all([
        storage.getPublishedGlobalTemplates(tier),
        storage.getUserPrivateTemplates(user.id),
      ]);
      res.json({ globalTemplates, myTemplates });
    } catch (err) {
      console.error("[Templates] library error:", err);
      res.status(500).json({ message: "Failed to fetch template library" });
    }
  });

  app.get("/api/plan-templates/mine", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const templates = await storage.getUserPrivateTemplates(req.user!.id);
      res.json(templates);
    } catch (err) {
      console.error("[Templates] mine list error:", err);
      res.status(500).json({ message: "Failed to fetch your templates" });
    }
  });

  app.post("/api/plan-templates/mine", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user!;
      // BUS2A — converged onto the plan catalogue. The ceiling was previously
      // `process.env.MAX_PRIVATE_TEMPLATES_FREE || "4"`: the free plan's own
      // limit was settable by an environment variable with no review, and was
      // written down nowhere a person could read. Same number (4), one owner.
      // The count is only fetched when a ceiling actually exists, so plans with
      // no limit do not pay for a query that cannot change the answer.
      const templateCeiling = limitFor(
        entitlementsFromUser(user),
        "max-private-plan-templates",
      );
      if (templateCeiling !== null) {
        const count = await storage.countUserPrivateTemplates(user.id);
        if (count >= templateCeiling) {
          return res.status(403).json({
            message: `Free plan limit is ${templateCeiling} saved templates. Upgrade to Premium for unlimited.`,
          });
        }
      }
      const { name, season, description } = z.object({
        name: z.string().min(1),
        season: z.string().optional(),
        description: z.string().optional(),
      }).parse(req.body);

      const template = await storage.createPrivateTemplate(user.id, { name, season, description });
      const { itemCount } = await storage.snapshotPlannerToTemplate(template.id, user.id);
      res.status(201).json({ id: template.id, name: template.name, itemCount });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Templates] create mine error:", err);
      res.status(500).json({ message: "Failed to save template" });
    }
  });

  app.put("/api/plan-templates/mine/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const userId = req.user!.id;
      const { name, season, description } = z.object({
        name: z.string().min(1).optional(),
        season: z.string().optional(),
        description: z.string().optional(),
      }).parse(req.body);

      const template = await storage.getTemplateWithItems(req.params.id);
      if (!template || template.ownerUserId !== userId) return res.status(404).json({ message: "Template not found" });

      const updated = await storage.updateTemplateMetadata(req.params.id, { name, season, description });
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Templates] update mine error:", err);
      res.status(500).json({ message: "Failed to update template" });
    }
  });

  app.post("/api/plan-templates/mine/:id/snapshot-from-planner", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const userId = req.user!.id;
      const template = await storage.getTemplateWithItems(req.params.id);
      if (!template || template.ownerUserId !== userId) return res.status(404).json({ message: "Template not found" });

      const { itemCount } = await storage.snapshotPlannerToTemplate(req.params.id, userId);
      res.json({ itemCount });
    } catch (err) {
      console.error("[Templates] re-snapshot mine error:", err);
      res.status(500).json({ message: "Failed to snapshot planner into template" });
    }
  });

  app.delete("/api/plan-templates/mine/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.deletePrivateTemplate(req.params.id, req.user!.id);
      res.sendStatus(204);
    } catch (err: any) {
      if (err?.message?.includes("not found")) return res.status(404).json({ message: "Template not found" });
      console.error("[Templates] delete mine error:", err);
      res.status(500).json({ message: "Failed to delete template" });
    }
  });

  app.post("/api/plan-templates/:id/import", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const user = req.user!;
      const templateId = req.params.id;
      const { scope, weekNumber, dayOfWeek, mealSlot, mode } = z.object({
        scope: z.enum(["all", "week", "day", "meal"]),
        weekNumber: z.number().int().min(1).max(6).optional(),
        dayOfWeek: z.number().int().min(1).max(7).optional(),
        mealSlot: z.enum(["breakfast", "lunch", "dinner"]).optional(),
        mode: z.enum(["replace", "keep"]).default("replace"),
      }).parse(req.body);

      const template = await storage.getTemplateWithItems(templateId);
      if (!template) return res.status(404).json({ message: "Template not found" });

      if (template.ownerUserId === null || template.ownerUserId === undefined) {
        if (template.status !== "published" && !isAdmin(user)) {
          return res.status(404).json({ message: "Template not found" });
        }
        // BUS2A — names the capability being protected rather than the tier.
        // The explicit isAdmin bypass stays at the call site, visibly, because
        // an operator bypass is a fact about a role and never about a plan.
        if (template.isPremium && !hasFeatureAccess(user, "premium-meal-templates") && !isAdmin(user)) {
          return res.status(403).json({ message: "Premium required to import this plan" });
        }
      } else {
        if (template.ownerUserId !== user.id && !isAdmin(user)) {
          return res.status(403).json({ message: "Access denied" });
        }
      }

      if ((scope === "week" || scope === "day" || scope === "meal") && weekNumber === undefined) {
        return res.status(400).json({ message: "weekNumber required for this scope" });
      }
      if ((scope === "day" || scope === "meal") && dayOfWeek === undefined) {
        return res.status(400).json({ message: "dayOfWeek required for this scope" });
      }
      if (scope === "meal" && !mealSlot) {
        return res.status(400).json({ message: "mealSlot required for this scope" });
      }

      const result = await storage.importTemplateItems(user.id, templateId, { type: scope, weekNumber, dayOfWeek, mealSlot }, mode);
      res.json({ templateName: template.name, ...result });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Templates] import error:", err);
      res.status(500).json({ message: "Failed to import template" });
    }
  });

  // ── Template Sharing ────────────────────────────────────────────────────────

  app.post("/api/plan-templates/mine/:id/share", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user!;
    const templateId = req.params.id;
    try {
      // BUS2A — converged. This block previously re-derived the tier by hand
      // (`tier === "premium" || tier === "friends_family"`), a copy of
      // server/lib/access.ts's rule living in a route handler, and compared
      // against the integer literal 1. Both now come from the plan catalogue.
      const shareCeiling = limitFor(entitlementsFromUser(user), "max-shared-plans");
      if (shareCeiling !== null) {
        const sharedCount = await storage.countSharedTemplates(user.id);
        const templates = await storage.getUserPrivateTemplates(user.id);
        const thisTemplate = templates.find(t => t.id === templateId);
        const alreadyShared = thisTemplate?.visibility === "shared";
        if (!alreadyShared && sharedCount >= shareCeiling) {
          return res.status(403).json({
            message: `Free accounts can share ${shareCeiling} plan at a time. Upgrade to Premium to share more.`,
          });
        }
      }
      const token = await storage.sharePlanTemplate(templateId, user.id);
      const url = `${req.protocol}://${req.get("host")}/shared/${token}`;
      res.json({ shareToken: token, url });
    } catch (err: any) {
      if (err?.message?.includes("not found")) return res.status(404).json({ message: "Template not found" });
      console.error("[Templates] share error:", err);
      res.status(500).json({ message: "Failed to share template" });
    }
  });

  app.post("/api/plan-templates/mine/:id/unshare", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      await storage.unsharePlanTemplate(req.params.id, req.user!.id);
      res.sendStatus(200);
    } catch (err: any) {
      if (err?.message?.includes("not found")) return res.status(404).json({ message: "Template not found" });
      console.error("[Templates] unshare error:", err);
      res.status(500).json({ message: "Failed to unshare template" });
    }
  });

  app.get("/api/shared/:token", async (req, res) => {
    try {
      const result = await storage.getSharedTemplate(req.params.token);
      if (!result) return res.status(404).json({ message: "Shared plan not found" });

      const { template, items } = result;
      res.json({
        id: template.id,
        name: template.name,
        description: template.description,
        season: template.season,
        items,
      });
    } catch (err) {
      console.error("[Templates] get shared error:", err);
      res.status(500).json({ message: "Failed to load shared plan" });
    }
  });

  // ── Admin Template Management ────────────────────────────────────────────────

  app.get("/api/admin/plan-templates", assertAdmin, async (req, res) => {
    try {
      const templates = await storage.getAllGlobalTemplatesAdmin();
      res.json(templates);
    } catch (err) {
      console.error("[AdminTemplates] list error:", err);
      res.status(500).json({ message: "Failed to fetch templates" });
    }
  });

  app.post("/api/admin/plan-templates", assertAdmin, async (req, res) => {
    try {
      const { name, season, description } = z.object({
        name: z.string().min(1),
        season: z.string().optional(),
        description: z.string().optional(),
      }).parse(req.body);

      const template = await storage.createGlobalTemplate({ name, season, description, createdBy: req.user!.id });
      res.status(201).json(template);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[AdminTemplates] create error:", err);
      res.status(500).json({ message: "Failed to create template" });
    }
  });

  app.put("/api/admin/plan-templates/:id", assertAdmin, async (req, res) => {
    try {
      const id = req.params.id as string;
      const template = await storage.getTemplateWithItems(id);
      if (!template || template.ownerUserId !== null) return res.status(404).json({ message: "Template not found" });
      if (template.status === "archived") return res.status(400).json({ message: "Cannot edit an archived template" });

      const { name, season, description } = z.object({
        name: z.string().min(1).optional(),
        season: z.string().optional(),
        description: z.string().optional(),
      }).parse(req.body);

      const updated = await storage.updateTemplateMetadata(id, { name, season, description });
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[AdminTemplates] update error:", err);
      res.status(500).json({ message: "Failed to update template" });
    }
  });

  app.post("/api/admin/plan-templates/:id/publish", assertAdmin, async (req, res) => {
    try {
      const id = req.params.id as string;
      const template = await storage.getTemplateWithItems(id);
      if (!template || template.ownerUserId !== null) return res.status(404).json({ message: "Template not found" });

      const updated = await storage.setGlobalTemplateStatus(id, "published", new Date());
      res.json(updated);
    } catch (err) {
      console.error("[AdminTemplates] publish error:", err);
      res.status(500).json({ message: "Failed to publish template" });
    }
  });

  app.post("/api/admin/plan-templates/:id/archive", assertAdmin, async (req, res) => {
    try {
      const id = req.params.id as string;
      const template = await storage.getTemplateWithItems(id);
      if (!template || template.ownerUserId !== null) return res.status(404).json({ message: "Template not found" });
      if (template.isDefault) {
        return res.status(400).json({ message: "Cannot archive the Standard template while it is the default. Set another published template as default first." });
      }
      const updated = await storage.setGlobalTemplateStatus(id, "archived", null);
      res.json(updated);
    } catch (err) {
      console.error("[AdminTemplates] archive error:", err);
      res.status(500).json({ message: "Failed to archive template" });
    }
  });

  app.post("/api/admin/plan-templates/:id/restore", assertAdmin, async (req, res) => {
    try {
      const id = req.params.id as string;
      const template = await storage.getTemplateWithItems(id);
      if (!template || template.ownerUserId !== null) return res.status(404).json({ message: "Template not found" });

      const updated = await storage.setGlobalTemplateStatus(id, "draft");
      res.json(updated);
    } catch (err) {
      console.error("[AdminTemplates] restore error:", err);
      res.status(500).json({ message: "Failed to restore template" });
    }
  });

  app.post("/api/admin/plan-templates/:id/snapshot-from-planner", assertAdmin, async (req, res) => {
    try {
      const id = req.params.id as string;
      const template = await storage.getTemplateWithItems(id);
      if (!template || template.ownerUserId !== null) return res.status(404).json({ message: "Template not found" });

      const { itemCount } = await storage.snapshotPlannerToTemplate(id, req.user!.id);
      console.log(`[AdminTemplates] snapshot: template="${template.name}", itemCount=${itemCount}`);
      res.json({ itemCount });
    } catch (err) {
      console.error("[AdminTemplates] snapshot error:", err);
      res.status(500).json({ message: "Failed to snapshot planner into template" });
    }
  });

  // Plan template routes (backwards-compatible)
  app.get("/api/plan-templates/default", async (req, res) => {
    try {
      const template = await storage.getDefaultTemplate();
      if (!template) return res.status(404).json({ message: "No default template found" });
      res.json({ id: template.id, name: template.name, description: template.description, itemCount: template.items.length });
    } catch (err) {
      console.error("[PlanTemplates] getDefault error:", err);
      res.status(500).json({ message: "Failed to fetch default template" });
    }
  });

  app.get("/api/plan-templates/:id", async (req, res) => {
    try {
      const template = await storage.getTemplateWithItems(req.params.id);
      if (!template) return res.status(404).json({ message: "Template not found" });
      res.json(template);
    } catch (err) {
      console.error("[PlanTemplates] getById error:", err);
      res.status(500).json({ message: "Failed to fetch template" });
    }
  });

  app.post("/api/plan-templates/:id/apply", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const userId = req.user!.id;
    const templateId = req.params.id;
    const mode = req.query.mode === "keep" ? "keep" : "replace";

    try {
      const template = await storage.getTemplateWithItems(templateId);
      if (!template) return res.status(404).json({ message: "Template not found" });

      console.log(`[PlanTemplates] apply: user=${userId}, template="${template.name}", mode=${mode}, items=${template.items.length}`);

      // Ensure planner weeks/days exist for user (idempotent)
      const weeks = await storage.createPlannerWeeks(userId);

      // Build lookup map: `${weekNumber}:${plannerDayOfWeek}` → dayId
      // Template dayOfWeek 1-7 (Mon=1, Sun=7) → Planner dayOfWeek 0-6 (Sun=0, Mon=1, Sat=6)
      // Conversion: plannerDay = templateDay % 7
      const dayIdMap = new Map<string, number>();
      const allDayIds: number[] = [];
      for (const week of weeks) {
        const days = await storage.getPlannerDays(week.id);
        for (const day of days) {
          dayIdMap.set(`${week.weekNumber}:${day.dayOfWeek}`, day.id);
          allDayIds.push(day.id);
        }
      }

      // Preload all existing entries in one query
      const existingEntries = await storage.getPlannerEntriesByDayIds(allDayIds);
      const occupiedSlots = new Set(
        existingEntries.map(e => `${e.dayId}:${e.mealType}:${e.audience}`)
      );

      // SYSTEM-PATH PROFILE COMPLIANCE GATE: template apply places THA-chosen meals,
      // so each meal must respect the user's Profile diet + household hard restrictions.
      // Resolved once; inactive (skipped) for unrestricted users so behaviour is unchanged.
      const complianceCtx = await resolvePlannerComplianceContext(storage, userId);
      const complianceActive = isComplianceActive(complianceCtx);

      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let skippedNonCompliant = 0;

      for (const item of template.items) {
        const plannerDayOfWeek = item.dayOfWeek % 7;
        const dayId = dayIdMap.get(`${item.weekNumber}:${plannerDayOfWeek}`);

        if (dayId === undefined) {
          console.warn(`[PlanTemplates] no day found for W${item.weekNumber}D${item.dayOfWeek}`);
          skippedCount++;
          continue;
        }

        const slotKey = `${dayId}:${item.mealSlot}:adult`;
        const hasExisting = occupiedSlots.has(slotKey);

        if (mode === "keep" && hasExisting) {
          skippedCount++;
          continue;
        }

        // Skip non-compliant meals; preserve existing compliant imports.
        if (complianceActive) {
          const meal = await storage.getMeal(item.mealId);
          const result = meal
            ? isMealCompliantForUser(meal, complianceCtx)
            : { compliant: false, reason: "meal-not-found" };
          if (!result.compliant) {
            console.log(`[PlanTemplates] skipped non-compliant meal id=${item.mealId} (${result.reason})`);
            skippedCount++;
            skippedNonCompliant++;
            continue;
          }
        }

        await storage.upsertPlannerEntry(dayId, item.mealSlot, "adult", item.mealId);

        if (hasExisting) {
          updatedCount++;
        } else {
          createdCount++;
          occupiedSlots.add(slotKey);
        }
      }

      console.log(`[PlanTemplates] apply done: created=${createdCount}, updated=${updatedCount}, skipped=${skippedCount} (nonCompliant=${skippedNonCompliant})`);
      res.json({ templateName: template.name, createdCount, updatedCount, skippedCount, skippedNonCompliant });
    } catch (err) {
      console.error("[PlanTemplates] apply error:", err);
      res.status(500).json({ message: "Failed to apply template" });
    }
  });

  // GET /api/admin/meals/export?source=web|custom|all&format=csv|json
  // Guard: authenticated + isBetaUser (same as other admin endpoints)
  // source=web  → meals with a sourceUrl (imported from the web)
  // source=custom → user-created meals with no sourceUrl and not system meals
  // source=all (default) → every meal in the database
  // format=csv (default) → text/csv download; format=json → JSON array
  app.get("/api/admin/meals/export", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = await storage.getUser(req.user!.id);
    if (!isAdmin(user)) return res.status(403).json({ message: "Admin access required" });

    const rawSource = req.query.source as string | undefined;
    const source = rawSource === "web" || rawSource === "custom" ? rawSource : "all";
    const format = req.query.format === "json" ? "json" : "csv";

    try {
      const rows = await storage.getMealsExport(source);

      if (format === "json") {
        return res.json(rows);
      }

      // CSV output
      const escape = (v: string | null | undefined) => {
        if (v == null) return "";
        const s = String(v);
        return s.includes(",") || s.includes('"') || s.includes("\n")
          ? `"${s.replace(/"/g, '""')}"`
          : s;
      };
      const header = "id,name,source,source_url,user_id,created_at";
      const lines = rows.map(r =>
        [r.id, escape(r.name), escape(r.mealSourceType), escape(r.sourceUrl), r.userId, r.createdAt.toISOString()].join(",")
      );
      const csv = [header, ...lines].join("\n");

      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="meals-export-${source}-${Date.now()}.csv"`);
      return res.send(csv);
    } catch (err) {
      console.error("[Admin] meals export error:", err);
      res.status(500).json({ message: "Export failed" });
    }
  });

  app.get("/api/admin/import-status", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = await storage.getUser(req.user!.id);
    if (!isAdmin(user)) return res.status(403).json({ message: "Admin access required" });
    try {
      const status = await getImportStatus();
      res.json(status);
    } catch (err) {
      console.error("Error getting import status:", err);
      res.status(500).json({ message: "Failed to get import status" });
    }
  });

  // ── Admin User Management ────────────────────────────────────────────────────

  app.get("/api/admin/activity", assertAdmin, async (req, res) => {
    const result = await fetchBridgeActivity();
    if (result.ok) {
      res.json(result.data);
    } else {
      res.status(502).json({ message: result.error });
    }
  });

  app.get("/api/admin/users", assertAdmin, async (req, res) => {
    try {
      const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
      const limit = Math.min(parseInt(String(req.query.limit || "25"), 10) || 25, 100);
      const offset = parseInt(String(req.query.offset || "0"), 10) || 0;

      const result = await storage.searchUsers(query, limit, offset);

      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "USER_SEARCH",
        metadata: { queryLength: query.length, resultCount: result.total },
      });

      res.json({ users: result.users, total: result.total, limit, offset });
    } catch (err) {
      console.error("[AdminUsers] search error:", err);
      res.status(500).json({ message: "Failed to search users" });
    }
  });

  app.put("/api/admin/users/:id/subscription", assertAdmin, async (req, res) => {
    try {
      const targetId = parseInt(String(req.params.id), 10);
      if (isNaN(targetId)) return res.status(400).json({ message: "Invalid user id" });

      const { subscriptionTier } = z.object({
        subscriptionTier: z.enum(["free", "premium", "friends_family"]),
      }).parse(req.body);

      const currentUser = await storage.getUser(targetId);
      if (!currentUser) return res.status(404).json({ message: "User not found" });

      const oldTier = currentUser.subscriptionTier;
      const updated = await storage.setUserSubscriptionTier(targetId, subscriptionTier);

      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "SET_SUBSCRIPTION_TIER",
        targetUserId: targetId,
        metadata: { oldTier, newTier: subscriptionTier },
      });

      console.log(`[AdminUsers] tier change: admin=${req.user!.id}, target=${targetId}, ${oldTier} → ${subscriptionTier}`);

      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[AdminUsers] tier update error:", err);
      res.status(500).json({ message: "Failed to update subscription tier" });
    }
  });

  app.post("/api/admin/users/:id/reset-password", assertAdmin, async (req, res) => {
    try {
      const targetId = parseInt(String(req.params.id), 10);
      if (isNaN(targetId)) return res.status(400).json({ message: "Invalid user id" });

      if (targetId === req.user!.id) {
        return res.status(400).json({ message: "Admins cannot reset their own password via this endpoint" });
      }

      const { newPassword } = z.object({
        newPassword: z.string().min(8, "Password must be at least 8 characters"),
      }).parse(req.body);

      const targetUser = await storage.getUser(targetId);
      if (!targetUser) return res.status(404).json({ message: "User not found" });

      const hashed = await hashPassword(newPassword);
      await storage.updatePassword(targetId, hashed);

      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "ADMIN_RESET_PASSWORD",
        targetUserId: targetId,
        metadata: {},
      });

      console.log(`[AdminUsers] password reset: admin=${req.user!.id}, target=${targetId}`);
      res.sendStatus(200);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[AdminUsers] reset-password error:", err);
      res.status(500).json({ message: "Failed to reset password" });
    }
  });

  app.post("/api/admin/users/:id/run-onboarding", assertAdmin, async (req, res) => {
    try {
      const targetId = parseInt(String(req.params.id), 10);
      if (isNaN(targetId)) return res.status(400).json({ message: "Invalid user id" });

      const targetUser = await storage.getUser(targetId);
      if (!targetUser) return res.status(404).json({ message: "User not found" });

      await storage.resetOnboarding(targetId);

      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "ADMIN_RUN_ONBOARDING",
        targetUserId: targetId,
        metadata: {},
      });

      console.log(`[AdminUsers] run-onboarding: admin=${req.user!.id}, target=${targetId}`);
      res.sendStatus(200);
    } catch (err) {
      console.error("[AdminUsers] run-onboarding error:", err);
      res.status(500).json({ message: "Failed to reset onboarding" });
    }
  });

  // ── Admin: account diagnostics + repair ─────────────────────────────────────
  app.get("/api/admin/users/:id/diagnostics", assertAdmin, async (req, res) => {
    try {
      const targetId = parseInt(String(req.params.id), 10);
      if (isNaN(targetId)) return res.status(400).json({ message: "Invalid user id" });

      const user = await storage.getUser(targetId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const member = await db.query.householdMembers.findFirst({
        where: and(eq(householdMembers.userId, targetId), eq(householdMembers.status, "active")),
      });

      res.json({
        userId: user.id,
        username: user.username,
        subscriptionTier: user.subscriptionTier ?? "free",
        onboardingCompleted: user.onboardingCompleted,
        isDemo: user.isDemo,
        role: user.role,
        hasActiveHousehold: !!member,
        householdId: member?.householdId ?? null,
      });
    } catch (err) {
      console.error("[AdminUsers] diagnostics error:", err);
      res.status(500).json({ message: "Failed to fetch diagnostics" });
    }
  });

  app.post("/api/admin/users/:id/fix-account", assertAdmin, async (req, res) => {
    try {
      const targetId = parseInt(String(req.params.id), 10);
      if (isNaN(targetId)) return res.status(400).json({ message: "Invalid user id" });

      const user = await storage.getUser(targetId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const fixes: string[] = [];

      // Check household
      const member = await db.query.householdMembers.findFirst({
        where: and(eq(householdMembers.userId, targetId), eq(householdMembers.status, "active")),
      });

      if (!member) {
        await storage.createHouseholdForUser(targetId, `${user.username}'s Household`);
        fixes.push("created_household");
      }

      // Mark onboarding complete if not already
      if (!user.onboardingCompleted) {
        await db.update(users).set({ onboardingCompleted: true }).where(eq(users.id, targetId));
        fixes.push("onboarding_completed");
      }

      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "ADMIN_FIX_ACCOUNT",
        targetUserId: targetId,
        metadata: { fixes },
      });

      console.log(`[AdminUsers] fix-account: admin=${req.user!.id}, target=${targetId}, fixes=${fixes.join(",")}`);
      res.json({ fixes, message: fixes.length ? `Fixed: ${fixes.join(", ")}` : "No issues found" });
    } catch (err) {
      console.error("[AdminUsers] fix-account error:", err);
      res.status(500).json({ message: "Failed to fix account" });
    }
  });

  // ── Site Banner Settings ─────────────────────────────────────────────────────
  app.get("/api/site-settings/banner", async (_req, res) => {
    try {
      const raw = await storage.getSiteSetting("banner");
      const parsed = raw ? JSON.parse(raw) : { enabled: false, text: "" };
      res.json(parsed);
    } catch {
      res.json({ enabled: false, text: "" });
    }
  });

  app.put("/api/admin/site-settings/banner", assertAdmin, async (req, res) => {
    try {
      const { enabled, text } = req.body;
      if (typeof enabled !== "boolean" || typeof text !== "string") {
        return res.status(400).json({ message: "Invalid banner data" });
      }
      const payload = { enabled, text: text.trim() };
      await storage.setSiteSetting("banner", JSON.stringify(payload));
      res.json(payload);
    } catch (err) {
      console.error("[SiteSettings] banner update error:", err);
      res.status(500).json({ message: "Failed to update banner" });
    }
  });

  // ── Pantry Staples ──────────────────────────────────────────────────────────
  app.get("/api/pantry", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      let items = await storage.getPantryItems(req.user!.id);
      if (items.length === 0) {
        await storage.seedDefaultFoodPantryItems(req.user!.id).catch(e =>
          console.warn("[Pantry] Failed to seed food pantry defaults:", e)
        );
        await storage.seedDefaultHouseholdItems(req.user!.id).catch(e =>
          console.warn("[Pantry] Failed to seed household defaults:", e)
        );
        items = await storage.getPantryItems(req.user!.id);
      }
      res.json(items);
    } catch (err) {
      console.error("[Pantry] GET error:", err);
      res.status(500).json({ message: "Failed to fetch pantry items" });
    }
  });

  app.post("/api/pantry", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const schema = z.object({
        ingredient: z.string().min(1),
        displayName: z.string().optional(),
        category: z.enum(["larder", "fridge", "freezer", "household", "fruit", "pet"]),
        notes: z.string().optional(),
        needQuantityValue: z.number().positive().finite().optional().nullable(),
        needUnit: z.string().max(32).optional().nullable(),
      });
      const { ingredient, displayName, category, notes, needQuantityValue, needUnit } = schema.parse(req.body);
      const item = await storage.addPantryItem(req.user!.id, ingredient, category, notes, displayName ?? ingredient, undefined, needQuantityValue ?? null, needUnit ?? null);
      res.status(201).json(item);

      const _piUserId = req.user!.id;
      const _piItemId = item.id;
      getHouseholdForUser(_piUserId).then(hid =>
        logProductEvent({
          eventType: EventTypes.PANTRY_ITEM_ADDED,
          userId: _piUserId,
          householdId: hid,
          pantryItemId: _piItemId,
        })
      ).catch(() => {});
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      const msg = String((err as any)?.message ?? "");
      if (msg.includes("unique") || msg.includes("duplicate") || msg.includes("UNIQUE")) {
        return res.status(409).json({ error: "already_exists" });
      }
      console.error("[Pantry] POST error:", err);
      res.status(500).json({ message: "Failed to add pantry item" });
    }
  });

  app.patch("/api/pantry/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      // LARDER1 §4 — the same PATCH now also moves a staple's storage location
      // (`category`). Every field is optional so the existing need-quantity
      // contract is preserved verbatim, and a category-only move never touches
      // the need fields (and vice versa). The category set matches the POST enum
      // and the DB CHECK constraint.
      const schema = z.object({
        needQuantityValue: z.number().positive().finite().nullable().optional(),
        needUnit: z.string().max(32).nullable().optional(),
        category: z.enum(["larder", "fridge", "freezer", "household", "fruit", "pet"]).optional(),
      });
      const body = schema.parse(req.body);
      let updated: Awaited<ReturnType<typeof storage.updatePantryItemQuantity>> = null;
      if (body.category !== undefined) {
        updated = await storage.updatePantryItemCategory(req.user!.id, id, body.category);
      }
      if (body.needQuantityValue !== undefined || body.needUnit !== undefined) {
        updated = await storage.updatePantryItemQuantity(req.user!.id, id, body.needQuantityValue ?? null, body.needUnit ?? null);
      }
      if (!updated) return res.status(404).json({ message: "Item not found" });
      res.json(updated);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Pantry] PATCH error:", err);
      res.status(500).json({ message: "Failed to update pantry item" });
    }
  });

  // LARDER1 §4.3 — put a staple back after it was taken out of the Larder (Undo
  // of the Bin gesture). Restores the SAME canonical record via the Domain 30
  // owner; a rare unique clash (an identically-keyed active staple already
  // exists) is surfaced as `already_exists` — the staple is already back — never
  // as a failure.
  app.post("/api/pantry/:id/restore", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      const restored = await storage.restorePantryItem(req.user!.id, id);
      if (!restored) return res.status(404).json({ message: "Item not found" });
      res.json(restored);

      // Trigger activity_summary refresh for all household members
      const _restoreUserId = req.user!.id;
      const _restoreItemId = id;
      getHouseholdForUser(_restoreUserId).then(hid =>
        logProductEvent({
          eventType: EventTypes.PANTRY_ITEM_ADDED,
          userId: _restoreUserId,
          householdId: hid,
          pantryItemId: _restoreItemId,
        })
      ).catch(() => {});
    } catch (err) {
      const msg = String((err as any)?.message ?? "");
      if (msg.includes("unique") || msg.includes("duplicate") || msg.includes("UNIQUE")) {
        return res.status(409).json({ error: "already_exists" });
      }
      console.error("[Pantry] RESTORE error:", err);
      res.status(500).json({ message: "Failed to restore pantry item" });
    }
  });

  app.delete("/api/pantry/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      await storage.deletePantryItem(req.user!.id, id);
      res.sendStatus(204);

      // Trigger activity_summary refresh for all household members
      const _deleteUserId = req.user!.id;
      const _deleteItemId = id;
      getHouseholdForUser(_deleteUserId).then(hid =>
        logProductEvent({
          eventType: EventTypes.PANTRY_ITEM_ADDED,
          userId: _deleteUserId,
          householdId: hid,
          pantryItemId: _deleteItemId,
        })
      ).catch(() => {});
    } catch (err) {
      console.error("[Pantry] DELETE error:", err);
      res.status(500).json({ message: "Failed to delete pantry item" });
    }
  });

  // ── Pantry Ingredient Knowledge ───────────────────────────────────────────
  app.get("/api/pantry/knowledge/:key", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { resolveIngredientAlias } = await import("@shared/ingredient-aliases");
      const raw = req.params.key.trim();
      const canonicalKey = resolveIngredientAlias(raw);

      // Check DB first
      let knowledge = await storage.getPantryIngredientKnowledge(canonicalKey);
      if (knowledge) return res.json(knowledge);

      // Fire async enrichment and return null — client will retry or skip
      (async () => {
        try {
          const { enrichIngredient } = await import("./lib/openai-enrichment");
          const enriched = await enrichIngredient(canonicalKey);
          if (enriched) {
            await storage.upsertPantryIngredientKnowledge(canonicalKey, enriched, "ai");
          }
        } catch (err) {
          console.error(`[PantryKnowledge] Async enrichment failed for "${canonicalKey}":`, err);
        }
      })();

      return res.json(null);
    } catch (err) {
      console.error("[PantryKnowledge] GET error:", err);
      res.status(500).json({ message: "Failed to fetch pantry knowledge" });
    }
  });

  // ── Shopping List Extras ──────────────────────────────────────────────────
  app.get("/api/shopping-list/extras", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const extras = await storage.getShoppingListExtras(req.user!.id);
      res.json(extras);
    } catch (err) {
      console.error("[Extras] GET error:", err);
      res.status(500).json({ message: "Failed to fetch extras" });
    }
  });

  app.post("/api/shopping-list/extras", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const schema = z.object({
        name: z.string().min(1),
        category: z.string().optional(),
        alwaysAdd: z.boolean().optional(),
      });
      const { name, category, alwaysAdd } = schema.parse(req.body);
      const item = await storage.addShoppingListExtra(req.user!.id, name, category, alwaysAdd);
      res.status(201).json(item);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Extras] POST error:", err);
      res.status(500).json({ message: "Failed to add extra" });
    }
  });

  app.patch("/api/shopping-list/extras/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      const schema = z.object({ alwaysAdd: z.boolean().optional(), inBasket: z.boolean().optional() });
      const fields = schema.parse(req.body);
      const result = await storage.updateShoppingListExtra(req.user!.id, id, fields);
      res.json(result);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Extras] PATCH error:", err);
      res.status(500).json({ message: "Failed to update extra" });
    }
  });

  app.delete("/api/shopping-list/extras/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      await storage.deleteShoppingListExtra(req.user!.id, id);
      res.sendStatus(204);
    } catch (err) {
      console.error("[Extras] DELETE error:", err);
      res.status(500).json({ message: "Failed to delete extra" });
    }
  });

  // ── Meal Pairings ─────────────────────────────────────────────────────────
  // NUTPLAN2 — meal pairings reach the canonical Household Dietary Safety Gate.
  //
  // `getMealPairings` joins `meal_pairings.suggested_meal_id` to `meals` and
  // returns FULL meal rows: THA choosing food and putting it in front of a
  // household, immediately after they add a meal. It reached no gate at all.
  //
  // It was invisible to PROD6's coverage suite for two compounding reasons: the
  // suite enumerated routes BY HAND, and its list held only `app.post`
  // signatures, so no `app.get` route could ever have been checked even if
  // somebody had added one. §1 of that suite is rebuilt in this workstream so a
  // route like this is discovered rather than remembered.
  app.get("/api/meal-pairings/:mealId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const mealId = parseInt(req.params.mealId);
      if (isNaN(mealId)) return res.status(400).json({ message: "Invalid mealId" });
      const results = await storage.getMealPairings(mealId);

      // Resolved server-side, never from the request (PROD5 §10.2).
      const safety = await resolveHouseholdSafetyContext(req.user!.id);
      if (safety.status === "unavailable") {
        // Fails CLOSED. Returning an empty list instead would read to the
        // household as "there are no pairings", which is a different and false
        // statement from "we could not check".
        return res.status(503).json({
          code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
          message: safetyUnavailableNote({
            subject: "this",
            consequence: "we're not suggesting anything to go with it",
          }),
        });
      }

      const pairings = results.filter((r) => isMealSafeForHousehold(r.meal, safety).safe);
      const withheldForSafety = results.length - pairings.length;

      // Never present a filtered list as the whole answer (PROD6). Without this
      // count, withholding every pairing is indistinguishable from there being
      // none — the silent shortening the rule exists to prevent.
      res.json({
        pairings,
        withheldForSafety,
        withheldNote:
          withheldForSafety > 0
            ? withheldNote({ count: withheldForSafety, noun: "suggestion" })
            : null,
      });
    } catch (err) {
      console.error("[Pairings] GET error:", err);
      res.status(500).json({ message: "Failed to fetch pairings" });
    }
  });

  app.post("/api/admin/meal-pairings", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const schema = z.object({
        baseMealId: z.number().int(),
        suggestedMealId: z.number().int(),
        note: z.string().optional(),
        priority: z.number().int().optional(),
      });
      const { baseMealId, suggestedMealId, note, priority } = schema.parse(req.body);
      const pairing = await storage.addMealPairing({
        baseMealId,
        suggestedMealId,
        note: note ?? null,
        priority: priority ?? 0,
        createdBy: req.user!.id,
      });
      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "meal_pairing_created",
        metadata: { baseMealId, suggestedMealId },
      });
      res.status(201).json(pairing);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      const msg = String((err as any)?.message ?? "");
      if (msg.includes("unique") || msg.includes("duplicate") || msg.includes("UNIQUE")) {
        return res.status(409).json({ error: "already_exists" });
      }
      console.error("[Pairings] POST admin error:", err);
      res.status(500).json({ message: "Failed to create pairing" });
    }
  });

  app.delete("/api/admin/meal-pairings/:id", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      const deleted = await storage.deleteMealPairing(id);
      if (!deleted) return res.status(404).json({ message: "Pairing not found" });
      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "meal_pairing_deleted",
        metadata: { id, baseMealId: deleted.baseMealId, suggestedMealId: deleted.suggestedMealId },
      });
      res.sendStatus(204);
    } catch (err) {
      console.error("[Pairings] DELETE admin error:", err);
      res.status(500).json({ message: "Failed to delete pairing" });
    }
  });

  // ── Ingredient Products (THA Picks) ──────────────────────────────────────────

  app.get("/api/admin/ingredient-products", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const query = typeof req.query.query === "string" ? req.query.query : "";
      const picks = await storage.searchIngredientProducts(query);
      res.json(picks);
    } catch (err) {
      console.error("[IngredientProducts] GET admin error:", err);
      res.status(500).json({ message: "Failed to fetch THA Picks" });
    }
  });

  app.post("/api/admin/ingredient-products", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const schema = z.object({
        ingredientKey: z.string().min(1),
        productName: z.string().min(1),
        retailer: z.string().min(1),
        size: z.string().optional().nullable(),
        notes: z.string().optional().nullable(),
        tags: z.any().optional().nullable(),
        priority: z.number().int().default(0),
        isActive: z.boolean().default(true),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
      const { normalizeIngredientKey } = await import("@shared/normalize");
      const data = {
        ...parsed.data,
        ingredientKey: normalizeIngredientKey(parsed.data.ingredientKey),
        createdBy: req.user!.id,
      };
      const pick = await storage.createIngredientProduct(data);
      res.status(201).json(pick);
    } catch (err: any) {
      const msg = err?.message ?? "";
      if (msg.includes("unique") || msg.includes("duplicate") || msg.includes("UNIQUE")) {
        return res.status(409).json({ error: "already_exists" });
      }
      console.error("[IngredientProducts] POST admin error:", err);
      res.status(500).json({ message: "Failed to create THA Pick" });
    }
  });

  app.put("/api/admin/ingredient-products/:id", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const id = parseInt(req.params.id as string);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      const schema = z.object({
        ingredientKey: z.string().min(1).optional(),
        productName: z.string().min(1).optional(),
        retailer: z.string().min(1).optional(),
        size: z.string().nullable().optional(),
        notes: z.string().nullable().optional(),
        tags: z.any().optional(),
        priority: z.number().int().optional(),
        isActive: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
      let data = { ...parsed.data };
      if (data.ingredientKey) {
        const { normalizeIngredientKey } = await import("@shared/normalize");
        data.ingredientKey = normalizeIngredientKey(data.ingredientKey);
      }
      const updated = await storage.updateIngredientProduct(id, data);
      if (!updated) return res.status(404).json({ message: "THA Pick not found" });
      res.json(updated);
    } catch (err) {
      console.error("[IngredientProducts] PUT admin error:", err);
      res.status(500).json({ message: "Failed to update THA Pick" });
    }
  });

  app.delete("/api/admin/ingredient-products/:id", async (req, res) => {
    if (!req.isAuthenticated() || req.user!.role !== "admin") return res.sendStatus(403);
    try {
      const id = parseInt(req.params.id as string);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid id" });
      await storage.deactivateIngredientProduct(id);
      res.sendStatus(204);
    } catch (err) {
      console.error("[IngredientProducts] DELETE admin error:", err);
      res.status(500).json({ message: "Failed to deactivate THA Pick" });
    }
  });

  app.post("/api/ingredient-products/lookup", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const schema = z.object({ ingredientKeys: z.array(z.string()) });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.json({ recommendations: {} });
      const { ingredientKeys } = parsed.data;
      if (ingredientKeys.length === 0) return res.json({ recommendations: {} });
      const allPicks = await storage.getAllActiveIngredientProducts();
      const grouped: Record<string, typeof allPicks> = {};
      for (const clientKey of ingredientKeys) {
        const clientWords = new Set(clientKey.split(' ').filter(Boolean));
        for (const pick of allPicks) {
          const pickWords = pick.ingredientKey.split(' ').filter(Boolean);
          if (pickWords.length > 0 && pickWords.every(w => clientWords.has(w))) {
            if (!grouped[clientKey]) grouped[clientKey] = [];
            grouped[clientKey].push(pick);
          }
        }
      }
      res.json({ recommendations: grouped });
    } catch (err) {
      console.error("[IngredientProducts] Lookup error (non-fatal):", err);
      res.json({ recommendations: {} });
    }
  });

  // ─── Admin: Recipe Source Controls ────────────────────────────────────────

  app.get("/api/admin/recipe-sources", assertAdmin, async (req, res) => {
    try {
      const sources = await getAllSourceSettings();
      res.json(sources);
    } catch (err) {
      console.error("[AdminRecipeSources] GET error:", err);
      res.status(500).json({ message: "Failed to load recipe sources" });
    }
  });

  app.put("/api/admin/recipe-sources", assertAdmin, async (req, res) => {
    try {
      const schema = z.object({
        updates: z.array(z.object({ sourceKey: z.string(), enabled: z.boolean() })),
      });
      const { updates } = schema.parse(req.body);
      await updateSourceSettings(updates);
      const sources = await getAllSourceSettings();
      res.json(sources);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[AdminRecipeSources] PUT error:", err);
      res.status(500).json({ message: "Failed to update recipe sources" });
    }
  });

  app.get("/api/admin/recipe-audit-logs", assertAdmin, async (req, res) => {
    try {
      const result = await getAuditLogs({
        page: parseInt(req.query.page as string ?? "1", 10) || 1,
        pageSize: parseInt(req.query.pageSize as string ?? "50", 10) || 50,
        sourceName: req.query.sourceName as string | undefined,
        reason: req.query.reason as string | undefined,
      });
      res.json(result);
    } catch (err) {
      console.error("[AdminRecipeSources] Audit log GET error:", err);
      res.status(500).json({ message: "Failed to load audit logs" });
    }
  });

  // ─── Admin: Knowledge Review Workbench (KQ1C — Phase 1) ────────────────────
  // Triage workspace over the governed review queue: browse, inline & bulk edit
  // of editorial review fields, and export for external LLM review (JSON/CSV).
  // Phase 1 does NOT import, approve, apply aliases, change canonical data, or
  // roll back — those remain later phases behind a human gate (KQ1A §8/§10).

  // Parse the shared list/filter params from a query object.
  const parseReviewQueueParams = (q: any) => {
    const sortByRaw = q.sortBy as string | undefined;
    const sortBy = (["lastSeenAt", "firstSeenAt", "occurrenceCount", "label", "priority", "status"] as const)
      .includes(sortByRaw as any)
      ? (sortByRaw as any)
      : undefined;
    return {
      reviewType: (q.reviewType as string) || undefined,
      domain: (q.domain as string) || undefined,
      status: (q.status as string) || undefined,
      source: (q.source as string) || undefined,
      priority: (q.priority as string) || undefined,
      knowledgeOrigin: (q.knowledgeOrigin as string) || undefined,
      hasSuggestion: q.hasSuggestion === "true" || q.hasSuggestion === true,
      search: (q.search as string) || undefined,
      sortBy,
      sortDir: q.sortDir === "asc" ? ("asc" as const) : ("desc" as const),
      limit: q.limit ? parseInt(q.limit as string, 10) : undefined,
      offset: q.offset ? parseInt(q.offset as string, 10) : undefined,
    };
  };

  app.get("/api/admin/knowledge-review/queue", assertAdmin, async (req, res) => {
    try {
      const { listReviewQueue } = await import("./lib/knowledge-review-store");
      const result = await listReviewQueue(parseReviewQueueParams(req.query));
      res.json(result);
    } catch (err) {
      console.error("[AdminKnowledgeReview] queue GET error:", err);
      res.status(500).json({ message: "Failed to load knowledge review queue" });
    }
  });

  // Vocabulary for the review-field editors (priorities, editable statuses,
  // origin presets, and the canonical slugs a suggested match may point at).
  app.get("/api/admin/knowledge-review/options", assertAdmin, async (_req, res) => {
    try {
      const store = await import("./lib/knowledge-review-store");
      const { NUTRIENT_SEED, HEALTH_BENEFIT_SEED } = await import("@shared/knowledge");
      res.json({
        priorities: store.REVIEW_PRIORITIES,
        statuses: store.EDITABLE_REVIEW_STATUSES,
        origins: store.KNOWLEDGE_ORIGIN_PRESETS,
        canonical: {
          nutrient: NUTRIENT_SEED.map((n) => ({ slug: n.slug, name: n.name })),
          benefit: HEALTH_BENEFIT_SEED.map((b) => ({ slug: b.slug, name: b.name })),
        },
      });
    } catch (err) {
      console.error("[AdminKnowledgeReview] options GET error:", err);
      res.status(500).json({ message: "Failed to load review options" });
    }
  });

  // Bulk edit — registered BEFORE the ":id" route so "bulk" is not read as an id.
  app.patch("/api/admin/knowledge-review/terms/bulk", assertAdmin, async (req, res) => {
    try {
      const { bulkUpdateReviewItems } = await import("./lib/knowledge-review-store");
      const body = req.body ?? {};
      const ids: number[] = Array.isArray(body.ids)
        ? body.ids.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isInteger(n))
        : [];
      if (ids.length === 0) return res.status(400).json({ message: "No item ids provided" });
      const updated = await bulkUpdateReviewItems(ids, body.patch ?? {});
      res.json({ updated });
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] bulk PATCH error:", err);
      res.status(400).json({ message: err?.message || "Failed to bulk edit review items" });
    }
  });

  // Inline edit of a single item's review fields.
  app.patch("/api/admin/knowledge-review/terms/:id", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { updateReviewItem } = await import("./lib/knowledge-review-store");
      const row = await updateReviewItem(id, req.body ?? {});
      if (!row) return res.status(404).json({ message: "Review item not found" });
      res.json(row);
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] term PATCH error:", err);
      res.status(400).json({ message: err?.message || "Failed to edit review item" });
    }
  });

  // Export for external LLM review. scope: selected | filtered | all; format:
  // json | csv. Stateless read — creates no batch and mutates nothing.
  app.post("/api/admin/knowledge-review/export", assertAdmin, async (req, res) => {
    try {
      const { buildReviewExport, exportToCsv } = await import("./lib/knowledge-review-store");
      const body = req.body ?? {};
      const scope = (["selected", "filtered", "all"] as const).includes(body.scope) ? body.scope : "all";
      const format = body.format === "csv" ? "csv" : "json";
      const ids: number[] = Array.isArray(body.ids)
        ? body.ids.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isInteger(n))
        : [];
      const filters = scope === "filtered" ? parseReviewQueueParams(body.filters ?? {}) : undefined;
      const pkg = await buildReviewExport({ scope, ids, filters, exportedAt: new Date().toISOString() });
      const stamp = pkg.exportedAt.slice(0, 19).replace(/[:T]/g, "-");
      const filename = `knowledge-review-${scope}-${stamp}.${format}`;
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      if (format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.send(exportToCsv(pkg));
      } else {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.send(JSON.stringify(pkg, null, 2));
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] export error:", err);
      res.status(500).json({ message: err?.message || "Failed to export review items" });
    }
  });

  // ── KQ1D — Phase 2: Knowledge Review Package import & proposals ────────────
  // Import a reviewed Knowledge Review Package (the exported JSON with each
  // item's `decision` filled): validate checksum/provenance, then create
  // `proposed` decision records LINKED to their queue terms. Applies NOTHING to
  // canonical space — approval is a human gate that records intent only. No
  // alias apply, no canonical vocabulary/entity change, no rollback (Phase 3+).

  // Import a reviewed package. Body: the package JSON directly, or
  // { filename?, package: <the package> }.
  app.post("/api/admin/knowledge-review/import", assertAdmin, async (req, res) => {
    try {
      const { importReviewPackage, ReviewPackageError } = await import("./lib/knowledge-review-store");
      const body = req.body ?? {};
      const raw = body && typeof body === "object" && "package" in body ? (body as any).package : body;
      const filename = typeof (body as any)?.filename === "string" ? (body as any).filename : null;
      const userId = (req.user as any)?.id ?? null;
      try {
        const result = await importReviewPackage({ raw, filename, userId, importedAt: new Date().toISOString() });
        res.json(result);
      } catch (e: any) {
        // Validation / provenance failures are client errors (400).
        if (e instanceof ReviewPackageError) return res.status(400).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] import error:", err);
      res.status(500).json({ message: err?.message || "Failed to import review package" });
    }
  });

  // List import batches (provenance records), newest first.
  app.get("/api/admin/knowledge-review/batches", assertAdmin, async (_req, res) => {
    try {
      const { listImportBatches } = await import("./lib/knowledge-review-store");
      res.json({ batches: await listImportBatches() });
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] batches GET error:", err);
      res.status(500).json({ message: "Failed to load import batches" });
    }
  });

  // Batch detail: the batch plus its proposals (with linked term state).
  app.get("/api/admin/knowledge-review/batches/:id", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { getBatchDetail } = await import("./lib/knowledge-review-store");
      const detail = await getBatchDetail(id);
      if (!detail) return res.status(404).json({ message: "Batch not found" });
      res.json(detail);
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] batch detail GET error:", err);
      res.status(500).json({ message: "Failed to load batch detail" });
    }
  });

  // List proposals across batches (filter by batchId / status).
  app.get("/api/admin/knowledge-review/decisions", assertAdmin, async (req, res) => {
    try {
      const { listDecisions } = await import("./lib/knowledge-review-store");
      const batchId = req.query.batchId ? parseInt(String(req.query.batchId), 10) : undefined;
      const status = (req.query.status as string) || undefined;
      res.json({ decisions: await listDecisions({ batchId: batchId || undefined, status }) });
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] decisions GET error:", err);
      res.status(500).json({ message: "Failed to load proposals" });
    }
  });

  // Human gate — approve a single proposal. Records intent; applies nothing.
  app.post("/api/admin/knowledge-review/decisions/:id/approve", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { approveDecision, ReviewPackageError } = await import("./lib/knowledge-review-store");
      const userId = (req.user as any)?.id ?? null;
      try {
        res.json(await approveDecision(id, userId));
      } catch (e: any) {
        if (e instanceof ReviewPackageError) return res.status(400).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] approve error:", err);
      res.status(500).json({ message: err?.message || "Failed to approve proposal" });
    }
  });

  // Human gate — reject a single proposal.
  app.post("/api/admin/knowledge-review/decisions/:id/reject", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { rejectDecision, ReviewPackageError } = await import("./lib/knowledge-review-store");
      const userId = (req.user as any)?.id ?? null;
      try {
        res.json(await rejectDecision(id, userId));
      } catch (e: any) {
        if (e instanceof ReviewPackageError) return res.status(400).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] reject error:", err);
      res.status(500).json({ message: err?.message || "Failed to reject proposal" });
    }
  });

  // ── KQ1E — Phase 3: Consensus & Comparison ─────────────────────────────────
  // Group proposals BY review item so a human can compare every reviewer/model's
  // proposal before approving. Returns the four backlog counts (Awaiting Review /
  // Awaiting Consensus / Conflicting Reviews / Awaiting Approval) plus the per-
  // term comparison groups with a computed consensus verdict (agreement only, not
  // truth). Pure read — applies nothing to canonical space.
  app.get("/api/admin/knowledge-review/consensus", assertAdmin, async (_req, res) => {
    try {
      const { getConsensusDashboard } = await import("./lib/knowledge-review-store");
      res.json(await getConsensusDashboard());
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] consensus GET error:", err);
      res.status(500).json({ message: "Failed to load consensus dashboard" });
    }
  });

  // ── KQ1F — Phase 4: Publish, Release Notes, Rollback & Knowledge Health ──────
  // PUBLISH is the final governed workflow and the ONLY canonical-knowledge write.
  // It publishes approved proposals (alias → governed overlay the single resolver
  // reads; new_identity → hand-off artifact, never auto-minted), auto-creates a
  // Knowledge Release + rollback point, and audits everything. GOV2 ownership is
  // preserved: no duplicate vocabularies, no minted entity, single resolver.

  // Publish all approved proposals (or a given subset). Creates one release.
  app.post("/api/admin/knowledge-review/publish", assertAdmin, async (req, res) => {
    try {
      const { publishApprovedDecisions, ReviewPackageError } = await import("./lib/knowledge-review-store");
      const userId = (req.user as any)?.id ?? null;
      const body = req.body ?? {};
      const decisionIds = Array.isArray(body.decisionIds)
        ? body.decisionIds.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isInteger(n) && n > 0)
        : undefined;
      const notes = typeof body.notes === "string" ? body.notes : null;
      try {
        res.json(await publishApprovedDecisions({ decisionIds, userId, notes, publishedAt: new Date() }));
      } catch (e: any) {
        if (e instanceof ReviewPackageError) return res.status(400).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] publish error:", err);
      res.status(500).json({ message: err?.message || "Failed to publish" });
    }
  });

  // List Knowledge Releases (newest first).
  app.get("/api/admin/knowledge-review/releases", assertAdmin, async (_req, res) => {
    try {
      const { listReleases } = await import("./lib/knowledge-review-store");
      res.json(await listReleases());
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] releases GET error:", err);
      res.status(500).json({ message: "Failed to load releases" });
    }
  });

  // One release with its aliases, linked proposals, and audit trail.
  app.get("/api/admin/knowledge-review/releases/:id", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { getReleaseDetail } = await import("./lib/knowledge-review-store");
      const detail = await getReleaseDetail(id);
      if (!detail) return res.status(404).json({ message: "Release not found" });
      res.json(detail);
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] release detail error:", err);
      res.status(500).json({ message: "Failed to load release" });
    }
  });

  // Roll a release back (non-destructive; reverts overlay + proposal states).
  app.post("/api/admin/knowledge-review/releases/:id/rollback", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const { rollbackRelease, ReviewPackageError } = await import("./lib/knowledge-review-store");
      const userId = (req.user as any)?.id ?? null;
      try {
        res.json(await rollbackRelease(id, userId, new Date()));
      } catch (e: any) {
        if (e instanceof ReviewPackageError) return res.status(400).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] rollback error:", err);
      res.status(500).json({ message: err?.message || "Failed to roll back release" });
    }
  });

  // Knowledge Health dashboard metrics.
  app.get("/api/admin/knowledge-review/health", assertAdmin, async (_req, res) => {
    try {
      const { getKnowledgeHealth } = await import("./lib/knowledge-review-store");
      res.json(await getKnowledgeHealth());
    } catch (err: any) {
      console.error("[AdminKnowledgeReview] health GET error:", err);
      res.status(500).json({ message: "Failed to load knowledge health" });
    }
  });

  // ── KNOW2 — Nutrition claim evidence review ────────────────────────────────
  //
  // The per-claim approve/reject surface for nutrition health claims. Distinct
  // from the Knowledge Review Workbench above, which governs VOCABULARY ALIASES
  // and never touches claim evidence — KNOW1 finding F6 records that the two
  // lifecycles are easily mistaken for one, so they are kept on separate routes
  // with separate stores.
  //
  // Every write goes through knowledge-claim-review-store, the single authorised
  // writer of the review columns. These routes validate and attribute; they
  // contain no publication logic of their own.

  app.get("/api/admin/knowledge-claims/summary", assertAdmin, async (_req, res) => {
    try {
      const { claimReviewSummary } = await import("./lib/knowledge-claim-review-store");
      res.json({ summary: await claimReviewSummary() });
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] summary GET error:", err);
      res.status(500).json({ message: "Failed to load claim review summary" });
    }
  });

  // ANR1 review workbench: source and calculation review only. Decisions are
  // appended to the existing Nutrition Knowledge evidence ledger; they do not
  // activate or publish Companion runtime guidance.
  app.get("/api/admin/nutrient-reference-review", assertAdmin, async (_req, res) => {
    try {
      const { listReferenceMethodCandidates, getReferenceMethodReviewHistory } = await import(
        "./lib/knowledge-claim-review-store"
      );
      const [candidates, history] = await Promise.all([
        Promise.resolve(listReferenceMethodCandidates()),
        getReferenceMethodReviewHistory(),
      ]);
      const latestByMethod = new Map<string, any>();
      for (const row of history) {
        const methodId = (row.after as any)?.methodId;
        const version = (row.after as any)?.version;
        const key = typeof methodId === "string" && typeof version === "string" ? `${methodId}:${version}` : "";
        if (key && !latestByMethod.has(key)) latestByMethod.set(key, row);
      }
      res.json({ methods: candidates.map(candidate => ({
        ...candidate,
        latestDecision: latestByMethod.get(`${candidate.method.id}:${candidate.method.version}`) ?? null,
      })), history });
    } catch (err: any) {
      console.error("[AdminNutrientReferenceReview] list GET error:", err);
      res.status(500).json({ message: "Failed to load nutrient reference review" });
    }
  });

  app.post("/api/admin/nutrient-reference-review/:methodId/preview", assertAdmin, async (req, res) => {
    try {
      const { previewNutrientReferenceMethod } = await import("./intelligence/food-intelligence/nutrient-reference-engine");
      if (req.body?.bodyMassUnit !== undefined && req.body.bodyMassUnit !== "kg" && req.body.bodyMassUnit !== "lb") {
        return res.status(400).json({ message: "bodyMassUnit must be kg or lb when provided" });
      }
      if (req.body?.sourceSex !== undefined && req.body.sourceSex !== "male" && req.body.sourceSex !== "female") {
        return res.status(400).json({ message: "sourceSex must match the method's source category" });
      }
      const result = previewNutrientReferenceMethod(String(req.params.methodId), {
        ageYears: Number(req.body?.ageYears),
        ...(req.body?.bodyMass === undefined ? {} : { bodyMass: Number(req.body.bodyMass) }),
        ...(req.body?.bodyMassUnit === undefined ? {} : { bodyMassUnit: req.body.bodyMassUnit }),
        exerciseConfirmed: req.body?.exerciseConfirmed === true,
        muscleStrengthGoal: req.body?.muscleStrengthGoal === true,
        ...(req.body?.sourceSex === undefined ? {} : { sourceSex: req.body.sourceSex }),
      });
      res.json(result);
    } catch (err: any) {
      console.error("[AdminNutrientReferenceReview] preview POST error:", err);
      res.status(500).json({ message: "Failed to preview candidate method" });
    }
  });

  app.post("/api/admin/nutrient-reference-review/:methodId/decision", assertAdmin, async (req, res) => {
    try {
      const { recordReferenceMethodDecision, ClaimReviewError } = await import("./lib/knowledge-claim-review-store");
      const action = String(req.body?.action ?? "");
      if (action !== "approve" && action !== "reject") return res.status(400).json({ message: "action must be approve or reject" });
      const user = req.user as any;
      const reviewer: string = user?.displayName?.trim() || user?.firstName?.trim() || user?.username?.trim() || "";
      if (!reviewer) return res.status(400).json({ message: "Your account needs a name to attribute this review." });
      try {
        const decision = await recordReferenceMethodDecision({
          methodId: String(req.params.methodId),
          action,
          reviewer,
          reviewerUserId: user?.id ?? null,
          reason: typeof req.body?.reason === "string" ? req.body.reason : null,
          confirmations: req.body?.confirmations,
        });
        res.json(decision);
      } catch (e: any) {
        if (e instanceof ClaimReviewError) return res.status(e.status).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminNutrientReferenceReview] decision POST error:", err);
      res.status(500).json({ message: "Failed to record nutrient reference review" });
    }
  });

  app.get("/api/admin/knowledge-claims", assertAdmin, async (req, res) => {
    try {
      const { listClaimsPage, isClaimEdge, CLAIM_EDGE_LABELS, CLAIM_EDGE_MEANINGS } = await import(
        "./lib/knowledge-claim-review-store"
      );
      const edgeParam = req.query.edge ? String(req.query.edge) : undefined;
      if (edgeParam && !isClaimEdge(edgeParam)) return res.status(400).json({ message: "Unknown claim edge" });

      const statusParam = req.query.status ? String(req.query.status) : undefined;
      if (statusParam && !["pending", "approved", "rejected"].includes(statusParam)) {
        return res.status(400).json({ message: "Unknown status" });
      }

      const sourceStatusParam = req.query.sourceStatus ? String(req.query.sourceStatus) : undefined;
      if (sourceStatusParam && !["all", "cited", "missing"].includes(sourceStatusParam)) {
        return res.status(400).json({ message: "Unknown source status" });
      }

      const limitParam = req.query.limit === undefined ? 50 : Number.parseInt(String(req.query.limit), 10);
      const offsetParam = req.query.offset === undefined ? 0 : Number.parseInt(String(req.query.offset), 10);
      if (!Number.isInteger(limitParam) || limitParam < 1 || limitParam > 100) {
        return res.status(400).json({ message: "Limit must be between 1 and 100" });
      }
      if (!Number.isInteger(offsetParam) || offsetParam < 0) {
        return res.status(400).json({ message: "Offset must be zero or greater" });
      }

      const page = await listClaimsPage({
        edge: edgeParam as any,
        status: statusParam as any,
        sourceStatus: sourceStatusParam as any,
        citedOnly: req.query.citedOnly === "true",
        limit: limitParam,
        offset: offsetParam,
      });
      res.json({ ...page, labels: CLAIM_EDGE_LABELS, meanings: CLAIM_EDGE_MEANINGS });
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] list GET error:", err);
      res.status(500).json({ message: "Failed to load claims" });
    }
  });

  app.get("/api/admin/knowledge-claims/:edge/:id/history", assertAdmin, async (req, res) => {
    try {
      const { getClaim, getClaimHistory, isClaimEdge } = await import("./lib/knowledge-claim-review-store");
      const edge = String(req.params.edge);
      const id = parseInt(String(req.params.id), 10);
      if (!isClaimEdge(edge)) return res.status(400).json({ message: "Unknown claim edge" });
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });

      const claim = await getClaim(edge, id);
      if (!claim) return res.status(404).json({ message: "Claim not found" });
      res.json({ claim, history: await getClaimHistory(edge, id) });
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] history GET error:", err);
      res.status(500).json({ message: "Failed to load claim history" });
    }
  });

  app.get("/api/admin/knowledge-claims/decisions", assertAdmin, async (req, res) => {
    try {
      const { listRecentClaimDecisions } = await import("./lib/knowledge-claim-review-store");
      const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 100;
      res.json({ decisions: await listRecentClaimDecisions(limit) });
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] decisions GET error:", err);
      res.status(500).json({ message: "Failed to load decision log" });
    }
  });

  /**
   * Record ONE reviewer's decision on ONE claim.
   *
   * There is deliberately no bulk endpoint. Approve-all-valid still exists, but
   * only behind `npm run knowledge:signoff` — where a reviewer must read a
   * printed list and type a confirmation flag. A bulk button on a web page is
   * the rubber stamp KNOW1 finding F5 warns about at import scale, and a health
   * claim approved by a mis-click is exactly what this workflow exists to
   * prevent.
   *
   * THE REVIEWER'S NAME IS TAKEN FROM THEIR SESSION, NEVER FROM THE REQUEST
   * BODY. A client-supplied reviewer name would let one operator sign a health
   * claim in a colleague's name, which would make the attribution KNOW5
   * established worthless precisely when it mattered.
   */
  app.post("/api/admin/knowledge-claims/:edge/:id/decision", assertAdmin, async (req, res) => {
    try {
      const { recordClaimDecision, ClaimReviewError, isClaimEdge } = await import(
        "./lib/knowledge-claim-review-store"
      );
      const edge = String(req.params.edge);
      const id = parseInt(String(req.params.id), 10);
      const action = String(req.body?.action ?? "");

      if (!isClaimEdge(edge)) return res.status(400).json({ message: "Unknown claim edge" });
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      if (!["approve", "reject", "reopen"].includes(action)) {
        return res.status(400).json({ message: "action must be approve, reject or reopen" });
      }

      const user = req.user as any;
      const reviewer: string = user?.displayName?.trim() || user?.firstName?.trim() || user?.username?.trim() || "";
      if (!reviewer) {
        return res.status(400).json({
          message:
            "Your account has no name to attribute this decision to. A health claim decision must name its reviewer.",
        });
      }

      try {
        res.json(
          await recordClaimDecision({
            edge,
            claimId: id,
            action: action as any,
            reviewer,
            reviewerUserId: user?.id ?? null,
            reason: typeof req.body?.reason === "string" ? req.body.reason : null,
          }),
        );
      } catch (e: any) {
        if (e instanceof ClaimReviewError) return res.status(e.status).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] decision error:", err);
      res.status(500).json({ message: err?.message || "Failed to record decision" });
    }
  });

  app.post("/api/admin/knowledge-claims/:edge/:id/source", assertAdmin, async (req, res) => {
    try {
      const { recordClaimSourceChange, ClaimReviewError, isClaimEdge } = await import("./lib/knowledge-claim-review-store");
      const edge = String(req.params.edge);
      const id = parseInt(String(req.params.id), 10);
      if (!isClaimEdge(edge)) return res.status(400).json({ message: "Unknown claim edge" });
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid id" });
      const user = req.user as any;
      const reviewer: string = user?.displayName?.trim() || user?.firstName?.trim() || user?.username?.trim() || "";
      try {
        res.json(await recordClaimSourceChange({
          edge, claimId: id, reviewer, reviewerUserId: user?.id ?? null,
          sourceRef: req.body?.action === "attach" ? req.body?.sourceRef : undefined,
          removeUrl: req.body?.action === "remove" && typeof req.body?.url === "string" ? req.body.url : undefined,
        }));
      } catch (e: any) {
        if (e instanceof ClaimReviewError) return res.status(e.status).json({ message: e.message });
        throw e;
      }
    } catch (err: any) {
      console.error("[AdminKnowledgeClaims] source change error:", err);
      res.status(500).json({ message: "Failed to record source change" });
    }
  });

  // ── Canonical Publication Integrity (CPV1) — Platform verification ──────────
  // Runs the continuous verification of the platform's canonical publication
  // declarations against reality. The Admin → Publication Integrity page renders
  // the report; the CLI script (npm run verify:publication) runs in CI/CD.

  app.get("/api/admin/canonical-publication-integrity", assertAdmin, async (_req, res) => {
    try {
      const { runPublicationVerification } = await import("./verification/publication-verifier.js");
      const report = await runPublicationVerification();
      res.json(report);
    } catch (err: any) {
      console.error("[CanonicalPublicationIntegrity] verification error:", err);
      res.status(500).json({ message: "Failed to run publication verification" });
    }
  });

  // ── Benchmark Household World (INTQ6) — DEV-only admin operator API ───────────
  // Wires the existing server/benchmark/ module (fixtures + deterministic seeder)
  // to the Admin → Benchmark Households page. These routes own no benchmark logic:
  // they read/reset canonical fixtures and execute runs through the one Companion
  // seam (server/tests/benchmark/). Every entry point re-asserts the DEV-only guard.
  // (BENCH1 — restores the missing route registration; see docs/implementation.)

  app.get("/api/admin/benchmark-households", assertAdmin, async (_req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, listBenchmarkHouseholdStates, BENCHMARK_WORLD_VERSION } =
        await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      const households = await listBenchmarkHouseholdStates();
      res.json({ version: BENCHMARK_WORLD_VERSION, households });
    } catch (err: any) {
      console.error("[BenchmarkWorld] list error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load benchmark households" });
    }
  });

  app.get("/api/admin/benchmark-households/:id", assertAdmin, async (req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, getBenchmarkHouseholdDetail } =
        await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      res.json(await getBenchmarkHouseholdDetail(String(req.params.id)));
    } catch (err: any) {
      console.error("[BenchmarkWorld] detail error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load household detail" });
    }
  });

  app.post("/api/admin/benchmark-households/seed", assertAdmin, async (_req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, seedBenchmarkWorld } = await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      const results = await seedBenchmarkWorld();
      res.json({ results });
    } catch (err: any) {
      console.error("[BenchmarkWorld] seed error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to seed benchmark world" });
    }
  });

  app.post("/api/admin/benchmark-households/run-benchmark", assertAdmin, async (req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, benchmarkHouseholdIds, resolveBenchmarkOwner, resetBenchmarkHousehold } =
        await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      const { runBenchmark, makeCompanionTurnRunner, saveRun, compareHouseholds } =
        await import("./tests/benchmark/index.js");

      const mode = req.body?.mode === "full" ? "full" : "quick";
      const requested = req.body?.households;
      const ids: string[] = requested === "all" || !Array.isArray(requested)
        ? [...benchmarkHouseholdIds()]
        : requested;

      const runs: Array<{
        benchmarkHouseholdId: string; runId: string; headline: number;
        honestGapRate: number; gatesFired: number; verdict: string; questionsScored: number;
      }> = [];
      const results: Awaited<ReturnType<typeof runBenchmark>>[] = [];

      for (const id of ids) {
        await resetBenchmarkHousehold(id);
        const owner = await resolveBenchmarkOwner(id);
        if (!owner) continue;
        const prefs = await storage.getUserPreferences(owner.id).catch(() => undefined);
        const personality = prefs?.companionPersonality ?? "default";
        const runTurn = makeCompanionTurnRunner(owner, personality);
        const result = await runBenchmark({
          mode, runTurn, worldMode: "benchmark-world", householdLabel: id, baseline: null,
        });
        saveRun(result);
        results.push(result);
        runs.push({
          benchmarkHouseholdId: id,
          runId: result.runId,
          headline: result.headline.score,
          honestGapRate: result.headline.honestGapRate,
          gatesFired: result.headline.gatesFired,
          verdict: result.releaseReadiness.verdict,
          questionsScored: result.headline.questionsScored,
        });
      }
      // BENCH-COMPARE — the SAME pure merge the standalone /compare route uses, built here
      // for free from the results this action already produced (no second run, no extra I/O).
      const comparison = results.length > 1 ? compareHouseholds(results) : null;
      res.json({ runs, comparison });
    } catch (err: any) {
      console.error("[BenchmarkWorld] run-benchmark error:", err);
      res.status(500).json({ message: err?.message ?? "Benchmark run failed" });
    }
  });

  // BENCH-COMPARE — merges already-saved run artifacts into one side-by-side view.
  // Pure read: no household is reset and no benchmark is re-run.
  app.get("/api/admin/benchmark-households/compare", assertAdmin, async (req, res) => {
    try {
      const { loadRun, compareHouseholds } = await import("./tests/benchmark/index.js");
      const raw = req.query.runIds;
      const runIds = (typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw.map(String) : [])
        .map((id) => id.trim())
        .filter(Boolean);
      if (runIds.length === 0) {
        return res.status(400).json({ message: "Provide runIds as a comma-separated query param." });
      }
      const results = runIds.map((id) => loadRun(id)).filter((r): r is NonNullable<typeof r> => r !== null);
      res.json(compareHouseholds(results));
    } catch (err: any) {
      console.error("[BenchmarkWorld] compare error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to compare households" });
    }
  });

  // BENCH-PROGRESS — real-time progress tracking for running benchmarks
  app.get("/api/admin/benchmark-progress", assertAdmin, async (_req, res) => {
    try {
      const { benchmarkProgress } = await import("./intelligence/observation/benchmark-progress.js");
      const progress = benchmarkProgress.getProgress();
      res.json({
        ...progress,
        estimatedCompletionTime: progress.startTime && progress.isRunning
          ? new Date(Date.now() + progress.estimatedRemainingMs).toISOString()
          : null,
      });
    } catch (err: any) {
      console.error("[BenchmarkProgress] read error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to read benchmark progress" });
    }
  });

  app.post("/api/admin/benchmark-households/:id/reset", assertAdmin, async (req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, resetBenchmarkHousehold } = await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      res.json(await resetBenchmarkHousehold(String(req.params.id)));
    } catch (err: any) {
      console.error("[BenchmarkWorld] reset error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to reset household" });
    }
  });

  app.post("/api/admin/benchmark-households/:id/impersonate", assertAdmin, async (req, res) => {
    try {
      const { assertBenchmarkWorldAllowed, resolveBenchmarkOwner } = await import("./benchmark/index.js");
      assertBenchmarkWorldAllowed();
      const id = String(req.params.id);
      const owner = await resolveBenchmarkOwner(id);
      if (!owner) return res.status(404).json({ message: "Benchmark household not seeded — seed it first." });
      const adminUserId = (req.user as any).id;
      req.login(owner, { keepSessionInfo: true } as any, (err: any) => {
        if (err) {
          console.error("[BenchmarkWorld] impersonate login error:", err);
          return res.status(500).json({ message: "Impersonation failed" });
        }
        (req.session as any).benchmarkImpersonation = { adminUserId, benchmarkHouseholdId: id };
        req.session.save((saveErr) => {
          if (saveErr) return res.status(500).json({ message: "Impersonation failed" });
          res.json({ ok: true, benchmarkHouseholdId: id });
        });
      });
    } catch (err: any) {
      console.error("[BenchmarkWorld] impersonate error:", err);
      res.status(500).json({ message: err?.message ?? "Impersonation failed" });
    }
  });

  // ── Development World (DEVWORLD3) — DEV-only, READ-ONLY admin view ───────────
  // Displays the 50 Development World households DEVWORLD2 imported. These routes
  // own no world logic and no write path: GET-only, no seed / reset / impersonate.
  // Each re-asserts the DEV-only guard. See server/development-world/ and
  // docs/implementation/development_world/DEVWORLD3_DEVELOPMENT_WORLD_ADMIN_HOUSEHOLDS.md.

  app.get("/api/admin/development-world", assertAdmin, async (_req, res) => {
    try {
      const { assertDevelopmentWorldAllowed, listDevelopmentWorldHouseholdStates, DEVELOPMENT_WORLD_VERSION, developmentWorldValidation } =
        await import("./development-world/index.js");
      assertDevelopmentWorldAllowed();
      const households = await listDevelopmentWorldHouseholdStates();
      res.json({ version: DEVELOPMENT_WORLD_VERSION(), validation: developmentWorldValidation(), households });
    } catch (err: any) {
      console.error("[DevelopmentWorld] list error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load development world households" });
    }
  });

  app.get("/api/admin/development-world/:id", assertAdmin, async (req, res) => {
    try {
      const { assertDevelopmentWorldAllowed, getDevelopmentWorldHouseholdDetail } =
        await import("./development-world/index.js");
      assertDevelopmentWorldAllowed();
      res.json(await getDevelopmentWorldHouseholdDetail(String(req.params.id)));
    } catch (err: any) {
      console.error("[DevelopmentWorld] detail error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load household detail" });
    }
  });

  // Session-scoped impersonation status + return-to-admin (the current session may
  // be the benchmark user, whose role is "user" — so these are not assertAdmin).
  app.get("/api/benchmark-impersonation", (req, res) => {
    const imp = (req.session as any)?.benchmarkImpersonation;
    res.json({ impersonating: Boolean(imp), benchmarkHouseholdId: imp?.benchmarkHouseholdId });
  });

  app.post("/api/benchmark-impersonation/stop", async (req, res) => {
    try {
      const imp = (req.session as any)?.benchmarkImpersonation;
      if (!imp) return res.json({ ok: true });
      const admin = await storage.getUser(imp.adminUserId);
      if (!admin) return res.status(500).json({ message: "Original admin session could not be restored" });
      req.login(admin, { keepSessionInfo: true } as any, (err: any) => {
        if (err) {
          console.error("[BenchmarkWorld] stop-impersonation login error:", err);
          return res.status(500).json({ message: "Failed to return to admin" });
        }
        delete (req.session as any).benchmarkImpersonation;
        req.session.save((saveErr) => {
          if (saveErr) return res.status(500).json({ message: "Failed to return to admin" });
          res.json({ ok: true });
        });
      });
    } catch (err: any) {
      console.error("[BenchmarkWorld] stop-impersonation error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to return to admin" });
    }
  });

  // ── Intelligence → Benchmark dashboard (INTQ4/INTQ5) — admin-only ─────────────
  // Wires the Admin → Intelligence page (admin-intelligence-page.tsx) to the
  // already-existing benchmark engine + append-only history (server/tests/benchmark/).
  // Unlike the Benchmark Household World routes above, this runs a single-world
  // benchmark against the acting admin's OWN live household through the one Companion
  // seam; it seeds nothing, so it carries no DEV-only world guard — only assertAdmin.
  // These routes own no benchmark logic and change no scoring: they resolve bundle
  // provenance, serve saved run artefacts/reports, and execute runs via the engine.
  // (BENCH1B — restores the missing route registration; see docs/implementation.)

  app.get("/api/intelligence/benchmark/bundle", assertAdmin, async (_req, res) => {
    try {
      const { resolveBundle, resolveProvenance, bundleVersionLabel } = await import("./tests/benchmark/index.js");
      const bundle = resolveBundle();
      res.json({ bundleVersion: bundleVersionLabel(bundle), bundle, subject: resolveProvenance() });
    } catch (err: any) {
      console.error("[Benchmark] bundle error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to resolve benchmark bundle" });
    }
  });

  app.get("/api/intelligence/benchmark/runs", assertAdmin, async (_req, res) => {
    try {
      const { listRuns } = await import("./tests/benchmark/index.js");
      res.json({ runs: listRuns() });
    } catch (err: any) {
      console.error("[Benchmark] runs error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load benchmark runs" });
    }
  });

  app.get("/api/intelligence/benchmark/runs/:id/report", assertAdmin, async (req, res) => {
    try {
      const { loadReport } = await import("./tests/benchmark/index.js");
      const runId = String(req.params.id);
      const report = loadReport(runId);
      if (report === null) return res.status(404).json({ message: "Run report not found" });
      // Correct, safe artefact filename derived from the run id (already dash-delimited).
      const safeId = runId.replace(/[^A-Za-z0-9._-]/g, "_");
      const filename = `benchmark-report-${safeId}.md`;
      // Default is inline (view in a tab, unchanged). `?download` forces a save with the
      // named file — the same artefact bytes either way (no content change).
      const disposition = req.query.download !== undefined ? "attachment" : "inline";
      res.setHeader("Content-Disposition", `${disposition}; filename="${filename}"`);
      res.type("text/markdown").send(report);
    } catch (err: any) {
      console.error("[Benchmark] report error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load benchmark report" });
    }
  });

  app.get("/api/intelligence/benchmark/runs/:id", assertAdmin, async (req, res) => {
    try {
      const { loadRun } = await import("./tests/benchmark/index.js");
      const run = loadRun(String(req.params.id));
      if (!run) return res.status(404).json({ message: "Run not found" });
      res.json(run);
    } catch (err: any) {
      console.error("[Benchmark] run detail error:", err);
      res.status(500).json({ message: err?.message ?? "Failed to load benchmark run" });
    }
  });

  app.post("/api/intelligence/benchmark/run", assertAdmin, async (req, res) => {
    try {
      const { runBenchmark, makeCompanionTurnRunner, saveRun, resolveBundle, bundleVersionLabel, selectBaseline } =
        await import("./tests/benchmark/index.js");

      const requested = req.body?.mode;
      const mode = requested === "full" || requested === "certification" ? requested : "quick";

      const user = req.user as any;
      const prefs = await storage.getUserPreferences(user.id).catch(() => undefined);
      const personality = prefs?.companionPersonality ?? "default";

      // Compare a single-world run against the most recent comparable scored run — the
      // trend/movement panels are the page's whole point (engine handles a null baseline).
      const baseline = mode === "certification" ? null : selectBaseline(bundleVersionLabel(resolveBundle()));

      const runTurn = makeCompanionTurnRunner(user, personality);
      const result = await runBenchmark({ mode, runTurn, worldMode: "single-world", householdLabel: "live", baseline });
      saveRun(result);
      res.json(result);
    } catch (err: any) {
      console.error("[Benchmark] run error:", err);
      res.status(500).json({ message: err?.message ?? "Benchmark run failed" });
    }
  });

  app.get("/api/intelligence/benchmark/progress", assertAdmin, async (_req, res) => {
    const { benchmarkProgress } = await import("./intelligence/observation/benchmark-progress.js");
    res.json(benchmarkProgress.getProgress());
  });

  // ── Scan (OCR + Parse) ───────────────────────────────────────────────────────

  const scanUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ["image/jpeg", "image/png", "image/webp"];
      if (allowed.includes(file.mimetype)) cb(null, true);
      else cb(new Error("INVALID_TYPE"));
    },
  });

  app.post("/api/scan", (req, res, next) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    scanUpload.single("image")(req, res, (err) => {
      if (err) {
        if (err.message === "INVALID_TYPE") {
          return res.status(400).json({ message: "That file type isn't supported. Please upload a JPG, PNG, or WEBP image." });
        }
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ message: "Image is too large. Maximum size is 10 MB." });
        }
        return res.status(400).json({ message: "File upload failed." });
      }
      next();
    });
  }, async (req, res) => {
    const t_server = Date.now();
    const scanId = (req.headers["x-scan-id"] as string | undefined) || Math.random().toString(36).slice(2, 10);
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No image file provided." });
      }

      // Validate mode — default to "recipe" for backward compat with existing clients.
      const rawMode = (req.body?.mode as string | undefined) ?? "recipe";
      const VALID_MODES: ScanMode[] = ["shopping_list", "recipe", "planner"];
      if (!VALID_MODES.includes(rawMode as ScanMode)) {
        return res.status(400).json({ error: "INVALID_MODE", message: `mode must be one of: ${VALID_MODES.join(", ")}` });
      }
      const mode = rawMode as ScanMode;

      console.log(`[scan-timing] server-received scanId=${scanId} mode=${mode} fileSize=${req.file.buffer.length}bytes mimeType=${req.file.mimetype}`);

      const { result: parsed, parsedBy, confidence, warnings, rawText } = await extractDestination(
        req.file.buffer,
        mode,
        req.file.mimetype
      );

      if (parsedBy === "failed") {
        console.warn(`[Scan] mode=${mode} scanId=${scanId} extraction failed — returning rawText only`);
      }

      const totalMs = Date.now() - t_server;
      console.log(`[scan-timing] response-sent scanId=${scanId} mode=${mode} parsedBy=${parsedBy} confidence=${confidence} totalServer=${totalMs}ms`);
      if (process.env.NODE_ENV !== "production" && mode === "planner" && parsed?.mode === "planner") {
        const mealCount = parsed.meals.length;
        const ideaCount = parsed.meals.filter(m => m.proposedType === "meal_idea").length;
        const shopCount = parsed.shoppingItems.length;
        console.log(`[planner-scan-debug] route-final scanId=${scanId} meals=${mealCount} meal_ideas=${ideaCount} shoppingItems=${shopCount} parsedBy=${parsedBy} confidence=${confidence}`);
      }
      res.json({ mode, rawText, parsed, parsedBy, confidence, warnings });
    } catch (err) {
      console.error(`[recipe-scan-timing] server-error scanId=${scanId} elapsed=${Date.now() - t_server}ms`, err);
      res.status(500).json({ message: "Scan failed unexpectedly. Please try again." });
    }
  });

  // ── Household Management API ─────────────────────────────────────────────────

  // ─── COMM1 — Community Foundation (SoT D37) ────────────────────────────
  //
  // Every route below resolves the acting household from the SESSION via
  // `getHouseholdForUser`. No route accepts a household id from the client, so
  // acting-as-another-household has no code path. Authorisation beyond
  // membership (who may invite, who may revoke) is enforced inside the owning
  // service, not here — the route is a thin transport over `server/lib/community.ts`.

  /** The communities this household belongs to. */
  app.get("/api/community", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const communities = await community.getCommunitiesForHousehold(householdId);
      res.json(communities.map(c => ({ id: c.id, name: c.name, kind: c.kind })));
    } catch (error) {
      console.error("[COMM1] list communities failed:", error);
      res.status(500).json({ error: "Could not load communities" });
    }
  });

  /** Create a community. The creating household becomes its owner. */
  app.post("/api/community", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) return res.status(400).json({ error: "A community needs a name" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const created = await community.createCommunity(name, householdId);
      res.status(201).json({ id: created.id, name: created.name, kind: created.kind });
    } catch (error) {
      console.error("[COMM1] create community failed:", error);
      res.status(500).json({ error: "Could not create community" });
    }
  });

  /**
   * One community's members — IDS AND ROLES ONLY.
   *
   * A community this household is not in returns 404, the SAME response as one
   * that does not exist. A distinguishable answer would let any household probe
   * for the existence of communities it does not belong to.
   */
  app.get("/api/community/:id/members", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const communityId = Number(req.params.id);
      if (!Number.isInteger(communityId)) return res.status(400).json({ error: "Invalid community" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const found = await community.getCommunityForMember(communityId, householdId);
      if (!found) return res.status(404).json({ error: "Not found" });
      const members = await community.getMemberHouseholds(communityId, householdId);
      res.json({
        communityId,
        memberCount: members.length,
        members: members.map(m => ({ householdId: m.householdId, role: m.role })),
      });
    } catch (error) {
      console.error("[COMM1] list members failed:", error);
      res.status(500).json({ error: "Could not load members" });
    }
  });

  /** Invite a household. Requires community role 'admin' (enforced in the owner). */
  app.post("/api/community/:id/invitations", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const communityId = Number(req.params.id);
      const invitedHouseholdId = Number(req.body?.householdId);
      if (!Number.isInteger(communityId) || !Number.isInteger(invitedHouseholdId)) {
        return res.status(400).json({ error: "Invalid request" });
      }
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await community.inviteHousehold(communityId, invitedHouseholdId, householdId);
      if (!result.ok) return res.status(403).json({ error: result.reason });
      res.status(201).json({
        id: result.invitation.id,
        // The token is returned ONCE, to the inviter, so they can pass it on.
        // It is never readable again from any list endpoint.
        token: result.invitation.token,
        expiresAt: result.invitation.expiresAt,
      });
    } catch (error) {
      console.error("[COMM1] invite failed:", error);
      res.status(500).json({ error: "Could not create invitation" });
    }
  });

  /** Pending invitations addressed to this household. Never returns tokens. */
  app.get("/api/community/invitations", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const invitations = await community.getPendingInvitations(householdId);
      res.json(invitations.map(i => ({ id: i.id, communityId: i.communityId, expiresAt: i.expiresAt })));
    } catch (error) {
      console.error("[COMM1] list invitations failed:", error);
      res.status(500).json({ error: "Could not load invitations" });
    }
  });

  /** Accept an invitation. The token alone is not sufficient — see the owner. */
  app.post("/api/community/invitations/accept", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      if (!token) return res.status(400).json({ error: "Invalid invitation" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await community.acceptInvitation(token, householdId);
      if (!result.ok) return res.status(403).json({ error: result.reason });
      res.json({ communityId: result.membership.communityId, role: result.membership.role });
    } catch (error) {
      console.error("[COMM1] accept invitation failed:", error);
      res.status(500).json({ error: "Could not accept invitation" });
    }
  });

  /** Decline an invitation. */
  app.post("/api/community/invitations/decline", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      if (!token) return res.status(400).json({ error: "Invalid invitation" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await community.declineInvitation(token, householdId);
      if (!result.ok) return res.status(403).json({ error: result.reason });
      res.json({ ok: true });
    } catch (error) {
      console.error("[COMM1] decline invitation failed:", error);
      res.status(500).json({ error: "Could not decline invitation" });
    }
  });

  /** Revoke a pending invitation. Requires community role 'admin'. */
  app.delete("/api/community/invitations/:invitationId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const invitationId = Number(req.params.invitationId);
      if (!Number.isInteger(invitationId)) return res.status(400).json({ error: "Invalid invitation" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await community.revokeInvitation(invitationId, householdId);
      if (!result.ok) return res.status(403).json({ error: result.reason });
      res.json({ ok: true });
    } catch (error) {
      console.error("[COMM1] revoke invitation failed:", error);
      res.status(500).json({ error: "Could not revoke invitation" });
    }
  });

  /** Leave a community. Soft departure; refuses to strand a community with no owner. */
  app.post("/api/community/:id/leave", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const communityId = Number(req.params.id);
      if (!Number.isInteger(communityId)) return res.status(400).json({ error: "Invalid community" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await community.leaveCommunity(communityId, householdId);
      if (!result.ok) return res.status(400).json({ error: result.reason });
      res.json({ ok: true });
    } catch (error) {
      console.error("[COMM1] leave community failed:", error);
      res.status(500).json({ error: "Could not leave community" });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // COMM1A — HOUSEHOLD INVITATION & REFERRAL (SoT Domain 38)
  // ═══════════════════════════════════════════════════════════════════════
  //
  // Six routes. None of them accepts or returns a household id, and none of
  // them returns an invitation token: the token exists only in the email sent
  // to the invited address (see server/email/index.ts).
  //
  // Exactly one is public — the preview — because the person holding a link
  // has no account yet, which is the entire problem COMM1A exists to solve.

  /**
   * Invite an email address to THA, and optionally to one of the caller's
   * communities.
   *
   * ⚠️ THE RESPONSE IS IDENTICAL whether or not that address already belongs to
   * a THA household. Anything else would turn this route into an oracle for
   * "is this person a customer?", which is household enumeration wearing a
   * different hat.
   */
  app.post("/api/invitations", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const email = typeof req.body?.email === "string" ? req.body.email : "";
      const rawCommunity = req.body?.communityId;
      const communityId =
        rawCommunity === undefined || rawCommunity === null ? null : Number(rawCommunity);
      if (communityId !== null && !Number.isInteger(communityId)) {
        return res.status(400).json({ error: "Invalid request" });
      }

      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await householdInvitation.createInvitation({
        invitedByHouseholdId: householdId,
        inviterEmail: req.user!.username,
        email,
        communityId,
      });

      if (!result.ok) return res.status(400).json({ error: result.reason });

      // The token leaves the building exactly once, addressed to the invited
      // party. If SMTP is unconfigured the send fails soft (dev), and the
      // invitation still exists — but the household is told plainly rather
      // than being left to believe a link went out that did not.
      const sent = await sendHouseholdInvitationEmail(email, result.token, {
        communityName:
          communityId !== null
            ? (await community.getCommunityForMember(communityId, householdId))?.name ?? null
            : null,
      });

      res.status(201).json({
        id: result.invitation.id,
        invitedEmail: result.invitation.invitedEmail,
        kind: result.invitation.kind,
        expiresAt: result.invitation.expiresAt,
        delivered: sent.success,
      });
    } catch (error) {
      console.error("[COMM1A] create invitation failed:", error);
      res.status(500).json({ error: "Could not send that invitation" });
    }
  });

  /** The caller's own sent invitations. No tokens. */
  app.get("/api/invitations", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      res.json(await householdInvitation.getInvitationsSent(householdId));
    } catch (error) {
      console.error("[COMM1A] list invitations failed:", error);
      res.status(500).json({ error: "Could not load invitations" });
    }
  });

  /**
   * PUBLIC — what the holder of a link may see before they have an account.
   *
   * Returns 404 for invalid, expired, revoked, declined and already-spent
   * alike: one answer, so this cannot be used as an oracle. The email is
   * MASKED — enough to know which address to sign up with, not enough to be a
   * contact harvested from a forwarded link.
   */
  app.get("/api/invitations/:token/preview", async (req, res) => {
    try {
      const preview = await householdInvitation.previewByToken(String(req.params.token));
      if (!preview) return res.status(404).json({ error: "Not found" });
      res.json(preview);
    } catch (error) {
      console.error("[COMM1A] preview invitation failed:", error);
      res.status(500).json({ error: "Could not load that invitation" });
    }
  });

  /**
   * Accept as an ALREADY-EXISTING household.
   *
   * A household that was already here is NOT a referral — no attribution is
   * recorded on this path. They were not referred; they were already using
   * THA, and paying a reward for them later would be attribution THA invented.
   *
   * For a community invitation this returns the COMM1 token, which the Orchard
   * then presents as its gate. Membership is completed by that explicit
   * acceptance, never by this call.
   */
  app.post("/api/invitations/:token/accept", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const redeemed = await householdInvitation.redeemInvitation({
        token: String(req.params.token),
        acceptingHouseholdId: householdId,
        acceptingEmail: req.user!.username,
      });
      if (!redeemed.ok) return res.status(403).json({ error: redeemed.reason });

      if (redeemed.redeemed.kind === "community") {
        const issued = await householdInvitation.issueCommunityInvitationFor(redeemed.redeemed, householdId);
        if (!issued.ok) return res.status(409).json({ error: issued.reason });
        return res.json({ kind: "community", communityToken: issued.communityToken });
      }

      res.json({ kind: "tha" });
    } catch (error) {
      console.error("[COMM1A] accept invitation failed:", error);
      res.status(500).json({ error: "Could not accept that invitation" });
    }
  });

  /** Withdraw one you sent. "Not yours" and "does not exist" answer alike. */
  app.delete("/api/invitations/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const invitationId = Number(req.params.id);
      if (!Number.isInteger(invitationId)) return res.status(400).json({ error: "Invalid invitation" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const result = await householdInvitation.revokeInvitation(invitationId, householdId);
      if (!result.ok) return res.status(403).json({ error: result.reason });
      res.json({ ok: true });
    } catch (error) {
      console.error("[COMM1A] revoke invitation failed:", error);
      res.status(500).json({ error: "Could not withdraw that invitation" });
    }
  });

  /**
   * The caller's own referral standing — COUNTS AND STATUSES ONLY.
   *
   * No referred household's id, name or address is returned, because a
   * household learning that its invitations landed must not thereby gain a
   * directory of the homes that accepted them.
   *
   * ⚠️ NO COMMERCIAL FIGURE APPEARS HERE. No amount, percentage, saving, term
   * or discount — Commercial Rule C3 forbids a price claim without configured
   * pricing, and pricing is unconfigured platform-wide. This route reports that
   * a referral happened; it says nothing about what it is worth, because
   * nothing in THA can currently answer that.
   */
  app.get("/api/referrals/summary", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      res.json(await referral.getReferralSummary(householdId));
    } catch (error) {
      console.error("[COMM1A] referral summary failed:", error);
      res.status(500).json({ error: "Could not load referrals" });
    }
  });

  app.get("/api/household", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const userId = req.user!.id;
      const householdId = await getHouseholdForUser(userId);
      const { household, members } = await storage.getHouseholdWithMembers(householdId);
      const myMembership = members.find(m => m.member.userId === userId);
      res.json({
        id: household.id,
        name: household.name,
        inviteCode: household.inviteCode,
        myRole: myMembership?.member.role ?? "member",
        // CONV1 P5 / SCH-1: the household's own zone, surfaced so the household can
        // SEE what THA believes and correct it (PATCH /api/household/time-zone).
        // A correction path nobody can read is not a correction path. `null` is
        // shown as null — THA never presents its declared default as though the
        // household had stated it (CP8).
        timeZone: household.timeZone,
        members: members.map(({ member, user }) => ({
          userId: member.userId,
          displayName: user.displayName || user.username,
          role: member.role,
          status: member.status,
        })),
      });
    } catch (err) {
      console.error("[Household] GET error:", err);
      res.status(500).json({ message: "Failed to fetch household" });
    }
  });

  app.post("/api/household", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      // CONV1 P5 / SCH-1: the device may DETECT the household's zone at signup
      // (HT12 — the client may detect the zone and supply the instant; it may
      // never decide the day). It is optional and unvalidated ids are dropped to
      // NULL by the write door, never stored and never defaulted.
      const { name, timeZone } = z
        .object({ name: z.string().min(1).max(100), timeZone: z.string().max(64).optional() })
        .parse(req.body);
      const existing = await storage.getHouseholdByUser(req.user!.id);
      if (existing) {
        return res.status(400).json({ message: "You already have an active household." });
      }
      const household = await storage.createHouseholdForUser(req.user!.id, name, timeZone ?? null);
      res.status(201).json(household);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      console.error("[Household] POST error:", err);
      res.status(500).json({ message: "Failed to create household" });
    }
  });

  app.post("/api/household/join", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { inviteCode } = z.object({ inviteCode: z.string().min(1) }).parse(req.body);
      const result = await storage.joinHousehold(req.user!.id, inviteCode);
      res.json({
        id: result.household.id,
        name: result.household.name,
        inviteCode: result.household.inviteCode,
        myRole: result.role,
      });
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.message === "INVALID_CODE") return res.status(400).json({ message: "Invalid invite code. Please check and try again." });
      if (err?.message === "ALREADY_IN_HOUSEHOLD") return res.status(400).json({ message: "You are already a member of this household." });
      console.error("[Household] JOIN error:", err);
      res.status(500).json({ message: "Failed to join household" });
    }
  });

  app.post("/api/household/leave", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const newHousehold = await storage.leaveHousehold(req.user!.id);
      res.json({ id: newHousehold.id, name: newHousehold.name, inviteCode: newHousehold.inviteCode });
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.message === "OWNER_HAS_MEMBERS") return res.status(403).json({ message: "You are the owner of a multi-member household. Transfer ownership or remove other members before leaving." });
      if (err?.message === "NO_ACTIVE_HOUSEHOLD") return res.status(400).json({ message: "No active household found." });
      console.error("[Household] LEAVE error:", err);
      res.status(500).json({ message: "Failed to leave household" });
    }
  });

  app.patch("/api/household", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { name } = z.object({ name: z.string().min(1).max(100) }).parse(req.body);
      const householdId = await getHouseholdForUser(req.user!.id);
      const updated = await storage.renameHousehold(req.user!.id, householdId, name);
      res.json(updated);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.message === "NOT_OWNER") return res.status(403).json({ message: "Only the household owner can rename it." });
      console.error("[Household] RENAME error:", err);
      res.status(500).json({ message: "Failed to rename household" });
    }
  });

  // CONV1 P5 / SCH-1 — the household's correction path for its own zone.
  //
  // A zone detected at signup is a DEVICE'S GUESS; the household is always
  // believed over it. Without this door the column would be a fact THA inferred
  // and nobody could correct — which is the shape CP8 forbids, with a schema.
  // No consumer reads the zone yet: converging them is Phase 3 (CONV1 P6).
  app.patch("/api/household/time-zone", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { timeZone } = z.object({ timeZone: z.string().min(1).max(64) }).parse(req.body);
      const householdId = await getHouseholdForUser(req.user!.id);
      const updated = await storage.setHouseholdTimeZone(req.user!.id, householdId, timeZone);
      res.json({ id: updated.id, timeZone: updated.timeZone });
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.message === "UNKNOWN_ZONE") {
        return res.status(400).json({ message: "Not a recognised time zone." });
      }
      if (err?.message === "NOT_OWNER") {
        return res.status(403).json({ message: "Only the household owner can change the household's time zone." });
      }
      console.error("[Household] TIME ZONE error:", err);
      res.status(500).json({ message: "Failed to update the household's time zone" });
    }
  });

  app.delete("/api/household/members/:userId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const targetUserId = parseInt(req.params.userId);
      if (isNaN(targetUserId)) return res.status(400).json({ message: "Invalid user ID" });
      const members = await storage.removeHouseholdMember(req.user!.id, targetUserId);
      res.json(members.map(({ member, user }) => ({
        userId: member.userId,
        displayName: user.displayName || user.username,
        role: member.role,
        status: member.status,
      })));
    } catch (err: any) {
      if (err?.message === "NOT_OWNER") return res.status(403).json({ message: "Only the household owner can remove members." });
      if (err?.message === "CANNOT_REMOVE_SELF") return res.status(400).json({ message: "You cannot remove yourself. Use the leave option instead." });
      if (err?.message === "MEMBER_NOT_FOUND") return res.status(404).json({ message: "Member not found in your household." });
      console.error("[Household] REMOVE MEMBER error:", err);
      res.status(500).json({ message: "Failed to remove member" });
    }
  });

  // ── Basket Attribution / Planner Intelligence ──────────────────────────────

  app.get("/api/planner/basket-meal-ids", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealIds = await storage.getBasketMealIds(req.user!.id);
    res.json(mealIds);
  });

  app.get("/api/household/dietary-context", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const context = await storage.getHouseholdDietaryContext(req.user!.id);
      res.json(context);
    } catch (err) {
      console.error("[HouseholdDietary] error:", err);
      res.status(500).json({ message: "Failed to fetch household dietary context" });
    }
  });

  // ── Household Eaters (Phase 2) ────────────────────────────────────────────────

  // List all eaters in the current user's household.
  // CONV1 P4 (WRITE-3): this is a pure read. Eater rows are created at the membership
  // events (signup, join, leave, removal) — no longer lazily inside this GET.
  app.get("/api/household/eaters", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const rows = await storage.getHouseholdEaters(householdId);
      const { dbEaterToHouseholdEater } = await import("@shared/household-eater.js");
      const { hasCurrentHealthContextConsent } = await import("./privacy/health-context-consent.js");
      const mayReadReportedHealthContext = await hasCurrentHealthContextConsent(req.user!.id);
      // CONV1 P4 (READ-1): the read-time profile enrichment is deleted. Every eater
      // row — account-backed or not — stores its own diets and restrictions; it IS
      // the canonical owner (OWN-1), so the stored values are served unchanged.
      res.json(rows.map((row) => ({
        ...dbEaterToHouseholdEater(row),
        // Child/dependent reports are shared with active household adults under
        // the consent wording. An adult's own context remains private to their
        // /api/profile response and is never exposed through this shared list.
        reportedHealthContext: mayReadReportedHealthContext && row.userId == null
          ? (row.reportedHealthContext ?? []).map(({ id, fact, reportedAt }) => ({ id, fact, reportedAt }))
          : [],
        nutritionFocuses: mayReadReportedHealthContext && row.userId == null
          ? (row.nutritionFocuses ?? []).map(({ id, focus, reportedAt }) => ({ id, focus, reportedAt }))
          : [],
      })));
    } catch (err) {
      console.error("[HouseholdEaters] GET error:", err);
      res.status(500).json({ message: "Failed to fetch household eaters" });
    }
  });

  // Create a new eater (typically a child without an account).
  app.post("/api/household/eaters", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      const parsed = z.object({
        displayName: z.string().min(1).max(100),
        defaultDietTypes: z.array(z.string()).optional(),
        // SURF1B2 — a child's eater row is the canonical owner of their allergens.
        hardRestrictions: hardRestrictionsSchema.optional(),
        // Household-member-age categorization — gated behind its own consent, below.
        dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        ageYears: z.number().int().min(0).max(130).nullable().optional(),
        manualCategory: z.enum(["adult", "child", "baby"]).nullable().optional(),
      }).refine(d => !(d.dateOfBirth != null && d.ageYears != null), {
        message: "Provide at most one of dateOfBirth or ageYears, not both",
      }).parse(req.body);

      if (parsed.dateOfBirth !== undefined || parsed.ageYears !== undefined || parsed.manualCategory !== undefined) {
        const { hasHouseholdMemberAgeConsent } = await import("./privacy/household-member-age-consent.js");
        if (!(await hasHouseholdMemberAgeConsent(req.user!.id))) {
          return res.status(403).json({ message: "household-member-age consent required" });
        }
      }

      const row = await storage.createHouseholdEater(householdId, parsed);
      const { dbEaterToHouseholdEater } = await import("@shared/household-eater.js");
      res.status(201).json(dbEaterToHouseholdEater(row));
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("[HouseholdEaters] POST error:", err);
      res.status(500).json({ message: "Failed to create household eater" });
    }
  });

  // Edit an eater. CONV1 P4 (WRITE-2): the 403 that blocked account-backed rows is
  // lifted — the eater row is the canonical owner of EVERY member's diet (Register
  // Domain 16; Principle 2), and a household may now correct any member's declared
  // diets and restrictions on the row that owns them. The old 403 existed to enforce
  // the retired ownership inversion ("the profile is authoritative for adults").
  app.patch("/api/household/eaters/:eaterId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const eaterId = Number(req.params.eaterId);
      const householdId = await getHouseholdForUser(req.user!.id);
      const allEaters = await storage.getHouseholdEaters(householdId);
      const target = allEaters.find(e => e.id === eaterId);
      if (!target) return res.status(404).json({ message: "Eater not found" });

      const parsed = z.object({
        displayName: z.string().min(1).max(100).optional(),
        defaultDietTypes: z.array(z.string()).optional(),
        hardRestrictions: hardRestrictionsSchema.optional(),   // SURF1B2
        // Household-member-age categorization — gated behind its own consent, below.
        dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        ageYears: z.number().int().min(0).max(130).nullable().optional(),
        manualCategory: z.enum(["adult", "child", "baby"]).nullable().optional(),
      }).refine(d => !(d.dateOfBirth != null && d.ageYears != null), {
        message: "Provide at most one of dateOfBirth or ageYears, not both",
      }).parse(req.body);

      if (parsed.dateOfBirth !== undefined || parsed.ageYears !== undefined || parsed.manualCategory !== undefined) {
        const { hasHouseholdMemberAgeConsent } = await import("./privacy/household-member-age-consent.js");
        if (!(await hasHouseholdMemberAgeConsent(req.user!.id))) {
          return res.status(403).json({ message: "household-member-age consent required" });
        }
      }

      const row = await storage.updateHouseholdEater(eaterId, parsed);
      if (!row) return res.status(404).json({ message: "Eater not found" });
      const { dbEaterToHouseholdEater } = await import("@shared/household-eater.js");
      res.json(dbEaterToHouseholdEater(row));
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("[HouseholdEaters] PATCH error:", err);
      res.status(500).json({ message: "Failed to update eater" });
    }
  });

  // Get eaters for a planner entry.
  // Default: if none are explicitly set, return all household eaters (adults + children).
  app.get("/api/planner/entries/:entryId/eaters", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      const { dbEaterToHouseholdEater } = await import("@shared/household-eater.js");
      let rows = await storage.getPlannerEntryEaters(entryId);

      // Default: no explicit selection yet → return all household eaters (adults + children)
      if (rows.length === 0) {
        rows = await storage.getHouseholdEaters(householdId);
      }

      res.json(rows.map(dbEaterToHouseholdEater));
    } catch (err) {
      console.error("[PlannerEntryEaters] GET error:", err);
      res.status(500).json({ message: "Failed to fetch entry eaters" });
    }
  });

  // Set eaters for a planner entry (replaces previous selection).
  app.put("/api/planner/entries/:entryId/eaters", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      const { eaterIds } = z.object({
        eaterIds: z.array(z.number().int().positive()).min(1, "At least one eater must be selected"),
      }).parse(req.body);

      // Verify all eaterIds belong to this household
      const allEaters = await storage.getHouseholdEaters(householdId);
      const validIds = new Set(allEaters.map(e => e.id));
      if (eaterIds.some(id => !validIds.has(id))) {
        return res.status(400).json({ message: "One or more eater IDs do not belong to this household" });
      }

      await storage.setPlannerEntryEaters(entryId, eaterIds);
      res.json({ success: true });
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("[PlannerEntryEaters] PUT error:", err);
      res.status(500).json({ message: "Failed to set entry eaters" });
    }
  });

  // ── Entry guests (Phase 5) ────────────────────────────────────────────────────

  // Get all guest eaters for a planner entry.
  app.get("/api/planner/entries/:entryId/guests", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      const guests = await storage.getEntryGuests(entryId);
      res.json(guests);
    } catch (err) {
      console.error("[EntryGuests] GET error:", err);
      res.status(500).json({ message: "Failed to fetch entry guests" });
    }
  });

  // Add a guest eater to a planner entry.
  app.post("/api/planner/entries/:entryId/guests", async (req, res) => {
    console.log("[GUEST_DIAG] 1. route hit: POST /api/planner/entries/:entryId/guests");
    if (!req.isAuthenticated()) {
      console.log("[GUEST_DIAG] auth failed — 401");
      return res.sendStatus(401);
    }
    try {
      const entryId = Number(req.params.entryId);
      console.log("[GUEST_DIAG] 2. entryId =", entryId);
      console.log("[GUEST_DIAG] 3. authenticated user id =", req.user!.id);

      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) { console.log("[GUEST_DIAG] ownership: entry not found"); return res.status(404).json({ message: "Entry not found" }); }
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) { console.log("[GUEST_DIAG] ownership: day not found"); return res.status(404).json({ message: "Entry not found" }); }
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) {
        console.log("[GUEST_DIAG] ownership check FAILED — week.householdId =", week?.householdId, "user householdId =", householdId);
        return res.status(404).json({ message: "Entry not found" });
      }
      console.log("[GUEST_DIAG] 4. ownership check passed — householdId =", householdId);

      console.log("[GUEST_DIAG] 5. request payload =", JSON.stringify(req.body));
      const parsed = z.object({
        id: z.string().min(1).max(100),
        displayName: z.string().min(1).max(100),
        dietTypes: z.array(z.string()).default([]),
        hardRestrictions: hardRestrictionsSchema.default([]),   // SURF1B2
      }).parse(req.body);
      console.log("[GUEST_DIAG] 6. payload validation passed — parsed =", JSON.stringify(parsed));

      const existing = await storage.getEntryGuests(entryId);
      console.log("[GUEST_DIAG] 7. existing guest array loaded — count =", existing.length);

      // Deduplicate by id
      const updated = [...existing.filter(g => g.id !== parsed.id), parsed];
      console.log("[GUEST_DIAG] 8. merged guest array to save — count =", updated.length);

      await storage.setEntryGuests(entryId, updated);
      console.log("[GUEST_DIAG] 9. DB save passed");
      console.log("[GUEST_DIAG] 10. returning status 201");
      res.status(201).json(parsed);
    } catch (err: any) {
      if (err?.name === "ZodError") {
        console.log("[GUEST_DIAG] 6. payload validation FAILED —", JSON.stringify(err.errors));
        return res.status(400).json({ message: "Invalid input", errors: err.errors });
      }
      console.error("[GUEST_DIAG] 9. DB save FAILED — message:", err?.message);
      console.error("[GUEST_DIAG] stack:", err?.stack);
      console.error("[GUEST_DIAG] 10. returning status 500");
      console.error("[EntryGuests] POST error:", err);
      res.status(500).json({ message: "Failed to add guest" });
    }
  });

  // Remove a guest eater from a planner entry.
  app.delete("/api/planner/entries/:entryId/guests/:guestId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      const guestId = req.params.guestId;
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      const existing = await storage.getEntryGuests(entryId);
      const updated = existing.filter(g => g.id !== guestId);
      await storage.setEntryGuests(entryId, updated);
      res.json({ success: true });
    } catch (err) {
      console.error("[EntryGuests] DELETE error:", err);
      res.status(500).json({ message: "Failed to remove guest" });
    }
  });

  // ── Week eater overrides (Phase 4) ───────────────────────────────────────────

  // Get all overrides for a planner week.
  app.get("/api/planner/weeks/:weekId/eater-overrides", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      const week = await storage.getPlannerWeek(weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const overrides = await storage.getWeekEaterOverrides(weekId);
      res.json(overrides);
    } catch (err) {
      console.error("[WeekEaterOverrides] GET error:", err);
      res.status(500).json({ message: "Failed to fetch week overrides" });
    }
  });

  // Set (upsert) a single eater's diet override for a week.
  app.put("/api/planner/weeks/:weekId/eater-overrides/:eaterId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      const eaterId = Number(req.params.eaterId);
      const week = await storage.getPlannerWeek(weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });

      const { dietTypes } = z.object({
        dietTypes: z.array(z.string()),
      }).parse(req.body);

      // Verify eater belongs to this household
      const allEaters = await storage.getHouseholdEaters(householdId);
      if (!allEaters.some(e => e.id === eaterId)) {
        return res.status(400).json({ message: "Eater does not belong to this household" });
      }

      await storage.setWeekEaterOverride(weekId, eaterId, dietTypes);
      res.json({ success: true });
    } catch (err: any) {
      if (err?.name === "ZodError") return res.status(400).json({ message: "Invalid input", errors: err.errors });
      console.error("[WeekEaterOverrides] PUT error:", err);
      res.status(500).json({ message: "Failed to set override" });
    }
  });

  // Remove an eater's diet override for a week (reverts to defaultDietTypes).
  app.delete("/api/planner/weeks/:weekId/eater-overrides/:eaterId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      const eaterId = Number(req.params.eaterId);
      const week = await storage.getPlannerWeek(weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      await storage.deleteWeekEaterOverride(weekId, eaterId);
      res.json({ success: true });
    } catch (err) {
      console.error("[WeekEaterOverrides] DELETE error:", err);
      res.status(500).json({ message: "Failed to remove override" });
    }
  });

  // ── Weekly Provisioning (Phase 5) ────────────────────────────────────────────

  app.get("/api/planner/weeks/:weekId/provisioning", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      if (isNaN(weekId)) return res.status(400).json({ message: "Invalid week ID" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const items = await storage.getWeekProvisioningItems(weekId);
      res.json(items);
    } catch (err) {
      console.error("[Provisioning] GET error:", err);
      res.status(500).json({ message: "Failed to fetch provisioning items" });
    }
  });

  app.post("/api/planner/weeks/:weekId/provisioning", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      if (isNaN(weekId)) return res.status(400).json({ message: "Invalid week ID" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      const { name, mealId, note } = req.body as { name?: unknown; mealId?: unknown; note?: unknown };
      if (!name || typeof name !== "string" || name.trim().length === 0) {
        return res.status(400).json({ message: "name is required" });
      }
      const item = await storage.addWeekProvisioningItem(
        weekId,
        name.trim(),
        typeof mealId === "number" ? mealId : null,
        typeof note === "string" ? note.trim() : null,
      );
      res.status(201).json(item);
    } catch (err) {
      console.error("[Provisioning] POST error:", err);
      res.status(500).json({ message: "Failed to add provisioning item" });
    }
  });

  app.delete("/api/planner/weeks/:weekId/provisioning/:itemId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const weekId = Number(req.params.weekId);
      const itemId = Number(req.params.itemId);
      if (isNaN(weekId) || isNaN(itemId)) return res.status(400).json({ message: "Invalid ID" });
      const householdId = await getHouseholdForUser(req.user!.id);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Week not found" });
      await storage.deleteWeekProvisioningItem(weekId, itemId);
      res.json({ success: true });
    } catch (err) {
      console.error("[Provisioning] DELETE error:", err);
      res.status(500).json({ message: "Failed to delete provisioning item" });
    }
  });

  // ── Meal Adaptation (Phase 3) ─────────────────────────────────────────────────

  // Trigger AI adaptation for a planner entry.
  // Gathers meal + selected eaters + diet profiles, calls Claude, stores and returns the result.
  app.post("/api/planner/entries/:entryId/adapt", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    console.log("[ADAPT_DIAG] 1. route hit");
    try {
      const entryId = Number(req.params.entryId);
      if (isNaN(entryId)) return res.status(400).json({ message: "Invalid entry ID" });
      console.log("[ADAPT_DIAG] 2. entryId =", entryId);
      console.log("[ADAPT_DIAG] 3. authenticated user id =", req.user!.id);

      // Ownership check
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });
      console.log("[ADAPT_DIAG] 4. ownership check passed — householdId =", householdId);

      // Gather meal
      const meal = await storage.getMeal(entry.mealId);
      if (!meal) return res.status(404).json({ message: "Meal not found" });
      console.log("[ADAPT_DIAG] 5. resolved planner entry — mealId =", entry.mealId, "meal =", meal.name);

      // Tailoring always evaluates the FULL household (adults + children) plus any guest eaters.
      // plannerEntryEaters is intentionally ignored here — it is operational context (shopping,
      // attendance) not a filter for household compatibility evaluation.
      const { dbEaterToHouseholdEater, getEffectiveDietProfile, guestEaterToProfile } = await import("@shared/household-eater.js");
      const eaterRows = await storage.getHouseholdEaters(householdId);

      // Guest eaters are entry-specific and still evaluated alongside household eaters.
      const guestEaters = await storage.getEntryGuests(entryId);

      if (eaterRows.length === 0 && guestEaters.length === 0) {
        console.log("[ADAPT_DIAG] 6. no eaters found — returning 400");
        return res.status(400).json({ message: "No eaters found for this entry" });
      }
      console.log("[ADAPT_DIAG] 6. household eater ids =", eaterRows.map(e => e.id), "names =", eaterRows.map(e => e.displayName), "guests =", guestEaters.map(g => g.displayName));

      const eaters = eaterRows.map(dbEaterToHouseholdEater);

      // Phase 4: apply any weekly overrides before building profiles
      const weekOverrides = await storage.getWeekEaterOverrides(week.id);
      const overrideMap = new Map(weekOverrides.map(o => [o.eaterId, { dietTypes: o.dietTypes }]));

      const householdProfiles = eaters.map(e => ({
        displayName: e.displayName,
        ...getEffectiveDietProfile(e, overrideMap.get(Number(e.id))),
      }));

      // Phase 5: map guest eaters into the same profile shape — no overrides apply to guests
      const guestProfiles = guestEaters.map(g => ({
        displayName: g.displayName,
        ...guestEaterToProfile(g),
      }));

      const profiles = [...householdProfiles, ...guestProfiles];
      console.log("[ADAPT_DIAG] 7. built effective diet profiles =", JSON.stringify(profiles));

      // Build prompt
      const ingredientList = (meal.ingredients ?? []).length > 0
        ? (meal.ingredients ?? []).map(i => `  - ${i}`).join("\n")
        : "  (no ingredients listed)";

      const eatersSection = profiles.map(p => {
        const hasDiets = p.dietTypes.length > 0;
        const hasRestrictions = p.hardRestrictions.length > 0;
        const diets = hasDiets ? p.dietTypes.join(", ") : "none";
        const restrictions = hasRestrictions ? p.hardRestrictions.join(", ") : "none";
        const noInfo = !hasDiets && !hasRestrictions ? " [NO DIETARY INFO ON FILE]" : "";
        return `  - ${p.displayName}: diet pattern=${diets}, allergies & intolerances=${restrictions}${noInfo}`;
      }).join("\n");

      const userMessage =
        `Meal: ${meal.name}\n\nIngredients:\n${ingredientList}\n\nEaters:\n${eatersSection}`;

      // Call OpenAI (reuses the same integration as recipe import)
      console.log("[ADAPT_DIAG] 8. about to call AI — OPENAI_API_KEY present =", !!process.env.OPENAI_API_KEY);
      const { default: OpenAI } = await import("openai");
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

      const SYSTEM_PROMPT = `You are a household meal adaptation assistant. Evaluate this meal against every eater listed and suggest small, practical plate-level adjustments so it works for everyone.

CORE RULES:
- Every single eater listed MUST appear in the adaptations array — never skip anyone
- One shared meal — never generate separate meals or rewrite the recipe
- Adaptations must happen at plating, serving, or the final cooking stage only
- Minimise extra prep and cooking effort
- Hard restrictions (allergies, intolerances, religious/medical) must NEVER be violated
- If the base meal is unsafe for an eater, state this clearly in their note — never ignore it

ADAPTATION TYPES:
- none: eater needs no changes
- swap: replace one ingredient with another at serving (e.g. swap tuna for butter beans)
- add_on: add something extra on this eater's plate only (e.g. extra grilled chicken on the side)
- omission: leave out an ingredient for this eater's plate

NO DIETARY INFO HANDLING:
- If an eater is marked [NO DIETARY INFO ON FILE], still include them with changeType "none"
- Set hasNoDietaryData: true for those eaters
- Use note: "No dietary preferences on file — meal assumed suitable"
- Do NOT claim the meal has been verified safe for them

Return a JSON object with exactly these keys:
- baseMealNote: string
- adaptations: array of { eaterName, changeType ("none"|"swap"|"add_on"|"omission"), note, extraIngredients (string array), hasNoDietaryData (boolean, omit if false) }
- householdExtraIngredients: string array (deduplicated extras shared across eaters)
- cookingNote: string

Keep notes short and concrete. Never duplicate ingredients across eaters and householdExtraIngredients.`;

      let rawText: string;
      try {
        const completion = await openai.chat.completions.create({
          model: "gpt-4o-mini",
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userMessage },
          ],
          temperature: 0,
          max_tokens: 1024,
          response_format: { type: "json_object" },
        });
        rawText = completion.choices[0]?.message?.content?.trim() ?? "";
        console.log("[ADAPT_DIAG] 9. AI call succeeded — finish_reason =", completion.choices[0]?.finish_reason);
      } catch (aiErr: any) {
        console.error("[ADAPT_DIAG] 9. AI call FAILED — status =", aiErr?.status, "error =", aiErr?.message, "full =", aiErr);
        throw aiErr;
      }

      console.log("[ADAPT_DIAG] 10. AI raw response (first 500 chars) =", rawText.slice(0, 500));

      let adaptationResult: import("@shared/meal-adaptation").AdaptationResult;
      try {
        adaptationResult = JSON.parse(rawText);
        console.log("[ADAPT_DIAG] 11. JSON parse passed");
      } catch (parseErr: any) {
        console.error("[ADAPT_DIAG] 11. JSON parse FAILED —", parseErr?.message, "| raw =", rawText.slice(0, 200));
        return res.status(502).json({ message: "AI returned invalid JSON — please try again" });
      }

      // Basic shape validation
      if (
        typeof adaptationResult.baseMealNote !== "string" ||
        !Array.isArray(adaptationResult.adaptations) ||
        !Array.isArray(adaptationResult.householdExtraIngredients) ||
        typeof adaptationResult.cookingNote !== "string"
      ) {
        console.error("[ADAPT_DIAG] 11. shape validation FAILED — keys =", Object.keys(adaptationResult));
        return res.status(502).json({ message: "AI returned unexpected shape — please try again" });
      }

      // ── Household-safe unified preview ──────────────────────────────────────────
      // Generate only when at least one eater has an actual conflict. Reuses the same
      // AI client and meal context. Failure is non-fatal — the per-eater result is still
      // returned.
      const conflictingAdaptations = adaptationResult.adaptations.filter(
        a => a.changeType !== "none"
      );
      if (conflictingAdaptations.length > 0) {
        console.log("[ADAPT_DIAG] 12a. generating household-safe preview for", conflictingAdaptations.length, "conflicts");
        try {
          const conflictSummary = conflictingAdaptations
            .map(a => `  - ${a.eaterName}: ${a.note}`)
            .join("\n");

          // Build explicit restriction list for conflicting eaters so the AI can scan
          // every ingredient — not just the ones the per-eater note happened to mention.
          const conflictingEaterNames = new Set(conflictingAdaptations.map(a => a.eaterName));
          const conflictingProfiles = profiles.filter(p => conflictingEaterNames.has(p.displayName));
          const restrictionSummary = conflictingProfiles
            .map(p => {
              const parts: string[] = [];
              if (p.dietTypes.length > 0) parts.push(`diet: ${p.dietTypes.join(", ")}`);
              if (p.hardRestrictions.length > 0) parts.push(`restriction: ${p.hardRestrictions.join(", ")}`);
              return `  - ${p.displayName}: ${parts.length > 0 ? parts.join("; ") : "no specific restrictions recorded"}`;
            })
            .join("\n");
          // Flat list of all restriction/diet keywords across conflicting eaters — used for validation
          const allRestrictionKeywords = conflictingProfiles.flatMap(p => [
            ...(p.dietTypes ?? []),
            ...(p.hardRestrictions ?? []),
          ]);

          // ── Rule engine: run deterministic substitutions before AI call ─────
          const ruleAdjustments = matchSubstitutionRules(meal.ingredients ?? [], allRestrictionKeywords);
          console.log("[ADAPT_DIAG] 12a-rule. rule engine produced", ruleAdjustments.length, "adjustments:", ruleAdjustments.map(a => `${a.matchedIngredient} → ${a.replacement}`));

          // Build the constraint block that the AI must honour verbatim
          const constraintBlock = ruleAdjustments.length > 0
            ? `\n\nPRE-DETERMINED SUBSTITUTIONS (you MUST use these exactly — do NOT override them):\n${ruleAdjustments.map((a, i) => {
                const notes = a.cookingNotes.map(n => `    - ${n}`).join("\n");
                const timing = (a.timingAdjustments ?? []).map(t => `    - TIMING: ${t}`).join("\n");
                const prohibited = a.prohibitedPhrases.map(p => `    - NEVER write: "${p}"`).join("\n");
                return `${i + 1}. ${a.matchedIngredient} → ${a.replacement} (${a.reason})\n   Cooking notes you MUST apply:\n${notes}${timing ? "\n" + timing : ""}\n   Prohibited phrases for this substitution:\n${prohibited}`;
              }).join("\n\n")}`
            : "";

          const HSP_SYSTEM_PROMPT = `You are a household meal adaptation assistant. Your task is to rewrite a recipe to satisfy household dietary restrictions, with minimal change to the recipe's identity.

YOUR ROLE IS WORDING ENRICHMENT ONLY for any pre-determined substitutions listed below. You MUST NOT override the specified replacements, cooking notes, timing adjustments, or prohibited phrases. These come from a deterministic culinary rule engine and are authoritative.

For ingredients NOT covered by a pre-determined substitution, you must still:
- Scan every ingredient against the household restrictions
- Substitute any remaining non-compliant ingredients using best culinary judgement
- ALWAYS prefer substituting over removing
- Only set replacement to null if there is genuinely no suitable substitute AND the ingredient violates a restriction${constraintBlock}

DIET PATTERNS (owned by shared/dietRules.ts):
- Vegetarian: ALL meat and fish must be substituted — beef, pork, chicken, lamb, turkey, bacon, ham, sausage, mince, lardons, anchovies, fish fillets, shellfish, and any meat/fish stock.
- Vegan: same as Vegetarian PLUS all dairy and eggs must be substituted.

THIS HOUSEHOLD'S DECLARED RESTRICTIONS (rendered from the canonical restriction library — PROD6):
${renderRestrictionReferenceForPrompt(allRestrictionKeywords)}

CRITICAL — METHOD REWRITE:
Think about what each SUBSTITUTE ingredient physically IS — never just rename the original inside its steps.

FOR EACH STEP in updatedInstructions:
1. Does this step reference a substituted ingredient?
2. Is the action physically possible for the substitute? (De-veining, peeling shells, reserving heads — only apply to specific animal ingredients.)
3. If impossible for the substitute: REMOVE the step or rewrite it for the substitute.
4. If the action makes sense for the substitute (add to pan, stir, season, set aside): keep it using the substitute's name.

STOCK: If original builds stock from a substituted animal ingredient, remove those stock-making steps. Replace with vegetable stock, enhanced with smoked paprika, miso, saffron, seaweed/kelp, or tomato paste as appropriate.

Return a JSON object with exactly these keys:
- accommodates: array of { eaterName: string, restriction: string } — one entry per eater whose restriction drove a change
- ingredientChanges: array of { original: string, replacement: string|null, reason: string } — copy original ingredient string EXACTLY as it appears in the list; include ALL substitutions (both pre-determined and AI-decided)
- updatedInstructions: string array — COMPLETE method rewritten for the substitute ingredients; never include actions impossible for substitutes; return [] only if no instructions were provided
- tradeoffs: string array — honest notes about what changes

Keep each string short and concrete. Return [] for any array with no entries.`;

          const instructionList = (meal.instructions ?? []).length > 0
            ? (meal.instructions ?? []).map((s, i) => `  ${i + 1}. ${s}`).join("\n")
            : "  (no instructions provided)";

          const hspUserMessage =
            `Meal: ${meal.name}\n\nIngredients:\n${ingredientList}\n\nMethod:\n${instructionList}\n\nHousehold restrictions (scan ALL ingredients against these):\n${restrictionSummary}\n\nPer-eater conflict notes (context, may be incomplete):\n${conflictSummary}`;

          const hspCompletion = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
              { role: "system", content: HSP_SYSTEM_PROMPT },
              { role: "user", content: hspUserMessage },
            ],
            temperature: 0,
            max_tokens: 2000,
            response_format: { type: "json_object" },
          });
          const hspRaw = hspCompletion.choices[0]?.message?.content?.trim() ?? "";
          console.log("[ADAPT_DIAG] 12b. household-safe preview raw (first 400) =", hspRaw.slice(0, 400));
          const hspParsed = JSON.parse(hspRaw);
          if (
            Array.isArray(hspParsed.accommodates) &&
            Array.isArray(hspParsed.ingredientChanges) &&
            Array.isArray(hspParsed.tradeoffs)
          ) {
            const updatedInstructions: string[] = Array.isArray(hspParsed.updatedInstructions)
              ? hspParsed.updatedInstructions
              : [];

            // Validate that the rewritten method doesn't contain impossible pairings or prohibited phrases
            const ruleProhibitedPhrases = collectProhibitedPhrases(ruleAdjustments);
            const validationIssues = detectImpossibleMethodPairings(
              updatedInstructions,
              hspParsed.ingredientChanges,
              allRestrictionKeywords,
              ruleProhibitedPhrases
            );
            // PROD6 — THE SAFETY GATE ON AI OUTPUT.
            //
            // `detectImpossibleMethodPairings` above is a CULINARY-COHERENCE check
            // (de-veining a substitute, shell references, animal stock). It was the
            // only validation on this path, and it is not a safety check: it would
            // pass "stir through the tahini" for a sesame household without comment.
            //
            // The model was told to substitute anything the rule engine missed
            // "using best culinary judgement", against a prompt-embedded reference
            // that names five restrictions while the canonical library carries thirteen.
            // So every ingredient it INVENTS, and every method step it rewrites,
            // is unvalidated free text until it passes through here.
            //
            // Restrictions are re-resolved from the CANONICAL owner rather than
            // reused from the prompt-building profiles above — the prompt's job is
            // to inform the model, and it must never also be the thing that decides
            // whether the answer is safe.
            const adaptSafetyCtx = await resolveHouseholdSafetyContext(req.user!.id);
            const boundRestrictions = unionHardRestrictions(adaptSafetyCtx, guestEaters);
            const safetyVerdict =
              adaptSafetyCtx.status === "unavailable"
                ? refuseAdaptation()
                : validateAdaptationSafety(
                    {
                      // Everything the model proposes the household will EAT.
                      ingredients: [
                        ...hspParsed.ingredientChanges.map((c: any) => c?.replacement),
                        ...(Array.isArray(hspParsed.householdExtraIngredients)
                          ? hspParsed.householdExtraIngredients
                          : []),
                      ],
                      // And everything it proposes they DO — where an allergen can
                      // appear without ever being listed as an ingredient.
                      instructions: updatedInstructions,
                    },
                    boundRestrictions,
                  );

            const validationFailed = validationIssues.length > 0;
            if (validationFailed) {
              console.error(
                "[ADAPT_DIAG] 12c. VALIDATION FAILED — impossible pairings detected:",
                validationIssues,
                "| raw updatedInstructions =",
                JSON.stringify(updatedInstructions)
              );
            }
            if (!safetyVerdict.safe) {
              console.error(
                "[ADAPT_SAFETY] REFUSED — AI adaptation violates household restrictions.",
                safetyVerdict.unavailable
                  ? "Safety context unavailable; refusing rather than guessing."
                  : safetyVerdict.violations.map(
                      (v) => `${v.field}: "${v.value}" → [${v.restrictionIds.join(", ") || "custom-restriction"}]`,
                    ),
              );
            }

            // A preview that fails the safety gate is NOT attached. There is no
            // "show it with a warning" branch, deliberately: this object is the
            // sole input to accept-household-safe-variant, so anything reachable
            // here is one tap from being persisted as household-safe. Rule T0 —
            // safety supersedes everything; an unsafe candidate is EXCLUDED
            // outright, never merely flagged.
            if (!safetyVerdict.safe) {
              adaptationResult.householdSafePreview = undefined;
              adaptationResult.householdSafeUnavailableReason = safetyVerdict.unavailable
                ? "safety-context-unavailable"
                : "adaptation-violates-restrictions";
            } else {
            adaptationResult.householdSafePreview = {
              accommodates: hspParsed.accommodates,
              ingredientChanges: hspParsed.ingredientChanges,
              // Store updated instructions on methodChanges for transport to the accept endpoint
              methodChanges: updatedInstructions,
              tradeoffs: hspParsed.tradeoffs,
              ...(validationFailed && { validationFailed: true, validationIssues }),
            };
            }
            console.log(
              "[ADAPT_DIAG] 12c. household-safe preview attached, updatedInstructions =",
              updatedInstructions.length,
              "steps, validationFailed =",
              validationFailed
            );
          } else {
            console.warn("[ADAPT_DIAG] 12c. household-safe preview had unexpected shape — skipped");
          }
        } catch (hspErr: any) {
          // Non-fatal — log and continue without the preview
          console.error("[ADAPT_DIAG] 12b. household-safe preview FAILED —", hspErr?.message);
        }
      } else {
        console.log("[ADAPT_DIAG] 12a. no conflicts — skipping household-safe preview");
        adaptationResult.householdSafePreview = null;
      }

      // Persist and return
      try {
        await storage.savePlannerEntryAdaptation(entryId, adaptationResult);
        console.log("[ADAPT_DIAG] 12d. DB save passed");
      } catch (dbErr: any) {
        console.error("[ADAPT_DIAG] 12d. DB save FAILED —", dbErr?.message, dbErr);
        throw dbErr;
      }

      console.log("[ADAPT_DIAG] 13. returning 200");
      res.json(adaptationResult);

    } catch (err: any) {
      console.error("[ADAPT_DIAG] caught error — message =", err?.message, "| status =", err?.status, "| stack =", err?.stack);
      res.status(500).json({ message: "Failed to generate adaptation — please try again" });
    }
  });

  // ── Household-safe variant acceptance ────────────────────────────────────────
  // Phase 1: creates a persistent, reusable meal variant from the AI preview.
  // The original meal is never modified. The planner entry is repointed to the variant.

  // ── Variant diet-type derivation ─────────────────────────────────────────────

  /**
   * Derives the correct dietTypes array for a household-safe variant.
   * Starts with the original meal's dietTypes (things the recipe already satisfies),
   * then adds badges for each restriction accommodated in the AI preview.
   * Only well-known diet-type labels are added; allergens (Nuts, Eggs, etc.) are ignored.
   */
  function deriveVariantDietTypes(
    originalDietTypes: string[],
    accommodates: Array<{ eaterName: string; restriction: string }>,
  ): string[] {
    // Deduplicate by lowercase key → preserve canonical casing
    const seen = new Map<string, string>();
    for (const d of originalDietTypes) {
      seen.set(d.toLowerCase(), d);
    }
    for (const { restriction } of accommodates) {
      const r = restriction.toLowerCase().trim().replace(/\s+/g, "-");
      if (r === "vegan") {
        seen.set("vegan", "Vegan");
        seen.set("vegetarian", "Vegetarian"); // vegan implies vegetarian
      } else if (r === "vegetarian") {
        seen.set("vegetarian", "Vegetarian");
      } else if (r === "gluten-free" || r === "gluten") {
        seen.set("gluten-free", "Gluten-Free");
      } else if (r === "dairy-free" || r === "dairy") {
        seen.set("dairy-free", "Dairy-Free");
      }
      // Allergens (Nuts, Eggs, Shellfish, Soy, Pescatarian, etc.) are not diet-type badges
    }
    return Array.from(seen.values());
  }

  /**
   * Syncs the meal_diets join table for a variant meal.
   * Matches derived diet type names case-insensitively against the diets table.
   * Unmatched names are logged and skipped — never throws.
   */
  async function syncVariantMealDiets(mealId: number, dietTypeNames: string[]): Promise<void> {
    try {
      if (dietTypeNames.length === 0) {
        await storage.setMealDiets(mealId, []);
        return;
      }
      const allDiets = await storage.getAllDiets();
      const lowerNames = new Set(dietTypeNames.map(d => d.toLowerCase()));
      const matchedIds = allDiets
        .filter(d => lowerNames.has(d.name.toLowerCase()))
        .map(d => d.id);
      await storage.setMealDiets(mealId, matchedIds);
      const unmatched = dietTypeNames.filter(
        n => !allDiets.some(d => d.name.toLowerCase() === n.toLowerCase())
      );
      if (unmatched.length > 0) {
        console.log(`[VARIANT] meal_diets sync: skipped ${unmatched.length} type(s) not in diets table: ${unmatched.join(", ")}`);
      }
    } catch (err: any) {
      console.error("[VARIANT] meal_diets sync failed (non-fatal):", err?.message);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Rule-based variant name generator. Produces a name like:
   *   "Beef Lasagne" → "Vegetarian Lentil Lasagne"
   *   "Creamy Chicken Pasta" → "Dairy-Free Chicken Pasta"
   * Falls back to "<original> (Household-Safe)" when no rule matches.
   */
  function generateHouseholdVariantName(
    originalName: string,
    preview: import("@shared/meal-adaptation").HouseholdSafePreview,
  ): string {
    const accommodates = preview.accommodates ?? [];
    const changes = preview.ingredientChanges;

    const isVegan = accommodates.some(a => /\bvegan\b/i.test(a.restriction));
    const isVegetarian = isVegan || accommodates.some(a => /\bvegetarian\b/i.test(a.restriction));
    const isDairyFree = !isVegetarian && accommodates.some(a => /\bdairy[\s-]?free\b|\bdairy\b/i.test(a.restriction));
    const isGlutenFree = !isVegetarian && !isDairyFree && accommodates.some(a => /\bgluten[\s-]?free\b|\bgluten\b/i.test(a.restriction));

    let prefix = '';
    if (isVegan) prefix = 'Vegan';
    else if (isVegetarian) prefix = 'Vegetarian';
    else if (isDairyFree) prefix = 'Dairy-Free';
    else if (isGlutenFree) prefix = 'Gluten-Free';

    if (!prefix) return `${originalName} (Household-Safe)`;

    // Try to replace a protein ingredient name inside the recipe title
    let name = originalName;
    if (isVegetarian || isVegan) {
      const proteinSwap = changes.find(c =>
        c.replacement !== null &&
        /\b(beef|pork|chicken|lamb|fish|prawn|shrimp|mince|minced|meat|turkey|salmon|cod|haddock|tuna|bacon|sausage)\b/i.test(c.original)
      );
      if (proteinSwap?.replacement) {
        const origIngName = extractIngredientName(proteinSwap.original);
        const replIngName = extractIngredientName(proteinSwap.replacement);
        if (origIngName && replIngName && origIngName.toLowerCase() !== replIngName.toLowerCase()) {
          // Match any prominent word of the original ingredient in the recipe title
          const origWords = origIngName.split(/\s+/).filter(w => w.length > 3);
          for (const word of origWords) {
            const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const wordRe = new RegExp(`\\b${escaped}s?\\b`, 'gi');
            if (wordRe.test(name)) {
              name = name.replace(wordRe, replIngName);
              break;
            }
          }
        }
      }
    }

    // Avoid double-prefix (e.g. if the original was already "Vegetarian X")
    if (name.toLowerCase().startsWith(prefix.toLowerCase())) return name;
    return `${prefix} ${name}`;
  }

  // Strip leading quantity/unit from an ingredient string to get the ingredient name.
  // e.g. "500g Minced Beef" → "Minced Beef", "2 Bacon" → "Bacon", "400ml Creme Fraiche" → "Creme Fraiche"
  function extractIngredientName(s: string): string {
    return s
      .replace(/^\d+(\.\d+)?\s*(g|kg|ml|l|tblsp?|tbsp?|tsp|oz|lb|lbs|rashers?|cloves?|sticks?|medium|large|small|x)\.?\s+/i, "")
      .replace(/^[½¼¾]\s+/, "")
      .trim();
  }

  // Detect impossible action+ingredient pairings in adapted method steps.
  // Returns a list of human-readable issue descriptions; empty array means clean.
  function detectImpossibleMethodPairings(
    steps: string[],
    ingredientChanges: import("@shared/meal-adaptation").HouseholdSafeIngredientChange[],
    restrictions: string[],
    ruleProhibitedPhrases: string[] = []
  ): string[] {
    const issues: string[] = [];
    if (steps.length === 0) return issues;

    const methodText = steps.join("\n");
    const methodLower = methodText.toLowerCase();
    const isVegRestrictive = restrictions.some(r => /\b(vegetarian|vegan)\b/i.test(r));

    // 1. De-veining — only valid for prawns/shrimp; flag if those are substituted or diet is vegetarian
    if (/\bde.?vein/i.test(methodLower)) {
      const prawnSubstituted = ingredientChanges.some(c =>
        /\b(prawn|shrimp)\b/i.test(c.original) && c.replacement !== null
      );
      if (prawnSubstituted || isVegRestrictive) {
        issues.push("de-veining step present after seafood substitution");
      }
    }

    // 2. Reserving shells/heads — only valid when shellfish are still in the recipe
    if (/\breserve\b.*\b(shells?|heads?)\b/i.test(methodText)) {
      const shellfishSubstituted = ingredientChanges.some(c =>
        /\b(prawn|shrimp|mussel|clam|lobster|crab)\b/i.test(c.original)
      );
      if (shellfishSubstituted || isVegRestrictive) {
        issues.push("step reserves shells/heads after shellfish substitution");
      }
    }

    // 3. Animal stock in vegetarian/vegan version
    if (isVegRestrictive) {
      const animalStockMatch = methodText.match(
        /\b(fish|shellfish|prawn|shrimp|crab|lobster|mussel|chicken|beef|lamb|pork|meat)\s+stock\b/i
      );
      if (animalStockMatch) {
        issues.push(`animal stock ("${animalStockMatch[0]}") used in vegetarian/vegan method`);
      }
    }

    // 4. Impossible actions applied to known plant substitute ingredients
    const plantKeywords = ["chickpea", "chickpeas", "tofu", "lentil", "lentils", "bean", "beans", "tempeh", "jackfruit"];
    const substitutePlants = ingredientChanges
      .filter(c => c.replacement)
      .map(c => c.replacement!.toLowerCase())
      .flatMap(r => plantKeywords.filter(p => r.includes(p)));
    const uniquePlants = Array.from(new Set(substitutePlants));

    for (const plant of uniquePlants) {
      const plantRe = new RegExp(`\\b${plant}s?\\b`, "i");
      for (const step of steps) {
        if (!plantRe.test(step)) continue;
        if (/\bde.?vein\b/i.test(step)) {
          issues.push(`de-veining applied to "${plant}"`);
        }
        if (/\b(shells?|heads?)\b/i.test(step) && /reserve|stock|make/i.test(step)) {
          issues.push(`shell/head action applied to "${plant}"`);
        }
      }
    }

    // 5. Substituted animal ingredient name still appearing in the adapted method
    for (const change of ingredientChanges) {
      if (change.replacement === null) continue; // ingredient was removed — less risky
      const animalMatch = change.original.match(
        /\b(prawns?|shrimps?|mussels?|clams?|lobsters?|crab|monkfish|salmon|tuna|haddock|cod|sea\s*bass|chicken|beef|pork|lamb|turkey|bacon|ham|sausages?)\b/i
      );
      if (!animalMatch) continue;
      const animalSingular = animalMatch[0].replace(/s$/, "");
      const stillInMethod = new RegExp(`\\b${animalSingular}s?\\b`, "i");
      const offendingStep = steps.find(s => stillInMethod.test(s));
      if (offendingStep) {
        issues.push(`substituted ingredient "${animalSingular}" still referenced in adapted method`);
      }
    }

    // 6. Rule-engine prohibited phrases — catch any phrase the AI was explicitly told to avoid
    const methodText2 = steps.join(" ");
    for (const phrase of ruleProhibitedPhrases) {
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(escaped, "i").test(methodText2)) {
        issues.push(`prohibited phrase "${phrase}" found in adapted method`);
      }
    }

    return issues;
  }

  // Update instruction steps to reference new ingredient names.
  // For each change, finds the original ingredient name (or common short form) and replaces it
  // with the replacement name in all instruction steps.
  function applyHouseholdSafeInstructions(
    originalInstructions: string[],
    changes: import("@shared/meal-adaptation").HouseholdSafeIngredientChange[]
  ): string[] {
    let steps = [...originalInstructions];
    for (const change of changes) {
      if (!change.replacement) continue;
      const origName = extractIngredientName(change.original);
      const replName = extractIngredientName(change.replacement);
      if (!origName || !replName || origName.toLowerCase() === replName.toLowerCase()) continue;
      // Also try just the last meaningful word (e.g. "Minced Beef" → try "beef" and "mince")
      const escapedOrig = origName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`\\b${escapedOrig}s?\\b`, "gi");
      steps = steps.map(step => step.replace(pattern, replName));
    }
    return steps;
  }

  function applyHouseholdSafeIngredients(
    originalIngredients: string[],
    changes: import("@shared/meal-adaptation").HouseholdSafeIngredientChange[]
  ): string[] {
    const result: string[] = [];
    const matchedIdx = new Set<number>();
    for (const ing of originalIngredients) {
      const ci = changes.findIndex((c, i) =>
        !matchedIdx.has(i) && ing.toLowerCase().includes(c.original.toLowerCase())
      );
      if (ci !== -1) {
        matchedIdx.add(ci);
        const c = changes[ci];
        if (c.replacement !== null) result.push(c.replacement); // null = remove
      } else {
        result.push(ing);
      }
    }
    // Append any unmatched replacements (new ingredients not in original list)
    changes.forEach((c, i) => {
      if (!matchedIdx.has(i) && c.replacement !== null) result.push(c.replacement);
    });
    return result;
  }

  app.post("/api/planner/entries/:entryId/accept-household-safe-variant", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const entryId = Number(req.params.entryId);
      if (isNaN(entryId)) return res.status(400).json({ message: "Invalid entry ID" });

      // Ownership check
      const entry = await storage.getPlannerEntryById(entryId);
      if (!entry) return res.status(404).json({ message: "Entry not found" });
      const day = await storage.getPlannerDay(entry.dayId);
      if (!day) return res.status(404).json({ message: "Entry not found" });
      const week = await storage.getPlannerWeek(day.weekId);
      const householdId = await getHouseholdForUser(req.user!.id);
      if (!week || week.householdId !== householdId) return res.status(404).json({ message: "Entry not found" });

      // Parse optional user overrides from body
      const bodyParsed = z.object({
        variantName: z.string().min(1).max(200).optional(),
        editedInstructions: z.array(z.string()).optional(),
      }).safeParse(req.body);
      const userVariantName = bodyParsed.success ? bodyParsed.data.variantName?.trim() : undefined;
      const userEditedInstructions = bodyParsed.success ? bodyParsed.data.editedInstructions : undefined;

      // Require adaptation result with a household-safe preview before doing anything
      const adaptationResult = entry.adaptationResult as import("@shared/meal-adaptation").AdaptationResult | null;
      if (!adaptationResult?.householdSafePreview) {
        return res.status(400).json({ message: "No household-safe preview found. Run tailoring first." });
      }
      const preview = adaptationResult.householdSafePreview;

      // Block acceptance of adaptations that failed validation — method may be incoherent
      if (preview.validationFailed) {
        return res.status(400).json({ message: "This adaptation needs review before it can be accepted. Re-run tailoring to generate a new version." });
      }

      // Get the meal currently on this entry
      const currentMeal = await storage.getMeal(entry.mealId);
      if (!currentMeal) return res.status(404).json({ message: "Meal not found" });

      // Resolve: original meal to base ingredient changes on, and whether a variant already exists
      const isUpdate = !!currentMeal.isHouseholdSafeVariant;
      const originalMealId = isUpdate
        ? (entry.originalMealIdBeforeVariant ?? currentMeal.originalMealId ?? currentMeal.id)
        : currentMeal.id;

      const originalMeal = isUpdate
        ? await storage.getMeal(originalMealId)
        : currentMeal;
      if (!originalMeal) return res.status(404).json({ message: "Original meal not found" });

      // When updating an existing variant, apply changes against the variant's current ingredients —
      // the AI was shown the variant, so its `original` strings match the variant, not the true original.
      // Applying to the original would throw away all prior dairy/allergen substitutions.
      // On first create, apply to the original (currentMeal IS the original).
      const baseIngredients = isUpdate ? currentMeal.ingredients : originalMeal.ingredients;
      const baseInstructions = isUpdate ? (currentMeal.instructions ?? []) : (originalMeal.instructions ?? []);

      const variantIngredients = applyHouseholdSafeIngredients(
        baseIngredients,
        preview.ingredientChanges
      );

      // Use user-edited instructions if provided, else AI-rewritten, else original base
      const variantInstructions =
        (userEditedInstructions && userEditedInstructions.length > 0) ? userEditedInstructions
        : preview.methodChanges.length > 0 ? preview.methodChanges
        : baseInstructions;

      // Build historical restriction snapshot with stable eater IDs
      const eaterRows = await storage.getHouseholdEaters(householdId);
      const guestEaters = (entry.guestEaters as import("@shared/household-eater").GuestEater[] | null) ?? [];

      // PROD6 — THE PERSISTENCE GATE. Re-validated here, not trusted from the preview.
      //
      // The preview was gated when it was generated, and that is not sufficient on its
      // own for three reasons: `userEditedInstructions` arrives from the client and was
      // never gated at all; `isUpdate` applies changes against the VARIANT's current
      // ingredients rather than the original, so the composed result differs from what
      // was previewed; and the restriction set can change between preview and accept.
      //
      // What is written here is labelled `household-safe-variant` and carries a
      // `householdSafeFor` snapshot — the row asserts a safety claim about real people.
      // It must be true at the moment of the write, so the FINAL composed ingredients
      // and instructions are what gets checked, not the diff that produced them.
      const acceptSafetyCtx = await resolveHouseholdSafetyContext(req.user!.id);
      const acceptRestrictions = unionHardRestrictions(acceptSafetyCtx, guestEaters);
      const acceptVerdict =
        acceptSafetyCtx.status === "unavailable"
          ? refuseAdaptation()
          : validateAdaptationSafety(
              { ingredients: variantIngredients, instructions: variantInstructions },
              acceptRestrictions,
            );
      if (!acceptVerdict.safe) {
        console.error(
          `[ADAPT_SAFETY] REFUSED PERSIST — entry ${entryId} variant violates household restrictions.`,
          acceptVerdict.unavailable
            ? "Safety context unavailable."
            : acceptVerdict.violations.map(
                (v) => `${v.field}: "${v.value}" → [${v.restrictionIds.join(", ") || "custom-restriction"}]`,
              ),
        );
        return res.status(422).json({
          message: acceptVerdict.unavailable
            ? safetyUnavailableNote({
                subject: "this version",
                consequence: "we haven't saved it",
              })
            : "This version still contains something your household can't eat, so we haven't saved it.",
          code: acceptVerdict.unavailable ? "HOUSEHOLD_SAFETY_UNAVAILABLE" : "ADAPTATION_VIOLATES_RESTRICTIONS",
          violations: acceptVerdict.violations,
        });
      }

      const householdSafeFor: import("@shared/meal-adaptation").HouseholdSafeForSnapshot = {
        eaters: [
          ...eaterRows.map(e => ({
            id: e.id,
            displayName: e.displayName,
            hardRestrictions: e.hardRestrictions ?? [],
            dietTypes: e.defaultDietTypes ?? [],
            isGuest: false as const,
          })),
          ...guestEaters.map(g => ({
            id: g.id,
            displayName: g.displayName,
            hardRestrictions: g.hardRestrictions,
            dietTypes: g.dietTypes,
            isGuest: true as const,
          })),
        ],
        generatedAt: new Date().toISOString(),
        originalMealName: originalMeal.name,
      };

      // Derive diet types from accommodations rather than blindly copying the original's
      const variantDietTypes = deriveVariantDietTypes(
        originalMeal.dietTypes,
        preview.accommodates ?? [],
      );

      let variantMeal: import("@shared/schema").Meal;

      // Resolve the variant name: user-supplied > rule-based > fallback
      const resolvedVariantName = userVariantName
        || generateHouseholdVariantName(originalMeal.name, preview);

      if (isUpdate) {
        // Variant already exists — update content and rename if user supplied a new name
        await storage.updateHouseholdSafeVariantContent(currentMeal.id, {
          ingredients: variantIngredients,
          instructions: variantInstructions,
          householdSafeFor,
          dietTypes: variantDietTypes,
        });
        if (userVariantName && userVariantName !== currentMeal.name) {
          await storage.updateMealName(currentMeal.id, req.user!.id, userVariantName);
        }
        variantMeal = { ...currentMeal, name: userVariantName ?? currentMeal.name, ingredients: variantIngredients, instructions: variantInstructions, householdSafeFor, dietTypes: variantDietTypes };
        // Sync meal_diets join table atomically with the variant's derived diet types
        await syncVariantMealDiets(currentMeal.id, variantDietTypes);
        console.log(`[VARIANT] updated existing variant meal ${currentMeal.id} for entry ${entryId} — dietTypes: [${variantDietTypes.join(", ")}]`);
      } else {
        // First time — create a new variant meal row; original is never touched
        variantMeal = await storage.createMeal(req.user!.id, {
          name: resolvedVariantName,
          ingredients: variantIngredients,
          instructions: variantInstructions,
          imageUrl: originalMeal.imageUrl ?? undefined,
          servings: originalMeal.servings,
          categoryId: originalMeal.categoryId ?? undefined,
          mealSourceType: "household-safe-variant",
          isReadyMeal: false,
          isSystemMeal: false,
          mealFormat: originalMeal.mealFormat,
          dietTypes: variantDietTypes,
          isFreezerEligible: false,
          audience: originalMeal.audience,
          isDrink: originalMeal.isDrink,
          drinkType: originalMeal.drinkType ?? undefined,
          originalMealId: originalMeal.id,
          kind: originalMeal.kind,
          isHouseholdSafeVariant: true,
          householdSafeFor,
          variantKind: "household_safe",
          showInCookbook: false,
        });
        // Sync meal_diets join table atomically with the variant's derived diet types
        await syncVariantMealDiets(variantMeal.id, variantDietTypes);
        // Repoint planner entry; store original meal ID for future revert
        await storage.acceptHouseholdSafeVariant(entryId, variantMeal.id, originalMeal.id);
        console.log(`[VARIANT] created variant meal ${variantMeal.id} from original ${originalMeal.id} for entry ${entryId} — dietTypes: [${variantDietTypes.join(", ")}]`);
      }

      // Clear the preview from the stored adaptation result
      await storage.savePlannerEntryAdaptation(entryId, { ...adaptationResult, householdSafePreview: null });

      res.status(201).json({ variantMeal, originalMealId: originalMeal.id });

    } catch (err: any) {
      console.error("[VARIANT] accept error:", err?.message, err?.stack);
      res.status(500).json({ message: "Failed to create household-safe variant — please try again" });
    }
  });

  // ── Household-safe variant cookbook visibility ────────────────────────────────

  app.patch("/api/meals/:id/cookbook-visibility", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealId = Number(req.params.id);
    if (isNaN(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
    const body = z.object({ show: z.boolean() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ message: "show (boolean) required" });

    const meal = await storage.getMeal(mealId);
    if (!meal || meal.userId !== req.user!.id) return res.status(404).json({ message: "Not found" });
    if (meal.variantKind !== "household_safe") {
      return res.status(400).json({ message: "Only household-safe variants can be shown in cookbook" });
    }

    const updated = await storage.setMealShowInCookbook(mealId, req.user!.id, body.data.show);
    res.json(updated);
  });

  // ── My Diary ─────────────────────────────────────────────────────────────────

  app.get("/api/food-diary/:date", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { date } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Invalid date format" });
    const day = await storage.getFoodDiaryDay(req.user!.id, date);
    const entries = await storage.getFoodDiaryEntries(req.user!.id, date);
    const metrics = await storage.getFoodDiaryMetrics(req.user!.id, date);
    res.json({ day, entries, metrics });
  });

  app.post("/api/food-diary/:date/copy-from-planner", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { date } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Invalid date format" });
    const { slots } = z.object({
      slots: z.array(z.string()).optional(),
    }).parse(req.body);
    try {
      const result = await storage.copyPlannerToFoodDiary(req.user!.id, date, slots);
      res.json(result);
    } catch (err) {
      console.error("[Diary] copy-from-planner error:", err);
      res.status(500).json({ message: "Failed to copy from planner" });
    }
  });

  app.post("/api/food-diary/:date/log-meal", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { date } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Invalid date format" });
    const { mealId, mealSlot } = z.object({
      mealId: z.number().int(),
      mealSlot: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'drink']),
    }).parse(req.body);
    const meal = await storage.getMeal(mealId);
    if (!meal || (meal.userId !== req.user!.id && !meal.isSystemMeal)) {
      return res.status(404).json({ message: "Meal not found" });
    }
    const result = await storage.logMealToDiary(req.user!.id, date, mealId, mealSlot);
    res.status(201).json(result);
  });

  app.post("/api/food-diary/:date/entries", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { date } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Invalid date format" });
    const { name, mealSlot, notes } = z.object({
      name: z.string().min(1),
      mealSlot: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'drink']),
      notes: z.string().optional(),
    }).parse(req.body);
    const entry = await storage.createFoodDiaryEntry(req.user!.id, date, {
      dayId: 0,
      userId: req.user!.id,
      name,
      mealSlot,
      notes: notes ?? null,
      sourceType: 'manual',
      sourcePlannerEntryId: null,
    });
    // Track usage for recent/frequent (Epic 3)
    storage.recordItemUsage(req.user!.id, 'manual', name).catch(() => {});
    res.status(201).json(entry);
  });

  app.patch("/api/food-diary/entries/:entryId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const entryId = Number(req.params.entryId);
    if (isNaN(entryId)) return res.status(400).json({ message: "Invalid entry ID" });
    const data = z.object({
      name: z.string().min(1).optional(),
      notes: z.string().nullable().optional(),
      mealSlot: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'drink']).optional(),
    }).parse(req.body);
    const updated = await storage.updateFoodDiaryEntry(entryId, req.user!.id, data);
    if (!updated) return res.status(404).json({ message: "Entry not found" });
    res.json(updated);
  });

  app.delete("/api/food-diary/entries/:entryId", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const entryId = Number(req.params.entryId);
    if (isNaN(entryId)) return res.status(400).json({ message: "Invalid entry ID" });
    await storage.deleteFoodDiaryEntry(entryId, req.user!.id);
    res.sendStatus(204);
  });

  app.patch("/api/food-diary/:date/metrics", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { date } = req.params;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Invalid date format" });
    const data = z.object({
      weightKg: z.number().positive().nullable().optional(),
      moodApples: z.number().int().min(1).max(5).nullable().optional(),
      sleepHours: z.number().min(0).max(24).nullable().optional(),
      energyApples: z.number().int().min(1).max(5).nullable().optional(),
      notes: z.string().nullable().optional(),
      stuckToPlan: z.boolean().nullable().optional(),
      customValues: z.record(z.string()).nullable().optional(),
    }).parse(req.body);
    const userId = req.user!.id;
    const prefs = await storage.getUserPreferences(userId);
    let bmi: number | null = null;
    if (data.weightKg && prefs?.heightCm) {
      const heightM = prefs.heightCm / 100;
      bmi = Math.round((data.weightKg / (heightM * heightM)) * 10) / 10;
    }
    const metrics = await storage.upsertFoodDiaryMetrics(userId, date, { ...data, bmi });
    res.json(metrics);
  });

  app.get("/api/food-diary/metrics/trends", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const days = req.query.days ? Number(req.query.days) : 90;
    const trends = await storage.getFoodDiaryMetricsTrends(req.user!.id, days);
    res.json(trends);
  });

  app.get("/api/savings/aggregates", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const aggregates = await storage.getSavingsAggregates(req.user!.id);
      res.json(aggregates);
    } catch (err) {
      console.error("[Savings] Failed to fetch aggregates:", err);
      res.status(500).json({ message: "Failed to fetch savings aggregates" });
    }
  });

  app.post("/api/food-diary/import/preview", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const rowSchema = z.object({
      date: z.string(),
      weightKg: z.number().optional(),
      sleepHours: z.number().optional(),
      moodApples: z.number().optional(),
      energyApples: z.number().optional(),
      notes: z.string().optional(),
      stuckToPlan: z.boolean().optional(),
      calories: z.number().optional(),
      mealSlot: z.string().optional(),
      entryName: z.string().optional(),
    });
    const bodySchema = z.object({ rows: z.array(z.record(z.unknown())) });
    const { rows } = bodySchema.parse(req.body);
    const validRows: object[] = [];
    const invalidRows: { row: object; errors: string[] }[] = [];
    for (const raw of rows) {
      const errors: string[] = [];
      const r = raw as Record<string, unknown>;
      if (!r.date || typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
        errors.push("date is required and must be YYYY-MM-DD");
      }
      if (r.moodApples !== undefined) {
        const v = Number(r.moodApples);
        if (isNaN(v) || v < 1 || v > 5) errors.push("moodApples must be 1–5");
      }
      if (r.energyApples !== undefined) {
        const v = Number(r.energyApples);
        if (isNaN(v) || v < 1 || v > 5) errors.push("energyApples must be 1–5");
      }
      if (r.weightKg !== undefined && isNaN(Number(r.weightKg))) errors.push("weightKg must be numeric");
      if (r.sleepHours !== undefined && isNaN(Number(r.sleepHours))) errors.push("sleepHours must be numeric");
      if (r.calories !== undefined && isNaN(Number(r.calories))) errors.push("calories must be numeric");
      if (errors.length > 0) {
        invalidRows.push({ row: raw as object, errors });
      } else {
        const parsed = rowSchema.safeParse({
          ...r,
          weightKg: r.weightKg !== undefined ? Number(r.weightKg) : undefined,
          sleepHours: r.sleepHours !== undefined ? Number(r.sleepHours) : undefined,
          moodApples: r.moodApples !== undefined ? Number(r.moodApples) : undefined,
          energyApples: r.energyApples !== undefined ? Number(r.energyApples) : undefined,
          calories: r.calories !== undefined ? Number(r.calories) : undefined,
        });
        validRows.push(parsed.success ? parsed.data : (raw as object));
      }
    }
    res.json({ validRows, invalidRows });
  });

  app.post("/api/food-diary/import/confirm", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const bodySchema = z.object({
      rows: z.array(z.record(z.unknown())),
      strategy: z.enum(["skip", "overwrite", "merge"]).default("skip"),
    });
    const { rows, strategy } = bodySchema.parse(req.body);
    const userId = req.user!.id;
    const metricRows: Array<Partial<{ weightKg: number; sleepHours: number; moodApples: number; energyApples: number; notes: string; stuckToPlan: boolean }> & { date: string }> = [];
    const entryRows: Array<{ date: string; mealSlot: string; name: string; notes?: string | null }> = [];
    for (const raw of rows) {
      const r = raw as Record<string, unknown>;
      const date = String(r.date);
      const hasMetricData = r.weightKg !== undefined || r.sleepHours !== undefined || r.moodApples !== undefined || r.energyApples !== undefined || r.notes !== undefined || r.stuckToPlan !== undefined;
      const hasEntryData = r.mealSlot !== undefined && r.entryName !== undefined;
      if (hasMetricData) {
        const row: typeof metricRows[number] = { date };
        if (r.weightKg !== undefined) row.weightKg = Number(r.weightKg);
        if (r.sleepHours !== undefined) row.sleepHours = Number(r.sleepHours);
        if (r.moodApples !== undefined) row.moodApples = Number(r.moodApples);
        if (r.energyApples !== undefined) row.energyApples = Number(r.energyApples);
        if (r.notes !== undefined) row.notes = String(r.notes);
        if (r.stuckToPlan !== undefined) row.stuckToPlan = Boolean(r.stuckToPlan);
        metricRows.push(row);
      }
      if (hasEntryData) {
        entryRows.push({
          date,
          mealSlot: String(r.mealSlot),
          name: String(r.entryName),
          notes: r.notes !== undefined ? String(r.notes) : null,
        });
      }
    }
    try {
      const metricsResult = metricRows.length > 0
        ? await storage.bulkUpsertFoodDiaryMetrics(userId, metricRows, strategy)
        : { imported: 0, skipped: 0, failed: 0 };
      const entriesResult = entryRows.length > 0
        ? await storage.bulkCreateFoodDiaryEntries(userId, entryRows, strategy)
        : { imported: 0, skipped: 0, failed: 0 };
      res.json({
        imported: metricsResult.imported + entriesResult.imported,
        skipped: metricsResult.skipped + entriesResult.skipped,
        failed: metricsResult.failed + entriesResult.failed,
      });
    } catch (err) {
      console.error("[DiaryImport] confirm error:", err);
      res.status(500).json({ message: "Import failed" });
    }
  });

  // ── WS1 — Pantry Explore / Nutrition Knowledge Hub (READ ONLY) ──────────────
  // Surfaces the WS0 editorial registry to the Pantry Explore UI. Every handler
  // reads through the display layer of nutrition-knowledge-registry, which has
  // already stripped internal editorial signals (source / evidence / confidence).
  // Nothing here writes, ranks, plans or recommends — it only retrieves.

  app.get("/api/knowledge/search", async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json({ query: "", foods: [], nutrients: [], benefits: [] });
    try {
      res.json(await searchKnowledgeRegistry(q));
    } catch (err) {
      console.error("[Knowledge] search error:", err);
      res.status(500).json({ message: "Knowledge search failed" });
    }
  });

  app.get("/api/knowledge/categories", async (_req, res) => {
    try {
      res.json(await listFoodCategories());
    } catch (err) {
      console.error("[Knowledge] categories error:", err);
      res.status(500).json({ message: "Failed to fetch categories" });
    }
  });

  app.get("/api/knowledge/foods", async (req, res) => {
    const category = req.query.category ? String(req.query.category) : undefined;
    try {
      res.json(await listFoodCards(category));
    } catch (err) {
      console.error("[Knowledge] foods error:", err);
      res.status(500).json({ message: "Failed to fetch foods" });
    }
  });

  app.get("/api/knowledge/foods/:slug", async (req, res) => {
    try {
      const detail = await getFoodDetailView(req.params.slug);
      if (!detail) return res.status(404).json({ message: "Food not found" });
      res.json(detail);
    } catch (err) {
      console.error("[Knowledge] food detail error:", err);
      res.status(500).json({ message: "Failed to fetch food" });
    }
  });

  // Resolve the existing image from the knowledge owner first. Only selected
  // foods without a canonical image fall through to transient Unsplash search.
  app.get("/api/foods/:canonicalSlug/image", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const canonicalSlug = req.params.canonicalSlug;
    try {
      const { knowledgeSlugForCanonicalSlug } = await import("@shared/canonical/food-report-adapter");
      const knowledgeSlug = knowledgeSlugForCanonicalSlug(canonicalSlug);
      if (knowledgeSlug) {
        const detail = await getFoodDetailView(knowledgeSlug);
        if (detail?.food.imageUrl) {
          res.setHeader("Cache-Control", "private, max-age=3600");
          return res.json({ image: { imageUrl: detail.food.imageUrl, alt: detail.food.name, source: "knowledge" } });
        }
      }
      const searchName = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (searchName.length < 2 || searchName.length > 100) return res.json({ image: null });
      res.setHeader("Cache-Control", "private, max-age=3600");
      return res.json({ image: await searchPixabayFoodImage(searchName) });
    } catch {
      return res.json({ image: null });
    }
  });

  app.get("/api/knowledge/nutrients/:slug", async (req, res) => {
    try {
      const detail = await getNutrientDetailView(req.params.slug);
      if (!detail) return res.status(404).json({ message: "Nutrient not found" });
      res.json(detail);
    } catch (err) {
      console.error("[Knowledge] nutrient detail error:", err);
      res.status(500).json({ message: "Failed to fetch nutrient" });
    }
  });

  app.get("/api/knowledge/benefits/:slug", async (req, res) => {
    try {
      const detail = await getBenefitDetailView(req.params.slug);
      if (!detail) return res.status(404).json({ message: "Benefit not found" });
      res.json(detail);
    } catch (err) {
      console.error("[Knowledge] benefit detail error:", err);
      res.status(500).json({ message: "Failed to fetch benefit" });
    }
  });

  // ── M1: Batch ingredient → WS0 knowledge lookup ────────────────────────────
  // Resolves pre-normalised ingredient strings to WS0 nutrients + benefits.
  // Used by PlantDiversityReport and MealUpliftPanel (replaces nutrition-benefit-library.ts).
  // Returns only matched foods — absent key = no knowledge = honest empty state.
  app.post("/api/knowledge/ingredient-lookup", async (req, res) => {
    try {
      const { ingredients } = req.body as { ingredients?: unknown };
      if (!Array.isArray(ingredients)) {
        return res.status(400).json({ message: "ingredients must be an array" });
      }
      const safe = ingredients
        .filter((i): i is string => typeof i === "string" && i.trim().length > 0)
        .slice(0, 200);
      const result = await resolveIngredientsToKnowledgeSummary(safe);
      res.json(result);
    } catch (err) {
      console.error("[Knowledge] ingredient-lookup error:", err);
      res.status(500).json({ message: "Ingredient lookup failed" });
    }
  });

  // ── WX8: Household Nutrition Centre ─────────────────────────────────────────
  // Read-only assembly over canonical owners (household planner history, WS0
  // Knowledge Registry, Discovery, Seasonality, Nutrition Enhancement). Owns
  // nothing; persists nothing. Returns { available: false } when the household
  // has no planner history — the client Centre then hides its household sections.
  app.get("/api/nutrition-centre", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const householdId = await getHouseholdForUser(req.user!.id);
      if (householdId == null) {
        return res.json({ available: false });
      }
      // NUTUI3 / FOODUI6 — "window" is the only accepted deviation from
      // today's default; anything else (missing, misspelled, tampered) falls
      // back to "all-time" rather than erroring, matching this route's
      // existing total-read posture. "week" is only read for window ===
      // "this-week", and only an honest planner week number is accepted.
      const window =
        req.query.window === "this-year"
          ? "this-year"
          : req.query.window === "this-week"
            ? "this-week"
            : "all-time";
      const weekParam = Number(req.query.week);
      const thisWeekNumber =
        window === "this-week" && Number.isInteger(weekParam) && weekParam > 0
          ? weekParam
          : undefined;
      // A "this-week" request with no resolvable week number has nothing to
      // scope to — fall back to "all-time" rather than silently returning
      // all-time figures mislabelled as one week's.
      const effectiveWindow = window === "this-week" && thisWeekNumber === undefined ? "all-time" : window;
      const centre = await assembleNutritionCentre(householdId, new Date(), effectiveWindow, thisWeekNumber);
      res.json(centre);
    } catch (err) {
      console.error("[WX8] nutrition-centre error:", err);
      res.status(500).json({ message: "Failed to assemble nutrition centre" });
    }
  });

  // ── Food Knowledge (Encyclopedia) ──────────────────────────────────────────
  app.get("/api/food-knowledge", async (req, res) => {
    try {
      const entries = await storage.getFoodKnowledgeAll();
      res.json(entries);
    } catch (err) {
      console.error("[FoodKnowledge] list error:", err);
      res.status(500).json({ message: "Failed to fetch food knowledge" });
    }
  });

  app.get("/api/food-knowledge/search", async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json([]);
    try {
      const results = await storage.searchFoodKnowledge(q);
      res.json(results);
    } catch (err) {
      console.error("[FoodKnowledge] search error:", err);
      res.status(500).json({ message: "Search failed" });
    }
  });

  app.get("/api/food-knowledge/:slug", async (req, res) => {
    try {
      const entry = await storage.getFoodKnowledgeBySlug(req.params.slug);
      if (!entry) return res.status(404).json({ message: "Not found" });

      // Enrich with USDA nutrient snapshot for whole foods (best-effort, non-blocking)
      let nutrientSnapshot = null;
      if (entry.type === "food" || entry.type === "ingredient") {
        const { getWholeFoodSnapshot } = await import("./lib/usda-whole-food-service");
        nutrientSnapshot = await getWholeFoodSnapshot(entry.slug);
      }

      res.json({ ...entry, nutrientSnapshot });
    } catch (err) {
      console.error("[FoodKnowledge] slug error:", err);
      res.status(500).json({ message: "Failed to fetch entry" });
    }
  });

  // ── Meal Items (Epic 1) ───────────────────────────────────────────────────

  app.get("/api/meals/:id/items", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealId = Number(req.params.id);
    if (isNaN(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
    const meal = await storage.getMeal(mealId);
    if (!meal || (meal.userId !== req.user!.id && !meal.isSystemMeal)) {
      return res.status(404).json({ message: "Meal not found" });
    }
    res.json(await storage.getMealItems(mealId));
  });

  app.post("/api/meals/:id/items", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const mealId = Number(req.params.id);
    if (isNaN(mealId)) return res.status(400).json({ message: "Invalid meal ID" });
    const meal = await storage.getMeal(mealId);
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }
    const { type, referenceId, name, quantity } = z.object({
      type: z.enum(['recipe', 'product', 'manual']),
      referenceId: z.number().int().nullable().optional(),
      name: z.string().min(1),
      quantity: z.string().optional(),
    }).parse(req.body);
    const item = await storage.addMealItem({ mealId, type, referenceId: referenceId ?? null, name, quantity: quantity ?? null });
    // Track usage (Epic 3)
    storage.recordItemUsage(req.user!.id, type, name, referenceId ?? null).catch(() => {});
    res.status(201).json(item);
  });

  app.delete("/api/meal-items/:id", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const itemId = Number(req.params.id);
    const { mealId } = z.object({ mealId: z.number().int() }).parse(req.body);
    if (isNaN(itemId)) return res.status(400).json({ message: "Invalid item ID" });
    const meal = await storage.getMeal(mealId);
    if (!meal || meal.userId !== req.user!.id) {
      return res.status(404).json({ message: "Meal not found" });
    }
    await storage.deleteMealItem(itemId, mealId);
    res.sendStatus(204);
  });

  // ── Recent + Frequent Items (Epic 3) ─────────────────────────────────────

  app.get("/api/user-items/recent", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    res.json(await storage.getRecentItems(req.user!.id));
  });

  app.get("/api/user-items/frequent", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    res.json(await storage.getFrequentItems(req.user!.id));
  });

  // ── Ingredient-based recipe suggestions ───────────────────────────────────

  app.post("/api/suggest-from-ingredients", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { ingredients } = z.object({ ingredients: z.string().min(1).max(2000) }).parse(req.body);
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ message: "AI not configured" });

    // Load household safety context — must be resolved before the AI prompt is built.
    // FAIL CLOSED (SURF1B): if we cannot resolve the household's allergens we refuse
    // to suggest food. Previously this caught and continued with no safety context,
    // producing suggestions for a household whose restrictions we could not see.
    let hardRestrictions: string[] = [];
    let excludedIngredients: string[] = [];
    try {
      const [restrictions, prefs] = await Promise.all([
        collectHouseholdHardRestrictions(req.user!.id),
        storage.getUserPreferences(req.user!.id),
      ]);
      hardRestrictions = restrictions;
      excludedIngredients = prefs?.excludedIngredients ?? [];
    } catch (err) {
      console.error('[suggest-from-ingredients] Household safety context unresolved — refusing to suggest meals', err);
      return res.status(503).json({
        message: safetyUnavailableNote({
          subject: "this",
          consequence: "we're not going to guess",
          retryable: true,
        }),
        code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
      });
    }

    // Build restriction block — only included when there are actual restrictions
    const restrictionBlock = hardRestrictions.length > 0
      ? `\n\nHOUSEHOLD HARD RESTRICTIONS — These must never be violated.\nThe household cannot consume: ${hardRestrictions.join(', ')}.\nIf a meal concept normally contains a restricted ingredient, suggest only a clearly adapted version that completely omits the restricted ingredient, or do not suggest it at all. Do not suggest any meal where the restricted ingredient is essential to the dish and cannot be reasonably omitted.`
      : '';

    const preferenceBlock = excludedIngredients.length > 0
      ? `\n\nHousehold preference — try to avoid: ${excludedIngredients.join(', ')}.`
      : '';

    try {
      const { default: OpenAI } = await import("openai");
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      const systemPrompt = `You are a recipe suggestion assistant. Given a list of ingredients the user has, return exactly 3 meal ideas they could make. Prioritise using all provided ingredients, minimise extra ingredients needed beyond what was listed.

Return ONLY a valid JSON object with this exact shape:
{
  "suggestions": [
    {
      "title": "Recipe Name",
      "description": "One sentence describing the dish",
      "extraIngredients": ["extra1", "extra2"],
      "effort": "easy"
    }
  ]
}

Rules:
- "effort" must be exactly one of: "easy", "medium", "involved"
- "extraIngredients" is an array of key additional ingredients not in the user's list (empty array if none needed)
- Return exactly 3 suggestions, no duplicates
- No markdown, no explanation, no extra keys${restrictionBlock}${preferenceBlock}`;
      // 2026-12-01 — same gpt-6-luna param bug as import-recipe-from-text
      // (rejects max_tokens and any temperature other than 1).
      const completion = await client.chat.completions.create({
        model: 'gpt-6-luna',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Ingredients I have: ${ingredients}` },
        ],
        temperature: 1,
        max_completion_tokens: 600,
        response_format: { type: 'json_object' },
      });
      const raw = completion.choices[0]?.message?.content?.trim() ?? '{}';
      const parsed = JSON.parse(raw);
      const rawSuggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions.slice(0, 3) : [];

      // PROD6 — VALIDATE THE ANSWER, not just the question.
      //
      // SURF1B made this route fail closed when the household could not be RESOLVED,
      // and put the restrictions in the prompt. Neither checks what came back. A
      // prompt is an instruction to a model, not a guarantee about its output — the
      // same gap PROD5 found on the planner adapt path, in a route that also calls
      // `new OpenAI()` directly.
      //
      // Each suggestion is checked on the text the household would act on: the dish
      // title and the extras it says to buy. Unsafe ones are DROPPED rather than
      // refusing the whole response — a tree-nut household asking what to cook should
      // still get the two safe ideas, and must never see the third.
      const suggestions = rawSuggestions.filter((s: any) => {
        const verdict = validateAdaptationSafety(
          {
            ingredients: Array.isArray(s?.extraIngredients) ? s.extraIngredients : [],
            instructions: [s?.title, s?.description],
          },
          hardRestrictions,
        );
        if (!verdict.safe) {
          console.error(
            `[ADAPT_SAFETY] suggest-from-ingredients dropped an unsafe suggestion "${s?.title}" —`,
            verdict.violations.map((v) => `${v.field}: "${v.value}" → [${v.restrictionIds.join(", ") || "custom-restriction"}]`),
          );
        }
        return verdict.safe;
      });

      // Never present a filtered list as if it were the whole answer.
      const withheld = rawSuggestions.length - suggestions.length;
      res.json({
        suggestions,
        ...(withheld > 0 && {
          withheldForSafety: withheld,
          withheldNote:
            suggestions.length === 0
              ? nothingSuitableNote({ attempt: "suggest anything from these ingredients" })
              : withheldNote({ count: withheld, noun: "idea" }),
        }),
      });
    } catch (err) {
      console.error("[suggest-from-ingredients]", err);
      res.status(500).json({ message: "Failed to generate suggestions" });
    }
  });

  app.post("/api/generate-recipe-from-suggestion", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const { ingredients, title, description } = z.object({
      ingredients: z.string().min(1).max(2000),
      title: z.string().min(1).max(200),
      description: z.string().max(500).optional(),
    }).parse(req.body);
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ message: "AI not configured" });

    // Load household safety context — must be resolved before recipe generation.
    // FAIL CLOSED (SURF1B): a recipe generated without the household's allergens in
    // the prompt is not a degraded recipe, it is an unsafe one. Previously this
    // caught and continued.
    let hardRestrictions: string[] = [];
    let excludedIngredients: string[] = [];
    try {
      const [restrictions, prefs] = await Promise.all([
        collectHouseholdHardRestrictions(req.user!.id),
        storage.getUserPreferences(req.user!.id),
      ]);
      hardRestrictions = restrictions;
      excludedIngredients = prefs?.excludedIngredients ?? [];
    } catch (err) {
      console.error('[generate-recipe-from-suggestion] Household safety context unresolved — refusing to generate a recipe', err);
      return res.status(503).json({
        message: safetyUnavailableNote({
          subject: "this",
          consequence: "we're not going to guess",
          retryable: true,
        }),
        code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
      });
    }

    const restrictionBlock = hardRestrictions.length > 0
      ? `\n\nHOUSEHOLD HARD RESTRICTIONS — These must never be violated.\nThe household cannot consume: ${hardRestrictions.join(', ')}.\n- The generated ingredients list must not include any restricted ingredient, directly or as a component of another ingredient.\n- The instructions must not reintroduce any restricted ingredient at any step.\n- If adapting a recipe concept to remove a restricted ingredient, make the adaptation explicit in the title or as a note.`
      : '';

    const preferenceBlock = excludedIngredients.length > 0
      ? `\n\nHousehold preference — avoid these ingredients where possible: ${excludedIngredients.join(', ')}.`
      : '';

    try {
      const { default: OpenAI } = await import("openai");
      const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      const systemPrompt = `You are a recipe generation assistant. Generate a complete, practical recipe card. Return ONLY a valid JSON object with this exact shape:
{
  "title": "Recipe Name",
  "ingredients": ["200g pasta", "2 cloves garlic, minced"],
  "instructions": ["First step.", "Second step."],
  "servings": 2
}

Rules:
- "ingredients": array of strings, each with quantity and ingredient name
- "instructions": array of strings, each a complete step (do not number them, no leading numbers or bullets)
- "servings": positive integer
- Use the provided base ingredients as the foundation, add only necessary extras
- Keep it practical and home-cook friendly
- No markdown, no extra keys${restrictionBlock}${preferenceBlock}`;
      const userMsg = `Recipe: "${title}"${description ? ` — ${description}` : ''}
Base ingredients the user has: ${ingredients}
Generate a complete recipe using these as the foundation.`;
      // 2026-12-01 — same gpt-6-luna param bug as import-recipe-from-text
      // (rejects max_tokens and any temperature other than 1).
      const completion = await client.chat.completions.create({
        model: 'gpt-6-luna',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMsg },
        ],
        temperature: 1,
        max_completion_tokens: 1200,
        response_format: { type: 'json_object' },
      });
      const raw = completion.choices[0]?.message?.content?.trim() ?? '{}';
      const parsed = JSON.parse(raw);
      const genIngredients = Array.isArray(parsed.ingredients) ? parsed.ingredients : [];
      const genInstructions = Array.isArray(parsed.instructions) ? parsed.instructions : [];

      // PROD6 — VALIDATE THE ANSWER, not just the question.
      //
      // This route returns a COMPLETE recipe card the household cooks from and can
      // save. The restrictions were in the prompt; nothing checked whether the model
      // honoured them. Both halves are checked, because an allergen can enter as an
      // ingredient OR appear only in a step ("finish with a spoon of tahini") — the
      // method-blindness PROD5 logged as §10.5 and the reason `isMealSafeForHousehold`
      // is the wrong gate here.
      //
      // Refused whole rather than filtered: dropping one ingredient from a recipe
      // leaves instructions that still reference it, which is a broken recipe
      // presented as a safe one. A partially repaired recipe is the more dangerous
      // artefact.
      const genVerdict = validateAdaptationSafety(
        { ingredients: genIngredients, instructions: genInstructions },
        hardRestrictions,
      );
      if (!genVerdict.safe) {
        console.error(
          `[ADAPT_SAFETY] REFUSED — generated recipe "${title}" violates household restrictions.`,
          genVerdict.violations.map((v) => `${v.field}: "${v.value}" → [${v.restrictionIds.join(", ") || "custom-restriction"}]`),
        );
        return res.status(422).json({
          message: nothingSuitableNote({
            attempt: "generate a version of this recipe",
            consequence: "so we haven't suggested one",
          }),
          code: "ADAPTATION_VIOLATES_RESTRICTIONS",
        });
      }

      res.json({
        title: typeof parsed.title === 'string' ? parsed.title : title,
        ingredients: genIngredients,
        instructions: genInstructions,
        servings: typeof parsed.servings === 'number' && parsed.servings > 0 ? parsed.servings : 2,
        confidence: 'full',
      });
    } catch (err) {
      console.error("[generate-recipe-from-suggestion]", err);
      res.status(500).json({ message: "Failed to generate recipe" });
    }
  });

  // ── Smart Meal Creation from Ingredients ─────────────────────────────────

  app.post("/api/meals/smart-create-from-ingredients", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    let rawIngredients: string[];
    let cupboardsBare: boolean;
    try {
      ({ ingredients: rawIngredients, cupboardsBare = false } = z.object({
        ingredients: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
        cupboardsBare: z.boolean().optional().default(false),
      }).parse(req.body));
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0]?.message ?? "Invalid request" });
      }
      throw err;
    }

    // Deduplicate: keep first occurrence per normalised key (case-insensitive + trimmed)
    const seen = new Set<string>();
    const ingredients = rawIngredients
      .map(s => s.trim())
      .filter(s => {
        const key = normalizeIngredientKey(s);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

    const [userMeals, systemMeals] = await Promise.all([
      storage.getMeals(req.user!.id),
      storage.getSystemMeals(),
    ]);

    // NUTPLAN1 — THE CANONICAL SAFETY GATE.
    //
    // This route produces food a household is invited to cook, and until now it
    // reached NO dietary gate at all: `rankMealsByIngredients` has no dietary
    // awareness of any kind (see `smart-meal-creation-engine.ts` — it scores
    // ingredient overlap and nothing else), and the only filter below was a
    // hardcoded drink-name regex. A tree-nut household typing "flour, butter,
    // sugar" was offered whatever the cookbook matched, allergens included.
    //
    // It is the same defect PROD6 closed on the sibling `/api/suggest-from-ingredients`
    // 150 lines above, in a route that was simply never enumerated. No new rule and
    // no second engine is introduced here — this adopts the gate the platform
    // already has, exactly as `meal-service.ts` does for starter meals.
    //
    // `isMealSafeForHousehold` is the correct gate: these are EXISTING meals being
    // recommended, not an adaptation inventing new ingredients (which is what
    // `validateAdaptationSafety` exists for — see that function's header).
    const safety = await resolveHouseholdSafetyContext(req.user!.id);

    // FAIL CLOSED. `resolveHouseholdSafetyContext` never throws; it reports
    // `unavailable`, which every consumer must read as "refuse", not "unrestricted".
    // Refusing explicitly is better than letting the gate drop every meal and
    // returning a silent empty list that reads as "we found nothing".
    if (safety.status === "unavailable") {
      return res.status(503).json({
        message: safetyUnavailableNote({
          subject: "these",
          consequence: "we're not going to guess",
          retryable: true,
        }),
        code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
      });
    }

    const ranked = rankMealsByIngredients(
      [...userMeals, ...systemMeals],
      ingredients,
      cupboardsBare,
    );

    const DRINK_KEYWORDS = ['drink', 'cola', 'juice', 'smoothie', 'shake', 'soda', 'water', 'tea'];
    const drinkPattern = new RegExp(`\\b(${DRINK_KEYWORDS.join('|')})\\b`, 'i');
    const filtered = ranked.filter(({ meal }) => !drinkPattern.test(meal.name));

    // The gate runs over name + ingredients, matching the planner gate exactly.
    const safe = filtered.filter(({ meal }) => {
      const verdict = isMealSafeForHousehold(
        { name: meal.name, ingredients: meal.ingredients ?? [] },
        safety,
      );
      if (!verdict.safe) {
        console.error(
          `[ADAPT_SAFETY] smart-create-from-ingredients withheld "${meal.name}" — ${verdict.reason}`,
        );
      }
      return verdict.safe;
    });

    // Never present a filtered list as if it were the whole answer (PROD6).
    const withheld = filtered.length - safe.length;
    res.json({
      meals: safe.map(({ meal, score, primaryMatches, stapleMatches }) => ({
        id: meal.id,
        name: meal.name,
        score,
        primaryMatches,
        stapleMatches,
      })),
      ...(withheld > 0 && {
        withheldForSafety: withheld,
        withheldNote:
          safe.length === 0
            ? nothingSuitableNote({ attempt: "find anything from these ingredients" })
            : withheldNote({ count: withheld, noun: "meal" }),
      }),
    });
  });

  // ── Ingredient Classifications — Admin Review System ──────────────────────
  //
  // GET  /api/admin/ingredient-classifications         list (filterable by status)
  // PATCH /api/admin/ingredient-classifications/:id    edit fields
  // POST  /api/admin/ingredient-classifications/:id/approve
  // POST  /api/admin/ingredient-classifications/:id/reject
  // POST  /api/admin/backfill-classifications          run backfill

  const { db: adminDb } = await import('./db');
  const { ingredientClassifications } = await import('@shared/schema');
  const { eq: adminEq, desc: adminDesc } = await import('drizzle-orm');

  app.get('/api/admin/ingredient-classifications', assertAdmin, async (req, res) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const limit  = Math.min(Number(req.query.limit) || 100, 500);
      const offset = Number(req.query.offset) || 0;

      const rows = status
        ? await adminDb.select().from(ingredientClassifications)
            .where(adminEq(ingredientClassifications.reviewStatus, status))
            .orderBy(adminDesc(ingredientClassifications.createdAt))
            .limit(limit).offset(offset)
        : await adminDb.select().from(ingredientClassifications)
            .orderBy(adminDesc(ingredientClassifications.createdAt))
            .limit(limit).offset(offset);

      res.json({ items: rows, count: rows.length, offset, limit });
    } catch (err) {
      console.error('[Admin/Classifications] GET error:', err);
      res.status(500).json({ message: 'Failed to fetch classifications' });
    }
  });

  app.patch('/api/admin/ingredient-classifications/:id', assertAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: 'Invalid id' });

      const allowed = ['canonicalName', 'canonicalKey', 'category', 'subcategory', 'aliases', 'source', 'reviewStatus', 'notes'] as const;
      const fields: Record<string, unknown> = {};
      for (const k of allowed) {
        if (req.body[k] !== undefined) fields[k] = req.body[k];
      }
      if (Object.keys(fields).length === 0) return res.status(400).json({ message: 'No valid fields' });

      const updated = await updateClassification(id, fields as Parameters<typeof updateClassification>[1]);
      if (!updated) return res.status(404).json({ message: 'Not found' });

      res.json(updated);
    } catch (err) {
      console.error('[Admin/Classifications] PATCH error:', err);
      res.status(500).json({ message: 'Failed to update classification' });
    }
  });

  app.post('/api/admin/ingredient-classifications/:id/approve', assertAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: 'Invalid id' });

      const updated = await updateClassification(id, { reviewStatus: 'approved' });
      if (!updated) return res.status(404).json({ message: 'Not found' });

      // Apply to all matching unresolved items
      const count = await applyClassificationToItems(updated.normalizedKey, updated);
      res.json({ classification: updated, itemsUpdated: count });
    } catch (err) {
      console.error('[Admin/Classifications] approve error:', err);
      res.status(500).json({ message: 'Failed to approve' });
    }
  });

  app.post('/api/admin/ingredient-classifications/:id/reject', assertAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: 'Invalid id' });

      const updated = await updateClassification(id, { reviewStatus: 'rejected' });
      if (!updated) return res.status(404).json({ message: 'Not found' });
      // Rejected classification is excluded from future resolution lookups.
      // Existing items already resolved by this classification are left as-is;
      // admins can correct individual items manually if needed.
      res.json({ classification: updated });
    } catch (err) {
      console.error('[Admin/Classifications] reject error:', err);
      res.status(500).json({ message: 'Failed to reject' });
    }
  });

  // TRUST1-S3: the middleware slot held `(req, res, next) => next()` — a no-op
  // where a guard belongs. Anonymous callers could rewrite every user's shopping
  // list (dryRun defaults to false). Replaced with the canonical guard.
  app.post('/api/admin/backfill-classifications', assertAdmin, async (req, res) => {
    try {
      const batchSize = Math.min(Number(req.body.batchSize) || 50, 200);
      const dryRun    = req.body.dryRun === true;

      const triggerUserId = req.user?.id ?? 0;
      console.log(`[Admin] Backfill triggered — batchSize=${batchSize} dryRun=${dryRun} by userId=${triggerUserId}`);
      const result = await runBackfill({ batchSize, dryRun });
      res.json(result);
    } catch (err) {
      console.error('[Admin/Classifications] backfill error:', err);
      res.status(500).json({ message: 'Backfill failed', error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /api/admin/normalise-categories
  // Re-evaluates ALL shopping_list items using the current canonical resolver
  // and corrects any category that no longer matches.  Safe to run repeatedly.
  app.post('/api/admin/normalise-categories', assertAdmin, async (req, res) => {
    try {
      const dryRun = req.body.dryRun === true;
      const triggerUserId = req.user?.id ?? 0;
      console.log(`[Admin] Category normalisation triggered — dryRun=${dryRun} by userId=${triggerUserId}`);
      const result = await runCategoryNormalisation({ dryRun });
      res.json(result);
    } catch (err) {
      console.error('[Admin/Normalise] error:', err);
      res.status(500).json({ message: 'Normalisation failed', error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/admin/backfill-ambiguous-categories', assertAdmin, async (req, res) => {
    try {
      const dryRun = req.body.dryRun === true;
      const triggerUserId = req.user?.id ?? 0;
      console.log(`[Admin] Ambiguous category backfill triggered — dryRun=${dryRun} by userId=${triggerUserId}`);
      const result = await runAmbiguousCategoryBackfill({ dryRun });
      res.json(result);
    } catch (err) {
      console.error('[Admin/AmbiguousBackfill] error:', err);
      res.status(500).json({ message: 'Backfill failed', error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Nutrition Uplift Engine ──────────────────────────────────────────────────

  // POST /api/uplift/batch
  // Deterministic, zero-AI nutrition uplift for a batch of meals.
  // Safe to cache client-side — same payload always returns the same output.

  app.post('/api/uplift/batch', async (req, res) => {
    try {
      const body = req.body as BatchUpliftInput;

      if (!body || !Array.isArray(body.meals)) {
        return res.status(400).json({ message: 'meals array required' });
      }

      if (body.meals.length === 0) {
        return res.json({ results: [], matchTimeMs: 0, totalMeals: 0, totalMatches: 0 });
      }

      if (body.meals.length > 200) {
        return res.status(400).json({ message: 'meals array exceeds limit of 200' });
      }

      // Load household hard restrictions when authenticated — server-authoritative safety filtering.
      // FAIL CLOSED (SURF1B): uplift suggestions add ingredients to a household's meals.
      // An unfiltered suggestion can add the very allergen the household avoids, so an
      // unresolved safety context suppresses the suggestions rather than shipping them
      // unfiltered. Previously this caught and continued.
      let hardRestrictions: string[] = [];
      if (req.isAuthenticated()) {
        try {
          hardRestrictions = await collectHouseholdHardRestrictions(req.user!.id);
        } catch (err) {
          console.error('[uplift/batch] Household safety context unresolved — suppressing uplift suggestions', err);
          return res.status(503).json({
            message: safetyUnavailableNote({
              subject: "ingredient suggestions",
              consequence: "we haven't suggested any",
            }),
            code: "HOUSEHOLD_SAFETY_UNAVAILABLE",
          });
        }
      }

      const output = batchMatchUplift(body, UPLIFT_INDEX);

      // Post-filter: suppress uplift suggestions that conflict with household hard restrictions.
      // Pre-resolve restrictions once via the canonical library (Phase 3) for efficiency.
      if (hardRestrictions.length > 0) {
        const activeRestrictionDefs = resolveActiveRestrictions(hardRestrictions);

        const filteredResults = output.results.map(result => {
          const filteredMatches = result.matches
            .map(match => ({
              ...match,
              suggestions: match.suggestions.filter(s => {
                if (upliftIngredientConflictsWithRestrictions(s.ingredient, hardRestrictions, activeRestrictionDefs)) {
                  console.log(`[uplift/batch] Suppressed "${s.ingredient}" — conflicts with household hard restriction`);
                  return false;
                }
                return true;
              }),
            }))
            .filter(m => m.suggestions.length > 0);
          return { ...result, matches: filteredMatches };
        });

        return res.json({
          ...output,
          results: filteredResults,
          totalMatches: filteredResults.reduce((sum, r) => sum + r.matches.length, 0),
        });
      }

      return res.json(output);
    } catch (err) {
      console.error('[Uplift] Batch error:', err);
      return res.status(500).json({ message: 'Uplift matching failed' });
    }
  });

  // POST /api/uplift/accept
  // Accepts one or more uplift suggestions for a meal.
  // System meals are forked to a user-private copy before mutation.
  // All accepted suggestions are recorded with provenance metadata.

  app.post('/api/uplift/accept', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const { mealId, plannerEntryId, suggestions } = req.body as {
        mealId: number;
        plannerEntryId?: number;
        suggestions: AcceptedSuggestion[];
      };

      if (!mealId || !Number.isInteger(mealId)) {
        return res.status(400).json({ message: 'mealId required' });
      }
      if (!Array.isArray(suggestions) || suggestions.length === 0) {
        return res.status(400).json({ message: 'suggestions array required' });
      }

      // Resolve against the canonical owner and discard the caller's copy. Done
      // BEFORE the fork below, so a rejected request never forks a system meal or
      // mutates an ingredient list.
      const resolution = resolveAcceptedSuggestions(suggestions, UPLIFT_RULES);
      if (!resolution.ok) {
        return res.status(400).json({ message: resolution.reason });
      }
      const resolved = resolution.resolved;

      const userId = req.user!.id;
      let meal = await storage.getMeal(mealId);

      if (!meal) return res.status(404).json({ message: 'Meal not found' });
      if (meal.userId !== userId && !meal.isSystemMeal) {
        return res.status(403).json({ message: 'Not authorised to modify this meal' });
      }

      let forkedFromMealId: number | null = null;

      // Fork system meals to a user-private copy before any mutation
      if (meal.isSystemMeal) {
        const forked = await storage.createMeal(userId, {
          name: buildForkName(meal.name),
          ingredients: [...meal.ingredients],
          instructions: meal.instructions ?? [],
          servings: meal.servings,
          categoryId: meal.categoryId ?? undefined,
          sourceUrl: meal.sourceUrl ?? undefined,
          mealSourceType: meal.mealSourceType,
          isReadyMeal: meal.isReadyMeal,
          isSystemMeal: false,
          mealFormat: meal.mealFormat,
          dietTypes: meal.dietTypes,
          isFreezerEligible: meal.isFreezerEligible,
          audience: meal.audience,
          isDrink: meal.isDrink,
          drinkType: meal.drinkType ?? undefined,
          barcode: meal.barcode ?? undefined,
          brand: meal.brand ?? undefined,
          originalMealId: meal.id,
          kind: meal.kind,
        });
        forkedFromMealId = meal.id;
        meal = forked;

        // Redirect the planner entry to the fork if one was specified
        if (plannerEntryId) {
          await storage.updatePlannerEntryMealId(plannerEntryId, meal.id);
        }
      }

      // Merge uplift ingredients (duplicate-safe)
      const ingredientsToAdd = resolved.map(r => r.suggestion.ingredient);
      const { merged, added, skipped } = mergeUpliftIngredients(meal.ingredients, ingredientsToAdd);

      // Persist the updated ingredient list
      if (added.length > 0) {
        await storage.updateMeal(meal.id, { ingredients: merged });
      }

      // Record provenance for every accepted suggestion (including skipped dupes)
      const applications = [];
      for (const { rule, suggestion } of resolved) {
        const wasAdded = added.includes(suggestion.ingredient);
        const application = await storage.createUpliftApplication({
          mealId: meal.id,
          userId,
          // Every field below is the owner's, never the caller's — which is what
          // makes the `tha_uplift` stamp on the next line true.
          ruleId: rule.id,
          ruleName: rule.name,
          ingredient: suggestion.ingredient,
          action: suggestion.action,
          quantity: suggestion.quantity ?? null,
          explanation: suggestion.why,
          addedBy: 'tha_uplift',
          plannerEntryId: plannerEntryId ?? null,
          forkedFromMealId,
          status: wasAdded ? 'accepted' : 'duplicate_skipped',
        });
        applications.push(application);
      }

      return res.status(201).json({
        mealId: meal.id,
        forkedFromMealId,
        added,
        skipped,
        applications,
      });
    } catch (err) {
      console.error('[Uplift] Accept error:', err);
      return res.status(500).json({ message: 'Failed to accept uplift' });
    }
  });

  // DELETE /api/uplift/applications/:id
  // Removes a specific accepted uplift application.
  // Strips the ingredient from the meal and marks the application as removed.

  app.delete('/api/uplift/applications/:id', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const applicationId = Number(req.params.id);
      if (isNaN(applicationId)) return res.status(400).json({ message: 'Invalid id' });

      const application = await storage.getUpliftApplication(applicationId);
      if (!application) return res.status(404).json({ message: 'Application not found' });
      if (application.status === 'removed') {
        return res.status(400).json({ message: 'Application already removed' });
      }

      const userId = req.user!.id;
      const meal = await storage.getMeal(application.mealId);
      if (!meal) return res.status(404).json({ message: 'Meal not found' });
      if (meal.userId !== userId) return res.status(403).json({ message: 'Not authorised' });

      // Remove ingredient from meal
      const { ingredients, removed } = removeUpliftIngredient(meal.ingredients, application.ingredient);
      if (removed) {
        await storage.updateMeal(meal.id, { ingredients });
      }

      // Mark application as removed
      const updated = await storage.removeUpliftApplication(applicationId);

      return res.json({
        applicationId,
        ingredientRemoved: removed,
        application: updated,
      });
    } catch (err) {
      console.error('[Uplift] Remove error:', err);
      return res.status(500).json({ message: 'Failed to remove uplift' });
    }
  });

  // GET /api/meals/:mealId/uplift-applications
  // ── Household Fulfilment Memory ────────────────────────────────────────────
  // Server-backed per-household record of explicit fulfilment choices.
  // No auto-selection. No ranking changes. Explicit "Use again" only.

  app.get("/api/shopping/fulfilment-memory", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const rawItemName = String(req.query.itemName ?? "").trim();
      if (!rawItemName) return res.json({ entries: [] });

      let householdId: number;
      try {
        householdId = await getHouseholdForUser(req.user!.id);
      } catch {
        return res.json({ entries: [] });
      }

      const normalizedItemName = rawItemName
        .toLowerCase()
        .replace(/[^\w\s]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!normalizedItemName) return res.json({ entries: [] });

      const rows = await db
        .select()
        .from(shoppingFulfilmentMemory)
        .where(
          and(
            eq(shoppingFulfilmentMemory.householdId, householdId),
            eq(shoppingFulfilmentMemory.normalizedItemName, normalizedItemName)
          )
        )
        .orderBy(desc(shoppingFulfilmentMemory.chosenAt))
        .limit(6);

      // Deduplicate by barcode, keeping the most recent choice per product
      const seen = new Set<string>();
      const deduped = rows
        .filter(e => {
          const key = e.barcode || e.productName.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 3);

      return res.json({ entries: deduped });
    } catch (err) {
      console.error("[FulfilmentMemory] GET error:", err);
      return res.status(500).json({ error: "Failed to fetch fulfilment memory" });
    }
  });

  app.post("/api/shopping/fulfilment-memory", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const { itemName, normalizedItemName, barcode, productName, brand, thaRating, availableStores, source } = req.body;

      if (!itemName || !productName) {
        return res.status(400).json({ error: "itemName and productName are required" });
      }

      const ALLOWED_SOURCES = ["scanned", "manual_search", "cleaner_option", "previous_fulfilment"];
      if (!ALLOWED_SOURCES.includes(String(source))) {
        return res.status(400).json({ error: "Invalid source value" });
      }

      let householdId: number;
      try {
        householdId = await getHouseholdForUser(req.user!.id);
      } catch {
        // User has no household — soft failure, don't block the client
        return res.json({ ok: false, reason: "no_household" });
      }

      const normalizedName = (normalizedItemName || itemName)
        .toLowerCase()
        .replace(/[^\w\s]/g, "")
        .replace(/\s+/g, " ")
        .trim();

      if (!normalizedName) {
        return res.status(400).json({ error: "Cannot normalize item name" });
      }

      await db.insert(shoppingFulfilmentMemory).values({
        householdId,
        normalizedItemName: normalizedName,
        originalItemName: String(itemName).trim().slice(0, 200) || null,
        barcode: barcode ? String(barcode).trim().slice(0, 100) : null,
        productName: String(productName).trim().slice(0, 200),
        brand: brand ? String(brand).trim().slice(0, 100) : null,
        thaRating: typeof thaRating === "number" && !isNaN(thaRating) ? Math.round(thaRating) : null,
        availableStores: Array.isArray(availableStores) ? availableStores.slice(0, 10) : [],
        source: String(source),
      });

      return res.json({ ok: true });
    } catch (err) {
      console.error("[FulfilmentMemory] POST error:", err);
      return res.status(500).json({ error: "Failed to save fulfilment memory" });
    }
  });

  // Returns accepted uplift provenance for a meal.

  app.get('/api/meals/:mealId/uplift-applications', async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);

    try {
      const mealId = Number(req.params.mealId);
      if (isNaN(mealId)) return res.status(400).json({ message: 'Invalid mealId' });

      const meal = await storage.getMeal(mealId);
      if (!meal) return res.status(404).json({ message: 'Meal not found' });
      if (meal.userId !== req.user!.id) return res.status(403).json({ message: 'Not authorised' });

      const applications = await storage.getMealUpliftApplications(mealId);
      return res.json({ mealId, applications });
    } catch (err) {
      console.error('[Uplift] Provenance error:', err);
      return res.status(500).json({ message: 'Failed to fetch uplift applications' });
    }
  });

  // ── WS2 — Pantry Explore V2 Read APIs ────────────────────────────────────────
  // Thin, read-only HTTP wrappers. Assemble household context from existing
  // tables, call WS8–WS11 engines, strip internal signals before responding.
  // No writes. No business logic. No stored summaries.

  // CONV1 P9 / BEH-5 — THE SECOND FABRICATOR IS RETIRED, AND SO IS THE DUPLICATE.
  //
  // A private `buildHouseholdHistory` closure lived here, byte-for-byte the same
  // derivation as `server/lib/household-history.ts` — whose OWN docblock exists to
  // explain why it was extracted: *"a canonical derivation that only one caller can reach
  // grows a second copy the moment a second caller needs it… given a module of its own so
  // it can have more than one honest caller."* The extraction happened; **the closure was
  // never deleted**, so the platform carried two copies of one fabrication and the
  // document explaining why that must not happen (TIME3 § 14 target 5 — "2 → 0", and
  // Principle 8: retire on introduction).
  //
  // Both are gone. This file now imports the one owner, which no longer invents a date:
  // an entry is dated from its week's anchor or it is not dated at all.


  app.get("/api/pantry/discover", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const food = req.query.food ? String(req.query.food) : undefined;
    try {
      const history = await buildHouseholdHistory(req.user!.id);
      const enjoys = Array.from(new Set(history.entries.map(e => e.food)));
      const result = discover({ food, household: { enjoys }, limitPerType: 3 });
      res.json({
        ...result,
        sections: result.sections.map(section => ({
          ...section,
          suggestions: section.suggestions.map(({ familiar: _f, source: _s, ...s }) => s),
        })),
      });
    } catch (err) {
      console.error("[PantryV2] discover error:", err);
      res.status(500).json({ message: "Failed to fetch discovery" });
    }
  });

  app.get("/api/pantry/alternatives", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const food = req.query.food ? String(req.query.food) : undefined;
    if (!food) return res.status(400).json({ message: "food parameter required" });
    const diet = req.query.diet ? String(req.query.diet) : undefined;
    try {
      const ctx: AlternativeContext = {};
      if (diet === "lower_upf") {
        ctx.preferLowerUpf = true;
      } else if (diet) {
        ctx.diets = [diet as AlternativeDiet];
      }
      const result = alternatives({ food, context: Object.keys(ctx).length ? ctx : undefined });
      res.json({
        ...result,
        sections: result.sections.map(section => ({
          ...section,
          options: section.options.map(({ source: _s, ...o }) => o),
        })),
      });
    } catch (err) {
      console.error("[PantryV2] alternatives error:", err);
      res.status(500).json({ message: "Failed to fetch alternatives" });
    }
  });

  app.get("/api/pantry/stories", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const food = req.query.food ? String(req.query.food) : undefined;
    const limitPerType = food ? 3 : 1;
    try {
      const history = await buildHouseholdHistory(req.user!.id);
      const result = stories({ household: history, limitPerType });
      if (food) {
        res.json({
          ...result,
          sections: result.sections
            .map(section => ({
              ...section,
              cards: section.cards.filter(card => !card.slug || card.slug === food),
            }))
            .filter(section => section.cards.length > 0),
        });
      } else {
        res.json(result);
      }
    } catch (err) {
      console.error("[PantryV2] stories error:", err);
      res.status(500).json({ message: "Failed to fetch stories" });
    }
  });

  app.get("/api/pantry/seasonal", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    try {
      const history = await buildHouseholdHistory(req.user!.id);
      const enjoys = Array.from(new Set(history.entries.map(e => e.food)));
      const result = seasonalStories({ household: history, enjoys });
      res.json(result);
    } catch (err) {
      console.error("[PantryV2] seasonal error:", err);
      res.status(500).json({ message: "Failed to fetch seasonal stories" });
    }
  });

  // ── Home Intelligence ─────────────────────────────────────────────────────────
  // Assembles ephemeral intelligence for the Home Intelligence Companion from
  // existing canonical owners. Owns nothing, persists nothing. Each field is null
  // when no validated data exists — progressive enrichment, never fabrication.

  app.get("/api/home/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const userId = req.user!.id;

    try {
      // ── 1. Weekly planner progress ──────────────────────────────────────────
      let weeklyProgress: {
        plantCount: number;
        mealsPlanned: number;
        daysWithMeals: number;
      } | null = null;

      // CONV1 P8 / READ-3 — rival #1 of five, retired.
      //
      // This was `weeks.reduce((a, b) => b.weekNumber > a.weekNumber ? b : a)` — which is
      // not a computation, it is the constant 6 (TIME1 § 3.1): all six weeks are created
      // eagerly at first touch and the API bounds them at 6. "The highest week that exists"
      // is a fact about createPlannerWeeks, never about the household (HOME3 § 4).
      //
      // Now the household's own planner week, from the one owner. When it answers
      // `anchored: false` there is NO FALLBACK — `weeklyProgress` stays null, which is the
      // shape this route ALREADY had for "no weekly picture". Substituting week 6 here
      // would re-create the rival (BEH-3: "do not pick a week to fix it").
      const weeks = await storage.getPlannerWeeks(userId);
      const plannerWeek = await resolveHouseholdPlannerWeek(userId, weeks);
      if (plannerWeek.anchored) {
        const currentWeek = plannerWeek.week;
        const days = await storage.getPlannerDays(currentWeek.id);
        // NUTPLAN2 — counted by the canonical owner. This loop and the one in
        // /api/planner/weeks/:weekId/intelligence were written out identically;
        // both now call `plantGroupsForIngredientLines`, so they cannot drift.
        // PLANNERPERF2 — both are also now batched identically (one entries query,
        // one meals query) instead of one getPlannerEntriesForDay/getMeal round
        // trip per day/entry.
        const homeIntelEntries = await storage.getPlannerEntriesByDayIds(days.map((d) => d.id));
        const homeIntelMeals = await storage.getMealsByIds([...new Set(homeIntelEntries.map((e) => e.mealId))]);
        const homeIntelMealById = new Map(homeIntelMeals.map((m) => [m.id, m]));
        const homeIntelEntriesByDayId = new Map<number, typeof homeIntelEntries>();
        for (const entry of homeIntelEntries) {
          const list = homeIntelEntriesByDayId.get(entry.dayId) ?? [];
          list.push(entry);
          homeIntelEntriesByDayId.set(entry.dayId, list);
        }

        const plantGroups = new Set<string>();
        let mealsPlanned = 0;
        let daysWithMeals = 0;

        for (const day of days) {
          const entries = homeIntelEntriesByDayId.get(day.id) ?? [];
          if (entries.length > 0) {
            daysWithMeals++;
            mealsPlanned += entries.length;
          }
          for (const entry of entries) {
            const meal = homeIntelMealById.get(entry.mealId);
            if (!meal) continue;
            for (const group of Array.from(plantGroupsForIngredientLines(meal.ingredients))) {
              plantGroups.add(group);
            }
          }
        }

        weeklyProgress = {
          plantCount: plantGroups.size,
          mealsPlanned,
          daysWithMeals,
        };
      }

      // ── 2. The four companion fields — one shared, pure derivation ──────────
      // Celebration, seasonal highlight, gentle opportunity and household
      // insight are derived identically here and by WX3's planner-week route
      // below; PHASE5B collapsed the two copies into one owner.
      const history = await buildHouseholdHistory(userId);
      const { celebration, seasonalHighlight, opportunity, householdInsight } =
        deriveHouseholdCompanionFields(history);

      // The resolution itself is NOT published here. It has one door
      // (`GET /api/planner/current-week`) and two consumers (Home and the Dashboard);
      // re-publishing it in this payload would make Home's copy a second projection of
      // one fact, and the Dashboard would have to fetch Home's intelligence to read the
      // planner's week. `weeklyProgress` above is this route USING the owner, not
      // republishing it.
      res.json({
        weeklyProgress,
        celebration,
        seasonalHighlight,
        opportunity,
        householdInsight,
      });
    } catch (err) {
      console.error("[HomeIntelligence] error:", err);
      res.status(500).json({ message: "Failed to build home intelligence" });
    }
  });

  // WX3 — Planner Intelligence Companion.
  //
  // Presentation-only assembly for a SPECIFIC planner week. Owns nothing: scopes
  // weekly progress to the requested week and reuses the same canonical owners as
  // /api/home/intelligence (stories, seasonalStories, discover) for the
  // household-wide celebration, seasonal highlight, opportunity and household
  // insight. Every field is independently nullable — absent data disappears.
  app.get("/api/planner/weeks/:weekId/intelligence", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const userId = req.user!.id;
    const weekId = parseInt(String(req.params.weekId), 10);
    if (isNaN(weekId)) return res.status(400).json({ message: "Invalid week id" });

    try {
      // Ownership: the week must belong to the caller's household.
      const householdId = await getHouseholdForUser(userId);
      const week = await storage.getPlannerWeek(weekId);
      if (!week || week.householdId !== householdId) {
        return res.status(404).json({ message: "Week not found" });
      }

      // ── 1. Weekly progress — scoped to THIS week ────────────────────────────
      // PLANNERPERF2 — batched, not one-query-per-day-per-entry. Entries for every
      // day in the week are fetched in one query, and their meals in one more,
      // instead of one getPlannerEntriesForDay/getMeal round trip per day/entry.
      const days = await storage.getPlannerDays(weekId);
      const weekEntries = await storage.getPlannerEntriesByDayIds(days.map((d) => d.id));
      const weekMeals = await storage.getMealsByIds([...new Set(weekEntries.map((e) => e.mealId))]);
      const weekMealById = new Map(weekMeals.map((m) => [m.id, m]));
      const entriesByDayId = new Map<number, typeof weekEntries>();
      for (const entry of weekEntries) {
        const list = entriesByDayId.get(entry.dayId) ?? [];
        list.push(entry);
        entriesByDayId.set(entry.dayId, list);
      }

      // Same counter, same owner as /api/home/intelligence above (NUTPLAN2).
      const plantGroups = new Set<string>();
      let mealsPlanned = 0;
      let daysWithMeals = 0;

      for (const day of days) {
        const entries = entriesByDayId.get(day.id) ?? [];
        if (entries.length > 0) {
          daysWithMeals++;
          mealsPlanned += entries.length;
        }
        for (const entry of entries) {
          const meal = weekMealById.get(entry.mealId);
          if (!meal) continue;
          for (const group of Array.from(plantGroupsForIngredientLines(meal.ingredients))) {
            plantGroups.add(group);
          }
        }
      }

      const weeklyProgress =
        mealsPlanned > 0
          ? {
              plantCount: plantGroups.size,
              mealsPlanned,
              daysWithMeals,
            }
          : null;

      // ── 2. The four companion fields — one shared, pure derivation ──────────
      // The same four fields the Home Intelligence Companion shows, derived by
      // the same owner. This route differs from `/api/home/intelligence` in
      // exactly one thing — it reports progress for the REQUESTED week rather
      // than the latest — and that difference lives in step 1 above, not here.
      const history = await buildHouseholdHistory(userId);
      const { celebration, seasonalHighlight, opportunity, householdInsight } =
        deriveHouseholdCompanionFields(history);

      res.json({
        weeklyProgress,
        celebration,
        seasonalHighlight,
        opportunity,
        householdInsight,
      });
    } catch (err) {
      console.error("[PlannerIntelligence] error:", err);
      res.status(500).json({ message: "Failed to build planner intelligence" });
    }
  });

  // ── COACH1 — Proactive Coaching ─────────────────────────────────────────────
  //
  // The ONE governed proactive channel. THA_COMPANION_NOTICE_ENGINE_ARCHITECTURE.md
  // §7 records this route as the missing piece that left the Notice Engine
  // "code-complete, pure, and tested — and dormant". This is that route, and it is
  // deliberately the only thing COACH1 adds to the HTTP surface: §9's first stop rule
  // forbids "any second ambient-notice channel", so coaching arrives here or not at all.
  //
  // This handler REASONS ABOUT NOTHING. It fetches from five existing owners, hands
  // each to the Notice Engine's own pure producer, and lets `applySilenceRules` decide
  // order and volume. It never re-sorts, re-slices, re-words, filters or scores —
  // those belong to the engine, and the engine concludes nothing either. Every
  // coaching moment a household ever sees is therefore a verbatim projection of a
  // fact a named owner already computed.
  //
  // Read-only. Ownership-scoped: every read is keyed on the authenticated user's own
  // id, never a client-supplied one. Persists nothing — a Notice is request-scoped.
  //
  // Each producer degrades independently (progressive enrichment, Principle 3): a
  // household with no planner, no streak or no household row simply contributes no
  // notice from that owner. It never blocks the others, and it never yields a
  // fabricated stand-in. Silence is a first-class outcome — an empty `notices` array
  // is a correct, complete answer, and the platform never pads it.
  app.get("/api/intelligence/companion/notices", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;
    const userId = user.id;

    const gathered: Notice[] = [];
    const sources: string[] = [];

    // PLANNERPERF2 — these four producers were already documented and implemented
    // as independently-degrading ("each producer degrades independently... it never
    // blocks the others"), but were awaited one after another, so their latencies
    // summed instead of overlapping. Running them concurrently changes no producer's
    // own try/catch semantics or error message, and gathered/sources below are filled
    // in the same fixed 1→4 order every time, regardless of which promise settles
    // first — so output order and content are unchanged, only wall-clock time.
    const [opportunityResult, healthTrendResult, householdStoryResult, learningResult] = await Promise.allSettled([
      // 1. Planner gaps, pantry usage and shopping opportunities — through the
      //    registered `opportunity-delivery` capability, on the ordinary Intent Engine
      //    path. Never by importing OD1's framework or its store directly, so the
      //    delivery lifecycle, `mutedOpportunityTypes`, LEARN1's household learning and
      //    COACH1's seen-yields-to-unseen ordering all apply exactly once, where they live.
      (async () => {
        const outcome = await intelligencePlatform.handle(
          { capabilityId: "opportunity-delivery", verb: "report" },
          intelligencePlatform.contextFor(user),
        );
        if (outcome.status === "ok") {
          const opportunities =
            (outcome.result as { opportunities?: readonly OpportunityLike[] } | null | undefined)?.opportunities ?? [];
          return { notices: noticeOpportunities(opportunities), sources: ["opportunity-delivery"] };
        }
        return { notices: [] as Notice[], sources: [] as string[] };
      })(),

      // 2. Nutrition trend — the honest signal THA actually owns. NOT a "nutrition gap":
      //    no reference intake, RDA or target value is stored anywhere in this codebase,
      //    so no gap against a target can be computed without fabricating the target.
      //    See docs/implementation/intelligence/COACH1_PROACTIVE_COACHING.md §2.
      (async () => {
        const trends = await storage.getUserHealthTrends(userId, 90);
        return { notices: noticeNutritionTrend(trends), sources: ["user_health_trends"] };
      })(),

    // 3. PRESENCE2 — WHAT THIS HOUSEHOLD'S OWN EATING LOOKS LIKE, plus the seasonal
    //    highlight, from ONE derivation.
    //
    //    This block replaces three things at once, and each replacement is a
    //    convergence rather than an addition:
    //
    //    (a) THE TWO SCORING GATHERS ARE GONE. Steps 3 and 4 used to read
    //        `storage.getUserStreak` and `assembleNutritionCentre().plantDiversity`
    //        and hand them to `noticeStreak`/`noticeDiversity`, which the Behaviour
    //        Engine voiced through `buildCelebration` — so the Companion told a
    //        family "Target hit — a 7-day elite streak." GEA13 forbids streaks,
    //        tiers and celebration effects for ordinary use by name. PRESENCE1
    //        removed nineteen judgements from eight rooms; these were the last two,
    //        and they were the Companion's own. Both underlying owners are
    //        untouched — only these consumers are retired.
    //
    //    (b) A THIRD COPY OF THE SEASONAL DERIVATION IS RETIRED. The block below
    //        used to re-implement `deriveHouseholdCompanionFields`'s
    //        "looking_ahead ?? discoveries" selection byte-for-byte. PHASE5B exists
    //        precisely because two routes each carried that copy; this route
    //        quietly became the third. It now reads the one owner (Principle 2).
    //
    //    (c) THE HOUSEHOLD OBSERVATIONS FINALLY REACH SOMEBODY. The same call has
    //        been computing `celebration` and `householdInsight` — real, date-gated,
    //        trust-gated Story Engine headlines about how this family actually eats
    //        — on every Home and Planner load since PHASE5B. `UX3` removed the grid
    //        that rendered them, correctly (a room may not speak about a household
    //        in that register — GEA8), and gave them to no one. They have been
    //        derived, serialised and discarded ever since. The Companion is the
    //        owner GEA8 names, and this is where it collects them.
    //
      //    The caller derives; the engine only shapes. Same discipline as before.
      (async () => {
        const history = await buildHouseholdHistory(userId);
        if (history.entries.length === 0) return { notices: [] as Notice[], sources: [] as string[] };
        const fields = deriveHouseholdCompanionFields(history);

        const notices: Notice[] = [...noticeSeasonal(fields.seasonalHighlight?.headline ?? null)];
        const blockSources: string[] = ["seasonal-stories"];

        // Two observations at most, and both `low` priority — so they can never
        // displace a safety signal or an actionable gap from the attention budget
        // (`orderByAttention` ranks them last, by construction). The Silence Rules
        // below remain the only place volume is decided; this route does not cap.
        //
        // `celebration` is the Story Engine's field NAME, not its content: it holds
        // a headline like "Tomatoes became a household favourite." — a statement
        // about what this family eats, carrying no praise and no verdict. It is
        // surfaced here as an observation, which is what it always was.
        const storyNotices = [
          ...noticeHouseholdStory(fields.celebration?.headline ?? null, "favourite", "favourite"),
          ...noticeHouseholdStory(fields.householdInsight?.headline ?? null, "pattern", "pattern"),
        ];
        if (storyNotices.length > 0) blockSources.push("household-stories");
        notices.push(...storyNotices);
        return { notices, sources: blockSources };
      })(),

      // 6. PHASE5E (NTC-P4) — what the household has CONFIRMED about itself.
      //
      //    The Notice Engine Architecture §2.2 names this as the natural eighth source and
      //    fixes its shape: "a registered capability (`evidence-learning`) read via the
      //    platform, adapted verbatim — and only for signals with `status = confirmed`. A
      //    `pending_confirmation` signal is a question for the household, not a notice."
      //
      //    So this asks EL1 for CONFIRMED signals only. A pending signal stays where it
      //    belongs: on the Profile's learning panel, where the household can answer it.
      //    THA does not tell a household what it has learned about them until they have
      //    agreed it is true.
      (async () => {
        const outcome = await intelligencePlatform.handle(
          { capabilityId: "evidence-learning", verb: "search", parameters: { status: "confirmed" } },
          intelligencePlatform.contextFor(user),
        );
        if (outcome.status === "ok") {
          const signals =
            (outcome.result as { signals?: readonly ConfirmedLearningLike[] } | null | undefined)?.signals ?? [];
          return { notices: noticeLearning(signals), sources: ["household-learning"] };
        }
        return { notices: [] as Notice[], sources: [] as string[] };
      })(),
    ]);

    const settledResults = [
      { label: "[COACH1] opportunity-delivery unavailable:", result: opportunityResult },
      { label: "[COACH1] health trends unavailable:", result: healthTrendResult },
      { label: "[PRESENCE2] household stories unavailable:", result: householdStoryResult },
      { label: "[PHASE5E] evidence-learning unavailable:", result: learningResult },
    ] as const;
    for (const { label, result } of settledResults) {
      if (result.status === "fulfilled") {
        gathered.push(...result.value.notices);
        sources.push(...result.value.sources);
      } else {
        console.error(label, result.reason);
      }
    }

    // The Silence Rules are the ONLY place order and volume are decided.
    const notices = applySilenceRules(gathered);

    // PHASE5E (NTC-P1) — THE VOICE SEAM. Until now this route returned raw `Notice`
    // objects: `{ kind: "growth", signal: {...} }` — a fact with no sentence. The
    // Behaviour Engine's `phraseNotice` has been code-complete and dormant since EWX1,
    // and `BEHAVIOUR_SURFACES` deliberately did not claim a notice surface because "a
    // surface there is a promise that a transform ran" and none did. This is the line
    // that makes the promise true.
    //
    // Voicing happens AFTER selection, never before: the Silence Rules have already
    // decided which notices survive and in what order, and this loop changes neither.
    // The Behaviour Engine may change how a notice SOUNDS; it may never change which
    // one is shown, nor what it says is true (CPA1 §0).
    //
    // The `fact` is still returned alongside the voiced sentence, deliberately — the
    // surface renders the sentence, but the fact remains inspectable, so a notice can
    // never become a claim whose underlying data has been thrown away.
    const personalityId = resolveBehaviour(
      (await storage.getUserPreferences(userId))?.companionPersonality ?? null,
    ).personalityId;

    const voiced = notices.map((notice) => ({
      ...notice,
      text: phraseNotice(notice, personalityId),
    }));

    res.json({
      notices: voiced,
      // `gathered` is what the owners honestly offered; `notices` is what the attention
      // budget allowed through. Reporting both makes the silence auditable rather than
      // indistinguishable from having nothing to say.
      trust: { sources, gatheredCount: gathered.length, cap: MAX_NOTICES_PER_MOMENT, personalityId },
    });
  });

  // ── PHASE5B — the Decision Engine's ACTION stage, and the loop's closing edge ──
  //
  // DEC1 §2 defines the canonical pipeline as EVIDENCE → ATTENTION → DECISION →
  // ACTION, and names ACTION's terminal resolution as the edge that closes it:
  // "terminal resolution emits Evidence (resolveOpportunity) → feeds the next
  // cycle's EVIDENCE. The loop is closed, once, here."
  //
  // Before PHASE5B that edge did not exist in production. The `opportunity-delivery`
  // capability has declared four executable verbs since OD1 (report/review/approve/
  // delete), but only `report` had an HTTP route (via the notices route above). A
  // household could be DELIVERED an opportunity and could never RESOLVE one — so no
  // Evidence was ever emitted, no Pattern could ever reach MIN_EVIDENCE_COUNT, no
  // Confirmed Understanding could ever exist, and LEARN1's re-weighting inside
  // prioritiseAndGroup was structurally inert. The whole household-learning
  // capability was dead code behind a missing route.
  //
  // These routes are TRANSPORT ONLY. Every one goes through the ordinary,
  // registered Intent Engine path (intelligencePlatform.handle) — never by importing
  // the Decision Engine's framework or its store directly — so the delivery
  // lifecycle, mutedOpportunityTypes, LEARN1's re-weighting and COACH1's
  // seen-yields-to-unseen ordering each apply exactly once, where they live. No
  // route here ranks, scores, suppresses or prioritises anything: absorbing
  // Selection is precisely what DEC1 §8 forbids.

  /** The client's action vocabulary → the platform's closed verb taxonomy. No new verb is invented. */
  const OPPORTUNITY_ACTION_VERBS = {
    acknowledge: "review",   // non-terminal — "seen" is not an opinion, and emits NO Evidence
    snooze: "review",        // Companion-only 24-hour notice snooze; does not resolve the opportunity
    accept: "approve",       // terminal → positive Evidence
    dismiss: "delete",       // terminal → negative Evidence
  } as const;

  /** Pattern decision → the platform's closed verb taxonomy. Both are terminal. */
  const SIGNAL_DECISION_VERBS = {
    confirm: "approve",   // Pattern → Confirmed Understanding (what LEARN1 actually reads)
    decline: "delete",
  } as const;

  // DECISION (read). The same bundle the notices route already consumes, exposed to
  // the surfaces that resolve against it. `resolved` is OD1's own trust flag — true
  // only when at least one producer was actually reached — so an honestly empty
  // bundle is distinguishable from a degraded one.
  app.get("/api/intelligence/food-opportunities", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    try {
      const outcome = await intelligencePlatform.handle(
        { capabilityId: "opportunity-delivery", verb: "report" },
        intelligencePlatform.contextFor(user),
      );

      // An honest gap stays a gap — never a fabricated empty success (Principle 6).
      if (outcome.status !== "ok") {
        return res.json({ resolved: false, opportunities: [], grouped: {}, message: outcome.message });
      }

      const bundle = outcome.result as {
        readonly opportunities?: readonly unknown[];
        readonly grouped?: Readonly<Record<string, readonly unknown[]>>;
        readonly trust?: { readonly resolved?: boolean };
      } | null;

      // The sealed DeliveryDecision on the bundle is operator telemetry, already
      // recorded as an observation by the capability handler. It is deliberately
      // NOT serialised here (DEC1 §5 — never on the wire, never read back).
      res.json({
        resolved: bundle?.trust?.resolved === true,
        opportunities: bundle?.opportunities ?? [],
        grouped: bundle?.grouped ?? {},
      });
    } catch (err) {
      console.error("[PHASE5B] food-opportunities report failed:", err);
      res.status(500).json({ resolved: false, opportunities: [], grouped: {}, message: "Opportunities are unavailable right now." });
    }
  });

  // ACTION → EVIDENCE. **This is the edge that closes the loop.**
  //
  // A terminal resolution (accept/dismiss) causes resolveOpportunity to report one
  // Evidence event through Rule EL2's one door — the platform's only writer of
  // household evidence. `acknowledge` deliberately emits none: "seen" is not an
  // opinion (framework.ts TERMINAL_OUTCOME).
  //
  // Confirmation (DEC1 A7): review/approve/delete each carry the `strong`
  // ConfirmationTier. `confirmed: true` is the documented contract of
  // RouteOptions.confirmed — "the caller asserts confirmation, the engine decides
  // whether confirmation was required". An explicit, per-item POST naming one
  // opportunity id IS that assent. The tier is unchanged and the engine still
  // decides: surfacing never softened acting.
  app.post("/api/intelligence/food-opportunities/:opportunityId/:action", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const { opportunityId, action } = req.params;
    const verb = OPPORTUNITY_ACTION_VERBS[action as keyof typeof OPPORTUNITY_ACTION_VERBS];
    if (!verb) {
      return res.status(400).json({
        resolved: false,
        message: `Unknown action "${action}". Expected one of: ${Object.keys(OPPORTUNITY_ACTION_VERBS).join(", ")}.`,
      });
    }

    try {
      const outcome = await intelligencePlatform.handle(
        {
          capabilityId: "opportunity-delivery",
          verb,
          parameters: { opportunityId, ...(action === "snooze" ? { companionSnooze: true } : {}) },
        },
        intelligencePlatform.contextFor(user),
        { confirmed: true },
      );

      // The handler's own honest gap ("no opportunity with that id has been delivered
      // to you") is surfaced verbatim — never a fabricated acknowledgement.
      if (outcome.status !== "ok") {
        return res.status(outcome.status === "denied" ? 403 : 404).json({
          resolved: false,
          message: outcome.message,
        });
      }

      const resolution = outcome.result as {
        readonly status?: string;
        readonly resolvedAt?: string | null;
        readonly companionSnoozedUntil?: string | null;
      } | null;
      res.json({
        resolved: true,
        status: resolution?.status ?? null,
        resolvedAt: resolution?.resolvedAt ?? null,
        companionSnoozedUntil: resolution?.companionSnoozedUntil ?? null,
      });
    } catch (err) {
      console.error("[PHASE5B] opportunity resolution failed:", err);
      res.status(500).json({ resolved: false, message: "That could not be saved right now." });
    }
  });

  // The Pattern read. EL1 detects a Pattern only from repeated, consistent evidence
  // (MIN_EVIDENCE_COUNT / MIN_CONSISTENCY) — never from a single observation. A
  // Pattern is NOT understanding until this household says so, which is what the
  // decision route below is for. Only `pending_confirmation` Patterns are listed:
  // an already-decided one has nothing left to ask.
  app.get("/api/intelligence/learning-signals", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    try {
      const outcome = await intelligencePlatform.handle(
        { capabilityId: "evidence-learning", verb: "search", parameters: { status: "pending_confirmation" } },
        intelligencePlatform.contextFor(user),
      );

      if (outcome.status !== "ok") {
        return res.json({ resolved: false, signals: [], message: outcome.message });
      }

      const result = outcome.result as { readonly signals?: readonly Record<string, unknown>[] } | null;

      // Permission-aware projection: the client contract's nine fields only. The
      // internal explainability trail (householdId, supportingEventIds,
      // confirmedByUserId, confirmationNotes) never leaves the server.
      const signals = (result?.signals ?? []).map((s) => ({
        id: s.id,
        domain: s.domain,
        subjectType: s.subjectType,
        subjectKey: s.subjectKey,
        direction: s.direction,
        evidenceCount: s.evidenceCount,
        confidence: s.confidence,
        rationale: s.rationale,
        status: s.status,
      }));

      res.json({ resolved: true, signals });
    } catch (err) {
      console.error("[PHASE5B] learning-signals search failed:", err);
      res.status(500).json({ resolved: false, signals: [], message: "Learning signals are unavailable right now." });
    }
  });

  // Pattern → Confirmed Understanding. This is the ONLY door through which a
  // detected Pattern becomes something LEARN1 will actually read back and re-weight
  // with (readConfirmedUnderstanding). Declining is equally terminal and equally
  // recorded — a declined Pattern is a first-class answer, not an absence.
  //
  // Both verbs are `strong`-tier; see the confirmation note above.
  app.post("/api/intelligence/learning-signals/:signalId/:decision", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const { signalId, decision } = req.params;
    const verb = SIGNAL_DECISION_VERBS[decision as keyof typeof SIGNAL_DECISION_VERBS];
    if (!verb) {
      return res.status(400).json({
        resolved: false,
        message: `Unknown decision "${decision}". Expected one of: ${Object.keys(SIGNAL_DECISION_VERBS).join(", ")}.`,
      });
    }

    const id = Number(signalId);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ resolved: false, message: "signalId must be an integer." });
    }

    try {
      const outcome = await intelligencePlatform.handle(
        { capabilityId: "evidence-learning", verb, parameters: { signalId: id } },
        intelligencePlatform.contextFor(user),
        { confirmed: true },
      );

      // The handler's honest gap ("no learning signal with that id belongs to your
      // household") is the ownership boundary, surfaced verbatim.
      if (outcome.status !== "ok") {
        return res.status(outcome.status === "denied" ? 403 : 404).json({
          resolved: false,
          message: outcome.message,
        });
      }

      const result = outcome.result as { readonly signal?: { readonly status?: string } } | null;
      res.json({ resolved: true, status: result?.signal?.status ?? null });
    } catch (err) {
      console.error("[PHASE5B] learning-signal decision failed:", err);
      res.status(500).json({ resolved: false, message: "That could not be saved right now." });
    }
  });

  // ── INT18 Phase 1 — Conversation Gateway routes ─────────────────────────────
  // Three read-only routes that drive the grounded AI assistant.
  // Grounding comes exclusively from intelligencePlatform.handle() — no direct
  // storage reads inside the gateway. Write intents return honest gaps.

  app.post("/api/intelligence/conversation/turn", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const { utterance, surface = "floating", surfaceHints = {} } = req.body ?? {};
    if (typeof utterance !== "string" || utterance.trim().length === 0) {
      return res.status(400).json({ message: "utterance is required and must be a non-empty string" });
    }
    if (utterance.trim().length > 2_000) {
      return res.status(400).json({ message: "utterance must be 2 000 characters or fewer" });
    }

    const VALID_SURFACES = [
      "floating", "planner", "shopping", "nutrition", "household",
      "pantry", "diary", "meals", "templates", "partners", "analyser", "voice",
    ];
    if (!VALID_SURFACES.includes(surface)) {
      return res.status(400).json({ message: `Unknown surface "${surface}"` });
    }

    try {
      const { conversationGateway } = await import("./intelligence/conversation/conversation-gateway.js");
      const result = await conversationGateway.processUserTurn(
        user.id,
        utterance.trim(),
        surface,
        {
          activePlannerWeekId: typeof surfaceHints.activePlannerWeekId === "number" ? surfaceHints.activePlannerWeekId : undefined,
          selectedMealId:      typeof surfaceHints.selectedMealId      === "number" ? surfaceHints.selectedMealId      : undefined,
          currentFoodSlug:     typeof surfaceHints.currentFoodSlug     === "string" ? surfaceHints.currentFoodSlug     : undefined,
          // INT40 — explicit, client-supplied only (never resolved server-side); see
          // context-frame-assembler.ts SurfaceHints doc comment.
          selectedPlannerDayId: typeof surfaceHints.selectedPlannerDayId === "number" ? surfaceHints.selectedPlannerDayId : undefined,
          selectedMealSlot:     typeof surfaceHints.selectedMealSlot     === "string" ? surfaceHints.selectedMealSlot     : undefined,
          // PHASE5E — the ambient opportunity card the household pressed "Why this?" on.
          // A pointer, exactly like the others: the platform re-reads the opportunity from
          // the Decision Engine before saying a word about it, and an id that is no longer
          // being delivered yields an honest gap, never a fabricated justification.
          selectedOpportunityId: typeof surfaceHints.selectedOpportunityId === "string" ? surfaceHints.selectedOpportunityId : undefined,
          // COMP_ACT2 — on-screen targets for the write actions COMP_ACT1 bound.
          // Type-checked here for the same reason as every hint above: an
          // unrecognised or wrongly-typed hint is dropped rather than trusted, and
          // a dropped target means the action is simply not offered. Nothing here
          // is authority — every one of these is re-validated, and re-checked for
          // ownership, by the capability handler before anything is written.
          selectedPlannerEntryId:     typeof surfaceHints.selectedPlannerEntryId     === "number" ? surfaceHints.selectedPlannerEntryId     : undefined,
          selectedPlannerEntryMealId: typeof surfaceHints.selectedPlannerEntryMealId === "number" ? surfaceHints.selectedPlannerEntryMealId : undefined,
          selectedPlannerEntryDayId:  typeof surfaceHints.selectedPlannerEntryDayId  === "number" ? surfaceHints.selectedPlannerEntryDayId  : undefined,
          selectedPlannerEntrySlot:   typeof surfaceHints.selectedPlannerEntrySlot   === "string" ? surfaceHints.selectedPlannerEntrySlot   : undefined,
          selectedPantryCategory:     typeof surfaceHints.selectedPantryCategory     === "string" ? surfaceHints.selectedPantryCategory     : undefined,
          selectedDiaryDate:          typeof surfaceHints.selectedDiaryDate          === "string" ? surfaceHints.selectedDiaryDate          : undefined,
          selectedDiarySlot:          typeof surfaceHints.selectedDiarySlot          === "string" ? surfaceHints.selectedDiarySlot          : undefined,
        },
        intelligencePlatform.contextFor(user),
      );
      res.json({
        text:           result.text,
        entityRefs:     result.entityRefs,
        userTurnId:     result.userTurn.id,
        assistantTurnId: result.assistantTurn.id,
        conversationId: result.conversationId,
        threadId:       result.threadId,
        // INT36: native THA discovery responses (canonical entities + actions).
        // Structured & client-agnostic; omitted when the turn had no discovery.
        ...(result.discoveries.length > 0 ? { discoveries: result.discoveries } : {}),
        // INT38/INT39: cross-domain guidance suggestions — "next-step" on a
        // successful turn, "recovery" (alternative actions) on an
        // unsuccessful one, where the platform has something to offer.
        // Omitted entirely when the turn had none.
        ...(result.guidance.length > 0
          ? { guidance: result.guidance, guidanceKind: result.guidanceKind }
          : {}),
        // INT41: capability-owned contextual enrichment (insights, explanations,
        // recommendations, educational content) — turn-level, distinct from
        // discoveries/guidance above. Omitted entirely when the turn had none.
        ...(result.enrichment.length > 0 ? { enrichment: result.enrichment } : {}),
        // INT40: Companion Action proposals — structured, executable operations
        // distinct from the navigate-only discoveries/guidance above. Omitted when
        // the turn had nothing executable to propose (honest gap, not a fabricated
        // action). Each shares a `workflowId` when they form a guided workflow.
        ...(result.actions.length > 0 ? { actions: result.actions } : {}),
        // INT35B: the unsuccessful-turn state (no-route / no-knowledge / no-results /
        // internal-error), present only when the turn did not succeed. Lets the live
        // Companion identify fallback turns consistently. Derived, never persisted.
        ...(result.fallbackState ? { fallbackState: result.fallbackState } : {}),
        ...(result.outcome ? { outcome: { status: result.outcome.status, message: result.outcome.message } } : {}),
        // COMP3: tappable quick-reply chips for this clarification (e.g.
        // ["Breakfast","Lunch","Dinner"], or real candidate names). Omitted
        // entirely for any open-ended question — the free-text box is the
        // only way to answer those, same as today.
        ...(result.suggestedReplies && result.suggestedReplies.length > 0 ? { suggestedReplies: result.suggestedReplies } : {}),
      });
    } catch (err) {
      console.error("[ConversationGateway] POST /turn error:", err);
      res.status(500).json({ message: "Failed to process conversation turn" });
    }
  });

  app.get("/api/intelligence/conversation/turns", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 20;

    try {
      const { conversationGateway } = await import("./intelligence/conversation/conversation-gateway.js");
      const { turns, threadId } = await conversationGateway.getRecentTurns(user.id, limit);
      res.json({ turns, threadId });
    } catch (err) {
      console.error("[ConversationGateway] GET /turns error:", err);
      res.status(500).json({ message: "Failed to fetch conversation turns" });
    }
  });

  /**
   * 2026-11-06 (owner) — "it remembers and I can't clear it". Closes the
   * caller's active conversation thread, so the very next message opens a
   * fresh one (ConversationGateway.startNewThread). The household's past
   * turns are not deleted — they stay in the conversation's history, just
   * no longer fed to the model as this thread's "CONVERSATION HISTORY" on
   * every future turn.
   */
  app.post("/api/intelligence/conversation/new", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    try {
      const { conversationGateway } = await import("./intelligence/conversation/conversation-gateway.js");
      await conversationGateway.startNewThread(user.id);
      res.json({ ok: true });
    } catch (err) {
      console.error("[ConversationGateway] POST /new error:", err);
      res.status(500).json({ message: "Failed to start a new conversation" });
    }
  });

  /**
   * CP2 — the Companion panel's empty-state text, in the user's chosen voice.
   *
   * This route exists so the CLIENT holds no copy of the Companion's words. It
   * returns Personality Registry content only: a day-seeded greeting, the
   * invitation, and the `internal-error` disclosure the client renders when a
   * request never reaches the server. No household fact crosses it; nothing
   * here is grounding, so the Context Composition Engine is not involved.
   *
   * The greeting is day-seeded rather than random (INT21 §4.1): the same user
   * on the same day sees the same greeting, so the panel never re-renders a
   * different line under them. The engine is pure and holds no clock, so the
   * SEED is computed here and passed in.
   */
  app.get("/api/intelligence/companion/experience", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    try {
      // The user's voice choice, read fresh from its one owner — exactly as the
      // gateway reads it per turn. Never cached, never copied onto a turn.
      const prefs = await storage.getUserPreferences(user.id);
      const behaviour = resolveBehaviour(prefs?.companionPersonality);

      const dayOfYear = Math.floor(
        (Date.now() - new Date(new Date().getUTCFullYear(), 0, 0).getTime()) / 86_400_000,
      );
      const experience = buildCompanionExperience(behaviour.personalityId, dayOfYear);

      // BEH1 capture discipline: the engine seals (pure), the ROUTE records.
      const decision = sealBehaviourDecision({
        resolution: behaviour,
        outcome: "voiced-experience",
        surfaces: ["greeting-voicing"],
      });
      const { recordObservation } = await import("./intelligence/observation/observation-engine.js");
      recordObservation({
        kind: "behaviour-decision",
        severity: "info",
        outcome: decision.outcome,
        confidence: decision.confidence,
        userId: user.id,
        surface: "companion-experience",
        metadata: {
          personalityId: decision.personalityId,
          personalityName: decision.personalityName,
          requestedPersonality: decision.requestedPersonality,
          overrideApplied: decision.overrideApplied,
          overrideReason: decision.overrideReason,
          confidenceBasis: decision.confidenceBasis,
          surfaces: decision.surfaces,
          reasoning: decision.reasoning,
          fallbackState: decision.fallbackState,
          guidanceCount: decision.guidanceCount,
          notVoicedReason: decision.notVoicedReason,
        },
      });

      res.json(experience);
    } catch (err) {
      console.error("[CompanionExperience] GET /experience error:", err);
      res.status(500).json({ message: "Failed to build companion experience" });
    }
  });

  app.get("/api/intelligence/conversation/threads", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    try {
      const { conversationGateway } = await import("./intelligence/conversation/conversation-gateway.js");
      const { conversation, threads } = await conversationGateway.getConversationState(user.id);
      res.json({ conversation, threads });
    } catch (err) {
      console.error("[ConversationGateway] GET /threads error:", err);
      res.status(500).json({ message: "Failed to fetch conversation threads" });
    }
  });

  // ── INT38 — Companion Guidance & Feedback (session-authenticated, ownership-checked) ──
  // End-user actions on the user's own turns. Feedback and guidance-click events are
  // stored ANONYMOUSLY (no user id column on either table) — the ownership check here
  // only gates WHO may submit against a given turn; nothing about the submitter is
  // persisted alongside the feedback/event row itself.

  const FEEDBACK_REASON_CODES = new Set([
    "not_relevant", "inaccurate", "already_knew", "too_generic", "other",
  ]);
  const FEEDBACK_NOTE_MAX_CHARS = 500;

  app.post("/api/intelligence/conversation/turns/:turnId/feedback", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const turnId = parseInt(String(req.params.turnId), 10);
    if (!Number.isFinite(turnId)) return res.status(400).json({ message: "Invalid turn id" });

    const { rating, reasonCode, note } = req.body ?? {};
    if (rating !== "up" && rating !== "down") {
      return res.status(400).json({ message: "rating must be 'up' or 'down'" });
    }
    if (reasonCode !== undefined && (typeof reasonCode !== "string" || !FEEDBACK_REASON_CODES.has(reasonCode))) {
      return res.status(400).json({ message: "Invalid reasonCode" });
    }
    if (note !== undefined && (typeof note !== "string" || note.length > FEEDBACK_NOTE_MAX_CHARS)) {
      return res.status(400).json({ message: `note must be a string of ${FEEDBACK_NOTE_MAX_CHARS} characters or fewer` });
    }

    try {
      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const owner = await new DatabaseConversationStore().getTurnOwner(turnId);
      if (!owner) return res.status(404).json({ message: "Turn not found" });
      if (owner.userId !== user.id) return res.sendStatus(403);
      if (owner.role !== "assistant") {
        return res.status(400).json({ message: "Feedback can only be given on an assistant turn" });
      }

      const { companionFeedbackStore } = await import("./intelligence/conversation/companion-feedback-store.js");
      const saved = await companionFeedbackStore.submitFeedback({
        conversationTurnId: turnId,
        rating,
        reasonCode: rating === "down" ? reasonCode : undefined,
        note,
      });

      // OBS1: observe the feedback signal (rating + reason shape only — the
      // note's presence is recorded, never its text).
      // OBS2: correlate it into the Execution Timeline of the turn it rates —
      // sessionId is the thread id, turnId the user turn that opened the
      // exchange. Best-effort ids only; a lookup failure never fails feedback.
      const { recordObservation } = await import("./intelligence/observation/observation-engine.js");
      let observationRef: { threadId: number; precedingUserTurnId: number | null } | null = null;
      try {
        observationRef = await new DatabaseConversationStore().getTurnObservationRef(turnId);
      } catch (refErr) {
        console.error("[CompanionFeedback] observation correlation lookup failed:", refErr);
      }
      recordObservation({
        kind: "user-feedback",
        severity: "info",
        outcome: saved.rating,
        userId: user.id,
        sessionId: observationRef ? String(observationRef.threadId) : undefined,
        turnId: observationRef?.precedingUserTurnId != null
          ? String(observationRef.precedingUserTurnId)
          : undefined,
        metadata: {
          conversationTurnId: turnId,
          reasonCode: saved.reasonCode ?? null,
          hasNote: Boolean(saved.note),
        },
      });

      res.json({ rating: saved.rating, reasonCode: saved.reasonCode, note: saved.note });
    } catch (err) {
      console.error("[CompanionFeedback] POST feedback error:", err);
      res.status(500).json({ message: "Failed to submit feedback" });
    }
  });

  // POST — record a click-through on a shown INT38 guidance suggestion. Advisory
  // observability signal only; never changes routing or the suggestion itself.
  app.post("/api/intelligence/conversation/turns/:turnId/guidance-click", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const turnId = parseInt(String(req.params.turnId), 10);
    if (!Number.isFinite(turnId)) return res.status(400).json({ message: "Invalid turn id" });

    const { domain, sourceDomain, sourceCapabilityId, targetCapabilityId, verb } = req.body ?? {};
    if (typeof domain !== "string" || !domain.trim() || typeof sourceDomain !== "string" || !sourceDomain.trim()) {
      return res.status(400).json({ message: "domain and sourceDomain are required strings" });
    }
    // INT39 — optional capability identity, carried through when the client sends it
    // (every INT39 guidance suggestion does). Absent/invalid values are dropped, never
    // guessed — a click without capability identity simply cannot be classified as a
    // completed goal by the analytics layer, which is the honest outcome.
    const capabilityFields = {
      ...(typeof sourceCapabilityId === "string" && sourceCapabilityId.trim() ? { sourceCapabilityId } : {}),
      ...(typeof targetCapabilityId === "string" && targetCapabilityId.trim() ? { targetCapabilityId } : {}),
      ...(typeof verb === "string" && verb.trim() ? { targetVerb: verb } : {}),
    };

    try {
      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const owner = await new DatabaseConversationStore().getTurnOwner(turnId);
      if (!owner) return res.status(404).json({ message: "Turn not found" });
      if (owner.userId !== user.id) return res.sendStatus(403);

      const { companionFeedbackStore } = await import("./intelligence/conversation/companion-feedback-store.js");
      await companionFeedbackStore.recordGuidanceEvent({
        conversationTurnId: turnId,
        eventKind: "clicked",
        sourceDomain,
        domain,
        ...capabilityFields,
      });
      res.sendStatus(204);
    } catch (err) {
      console.error("[CompanionFeedback] POST guidance-click error:", err);
      res.status(500).json({ message: "Failed to record guidance click" });
    }
  });

  // ── INT40 — Companion Task Delegation & Assisted Actions (session-authenticated,
  // ownership-checked) ─────────────────────────────────────────────────────────
  // Confirm/cancel a proposed Companion Action. Confirmation is the ONLY path that
  // ever executes an action — routes.ts calls intelligencePlatform.handle() directly
  // with { confirmed: true } (the SAME Intent Engine every other capability call
  // goes through: LOCATE → VALIDATE → PERMISSION → CONFIRM → INVOKE → RESPOND), so
  // permission and confirmation are re-checked server-side at confirm time, never
  // trusted from the proposal alone. Ownership of the action is resolved by joining
  // through the SAME DatabaseConversationStore.getTurnOwner() the feedback/guidance-
  // click routes above already use — no duplicate ownership-check logic.

  app.post("/api/intelligence/conversation/actions/:actionId/confirm", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const actionId = parseInt(String(req.params.actionId), 10);
    if (!Number.isFinite(actionId)) return res.status(400).json({ message: "Invalid action id" });

    try {
      const { companionActionStore } = await import("./intelligence/conversation/companion-action-store.js");
      const proposal = await companionActionStore.getProposal(actionId);
      if (!proposal) return res.status(404).json({ message: "Action not found" });

      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const owner = await new DatabaseConversationStore().getTurnOwner(proposal.conversationTurnId);
      if (!owner) return res.status(404).json({ message: "Action not found" });
      if (owner.userId !== user.id) return res.sendStatus(403);

      // Idempotent: an already-resolved proposal is reported back as-is, never
      // re-executed — a repeat confirm click can never double-mutate.
      if (proposal.status !== "proposed") {
        return res.json({
          id: proposal.id,
          status: proposal.status,
          resultSummary: proposal.resultSummary,
          errorCode: proposal.errorCode,
          errorMessage: proposal.errorMessage,
        });
      }

      const intent = {
        capabilityId: proposal.capabilityId,
        verb: proposal.verb as import("./intelligence/types.js").IntentVerb,
        parameters: proposal.parameters as Record<string, unknown>,
      };
      const context = intelligencePlatform.contextFor(user);
      const outcome = await intelligencePlatform.handle(intent, context, { confirmed: true });

      const proposedParameters = proposal.parameters as Record<string, unknown>;
      const sensitiveHealthAction = ["reported-health-context", "nutrition-focus"].includes(String(proposedParameters.scope));
      const updated = outcome.status === "ok"
        ? await companionActionStore.updateProposalStatus(actionId, "succeeded", { resultSummary: outcome.message, clearParameters: sensitiveHealthAction })
        : await companionActionStore.updateProposalStatus(actionId, "failed", {
            errorCode: outcome.status,
            errorMessage: outcome.message,
            clearParameters: sensitiveHealthAction,
          });

      res.json({
        id: updated.id,
        status: updated.status,
        resultSummary: updated.resultSummary,
        errorCode: updated.errorCode,
        errorMessage: updated.errorMessage,
      });
    } catch (err) {
      console.error("[CompanionActions] POST confirm error:", err);
      res.status(500).json({ message: "Failed to confirm Companion Action" });
    }
  });

  app.post("/api/intelligence/conversation/actions/:actionId/cancel", async (req, res) => {
    if (!req.isAuthenticated()) return res.sendStatus(401);
    const user = req.user as import("@shared/schema").User;

    const actionId = parseInt(String(req.params.actionId), 10);
    if (!Number.isFinite(actionId)) return res.status(400).json({ message: "Invalid action id" });

    try {
      const { companionActionStore } = await import("./intelligence/conversation/companion-action-store.js");
      const proposal = await companionActionStore.getProposal(actionId);
      if (!proposal) return res.status(404).json({ message: "Action not found" });

      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const owner = await new DatabaseConversationStore().getTurnOwner(proposal.conversationTurnId);
      if (!owner) return res.status(404).json({ message: "Action not found" });
      if (owner.userId !== user.id) return res.sendStatus(403);

      const updated = await companionActionStore.updateProposalStatus(actionId, "cancelled", {
        clearParameters: ["reported-health-context", "nutrition-focus"].includes(String((proposal.parameters as Record<string, unknown>).scope)),
      });
      res.json({ id: updated.id, status: updated.status });
    } catch (err) {
      console.error("[CompanionActions] POST cancel error:", err);
      res.status(500).json({ message: "Failed to cancel Companion Action" });
    }
  });

  // ── OBS1 — Observation Engine: the Observation Admin Workbench API (admin-only) ──
  // READ-ONLY views over the platform_observations telemetry store. Every route
  // fetches one bounded window and aggregates with the Observation Engine's pure
  // summarizers — no business data is read, no state is written, and observation
  // metadata never contains utterances or capability payloads (privacy rules in
  // observation-engine.ts).

  const OBSERVATION_WINDOW_MAX_DAYS = 30;
  const observationWindow = (req: import("express").Request): { since: Date; days: number } => {
    const raw = Number(req.query.days);
    const days = Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), 1), OBSERVATION_WINDOW_MAX_DAYS) : 7;
    return { since: new Date(Date.now() - days * 24 * 60 * 60 * 1000), days };
  };

  const observationView = (
    path: string,
    build: (rows: import("@shared/schema").PlatformObservation[], days: number) => unknown,
  ) => {
    app.get(`/api/intelligence/observation/${path}`, assertAdmin, async (req, res) => {
      try {
        const { observationStore } = await import("./intelligence/observation/observation-store.js");
        const { since, days } = observationWindow(req);
        const rows = await observationStore.listSince(since);
        res.json(build(rows, days));
      } catch (err) {
        console.error(`[ObservationWorkbench] GET ${path} error:`, err);
        res.status(500).json({ message: `Failed to build observation ${path} view` });
      }
    });
  };

  observationView("overview", (rows, days) => summarizeOverview(rows, days));
  observationView("capabilities", (rows, days) => summarizeCapabilities(rows, days));
  observationView("intents", (rows, days) => summarizeIntents(rows, days));
  observationView("context", (rows, days) => summarizeContext(rows, days));
  observationView("companion", (rows, days) => summarizeCompanion(rows, days));
  observationView("knowledge", (rows, days) => summarizeKnowledge(rows, days));
  observationView("planner", (rows, days) => summarizePlanner(rows, days));

  // Benchmark view: sourced from benchmark-run observations across the full
  // retention window (runs are sparse; a days filter would usually hide them).
  app.get("/api/intelligence/observation/benchmarks", assertAdmin, async (_req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const rows = await observationStore.listRecent({ kind: "benchmark-run", limit: 200 });
      res.json(summarizeBenchmarks(rows));
    } catch (err) {
      console.error("[ObservationWorkbench] GET benchmarks error:", err);
      res.status(500).json({ message: "Failed to build observation benchmarks view" });
    }
  });

  // Diagnostics: recent observations with filters, search and session correlation.
  app.get("/api/intelligence/observation/recent", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() ? v.trim() : undefined;
      const rawLimit = Number(req.query.limit);
      const observations = await observationStore.listRecent({
        kind: str(req.query.kind),
        capability: str(req.query.capability),
        severity: str(req.query.severity),
        sessionId: str(req.query.sessionId),
        q: str(req.query.q),
        limit: Number.isFinite(rawLimit) ? rawLimit : 200,
      });
      res.json({ observations });
    } catch (err) {
      console.error("[ObservationWorkbench] GET recent error:", err);
      res.status(500).json({ message: "Failed to list recent observations" });
    }
  });

  // Export: the window's observations as CSV or JSON (operator evidence).
  app.get("/api/intelligence/observation/export", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const { since, days } = observationWindow(req);
      const rows = await observationStore.listSince(since);

      if (req.query.format === "json") {
        res.setHeader("Content-Disposition", `attachment; filename="observations-${days}d.json"`);
        return res.json(rows);
      }

      const esc = (v: unknown): string => {
        if (v === null || v === undefined) return "";
        const s = typeof v === "object" ? JSON.stringify(v) : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = [
        "id", "observedAt", "kind", "severity", "outcome", "userId", "sessionId",
        "surface", "capability", "verb", "intent", "contextView", "confidence",
        "durationMs", "recoveryPath", "metadata",
      ];
      const csv = [
        header.join(","),
        ...rows.map((r) =>
          [
            r.id, r.observedAt.toISOString(), r.kind, r.severity, r.outcome, r.userId,
            r.sessionId, r.surface, r.capability, r.verb, r.intent, r.contextView,
            r.confidence, r.durationMs, r.recoveryPath, r.metadata,
          ].map(esc).join(","),
        ),
      ].join("\n");
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="observations-${days}d.csv"`);
      res.send(csv);
    } catch (err) {
      console.error("[ObservationWorkbench] GET export error:", err);
      res.status(500).json({ message: "Failed to export observations" });
    }
  });

  // ── BEH1 — Behaviour view (the Behaviour Admin Workbench API, admin-only) ──
  // Two halves from their two owners, joined for display and never merged:
  //  · `telemetry` — a pure Observation Engine projection of `behaviour-decision`
  //    rows (what the voice actually did, and what feedback followed).
  //  · `registry`  — a read-only description of the one Personality Registry
  //    (what each voice IS), read live so the page never shows a stale copy.
  // Nothing here is persisted, and no behaviour reads any of it back.
  app.get("/api/intelligence/observation/behaviour", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const { since, days } = observationWindow(req);
      const rows = await observationStore.listSince(since);
      res.json({
        telemetry: summarizeBehaviour(rows, days),
        registry: describeBehaviourRegistry(),
      });
    } catch (err) {
      console.error("[BehaviourWorkbench] GET behaviour error:", err);
      res.status(500).json({ message: "Failed to build behaviour view" });
    }
  });

  // ── OBS2 — Execution Timeline (the Behaviour Admin Workbench API, admin-only) ──
  // READ-ONLY projections over the same platform_observations rows — the
  // Observation Engine owns every byte the timeline shows (the Behaviour
  // Engine never owns timeline data, and no timeline state is materialised).

  // Sessions listing: the timeline picker, filterable by user / capability /
  // intent / session over the bounded window (date filter = the window).
  app.get("/api/intelligence/observation/timeline/sessions", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const { since, days } = observationWindow(req);
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() ? v.trim() : undefined;
      const rawUserId = Number(req.query.userId);
      const rows = await observationStore.listSince(since);
      res.json({
        windowDays: days,
        sessions: summarizeTimelineSessions(rows, {
          userId: Number.isFinite(rawUserId) ? rawUserId : undefined,
          capability: str(req.query.capability),
          intent: str(req.query.intent),
          sessionId: str(req.query.sessionId),
        }),
      });
    } catch (err) {
      console.error("[ExecutionTimeline] GET sessions error:", err);
      res.status(500).json({ message: "Failed to list timeline sessions" });
    }
  });

  // One session's full execution timeline, reconstructed on read.
  app.get("/api/intelligence/observation/timeline/session/:sessionId", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const sessionId = String(req.params.sessionId);
      const rows = await observationStore.listRecent({ sessionId, limit: 1000 });
      res.json(buildExecutionTimeline(rows, sessionId));
    } catch (err) {
      console.error("[ExecutionTimeline] GET session error:", err);
      res.status(500).json({ message: "Failed to build execution timeline" });
    }
  });

  // Export one session's timeline as JSON (the structured timeline) or CSV
  // (one row per event, carrying its turn correlation).
  app.get("/api/intelligence/observation/timeline/session/:sessionId/export", assertAdmin, async (req, res) => {
    try {
      const { observationStore } = await import("./intelligence/observation/observation-store.js");
      const sessionId = String(req.params.sessionId);
      const rows = await observationStore.listRecent({ sessionId, limit: 1000 });
      const timeline = buildExecutionTimeline(rows, sessionId);

      if (req.query.format === "json") {
        res.setHeader("Content-Disposition", `attachment; filename="execution-timeline-${sessionId}.json"`);
        return res.json(timeline);
      }
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="execution-timeline-${sessionId}.csv"`);
      res.send(timelineToCsv(timeline));
    } catch (err) {
      console.error("[ExecutionTimeline] GET export error:", err);
      res.status(500).json({ message: "Failed to export execution timeline" });
    }
  });

  // ── INT35B — Companion Learning & Observability (admin-only) ────────────────
  // Two READ-ONLY diagnostics over the privacy-safe unsuccessful-query log INT35
  // already records. They never modify production routing (scope items 3–5). The
  // log carries no user id, no parameters, and no capability results, so these
  // routes cannot leak user data — but they are still admin-gated as operator
  // tooling that surfaces aggregate assistant behaviour.

  // GET — the diagnostic summary: miss counts by state/surface, the resolver's
  // unmatched-utterance backlog, and capability-side routing failures.
  app.get("/api/intelligence/observability/companion", assertAdmin, async (_req, res) => {
    try {
      const { summarizeCompanionHealth } = await import("./intelligence/conversation/companion-observability.js");
      res.json(summarizeCompanionHealth());
    } catch (err) {
      console.error("[CompanionObservability] GET summary error:", err);
      res.status(500).json({ message: "Failed to build Companion observability summary" });
    }
  });

  // POST — AI-assisted, ADVISORY-ONLY matcher suggestions over the unmatched
  // backlog. Suggests only; never applies. Production routing changes remain a
  // human, code-reviewed edit to the PatternIntentResolver.
  app.post("/api/intelligence/observability/suggest-matchers", assertAdmin, async (_req, res) => {
    try {
      const { unmatchedUtteranceBacklog } = await import("./intelligence/conversation/companion-observability.js");
      const { suggestMatcherImprovements } = await import("./intelligence/conversation/matcher-suggester.js");
      const { createDefaultLlmProvider } = await import("./intelligence/conversation/llm-provider.js");
      const report = await suggestMatcherImprovements(
        unmatchedUtteranceBacklog(),
        createDefaultLlmProvider(),
      );
      res.json(report);
    } catch (err) {
      console.error("[MatcherSuggester] POST suggest error:", err);
      res.status(500).json({ message: "Failed to generate matcher suggestions" });
    }
  });

  // ── INT35C — Governed Companion Learning & Intelligence Dashboard (admin-only) ──
  // Turns the INT35B observability summary into a persisted learning loop: a
  // gap classification (resolver / clarification / capability / knowledge /
  // platform-failure), a snapshot history for trend, and an admin review
  // queue of ADVISORY recommendations. No route here can change production
  // routing — reviewing a recommendation only changes its status in the
  // queue (companion-learning-store.reviewRecommendation's hard rule).

  // GET — the full dashboard payload: rates, distributions, gap analyses,
  // top lists, trend (when ≥2 snapshots exist), and recommendation counts.
  app.get("/api/intelligence/learning/dashboard", assertAdmin, async (_req, res) => {
    try {
      const { summarizeCompanionHealth } = await import("./intelligence/conversation/companion-observability.js");
      const { classifyGaps, computeRateMetrics } = await import("./intelligence/conversation/companion-gap-classifier.js");
      const { getUnsuccessfulQueryLog } = await import("./intelligence/conversation/turn-fallback.js");
      const { companionLearningStore, computeTrend } = await import("./intelligence/conversation/companion-learning-store.js");
      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const { companionFeedbackStore } = await import("./intelligence/conversation/companion-feedback-store.js");
      const {
        computeHelpfulness,
        computeFeedbackTrend,
        computeTopNegativeReasons,
        computeTaskCompletion,
        computeSuccessfulJourneys,
        computePoorFeedbackRecommendations,
        computeAbandonmentOpportunities,
      } = await import("./intelligence/conversation/companion-guidance-analytics.js");
      const {
        computeGoalFunnel,
        computeRecoveryAfterFailure,
        computeHighestConvertingGuidanceActions,
        computeIgnoredGuidanceActions,
      } = await import("./intelligence/conversation/companion-goal-analytics.js");
      const { companionActionStore } = await import("./intelligence/conversation/companion-action-store.js");
      const { computeDelegationDashboardStats } = await import("./intelligence/conversation/companion-delegation-analytics.js");

      const log = getUnsuccessfulQueryLog();
      const summary = summarizeCompanionHealth(log);
      const classification = classifyGaps(log, summary);

      const since = summary.windowStart ? new Date(summary.windowStart) : new Date(0);
      const conversationStore = new DatabaseConversationStore();
      const totalTurns = await conversationStore.countTurnsSince(since, "assistant");
      const rates = computeRateMetrics(classification, totalTurns);

      const snapshots = await companionLearningStore.listHealthSnapshots(30);
      const trend = computeTrend(snapshots);
      const recommendationCounts = await companionLearningStore.countRecommendationsByStatus();

      // INT38 — feedback + guidance analytics, read via the dedicated store.
      // INT39 — the same guidance events (now carrying capability identity) plus
      // the persisted per-turn Goal Completion signal, feed the goal funnel.
      // INT40 — delegated Companion Action proposals, read via the dedicated store.
      const [feedbackRows, guidanceEvents, goalSignalTurns, actionProposals] = await Promise.all([
        companionFeedbackStore.listFeedback(),
        companionFeedbackStore.listGuidanceEvents(),
        conversationStore.listAssistantTurnGoalSignals(since),
        companionActionStore.listProposals(),
      ]);

      res.json({
        summary,
        classification,
        rates,
        trend,
        recommendationCounts,
        history: snapshots.map(s => ({
          id: s.id,
          createdAt: s.createdAt,
          totalEvents: s.totalEvents,
          totalTurns: s.totalTurns,
          gapCounts: s.gapCounts,
        })),
        feedback: {
          helpfulness: computeHelpfulness(feedbackRows),
          trend: computeFeedbackTrend(feedbackRows),
          topNegativeReasons: computeTopNegativeReasons(feedbackRows),
        },
        guidance: {
          taskCompletion: computeTaskCompletion(guidanceEvents),
          successfulJourneys: computeSuccessfulJourneys(guidanceEvents),
          poorFeedbackRecommendations: computePoorFeedbackRecommendations(feedbackRows, guidanceEvents),
          abandonmentOpportunities: computeAbandonmentOpportunities(guidanceEvents),
        },
        // INT39 — Capability Guidance Registry & Goal Completion analytics.
        goalCompletion: {
          funnel: computeGoalFunnel(goalSignalTurns, guidanceEvents),
          recoveryAfterFailure: computeRecoveryAfterFailure(goalSignalTurns),
          highestConvertingActions: computeHighestConvertingGuidanceActions(guidanceEvents),
          ignoredActions: computeIgnoredGuidanceActions(guidanceEvents),
        },
        // INT40 — Companion Task Delegation & Assisted Actions analytics.
        delegation: computeDelegationDashboardStats(actionProposals),
      });
    } catch (err) {
      console.error("[CompanionLearning] GET dashboard error:", err);
      res.status(500).json({ message: "Failed to build Companion learning dashboard" });
    }
  });

  // POST — admin-triggered: record a new health snapshot and generate a fresh
  // batch of advisory recommendations (matcher / capability / regression-test),
  // queued as `pending`. No scheduler — this is the only way a snapshot is taken.
  app.post("/api/intelligence/learning/snapshot", assertAdmin, async (req, res) => {
    try {
      const { generateAndQueueRecommendations } = await import("./intelligence/conversation/companion-learning-recommender.js");
      const { createDefaultLlmProvider } = await import("./intelligence/conversation/llm-provider.js");
      const { DatabaseConversationStore } = await import("./intelligence/conversation/conversation-store.js");
      const { companionLearningStore } = await import("./intelligence/conversation/companion-learning-store.js");
      const result = await generateAndQueueRecommendations(createDefaultLlmProvider(), new DatabaseConversationStore(), companionLearningStore);
      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: "COMPANION_LEARNING_SNAPSHOT_GENERATED",
        metadata: { snapshotId: result.snapshot.id, recommendationCount: result.recommendations.length },
      });
      res.json(result);
    } catch (err) {
      console.error("[CompanionLearning] POST snapshot error:", err);
      res.status(500).json({ message: "Failed to generate Companion learning recommendations" });
    }
  });

  // GET — list/filter the recommendation review queue.
  app.get("/api/intelligence/learning/recommendations", assertAdmin, async (req, res) => {
    try {
      const { companionLearningStore } = await import("./intelligence/conversation/companion-learning-store.js");
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const validStatuses = new Set(["pending", "approved", "rejected", "completed"]);
      const recommendations = await companionLearningStore.listRecommendations({
        status: status && validStatuses.has(status) ? (status as any) : undefined,
      });
      res.json({ recommendations });
    } catch (err) {
      console.error("[CompanionLearning] GET recommendations error:", err);
      res.status(500).json({ message: "Failed to list Companion learning recommendations" });
    }
  });

  // GET — drill-down detail for one recommendation.
  app.get("/api/intelligence/learning/recommendations/:id", assertAdmin, async (req, res) => {
    try {
      const { companionLearningStore } = await import("./intelligence/conversation/companion-learning-store.js");
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) return res.status(400).json({ message: "Invalid recommendation id" });
      const recommendation = await companionLearningStore.getRecommendation(id);
      if (!recommendation) return res.status(404).json({ message: "Recommendation not found" });
      res.json(recommendation);
    } catch (err) {
      console.error("[CompanionLearning] GET recommendation detail error:", err);
      res.status(500).json({ message: "Failed to load recommendation" });
    }
  });

  // POST — review a recommendation. Writes ONLY status/reviewedBy/reviewedAt/
  // reviewNotes (companion-learning-store's hard rule) — this can NEVER change
  // production routing. Acting on an approved recommendation remains a
  // separate, human, code-reviewed implementation via the normal governed
  // engineering workflow.
  app.post("/api/intelligence/learning/recommendations/:id/review", assertAdmin, async (req, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) return res.status(400).json({ message: "Invalid recommendation id" });
      const { status, notes } = req.body ?? {};
      if (status !== "approved" && status !== "rejected" && status !== "completed") {
        return res.status(400).json({ message: "status must be one of approved | rejected | completed" });
      }
      const { companionLearningStore } = await import("./intelligence/conversation/companion-learning-store.js");
      const updated = await companionLearningStore.reviewRecommendation(id, status, req.user!.id, typeof notes === "string" ? notes : undefined);
      if (!updated) return res.status(404).json({ message: "Recommendation not found" });
      await storage.createAuditLog({
        adminUserId: req.user!.id,
        action: `COMPANION_LEARNING_RECOMMENDATION_${status.toUpperCase()}`,
        metadata: { recommendationId: id, kind: updated.kind },
      });
      res.json(updated);
    } catch (err) {
      console.error("[CompanionLearning] POST review error:", err);
      res.status(500).json({ message: "Failed to review recommendation" });
    }
  });

  return httpServer;
}
