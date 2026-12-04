import { User, InsertUser, Meal, MealSummary, InsertMeal, Nutrition, InsertNutrition, ShoppingListItem, InsertShoppingListItem, MealAllergen, IngredientSwap, MealPlan, InsertMealPlan, MealPlanEntry, InsertMealPlanEntry, Diet, MealDiet, MealCategory, SupermarketLink, ProductMatch, InsertProductMatch, IngredientSource, InsertIngredientSource, NormalizedIngredient, InsertNormalizedIngredient, GroceryProduct, InsertGroceryProduct, UserPreferences, InsertUserPreferences, Additive, InsertAdditive, ProductAdditive, InsertProductAdditive, BasketItem, InsertBasketItem, MealTemplate, InsertMealTemplate, PlannerWeek, PlannerDay, PlannerEntry, InsertPlannerEntry, UserStreak, UserHealthTrend, ProductHistory, InsertProductHistory, FreezerMeal, InsertFreezerMeal, MealPlanTemplate, InsertMealPlanTemplate, MealPlanTemplateItem, InsertMealPlanTemplateItem, AdminAuditLog, UserPantryItem, ShoppingListExtra, MealPairing, InsertMealPairing, IngredientProduct, InsertIngredientProduct, Household, HouseholdMember, HouseholdEaterRow, WeekEaterOverride, FoodDiaryDay, FoodDiaryEntry, FoodDiaryMetrics, InsertFoodDiaryEntry, InsertFoodDiaryMetrics, users, meals, nutrition, shoppingList, mealAllergens, ingredientSwaps, mealPlans, mealPlanEntries, diets, mealDiets, mealCategories, supermarketLinks, productMatches, ingredientSources, normalizedIngredients, groceryProducts, userPreferences, additives, productAdditives, basketItems, mealTemplates, plannerWeeks, plannerDays, plannerEntries, userStreaks, userHealthTrends, productHistory, freezerMeals, mealPlanTemplates, mealPlanTemplateItems, adminAuditLog, userPantryItems, shoppingListExtras, mealPairings, ingredientProducts, households, householdMembers, householdEaters, plannerEntryEaters, plannerWeekEaterOverrides, foodDiaryDays, foodDiaryEntries, foodDiaryMetrics, foodKnowledge, FoodKnowledge, siteSettings, mealItems, MealItem, InsertMealItem, userItemUsage, savingsEvents, SavingsEvent, InsertSavingsEvent, pantryIngredientKnowledge, PantryIngredientKnowledge, mealUpliftApplications, MealUpliftApplication, InsertMealUpliftApplication, weekProvisioningItems, WeekProvisioningItem } from "@shared/schema";
import { normalizeIngredientKey } from "@shared/normalize";
import {
  addCivilDays,
  DECLARED_DEFAULT_ZONE,
  formatCivilDate,
  householdDayOfWeek,
  householdToday,
  householdWeekOf,
  isKnownZone,
  parseCivilDate,
} from "@shared/time/household-time";
import { deriveAcquisitionFromLegacy } from "@shared/recipe-acquisition";
import { db } from "./db";
import { eq, and, ilike, or, sql, inArray, isNull, isNotNull, desc, getTableColumns } from "drizzle-orm";

/** `db` or an open transaction — the two executors a storage helper may run on. */
type DbExecutor = typeof db | Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];
import { getHouseholdForUser } from "./lib/household";
import { resolvePlannerComplianceContext, isComplianceActive, isMealCompliantForUser } from "./lib/planner-compliance";
import { resolveHouseholdSafetyContext, HouseholdSafetyUnavailableError } from "./lib/household-dietary-safety";
import { DIET_PATTERN_TO_DIET_TYPE, CANONICAL_DIET_TYPE_VALUES, dietPatternFromDietTypes } from "@shared/dietRules";
import session from "express-session";
import { randomUUID } from "node:crypto";
import connectPg from "connect-pg-simple";
import { pool } from "./db";

const PostgresSessionStore = connectPg(session);

export type MealLookupResult = {
  id: number;
  title: string;
  source: string;
  sourceUrl: string | null;
  createdAt: Date;
};

export type SafeUser = {
  id: number;
  username: string;
  displayName: string | null;
  role: string;
  subscriptionTier: string;
  subscriptionStatus: string | null;
  createdAt?: Date | null;
  lastLoginAt?: Date | null;
};

/** RM4 — one row of the Planner Ready Meal Library: an existing `meals` identity
 *  the member previously added, plus read-time planning stats and (where the member
 *  has analysed the product) the Apple Score from their `product_history`. */
export type ReadyMealLibraryItem = {
  id: number;
  name: string;
  brand: string | null;
  imageUrl: string | null;
  barcode: string | null;
  isDrink: boolean;
  audience: string;
  appleScore: number | null;
  timesPlanned: number;
  lastPlannedEntryId: number | null;
};

export interface IStorage {
  getUser(id: number): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  createUser(user: InsertUser, timeZone?: string | null): Promise<User>;
  updateUserPreference(id: number, measurementPreference: string): Promise<User | undefined>;
  getMeals(userId: number): Promise<Meal[]>;
  getMealsSummary(userId: number): Promise<MealSummary[]>;
  getSystemMealsSummary(): Promise<MealSummary[]>;
  getMeal(id: number): Promise<Meal | undefined>;
  createMeal(userId: number, insertMeal: InsertMeal): Promise<Meal>;
  resolveOrCreateProductMeal(userId: number, insertMeal: InsertMeal): Promise<{ meal: Meal; created: boolean }>;
  getReadyMealLibrary(userId: number): Promise<ReadyMealLibraryItem[]>;
  deleteMeal(id: number): Promise<void>;
  updateMeal(id: number, data: Partial<{ name: string; ingredients: string[]; instructions: string[]; servings: number; kind: string }>): Promise<Meal | undefined>;
  updateMealInstructions(id: number, instructions: string[], ingredients?: string[]): Promise<Meal | undefined>;
  getNutrition(mealId: number): Promise<Nutrition | undefined>;
  getNutritionBulk(mealIds: number[]): Promise<Nutrition[]>;
  getMealsByNutritionFilter(userId: number): Promise<Array<{ meal: Meal; nutrition: Nutrition | null; isSystem: boolean }>>;
  createNutrition(data: InsertNutrition): Promise<Nutrition>;
  upsertNutrition(data: InsertNutrition): Promise<Nutrition>;
  deleteNutrition(mealId: number): Promise<void>;
  getMealAllergens(mealId: number): Promise<MealAllergen[]>;
  setMealAllergens(mealId: number, allergens: string[]): Promise<MealAllergen[]>;
  deleteMealAllergens(mealId: number): Promise<void>;
  getAllSwaps(): Promise<IngredientSwap[]>;
  getShoppingListItems(userId: number): Promise<ShoppingListItem[]>;
  addShoppingListItem(userId: number, item: InsertShoppingListItem): Promise<ShoppingListItem>;
  addOrConsolidateShoppingListItem(userId: number, item: InsertShoppingListItem): Promise<ShoppingListItem>;
  updateShoppingListItemQuantity(id: number, quantity: number): Promise<ShoppingListItem | undefined>;
  updateShoppingListItem(id: number, fields: Partial<Pick<ShoppingListItem, 'productName' | 'normalizedName' | 'quantityValue' | 'unit' | 'category' | 'quantity' | 'selectedTier' | 'checked' | 'quantityInGrams' | 'ingredientId' | 'matchedProductId' | 'matchedStore' | 'matchedPrice' | 'availableStores' | 'thaRating' | 'itemType' | 'variantSelections' | 'attributePreferences' | 'confidenceLevel' | 'confidenceReason' | 'basketLabel' | 'shopStatus' | 'resolutionState' | 'needsReview' | 'reviewReason' | 'reviewSuggestions' | 'imageUrl'>>): Promise<ShoppingListItem | undefined>;
  removeShoppingListItem(id: number): Promise<void>;
  clearShoppingList(userId: number): Promise<void>;
  getMealPlans(userId: number): Promise<MealPlan[]>;
  getMealPlan(id: number): Promise<MealPlan | undefined>;
  createMealPlan(userId: number, data: InsertMealPlan): Promise<MealPlan>;
  deleteMealPlan(id: number): Promise<void>;
  getMealPlanEntries(planId: number): Promise<MealPlanEntry[]>;
  addMealPlanEntry(entry: InsertMealPlanEntry): Promise<MealPlanEntry>;
  getMealPlanEntry(id: number): Promise<MealPlanEntry | undefined>;
  removeMealPlanEntry(id: number): Promise<void>;
  getAllDiets(): Promise<Diet[]>;
  getMealDiets(mealId: number): Promise<MealDiet[]>;
  setMealDiets(mealId: number, dietIds: number[]): Promise<MealDiet[]>;
  deleteMealDiets(mealId: number): Promise<void>;
  getAllCategories(): Promise<MealCategory[]>;
  getCategory(id: number): Promise<MealCategory | undefined>;
  getCategoryByName(name: string): Promise<MealCategory | undefined>;
  getAllSupermarkets(): Promise<SupermarketLink[]>;
  getSupermarketsByCountry(country: string): Promise<SupermarketLink[]>;
  getProductMatches(shoppingListItemId: number): Promise<ProductMatch[]>;
  getProductMatchesForUser(userId: number): Promise<ProductMatch[]>;
  addProductMatch(match: InsertProductMatch): Promise<ProductMatch>;
  addProductMatches(matches: InsertProductMatch[]): Promise<ProductMatch[]>;
  clearProductMatches(shoppingListItemId: number): Promise<void>;
  clearAllProductMatchesForUser(userId: number): Promise<void>;
  clearProductMatchesForStore(userId: number, store: string): Promise<void>;
  updateUserPriceTier(id: number, tier: string): Promise<User | undefined>;
  getIngredientSources(shoppingListItemId: number): Promise<IngredientSource[]>;
  getIngredientSourcesForUser(userId: number): Promise<IngredientSource[]>;
  addIngredientSource(source: InsertIngredientSource): Promise<IngredientSource>;
  clearIngredientSources(shoppingListItemId: number): Promise<void>;
  clearAllIngredientSourcesForUser(userId: number): Promise<void>;
  getOrCreateNormalizedIngredient(name: string, normalizedName: string, category: string): Promise<NormalizedIngredient>;
  getNormalizedIngredient(id: number): Promise<NormalizedIngredient | undefined>;
  getNormalizedIngredientByName(normalizedName: string): Promise<NormalizedIngredient | undefined>;
  addGroceryProduct(product: InsertGroceryProduct): Promise<GroceryProduct>;
  getGroceryProducts(ingredientName: string): Promise<GroceryProduct[]>;
  getGroceryProduct(id: number): Promise<GroceryProduct | undefined>;
  clearGroceryProductsForIngredient(ingredientName: string): Promise<void>;
  updateShoppingListItemMatch(id: number, fields: { matchedProductId?: string | null; matchedStore?: string | null; matchedPrice?: number | null }): Promise<ShoppingListItem | undefined>;
  toggleShoppingListItemChecked(id: number, checked: boolean): Promise<ShoppingListItem | undefined>;
  batchUpdateShoppingListStore(userId: number, store: string | null): Promise<void>;
  getUserPreferences(userId: number): Promise<UserPreferences | undefined>;
  upsertUserPreferences(userId: number, prefs: InsertUserPreferences): Promise<UserPreferences>;
  updateUserProfile(id: number, fields: Partial<Pick<User, 'firstName' | 'displayName' | 'profilePhotoUrl' | 'eatingSchedule' | 'customMetricDefs' | 'diaryExtraMetrics'>>): Promise<User | undefined>;
  completeOnboarding(userId: number): Promise<User | undefined>;
  resetOnboarding(userId: number): Promise<void>;
  getAllAdditives(): Promise<Additive[]>;
  getAdditiveByName(name: string): Promise<Additive | undefined>;
  getProductAdditives(productBarcode: string): Promise<ProductAdditive[]>;
  addProductAdditive(pa: InsertProductAdditive): Promise<ProductAdditive>;
  clearProductAdditives(productBarcode: string): Promise<void>;
  getBasketItems(userId: number): Promise<BasketItem[]>;
  addBasketItem(userId: number, mealId: number, quantity: number): Promise<BasketItem>;
  updateBasketItemQuantity(id: number, quantity: number): Promise<BasketItem | undefined>;
  removeBasketItem(id: number): Promise<void>;
  clearBasket(userId: number): Promise<void>;
  getMealTemplates(): Promise<MealTemplate[]>;
  getMealTemplate(id: number): Promise<MealTemplate | undefined>;
  getMealTemplateByName(name: string): Promise<MealTemplate | undefined>;
  createMealTemplate(data: InsertMealTemplate): Promise<MealTemplate>;
  updateMealTemplate(id: number, data: Partial<InsertMealTemplate>): Promise<MealTemplate | undefined>;
  deleteMealTemplate(id: number): Promise<void>;
  getMealsForTemplate(mealTemplateId: number): Promise<Meal[]>;
  updateMealTemplateId(mealId: number, mealTemplateId: number): Promise<Meal | undefined>;
  applyTemplateMetadataToMeal(mealId: number, template: MealTemplate): Promise<Meal | undefined>;
  updateMealSourceType(mealId: number, sourceType: string): Promise<Meal | undefined>;
  getPlannerWeeks(userId: number): Promise<PlannerWeek[]>;
  getPlannerWeek(id: number): Promise<PlannerWeek | undefined>;
  createPlannerWeeks(userId: number): Promise<PlannerWeek[]>;
  getPlannerWeekByStartDate(userId: number, weekStartDate: string): Promise<PlannerWeek | undefined>;
  ensureDatedPlannerWeek(userId: number, weekStartDate: string): Promise<PlannerWeek>;
  getCurrentDatedPlannerWeek(userId: number, now?: Date): Promise<PlannerWeek>;
  getPlannerDaysByWeekIds(weekIds: number[]): Promise<PlannerDay[]>;
  renamePlannerWeek(id: number, weekName: string): Promise<PlannerWeek | undefined>;
  deletePlannerWeeks(userId: number): Promise<void>;
  getPlannerDays(weekId: number): Promise<PlannerDay[]>;
  getPlannerDay(id: number): Promise<PlannerDay | undefined>;
  getPlannerEntriesForDay(dayId: number): Promise<PlannerEntry[]>;
  getPlannerEntriesByDayIds(dayIds: number[]): Promise<PlannerEntry[]>;
  upsertPlannerEntry(dayId: number, mealType: string, audience: string, mealId: number | null, calories?: number, isDrink?: boolean, drinkType?: string | null): Promise<PlannerEntry | null>;
  deletePlannerEntry(id: number): Promise<void>;
  addPlannerEntry(dayId: number, mealType: string, audience: string, mealId: number, position?: number, calories?: number, isDrink?: boolean, drinkType?: string | null): Promise<PlannerEntry>;
  updatePlannerEntryPosition(id: number, position: number): Promise<PlannerEntry | undefined>;
  updatePlannerEntryLocation(id: number, dayId: number, mealType: string, position: number): Promise<PlannerEntry | undefined>;
  reorderPlannerEntries(orderedIds: number[]): Promise<void>;
  getPlannerEntryById(id: number): Promise<PlannerEntry | undefined>;
  replacePlannerEntryMeal(entryId: number, mealId: number): Promise<PlannerEntry | undefined>;
  getPlannerEntriesForWeek(weekId: number): Promise<PlannerEntry[]>;
  getSystemMeals(): Promise<Meal[]>;
  getSystemMealByName(name: string): Promise<Meal | undefined>;
  getUserStreak(userId: number): Promise<UserStreak | undefined>;
  upsertUserStreak(userId: number, data: Partial<UserStreak>): Promise<UserStreak>;
  getUserHealthTrends(userId: number, days: number): Promise<UserHealthTrend[]>;
  upsertUserHealthTrend(userId: number, date: string, thaRating: number, isElite: boolean, isProcessed: boolean): Promise<UserHealthTrend>;
  addProductHistory(userId: number, data: InsertProductHistory): Promise<ProductHistory>;
  getProductHistory(userId: number, limit?: number): Promise<ProductHistory[]>;
  deleteProductHistory(userId: number, id: number): Promise<void>;
  clearProductHistory(userId: number): Promise<void>;
  getFreezerMeals(userId: number): Promise<FreezerMeal[]>;
  getFreezerMeal(id: number): Promise<FreezerMeal | undefined>;
  getFreezerMealsByMealId(userId: number, mealId: number): Promise<FreezerMeal[]>;
  /** `frozenDate` is stamped by the server from the household's own clock (BEH-6/HT12) — never supplied by the caller. */
  addFreezerMeal(userId: number, data: Omit<InsertFreezerMeal, "frozenDate">): Promise<FreezerMeal>;
  updateFreezerMealPortions(id: number, remainingPortions: number): Promise<FreezerMeal | undefined>;
  useFreezerMealPortion(id: number): Promise<FreezerMeal | undefined>;
  deleteFreezerMeal(id: number): Promise<void>;
  updateMealFreezerEligible(mealId: number, eligible: boolean): Promise<Meal | undefined>;
  getUserByVerificationToken(token: string): Promise<User | undefined>;
  setEmailVerificationToken(userId: number, token: string, expires: Date): Promise<void>;
  markEmailVerified(userId: number): Promise<void>;
  setPasswordResetToken(userId: number, token: string, expires: Date): Promise<void>;
  getUserByResetToken(token: string): Promise<User | undefined>;
  updatePassword(userId: number, hashedPassword: string): Promise<void>;
  clearPasswordResetToken(userId: number): Promise<void>;

  // ── Meal Lookup ───────────────────────────────────────────────────────────────
  lookupMeals(query: string): Promise<MealLookupResult[]>;

  // ── Meal Plan Templates ──────────────────────────────────────────────────────
  createOrUpdateTemplate(name: string, description: string | null, isDefault: boolean): Promise<MealPlanTemplate>;
  upsertTemplateItemsBulk(templateId: string, items: Omit<InsertMealPlanTemplateItem, "templateId">[]): Promise<MealPlanTemplateItem[]>;
  getTemplateWithItems(id: string): Promise<(MealPlanTemplate & { items: MealPlanTemplateItem[] }) | undefined>;
  getDefaultTemplate(): Promise<(MealPlanTemplate & { items: MealPlanTemplateItem[] }) | undefined>;
  listTemplates(): Promise<MealPlanTemplate[]>;
  getPublishedGlobalTemplates(tier: string): Promise<(MealPlanTemplate & { itemCount: number })[]>;
  getAllGlobalTemplatesAdmin(): Promise<(MealPlanTemplate & { itemCount: number })[]>;
  getUserPrivateTemplates(userId: number): Promise<(MealPlanTemplate & { itemCount: number })[]>;
  countUserPrivateTemplates(userId: number): Promise<number>;
  createGlobalTemplate(data: { name: string; season?: string; description?: string; createdBy: number }): Promise<MealPlanTemplate>;
  createPrivateTemplate(userId: number, data: { name: string; season?: string; description?: string }): Promise<MealPlanTemplate>;
  updateTemplateMetadata(id: string, data: Partial<{ name: string; season: string; description: string }>): Promise<MealPlanTemplate>;
  setGlobalTemplateStatus(id: string, status: "draft" | "published" | "archived", publishedAt?: Date | null): Promise<MealPlanTemplate>;
  deletePrivateTemplate(id: string, userId: number): Promise<void>;
  snapshotPlannerToTemplate(templateId: string, userId: number): Promise<{ itemCount: number }>;
  snapshotWeekToTemplate(templateId: string, weekId: number): Promise<{ itemCount: number }>;
  applyWeekTemplate(templateId: string, targetWeekId: number, mode: "replace" | "keep", userId?: number): Promise<{ createdCount: number; updatedCount: number; skippedCount: number }>;
  importTemplateItems(userId: number, templateId: string, scope: { type: "all" | "week" | "day" | "meal"; weekNumber?: number; dayOfWeek?: number; mealSlot?: string }, mode: "replace" | "keep"): Promise<{ createdCount: number; updatedCount: number; skippedCount: number }>;
  getMealsExport(source?: "web" | "custom" | "all"): Promise<{ id: number; name: string; mealSourceType: string; sourceUrl: string | null; userId: number; createdAt: Date }[]>;

  // ── Template Sharing ─────────────────────────────────────────────────────────
  sharePlanTemplate(templateId: string, userId: number): Promise<string>;
  unsharePlanTemplate(templateId: string, userId: number): Promise<void>;
  getSharedTemplate(token: string): Promise<{ template: MealPlanTemplate; items: MealPlanTemplateItem[] } | null>;
  countSharedTemplates(userId: number): Promise<number>;

  // ── Admin User Management ────────────────────────────────────────────────────
  searchUsers(query: string, limit: number, offset: number): Promise<{ users: SafeUser[]; total: number }>;
  setUserSubscriptionTier(userId: number, tier: "free" | "premium" | "friends_family"): Promise<SafeUser>;
  updateLastLoginAt(userId: number): Promise<void>;
  createAuditLog(entry: { adminUserId: number; action: string; targetUserId?: number; metadata?: object }): Promise<void>;
  getSiteSetting(key: string): Promise<string | null>;
  setSiteSetting(key: string, value: string): Promise<void>;

  // ── Pantry Staples ───────────────────────────────────────────────────────────
  getPantryItems(userId: number): Promise<UserPantryItem[]>;
  addPantryItem(userId: number, ingredient: string, category: string, notes?: string, displayName?: string, isDefault?: boolean, needQuantityValue?: number | null, needUnit?: string | null): Promise<UserPantryItem>;
  updatePantryItemQuantity(userId: number, id: number, needQuantityValue: number | null, needUnit: string | null): Promise<UserPantryItem | null>;
  // LARDER1 §4 — canonical Domain 30 writers for the physical Larder room.
  // Owner-approved extensions of the existing Pantry owner (not new entities,
  // not new ownership): move a staple's storage location, and the soft-delete /
  // restore pair that makes the Bin gesture reversible (LARDER1 §4.2/§4.3).
  updatePantryItemCategory(userId: number, id: number, category: string): Promise<UserPantryItem | null>;
  restorePantryItem(userId: number, id: number): Promise<UserPantryItem | null>;
  deletePantryItem(userId: number, id: number): Promise<void>;
  seedDefaultHouseholdItems(userId: number): Promise<void>;
  seedDefaultFoodPantryItems(userId: number): Promise<void>;
  syncAllPantryDefaults(): Promise<void>;

  // ── Shopping List Extras ───────────────────────────────────────────────────
  getShoppingListExtras(userId: number): Promise<ShoppingListExtra[]>;
  addShoppingListExtra(userId: number, name: string, category?: string, alwaysAdd?: boolean): Promise<ShoppingListExtra>;
  updateShoppingListExtra(userId: number, id: number, fields: { alwaysAdd?: boolean; inBasket?: boolean }): Promise<ShoppingListExtra | undefined>;
  deleteShoppingListExtra(userId: number, id: number): Promise<void>;

  // ── Meal Pairings ─────────────────────────────────────────────────────────────
  getMealPairings(mealId: number): Promise<{ pairing: MealPairing; meal: Meal }[]>;
  addMealPairing(data: InsertMealPairing): Promise<MealPairing>;
  deleteMealPairing(id: number): Promise<MealPairing | undefined>;

  // ── Ingredient Products (THA Picks) ────────────────────────────────────────
  getIngredientProductsForKeys(keys: string[]): Promise<IngredientProduct[]>;
  getAllActiveIngredientProducts(): Promise<IngredientProduct[]>;
  searchIngredientProducts(query: string): Promise<IngredientProduct[]>;
  createIngredientProduct(data: InsertIngredientProduct): Promise<IngredientProduct>;
  updateIngredientProduct(id: number, data: Partial<InsertIngredientProduct>): Promise<IngredientProduct | undefined>;
  deactivateIngredientProduct(id: number): Promise<void>;

  // ── Household System ────────────────────────────────────────────────────────
  getHouseholdByUser(userId: number): Promise<{ household: Household; members: HouseholdMember[] } | null>;
  getUserHouseholdRole(userId: number): Promise<string | null>;
  createHouseholdForUser(userId: number, name: string, timeZone?: string | null): Promise<Household>;
  setHouseholdTimeZone(userId: number, householdId: number, timeZone: string): Promise<Household>;
  getHouseholdWithMembers(householdId: number): Promise<{ household: Household; members: { member: HouseholdMember; user: { id: number; displayName: string | null; username: string } }[] }>;
  findHouseholdByInviteCode(inviteCode: string): Promise<Household | null>;
  joinHousehold(userId: number, inviteCode: string): Promise<{ household: Household; role: string }>;
  leaveHousehold(userId: number): Promise<Household>;
  renameHousehold(userId: number, householdId: number, name: string): Promise<Household>;
  removeHouseholdMember(actorUserId: number, targetUserId: number): Promise<{ member: HouseholdMember; user: { id: number; displayName: string | null; username: string } }[]>;
  // Household eaters — the canonical owner of a person's diet (CONV1 P4 / OWN-1)
  ensureEaterForMember(householdId: number, userId: number): Promise<void>;
  getPersonDiet(userId: number): Promise<{ dietPattern: string | null; dietTypes: string[]; hardRestrictions: string[] }>;
  getPersonReportedHealthContext(userId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]>>;
  addPersonReportedHealthContext(userId: number, fact: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]>>;
  addHouseholdEaterReportedHealthContext(householdId: number, eaterId: number, fact: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]> | undefined>;
  getPersonNutritionFocuses(userId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>>;
  addPersonNutritionFocus(userId: number, focus: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>>;
  setPersonNutritionFocuses(userId: number, focuses: string[]): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>>;
  addHouseholdEaterNutritionFocus(householdId: number, eaterId: number, focus: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]> | undefined>;
  clearReportedHealthContextForHouseholdMember(userId: number): Promise<void>;
  updatePersonDiet(userId: number, data: { dietPattern?: string | null; hardRestrictions?: string[] }): Promise<void>;
  getHouseholdEaters(householdId: number): Promise<HouseholdEaterRow[]>;
  createHouseholdEater(householdId: number, data: { displayName: string; userId?: number; defaultDietTypes?: string[]; hardRestrictions?: string[]; dateOfBirth?: string | null; ageYears?: number | null; manualCategory?: string | null }): Promise<HouseholdEaterRow>;
  updateHouseholdEater(eaterId: number, data: { displayName?: string; defaultDietTypes?: string[]; hardRestrictions?: string[]; dateOfBirth?: string | null; ageYears?: number | null; manualCategory?: string | null }): Promise<HouseholdEaterRow | undefined>;
  getPlannerEntryEaters(entryId: number): Promise<HouseholdEaterRow[]>;
  setPlannerEntryEaters(entryId: number, eaterIds: number[]): Promise<void>;
  // Week eater overrides (Phase 4)
  getWeekEaterOverrides(weekId: number): Promise<WeekEaterOverride[]>;
  setWeekEaterOverride(weekId: number, eaterId: number, dietTypes: string[]): Promise<void>;
  deleteWeekEaterOverride(weekId: number, eaterId: number): Promise<void>;
  // Meal adaptation (Phase 3)
  savePlannerEntryAdaptation(entryId: number, result: import("@shared/meal-adaptation").AdaptationResult): Promise<void>;
  // Entry guests (Phase 5)
  getEntryGuests(entryId: number): Promise<import("@shared/household-eater").GuestEater[]>;
  setEntryGuests(entryId: number, guests: import("@shared/household-eater").GuestEater[]): Promise<void>;

  // Weekly provisioning (Phase 5)
  getWeekProvisioningItems(weekId: number): Promise<WeekProvisioningItem[]>;
  addWeekProvisioningItem(weekId: number, name: string, mealId?: number | null, note?: string | null): Promise<WeekProvisioningItem>;
  deleteWeekProvisioningItem(weekId: number, itemId: number): Promise<void>;

  // ── Basket Attribution ───────────────────────────────────────────────────────
  getShoppingListItemsWithAttribution(userId: number): Promise<ShoppingListItemWithAttribution[]>;
  getBasketMealIds(userId: number): Promise<number[]>;
  getHouseholdDietaryContext(userId: number): Promise<HouseholdDietaryContext>;

  // ── My Diary ─────────────────────────────────────────────────────────────────
  getFoodDiaryDay(userId: number, date: string): Promise<FoodDiaryDay | null>;
  getOrCreateFoodDiaryDay(userId: number, date: string): Promise<FoodDiaryDay>;
  getFoodDiaryEntries(userId: number, date: string): Promise<FoodDiaryEntry[]>;
  createFoodDiaryEntry(userId: number, date: string, data: InsertFoodDiaryEntry): Promise<FoodDiaryEntry>;
  logMealToDiary(userId: number, date: string, mealId: number, mealSlot: string): Promise<{ logged: string[] }>;
  updateFoodDiaryEntry(entryId: number, userId: number, data: Partial<Pick<FoodDiaryEntry, 'name' | 'notes' | 'mealSlot'>>): Promise<FoodDiaryEntry | undefined>;
  deleteFoodDiaryEntry(entryId: number, userId: number): Promise<void>;
  copyPlannerToFoodDiary(userId: number, date: string, slots?: string[]): Promise<{ copied: number; skipped: number }>;
  getFoodDiaryMetrics(userId: number, date: string): Promise<FoodDiaryMetrics | null>;
  upsertFoodDiaryMetrics(userId: number, date: string, data: Partial<InsertFoodDiaryMetrics>): Promise<FoodDiaryMetrics>;
  getFoodDiaryMetricsTrends(userId: number, days?: number): Promise<FoodDiaryMetrics[]>;
  getDiaryEntriesForDiscovery(userId: number): Promise<Array<{ id: number; userId: number; mealSlot: string; name: string; date: string }>>;

  // ── Savings Events ────────────────────────────────────────────────────────────
  createSavingsEvent(userId: number, data: InsertSavingsEvent): Promise<SavingsEvent>;
  hasSavingsEventForSource(userId: number, sourceType: string, sourceId: number): Promise<boolean>;
  getSavingsAggregates(userId: number): Promise<SavingsAggregates>;

  // ── Demo User Lifecycle ───────────────────────────────────────────────────────
  createDemoUser(timeZone?: string | null): Promise<User>;
  seedDemoData(userId: number): Promise<void>;
  cleanupDemoUser(userId: number): Promise<void>;

  // ── Food Knowledge ────────────────────────────────────────────────────────────
  getFoodKnowledgeAll(): Promise<FoodKnowledge[]>;
  getFoodKnowledgeBySlug(slug: string): Promise<FoodKnowledge | null>;
  searchFoodKnowledge(q: string): Promise<FoodKnowledge[]>;

  // ── Pantry Ingredient Knowledge ───────────────────────────────────────────────
  getPantryIngredientKnowledge(ingredientKey: string): Promise<PantryIngredientKnowledge | null>;
  upsertPantryIngredientKnowledge(
    ingredientKey: string,
    fields: {
      supports: string[];
      highlights?: string[];
      whyItMatters: string;
      goodToKnow?: string;
      howToChoose?: string[];
      tags: string[];
    },
    source: "ai" | "manual",
  ): Promise<PantryIngredientKnowledge>;
  seedStaticPantryKnowledge(
    entries: Array<{
      ingredientKey: string;
      supports: string[];
      highlights?: string[];
      whyItMatters: string;
      goodToKnow?: string;
      howToChoose?: string[];
      tags: string[];
    }>,
  ): Promise<void>;

  // ── Uplift Applications ───────────────────────────────────────────────────
  createUpliftApplication(data: InsertMealUpliftApplication): Promise<MealUpliftApplication>;
  getMealUpliftApplications(mealId: number): Promise<MealUpliftApplication[]>;
  getUpliftApplication(id: number): Promise<MealUpliftApplication | undefined>;
  removeUpliftApplication(id: number): Promise<MealUpliftApplication | undefined>;
  updatePlannerEntryMealId(entryId: number, mealId: number): Promise<PlannerEntry | undefined>;
  /** Repoint a planner entry to a household-safe variant, storing the original meal ID for later revert. */
  acceptHouseholdSafeVariant(entryId: number, variantMealId: number, originalMealId: number): Promise<void>;
  /** Update an existing household-safe variant meal's generated content (ingredients, instructions, snapshot, derived diet types). */
  updateHouseholdSafeVariantContent(variantMealId: number, data: { ingredients: string[]; instructions: string[]; householdSafeFor: import("@shared/meal-adaptation").HouseholdSafeForSnapshot; dietTypes?: string[] }): Promise<void>;
  /** Toggle showInCookbook on a household-safe variant. Only updates if the meal belongs to userId. */
  setMealShowInCookbook(mealId: number, userId: number, show: boolean): Promise<Meal | undefined>;
  /** Rename a meal. Only updates if the meal belongs to userId. */
  updateMealName(mealId: number, userId: number, name: string): Promise<Meal | undefined>;

  sessionStore: session.Store;
}

// ── Attribution Types ───────────────────────────────────────────────────────
export type ShoppingListItemWithAttribution = ShoppingListItem & {
  addedByDisplayName: string | null;
  sources: Array<{ mealId: number; mealName: string; weekNumber: number | null; dayOfWeek: number | null; mealSlot: string | null }>;
};

export type SavingsAggregates = {
  thisWeekTotal: number;
  prevWeekTotal: number | null;
  thisMonthTotal: number;
  thisWeekCountsByType: { takeaway_avoided: number; pantry_used: number; smart_swap: number };
};

/**
 * The AI-facing household dietary context.
 *
 * `dietRestrictions` and `aggregated.unionRestrictions` are HARD safety facts —
 * allergens and restrictions that bind every meal the household is offered. INT17
 * pins them (`context-view.ts` → `household:read`) so a token budget can never
 * outbid them. `dietTypes` and `excludedIngredients` are soft preferences.
 *
 * Resolved by the canonical owner — `lib/household-dietary-safety.ts` (SURF1B).
 * Before SURF1B the restriction field here was hardcoded to an empty array, and the
 * pins were faithfully delivering it.
 *
 * `userId` is null for a child eater who has no account; their restrictions are
 * owned by their `household_eaters` row and are unioned in like anyone else's.
 */
export type HouseholdDietaryContext = {
  members: Array<{
    userId: number | null;
    displayName: string;
    /** HARD for this member — their declared diet pattern (Vegan, Keto, …). */
    dietPattern: string | null;
    dietTypes: string[];
    dietRestrictions: string[];
    excludedIngredients: string[];
  }>;
  aggregated: {
    unionDietTypes: string[];
    unionRestrictions: string[];
    unionExclusions: string[];
  };
};

export class DatabaseStorage implements IStorage {
  sessionStore: session.Store;

  constructor() {
    pool.query(`
      CREATE TABLE IF NOT EXISTS "session" (
        "sid" varchar NOT NULL COLLATE "default",
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
      ) WITH (OIDS=FALSE);
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
    `).catch(() => {});

    this.sessionStore = new PostgresSessionStore({
      pool,
      createTableIfMissing: false,
    });
  }

  async getUser(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(sql`lower(${users.username}) = lower(${username})`);
    return user;
  }

  /**
   * CONV1 P5 / SCH-1: `timeZone` is the zone the SIGNING-UP DEVICE reported. This
   * is the signup detection point — the household is created here, inline, not via
   * createHouseholdForUser (which no client path calls). Optional; an unknown id is
   * dropped to NULL rather than stored, and NULL is never silently replaced by the
   * declared default (CP8).
   */
  async createUser(insertUser: InsertUser, timeZone?: string | null): Promise<User> {
    return await db.transaction(async (tx) => {
      const [user] = await tx.insert(users).values(insertUser).returning();

      const inviteCode = crypto.randomUUID().replace(/-/g, "").substring(0, 8).toUpperCase();
      const [household] = await tx.insert(households).values({
        name: `${user.username}'s Household`,
        inviteCode,
        createdByUserId: user.id,
        timeZone: isKnownZone(timeZone) ? timeZone : null,
      }).returning();

      await tx.insert(householdMembers).values({
        householdId: household.id,
        userId: user.id,
        role: "owner",
        status: "active",
        joinedAt: new Date(),
      });

      // CONV1 P4 (WRITE-3): the eater row is created with the membership, not by the
      // first page load that happens to list eaters.
      await this.ensureEaterForMemberTx(tx, household.id, user.id, user.displayName || user.username);

      return user;
    });
  }

  async updateUserPreference(id: number, measurementPreference: string): Promise<User | undefined> {
    const [user] = await db.update(users).set({ measurementPreference }).where(eq(users.id, id)).returning();
    return user;
  }

  /**
   * FOUNDATION_MEALS3 — the one filter that expresses "this meal may still be
   * OFFERED to a household".
   *
   * It is deliberately a predicate rather than a rewrite of every query, and it
   * is deliberately applied only to the COLLECTION-LEVEL reads: the ones that
   * answer "what could this household cook?" — browsing, search, nutrition
   * matching, starter meals. It is NOT applied to `getMeal(id)`, to the admin
   * export, or to any read that resolves a meal a household has already chosen.
   *
   * That asymmetry is the whole mechanism. A retired meal stops being offered;
   * it does not stop existing. A planner entry, basket item, freezer record or
   * diary line written before the retirement names a meal id, and that id must
   * keep resolving or Phase 1 breaks the very surfaces it was meant to protect.
   */
  private live() {
    return isNull(meals.retiredAt);
  }

  async getMeals(userId: number): Promise<Meal[]> {
    // A household's OWN meals are never retired by this mechanism — Phase 1
    // retires system rows only — but the filter belongs here anyway: this is a
    // collection read, and the rule should not depend on who happens to be
    // retiring what.
    return await db.select().from(meals).where(and(eq(meals.userId, userId), this.live()));
  }

  /**
   * Resolves ANY meal by id, retired or live, and must continue to.
   *
   * See `live()`: this is the read that keeps referential integrity honest.
   * Every existing reference to a retired meal — planner entries, shopping
   * ingredient sources, freezer meals, basket items, diary records — arrives
   * here, and a household looking at last week's plan is entitled to see what
   * they cooked.
   */
  async getMeal(id: number): Promise<Meal | undefined> {
    const [meal] = await db.select().from(meals).where(eq(meals.id, id));
    return meal;
  }

  // PLANNERPERF2 — batched, not one-query-per-meal. Callers stitching meal details
  // onto a prefetched list of entries (household history, week intelligence) would
  // otherwise call getMeal() once per entry; this fetches every distinct id in one
  // query so that cost stays flat regardless of how many entries reference meals.
  async getMealsByIds(ids: number[]): Promise<Meal[]> {
    if (ids.length === 0) return [];
    return await db.select().from(meals).where(inArray(meals.id, ids));
  }

  async createMeal(userId: number, insertMeal: InsertMeal): Promise<Meal> {
    // FS3: every new meal row carries acquisition provenance. Call sites that
    // don't set it explicitly get the canonical derivation from their legacy
    // mealSourceType (shared/recipe-acquisition.ts), so no row lands with
    // unknown provenance.
    const derived = deriveAcquisitionFromLegacy(insertMeal);
    const [meal] = await db
      .insert(meals)
      .values({
        ...insertMeal,
        acquisitionLane: insertMeal.acquisitionLane ?? derived.acquisitionLane,
        acquisitionType: insertMeal.acquisitionType ?? derived.acquisitionType,
        userId,
      })
      .returning();
    return meal;
  }

  // RM2A — Analyser → Planner journey. Resolve the canonical `meals` identity for
  // an analysed product by barcode, reusing the household member's own existing row
  // where one is present so the same product never multiplies into duplicate
  // cookbook identities (RM1 §7.1; ARCHITECTURE_PRINCIPLES Principle 1 — one owner,
  // one identity per real-world thing). Falls back to createMeal when the product
  // carries no barcode or the user has no prior identity for it. Returns the
  // resolved meal plus whether it was newly created, so callers can skip duplicate
  // nutrition writes and re-analysis on reuse (idempotency).
  async resolveOrCreateProductMeal(userId: number, insertMeal: InsertMeal): Promise<{ meal: Meal; created: boolean }> {
    const barcode = insertMeal.barcode;
    if (barcode) {
      const [existing] = await db
        .select()
        .from(meals)
        .where(and(
          eq(meals.userId, userId),
          eq(meals.barcode, barcode),
          eq(meals.mealSourceType, "openfoodfacts"),
        ))
        .orderBy(meals.id)
        .limit(1);
      if (existing) return { meal: existing, created: false };
    }
    const meal = await this.createMeal(userId, insertMeal);
    return { meal, created: true };
  }

  // RM4 — Planner Ready Meal Library. Read-only view over the member's own
  // previously added ready meals (their `meals` rows — the one canonical identity,
  // RM1 §2; no new entity, no duplicated product data). Planning stats come from
  // the household's planner entries (`planner_entries.id` is the recency proxy —
  // the table carries no timestamp); the Apple Score, where the member has analysed
  // the product, is read from their own `product_history` row by barcode. Ordered
  // most-recently-planned first, then most-frequently-used, then newest identity.
  async getReadyMealLibrary(userId: number): Promise<ReadyMealLibraryItem[]> {
    const ownMeals = await db
      .select({
        id: meals.id,
        name: meals.name,
        brand: meals.brand,
        imageUrl: meals.imageUrl,
        barcode: meals.barcode,
        isDrink: meals.isDrink,
        audience: meals.audience,
      })
      .from(meals)
      .where(and(eq(meals.userId, userId), eq(meals.isReadyMeal, true)));
    if (ownMeals.length === 0) return [];

    const mealIds = ownMeals.map(m => m.id);
    const householdId = await getHouseholdForUser(userId);
    const stats = await db
      .select({
        mealId: plannerEntries.mealId,
        timesPlanned: sql<number>`count(${plannerEntries.id})`.mapWith(Number),
        lastPlannedEntryId: sql<number>`max(${plannerEntries.id})`.mapWith(Number),
      })
      .from(plannerEntries)
      .innerJoin(plannerDays, eq(plannerDays.id, plannerEntries.dayId))
      .innerJoin(plannerWeeks, eq(plannerWeeks.id, plannerDays.weekId))
      .where(and(eq(plannerWeeks.householdId, householdId), inArray(plannerEntries.mealId, mealIds)))
      .groupBy(plannerEntries.mealId);
    const statsByMealId = new Map(stats.map(s => [s.mealId, s]));

    const barcodes = ownMeals.map(m => m.barcode).filter((b): b is string => !!b);
    const ratingByBarcode = new Map<string, number>();
    if (barcodes.length > 0) {
      const history = await db
        .select({ barcode: productHistory.barcode, thaRating: productHistory.thaRating })
        .from(productHistory)
        .where(and(eq(productHistory.userId, userId), inArray(productHistory.barcode, barcodes)));
      for (const h of history) {
        if (h.barcode && h.thaRating != null) ratingByBarcode.set(h.barcode, h.thaRating);
      }
    }

    return ownMeals
      .map(m => {
        const s = statsByMealId.get(m.id);
        return {
          ...m,
          appleScore: m.barcode ? ratingByBarcode.get(m.barcode) ?? null : null,
          timesPlanned: s?.timesPlanned ?? 0,
          lastPlannedEntryId: s?.lastPlannedEntryId ?? null,
        };
      })
      .sort((a, b) =>
        (b.lastPlannedEntryId ?? 0) - (a.lastPlannedEntryId ?? 0) ||
        b.timesPlanned - a.timesPlanned ||
        b.id - a.id,
      );
  }

  async updateMeal(id: number, data: Partial<{ name: string; ingredients: string[]; instructions: string[]; servings: number; kind: string }>): Promise<Meal | undefined> {
    const [meal] = await db.update(meals).set(data).where(eq(meals.id, id)).returning();
    return meal;
  }

  async updateMealImageUrl(id: number, imageUrl: string | null): Promise<Meal | undefined> {
    const [meal] = await db.update(meals).set({ imageUrl }).where(eq(meals.id, id)).returning();
    return meal;
  }

  async updateMealInstructions(id: number, instructions: string[], ingredients?: string[]): Promise<Meal | undefined> {
    const updateData: any = { instructions };
    if (ingredients) {
      updateData.ingredients = ingredients;
    }
    const [meal] = await db.update(meals).set(updateData).where(eq(meals.id, id)).returning();
    return meal;
  }

  async deleteMeal(id: number): Promise<void> {
    await db.delete(nutrition).where(eq(nutrition.mealId, id));
    await db.delete(mealAllergens).where(eq(mealAllergens.mealId, id));
    await db.delete(mealDiets).where(eq(mealDiets.mealId, id));
    await db.delete(mealPlanEntries).where(eq(mealPlanEntries.mealId, id));
    await db.delete(meals).where(eq(meals.id, id));
  }

  async getNutrition(mealId: number): Promise<Nutrition | undefined> {
    const [n] = await db.select().from(nutrition).where(eq(nutrition.mealId, mealId));
    return n;
  }

  async createNutrition(data: InsertNutrition): Promise<Nutrition> {
    const [n] = await db.insert(nutrition).values(data).returning();
    return n;
  }

  async upsertNutrition(data: InsertNutrition): Promise<Nutrition> {
    await db.delete(nutrition).where(eq(nutrition.mealId, data.mealId));
    const [n] = await db.insert(nutrition).values(data).returning();
    return n;
  }

  async deleteNutrition(mealId: number): Promise<void> {
    await db.delete(nutrition).where(eq(nutrition.mealId, mealId));
  }

  async getNutritionBulk(mealIds: number[]): Promise<Nutrition[]> {
    if (mealIds.length === 0) return [];
    return await db.select().from(nutrition).where(inArray(nutrition.mealId, mealIds));
  }

  async getMealsByNutritionFilter(userId: number): Promise<Array<{ meal: Meal; nutrition: Nutrition | null; isSystem: boolean }>> {
    const personalMeals = await db.select().from(meals).where(and(eq(meals.userId, userId), this.live()));
    const systemMeals = await db.select().from(meals).where(and(eq(meals.isSystemMeal, true), this.live()));
    const allRows: Array<{ meal: Meal; isSystem: boolean }> = [
      ...personalMeals.map(m => ({ meal: m, isSystem: false })),
      ...systemMeals.map(m => ({ meal: m, isSystem: true })),
    ];
    if (allRows.length === 0) return [];
    const mealIds = allRows.map(r => r.meal.id);
    const nutritionRows = await db.select().from(nutrition).where(inArray(nutrition.mealId, mealIds));
    const nutritionByMealId = new Map(nutritionRows.map(n => [n.mealId, n]));
    return allRows.map(({ meal, isSystem }) => ({
      meal,
      nutrition: nutritionByMealId.get(meal.id) ?? null,
      isSystem,
    }));
  }

  async getMealAllergens(mealId: number): Promise<MealAllergen[]> {
    return await db.select().from(mealAllergens).where(eq(mealAllergens.mealId, mealId));
  }

  async setMealAllergens(mealId: number, allergens: string[]): Promise<MealAllergen[]> {
    await db.delete(mealAllergens).where(eq(mealAllergens.mealId, mealId));
    if (allergens.length === 0) return [];
    const values = allergens.map(a => ({ mealId, allergen: a }));
    return await db.insert(mealAllergens).values(values).returning();
  }

  async deleteMealAllergens(mealId: number): Promise<void> {
    await db.delete(mealAllergens).where(eq(mealAllergens.mealId, mealId));
  }

  async getAllSwaps(): Promise<IngredientSwap[]> {
    return await db.select().from(ingredientSwaps);
  }

  async getShoppingListItems(userId: number): Promise<ShoppingListItem[]> {
    const householdId = await getHouseholdForUser(userId);
    return await db.select().from(shoppingList).where(eq(shoppingList.householdId, householdId)).orderBy(shoppingList.id);
  }

  async addShoppingListItem(userId: number, item: InsertShoppingListItem, addedByUserId?: number): Promise<ShoppingListItem> {
    const householdId = await getHouseholdForUser(userId);
    // Derive source from the explicit Quick-List basket_label prefix when caller
    // did not pass one. Only the Quick List entry path writes that prefix, so
    // this is an explicit signal, not a guess. Caller-supplied source wins.
    const derivedSource =
      (item as any).source ??
      (item.basketLabel?.startsWith("quick_list_") ? "quick_list" : null);
    const [result] = await db.insert(shoppingList).values({ ...item, source: derivedSource, userId, householdId, addedByUserId: addedByUserId ?? userId }).returning();
    return result;
  }

  async addOrConsolidateShoppingListItem(userId: number, item: InsertShoppingListItem, addedByUserId?: number): Promise<ShoppingListItem> {
    const householdId = await getHouseholdForUser(userId);

    // Labels that identify member-specific (non-shared) items.
    // These must only consolidate with items carrying the same label,
    // so a vegetarian swap never collapses into the shared ingredient line.
    const MEMBER_SPECIFIC_LABELS = ["vegetarian_swap", "keto_swap", "optional", "vegetarian", "keto"];
    const incomingLabel = item.basketLabel ?? null;
    const isMemberSpecific = incomingLabel !== null && MEMBER_SPECIFIC_LABELS.includes(incomingLabel);

    if (item.normalizedName && item.unit) {
      // Build WHERE clause: always match on household + normalizedName + unit.
      // For member-specific labels, also require the same basketLabel so they
      // never merge with the shared base item.
      const baseCondition = and(
        eq(shoppingList.householdId, householdId),
        eq(shoppingList.normalizedName, item.normalizedName),
        eq(shoppingList.unit, item.unit)
      );

      const condition = isMemberSpecific
        ? and(baseCondition, eq(shoppingList.basketLabel, incomingLabel))
        : baseCondition;

      const existing = await db.select().from(shoppingList).where(condition);

      if (existing.length > 0) {
        const existingItem = existing[0];
        const newQty = (existingItem.quantityValue || 0) + (item.quantityValue || 0);
        const newGrams = item.quantityInGrams
          ? (existingItem.quantityInGrams || 0) + item.quantityInGrams
          : existingItem.quantityInGrams;

        // If the incoming item is labelled 'shared', promote the merged row to
        // 'shared' so the UI always reflects the shared status.
        const labelUpdate = incomingLabel === "shared" && existingItem.basketLabel !== "shared"
          ? { basketLabel: "shared" as string }
          : {};

        const [result] = await db.update(shoppingList)
          .set({ quantityValue: newQty, quantityInGrams: newGrams, ...labelUpdate })
          .where(eq(shoppingList.id, existingItem.id))
          .returning();
        return result;
      }
    }
    const derivedSource =
      (item as any).source ??
      (item.basketLabel?.startsWith("quick_list_") ? "quick_list" : null);
    const [result] = await db.insert(shoppingList).values({ ...item, source: derivedSource, userId, householdId, addedByUserId: addedByUserId ?? userId }).returning();
    return result;
  }

  async updateShoppingListItemQuantity(id: number, quantity: number): Promise<ShoppingListItem | undefined> {
    const [result] = await db.update(shoppingList).set({ quantity }).where(eq(shoppingList.id, id)).returning();
    return result;
  }

  async updateShoppingListItem(id: number, fields: Partial<Pick<ShoppingListItem, 'productName' | 'normalizedName' | 'quantityValue' | 'unit' | 'quantityInGrams' | 'category' | 'quantity' | 'selectedTier' | 'checked' | 'ingredientId' | 'matchedProductId' | 'matchedStore' | 'matchedPrice' | 'availableStores' | 'thaRating' | 'itemType' | 'variantSelections' | 'attributePreferences' | 'confidenceLevel' | 'confidenceReason' | 'basketLabel' | 'resolutionState' | 'needsReview' | 'reviewReason' | 'reviewSuggestions' | 'imageUrl'>>): Promise<ShoppingListItem | undefined> {
    const [result] = await db.update(shoppingList).set(fields).where(eq(shoppingList.id, id)).returning();
    return result;
  }

  async removeShoppingListItem(id: number): Promise<void> {
    await db.delete(ingredientSources).where(eq(ingredientSources.shoppingListItemId, id));
    await db.delete(productMatches).where(eq(productMatches.shoppingListItemId, id));
    await db.delete(shoppingList).where(eq(shoppingList.id, id));
  }

  async clearShoppingList(userId: number): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    await this.clearAllIngredientSourcesForUser(userId);
    await this.clearAllProductMatchesForUser(userId);
    await db.delete(shoppingList).where(eq(shoppingList.householdId, householdId));
    // Also clear session-only extras (inBasket=true, alwaysAdd=false)
    await db
      .delete(shoppingListExtras)
      .where(
        and(
          eq(shoppingListExtras.householdId, householdId),
          eq(shoppingListExtras.inBasket, true),
          eq(shoppingListExtras.alwaysAdd, false)
        )
      );
  }

  async getMealPlans(userId: number): Promise<MealPlan[]> {
    return await db.select().from(mealPlans).where(eq(mealPlans.userId, userId));
  }

  async getMealPlan(id: number): Promise<MealPlan | undefined> {
    const [plan] = await db.select().from(mealPlans).where(eq(mealPlans.id, id));
    return plan;
  }

  async createMealPlan(userId: number, data: InsertMealPlan): Promise<MealPlan> {
    const [plan] = await db.insert(mealPlans).values({ ...data, userId }).returning();
    return plan;
  }

  async deleteMealPlan(id: number): Promise<void> {
    await db.delete(mealPlanEntries).where(eq(mealPlanEntries.planId, id));
    await db.delete(mealPlans).where(eq(mealPlans.id, id));
  }

  async getMealPlanEntries(planId: number): Promise<MealPlanEntry[]> {
    return await db.select().from(mealPlanEntries).where(eq(mealPlanEntries.planId, planId));
  }

  async addMealPlanEntry(entry: InsertMealPlanEntry): Promise<MealPlanEntry> {
    const [result] = await db.insert(mealPlanEntries).values(entry).returning();
    return result;
  }

  async getMealPlanEntry(id: number): Promise<MealPlanEntry | undefined> {
    const [entry] = await db.select().from(mealPlanEntries).where(eq(mealPlanEntries.id, id));
    return entry;
  }

  async removeMealPlanEntry(id: number): Promise<void> {
    await db.delete(mealPlanEntries).where(eq(mealPlanEntries.id, id));
  }

  async getAllDiets(): Promise<Diet[]> {
    return await db.select().from(diets);
  }

  async getMealDiets(mealId: number): Promise<MealDiet[]> {
    return await db.select().from(mealDiets).where(eq(mealDiets.mealId, mealId));
  }

  async setMealDiets(mealId: number, dietIds: number[]): Promise<MealDiet[]> {
    await db.delete(mealDiets).where(eq(mealDiets.mealId, mealId));
    if (dietIds.length === 0) return [];
    const values = dietIds.map(dietId => ({ mealId, dietId }));
    return await db.insert(mealDiets).values(values).returning();
  }

  async deleteMealDiets(mealId: number): Promise<void> {
    await db.delete(mealDiets).where(eq(mealDiets.mealId, mealId));
  }

  async getAllCategories(): Promise<MealCategory[]> {
    return await db.select().from(mealCategories);
  }

  async getCategory(id: number): Promise<MealCategory | undefined> {
    const [cat] = await db.select().from(mealCategories).where(eq(mealCategories.id, id));
    return cat;
  }

  async getCategoryByName(name: string): Promise<MealCategory | undefined> {
    const [cat] = await db.select().from(mealCategories).where(eq(mealCategories.name, name));
    return cat;
  }

  async getAllSupermarkets(): Promise<SupermarketLink[]> {
    return await db.select().from(supermarketLinks);
  }

  async getSupermarketsByCountry(country: string): Promise<SupermarketLink[]> {
    return await db.select().from(supermarketLinks).where(eq(supermarketLinks.country, country));
  }

  async getProductMatches(shoppingListItemId: number): Promise<ProductMatch[]> {
    return await db.select().from(productMatches).where(eq(productMatches.shoppingListItemId, shoppingListItemId));
  }

  async getProductMatchesForUser(userId: number): Promise<ProductMatch[]> {
    const householdId = await getHouseholdForUser(userId);
    const items = await db.select().from(shoppingList).where(eq(shoppingList.householdId, householdId));
    if (items.length === 0) return [];
    const itemIds = items.map(i => i.id);
    return await db.select().from(productMatches).where(inArray(productMatches.shoppingListItemId, itemIds));
  }

  async addProductMatch(match: InsertProductMatch): Promise<ProductMatch> {
    const [result] = await db.insert(productMatches).values(match).returning();
    return result;
  }

  // FNDFIX11 (2026-11-03) — batched sibling of addProductMatch, for callers
  // (e.g. the shopping-list price-lookup loop) inserting many rows at once;
  // one round trip instead of one INSERT per row.
  async addProductMatches(matches: InsertProductMatch[]): Promise<ProductMatch[]> {
    if (matches.length === 0) return [];
    return await db.insert(productMatches).values(matches).returning();
  }

  async clearProductMatches(shoppingListItemId: number): Promise<void> {
    await db.delete(productMatches).where(eq(productMatches.shoppingListItemId, shoppingListItemId));
  }

  async clearAllProductMatchesForUser(userId: number): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    const items = await db.select({ id: shoppingList.id }).from(shoppingList).where(eq(shoppingList.householdId, householdId));
    if (items.length === 0) return;
    const itemIds = items.map(i => i.id);
    await db.delete(productMatches).where(inArray(productMatches.shoppingListItemId, itemIds));
  }

  async clearProductMatchesForStore(userId: number, store: string): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    const items = await db.select({ id: shoppingList.id }).from(shoppingList).where(eq(shoppingList.householdId, householdId));
    if (items.length === 0) return;
    const itemIds = items.map(i => i.id);
    await db.delete(productMatches).where(
      and(inArray(productMatches.shoppingListItemId, itemIds), eq(productMatches.supermarket, store))
    );
  }

  async updateUserPriceTier(id: number, tier: string): Promise<User | undefined> {
    const [user] = await db.update(users).set({ preferredPriceTier: tier }).where(eq(users.id, id)).returning();
    return user;
  }

  async getIngredientSources(shoppingListItemId: number): Promise<IngredientSource[]> {
    return await db.select().from(ingredientSources).where(eq(ingredientSources.shoppingListItemId, shoppingListItemId));
  }

  async getIngredientSourcesForUser(userId: number): Promise<IngredientSource[]> {
    // FNDFIX10 (2026-11-03) — was one SELECT per shopping-list item (N+1);
    // batched into a single inArray lookup, same pattern as
    // getProductMatchesForUser / clearAllProductMatchesForUser right below.
    const items = await db.select({ id: shoppingList.id }).from(shoppingList).where(eq(shoppingList.userId, userId));
    if (items.length === 0) return [];
    const itemIds = items.map(i => i.id);
    return await db.select().from(ingredientSources).where(inArray(ingredientSources.shoppingListItemId, itemIds));
  }

  async addIngredientSource(source: InsertIngredientSource): Promise<IngredientSource> {
    const existing = await db.select().from(ingredientSources).where(
      and(
        eq(ingredientSources.shoppingListItemId, source.shoppingListItemId),
        eq(ingredientSources.mealId, source.mealId)
      )
    );
    if (existing.length > 0) {
      const [updated] = await db.update(ingredientSources)
        .set({ quantityMultiplier: source.quantityMultiplier })
        .where(eq(ingredientSources.id, existing[0].id))
        .returning();
      return updated;
    }
    const [result] = await db.insert(ingredientSources).values({ ...source, guestEaters: (source.guestEaters ?? null) as any }).returning();
    return result;
  }

  async clearIngredientSources(shoppingListItemId: number): Promise<void> {
    await db.delete(ingredientSources).where(eq(ingredientSources.shoppingListItemId, shoppingListItemId));
  }

  async clearAllIngredientSourcesForUser(userId: number): Promise<void> {
    // FNDFIX10 (2026-11-03) — was one DELETE per shopping-list item (N+1);
    // batched, same pattern as clearAllProductMatchesForUser above.
    const householdId = await getHouseholdForUser(userId);
    const items = await db.select({ id: shoppingList.id }).from(shoppingList).where(eq(shoppingList.householdId, householdId));
    if (items.length === 0) return;
    const itemIds = items.map(i => i.id);
    await db.delete(ingredientSources).where(inArray(ingredientSources.shoppingListItemId, itemIds));
  }

  async getOrCreateNormalizedIngredient(name: string, normalizedName: string, category: string): Promise<NormalizedIngredient> {
    const [existing] = await db.select().from(normalizedIngredients).where(eq(normalizedIngredients.normalizedName, normalizedName));
    if (existing) return existing;
    const [created] = await db.insert(normalizedIngredients).values({ name, normalizedName, category }).returning();
    return created;
  }

  async getNormalizedIngredient(id: number): Promise<NormalizedIngredient | undefined> {
    const [result] = await db.select().from(normalizedIngredients).where(eq(normalizedIngredients.id, id));
    return result;
  }

  async getNormalizedIngredientByName(normalizedName: string): Promise<NormalizedIngredient | undefined> {
    const [result] = await db.select().from(normalizedIngredients).where(eq(normalizedIngredients.normalizedName, normalizedName));
    return result;
  }

  async addGroceryProduct(product: InsertGroceryProduct): Promise<GroceryProduct> {
    const [result] = await db.insert(groceryProducts).values(product).returning();
    return result;
  }

  async getGroceryProducts(ingredientName: string): Promise<GroceryProduct[]> {
    return await db.select().from(groceryProducts).where(eq(groceryProducts.ingredientName, ingredientName));
  }

  async getGroceryProduct(id: number): Promise<GroceryProduct | undefined> {
    const [result] = await db.select().from(groceryProducts).where(eq(groceryProducts.id, id));
    return result;
  }

  async clearGroceryProductsForIngredient(ingredientName: string): Promise<void> {
    await db.delete(groceryProducts).where(eq(groceryProducts.ingredientName, ingredientName));
  }

  async updateShoppingListItemMatch(id: number, fields: { matchedProductId?: string | null; matchedStore?: string | null; matchedPrice?: number | null }): Promise<ShoppingListItem | undefined> {
    const [result] = await db.update(shoppingList).set(fields).where(eq(shoppingList.id, id)).returning();
    return result;
  }

  async toggleShoppingListItemChecked(id: number, checked: boolean): Promise<ShoppingListItem | undefined> {
    const [result] = await db.update(shoppingList).set({ checked }).where(eq(shoppingList.id, id)).returning();
    return result;
  }

  async batchUpdateShoppingListStore(userId: number, store: string | null): Promise<void> {
    await db.update(shoppingList).set({ selectedStore: store }).where(eq(shoppingList.userId, userId));
  }

  async getUserPreferences(userId: number): Promise<UserPreferences | undefined> {
    const [result] = await db.select().from(userPreferences).where(eq(userPreferences.userId, userId));
    return result;
  }

  async upsertUserPreferences(userId: number, prefs: InsertUserPreferences): Promise<UserPreferences> {
    const existing = await this.getUserPreferences(userId);
    if (existing) {
      const [result] = await db.update(userPreferences).set(prefs).where(eq(userPreferences.userId, userId)).returning();
      return result;
    }
    const [result] = await db.insert(userPreferences).values({ ...prefs, userId }).returning();
    return result;
  }

  async updateUserProfile(id: number, fields: Partial<Pick<User, 'firstName' | 'displayName' | 'profilePhotoUrl' | 'eatingSchedule' | 'customMetricDefs' | 'diaryExtraMetrics'>>): Promise<User | undefined> {
    const [result] = await db.update(users).set(fields).where(eq(users.id, id)).returning();
    return result;
  }

  async completeOnboarding(userId: number): Promise<User | undefined> {
    const [result] = await db.update(users).set({ onboardingCompleted: true }).where(eq(users.id, userId)).returning();
    return result;
  }

  async resetOnboarding(userId: number): Promise<void> {
    await db.update(users).set({ onboardingCompleted: false }).where(eq(users.id, userId));
  }

  async getAllAdditives(): Promise<Additive[]> {
    return db.select().from(additives);
  }

  async getAdditiveByName(name: string): Promise<Additive | undefined> {
    const [result] = await db.select().from(additives).where(eq(additives.name, name));
    return result;
  }

  async getProductAdditives(productBarcode: string): Promise<ProductAdditive[]> {
    return db.select().from(productAdditives).where(eq(productAdditives.productBarcode, productBarcode));
  }

  async addProductAdditive(pa: InsertProductAdditive): Promise<ProductAdditive> {
    const [result] = await db.insert(productAdditives).values(pa).returning();
    return result;
  }

  async clearProductAdditives(productBarcode: string): Promise<void> {
    await db.delete(productAdditives).where(eq(productAdditives.productBarcode, productBarcode));
  }

  async getBasketItems(userId: number): Promise<BasketItem[]> {
    return db.select().from(basketItems).where(eq(basketItems.userId, userId));
  }

  async addBasketItem(userId: number, mealId: number, quantity: number): Promise<BasketItem> {
    const existing = await db.select().from(basketItems)
      .where(and(eq(basketItems.userId, userId), eq(basketItems.mealId, mealId)));
    if (existing.length > 0) {
      const [result] = await db.update(basketItems)
        .set({ quantity: existing[0].quantity + quantity })
        .where(eq(basketItems.id, existing[0].id))
        .returning();
      return result;
    }
    const [result] = await db.insert(basketItems).values({ userId, mealId, quantity }).returning();
    return result;
  }

  async updateBasketItemQuantity(id: number, quantity: number): Promise<BasketItem | undefined> {
    if (quantity <= 0) {
      await db.delete(basketItems).where(eq(basketItems.id, id));
      return undefined;
    }
    const [result] = await db.update(basketItems).set({ quantity }).where(eq(basketItems.id, id)).returning();
    return result;
  }

  async removeBasketItem(id: number): Promise<void> {
    await db.delete(basketItems).where(eq(basketItems.id, id));
  }

  async clearBasket(userId: number): Promise<void> {
    await db.delete(basketItems).where(eq(basketItems.userId, userId));
  }

  async getMealTemplates(): Promise<MealTemplate[]> {
    return db.select().from(mealTemplates);
  }

  async getMealTemplate(id: number): Promise<MealTemplate | undefined> {
    const [result] = await db.select().from(mealTemplates).where(eq(mealTemplates.id, id));
    return result;
  }

  async getMealTemplateByName(name: string): Promise<MealTemplate | undefined> {
    const [result] = await db.select().from(mealTemplates).where(ilike(mealTemplates.name, name));
    return result;
  }

  async createMealTemplate(data: InsertMealTemplate): Promise<MealTemplate> {
    const [result] = await db.insert(mealTemplates).values(data).returning();
    return result;
  }

  async updateMealTemplate(id: number, data: Partial<InsertMealTemplate>): Promise<MealTemplate | undefined> {
    const [result] = await db.update(mealTemplates).set(data).where(eq(mealTemplates.id, id)).returning();
    return result;
  }

  async deleteMealTemplate(id: number): Promise<void> {
    // RM3: the meal_template_products cascade was removed with that retired table.
    await db.delete(mealTemplates).where(eq(mealTemplates.id, id));
  }

  async getMealsForTemplate(mealTemplateId: number): Promise<Meal[]> {
    return db.select().from(meals).where(eq(meals.mealTemplateId, mealTemplateId));
  }

  async updateMealTemplateId(mealId: number, mealTemplateId: number): Promise<Meal | undefined> {
    const [result] = await db.update(meals).set({ mealTemplateId }).where(eq(meals.id, mealId)).returning();
    return result;
  }

  // Copy Hybrid Meal Occasion + style metadata from a meal template onto a meal
  // row. Used by the shell-to-meal apply path so future shell-created meals carry
  // the same styleTags / suitableSlots / primarySlot / energyBand the Planner Meal
  // Card V2 reads. Legacy templates with empty metadata write empty defaults (no-op).
  async applyTemplateMetadataToMeal(mealId: number, template: MealTemplate): Promise<Meal | undefined> {
    const [result] = await db
      .update(meals)
      .set({
        styleTags: template.styleTags ?? [],
        suitableSlots: template.suitableSlots ?? [],
        primarySlot: template.primarySlot ?? null,
        energyBand: template.energyBand ?? null,
      })
      .where(eq(meals.id, mealId))
      .returning();
    return result;
  }

  async updateMealSourceType(mealId: number, sourceType: string): Promise<Meal | undefined> {
    const [result] = await db.update(meals).set({ mealSourceType: sourceType }).where(eq(meals.id, mealId)).returning();
    return result;
  }

  async getSystemMeals(): Promise<Meal[]> {
    return await db.select().from(meals).where(and(eq(meals.isSystemMeal, true), this.live()));
  }

  private summaryFields() {
    return {
      id: meals.id,
      userId: meals.userId,
      name: meals.name,
      imageUrl: meals.imageUrl,
      servings: meals.servings,
      categoryId: meals.categoryId,
      sourceUrl: meals.sourceUrl,
      mealTemplateId: meals.mealTemplateId,
      mealSourceType: meals.mealSourceType,
      isReadyMeal: meals.isReadyMeal,
      isSystemMeal: meals.isSystemMeal,
      mealFormat: meals.mealFormat,
      dietTypes: meals.dietTypes,
      isFreezerEligible: meals.isFreezerEligible,
      audience: meals.audience,
      isDrink: meals.isDrink,
      drinkType: meals.drinkType,
      barcode: meals.barcode,
      brand: meals.brand,
      originalMealId: meals.originalMealId,
      kind: meals.kind,
      createdAt: meals.createdAt,
      isHouseholdSafeVariant: meals.isHouseholdSafeVariant,
      householdSafeFor: meals.householdSafeFor,
      variantKind: meals.variantKind,
      showInCookbook: meals.showInCookbook,
      primarySlot: meals.primarySlot,
      suitableSlots: meals.suitableSlots,
      energyBand: meals.energyBand,
      styleTags: meals.styleTags,
      acquisitionLane: meals.acquisitionLane,
      acquisitionType: meals.acquisitionType,
      acquisitionSourceKey: meals.acquisitionSourceKey,
      licenceRef: meals.licenceRef,
      attributionText: meals.attributionText,
      // Projected so the client's `shelfForMeal` agrees with the server filter
      // rather than merely being unable to disagree with it. Every summary read
      // already excludes retired rows, so this is null on everything the client
      // sees today — it is here so that a retired row reaching a surface by some
      // future path is shelved as `retired` instead of silently as `library`.
      retiredAt: meals.retiredAt,
      retiredReason: meals.retiredReason,
      ingredientCount: sql<number>`coalesce(array_length(${meals.ingredients}, 1), 0)`.mapWith(Number),
    };
  }

  async getMealsSummary(userId: number): Promise<MealSummary[]> {
    return await db.select(this.summaryFields()).from(meals).where(and(eq(meals.userId, userId), this.live()));
  }

  async getSystemMealsSummary(): Promise<MealSummary[]> {
    return await db.select(this.summaryFields()).from(meals).where(and(eq(meals.isSystemMeal, true), this.live()));
  }

  async getSystemMealByName(name: string): Promise<Meal | undefined> {
    const [meal] = await db.select().from(meals).where(and(eq(meals.isSystemMeal, true), eq(meals.name, name), this.live()));
    return meal;
  }

  async getPlannerWeeks(userId: number): Promise<PlannerWeek[]> {
    const householdId = await getHouseholdForUser(userId);
    return await db.select().from(plannerWeeks).where(eq(plannerWeeks.householdId, householdId)).orderBy(plannerWeeks.weekNumber);
  }

  async getPlannerWeek(id: number): Promise<PlannerWeek | undefined> {
    const [result] = await db.select().from(plannerWeeks).where(eq(plannerWeeks.id, id));
    return result;
  }

  /**
   * CONV1 P7 / SCH-2 — the planner week anchor is stamped HERE, and nowhere else.
   *
   * This is the only moment THA can honestly know which calendar week a planner slot
   * means (HT7; TIME1 § 6.2). All six slots are created in one transaction, at a known
   * instant, for a household that is — at that instant — looking at the week they are
   * living in. So anchoring here is an OBSERVATION OF THE PRESENT, not a reconstruction
   * of the past:
   *
   *     weekStartDate(N) = mondayOf(householdToday(now, zone)) + 7 × (N − 1)
   *
   * The arithmetic is legitimate HERE AND NOWHERE ELSE, because here the slots genuinely
   * are consecutive: they are being made consecutive, now, in one statement. Applied to
   * an existing rota it would be design (a) — the household epoch TIME1 § 6.1 REJECTED,
   * because nothing enforces that the six slots stay calendar-consecutive, and a
   * household who skips a week breaks the assumption silently.
   *
   * `if (existing.length > 0) return existing` above is therefore not an optimisation —
   * IT IS THE NO-BACK-FILL GUARANTEE (CONV1 R5). A household that already has weeks gets
   * them back with their anchors exactly as they are, NULL included, forever. Do not
   * "improve" this by stamping them: see the gate `ht-anchor-is-never-back-filled` and
   * the migration comment in server/migrations/runner.ts.
   *
   * The week arithmetic is the owner's, not this file's: `householdWeekOf` decides which
   * Monday opens the week, so the planner cannot disagree with the rest of the platform
   * about where a week starts (HT1/HT11). This function reads the clock; the module never
   * does (HT5).
   */
  async createPlannerWeeks(userId: number): Promise<PlannerWeek[]> {
    const householdId = await getHouseholdForUser(userId);
    const existing = await db.select().from(plannerWeeks).where(eq(plannerWeeks.householdId, householdId)).orderBy(plannerWeeks.weekNumber);
    if (existing.length > 0) return existing;

    // The declared default resolves at READ time and is never written to the household
    // row (CP8): NULL means "THA has not been told where this household lives", which is
    // a different fact from "the household said Europe/London". The anchor this stamps is
    // a real fact either way — it is the Monday of the day this household is having now,
    // on the best zone THA can honestly claim for them at this instant.
    const household = await db.query.households.findFirst({ where: eq(households.id, householdId) });
    const zone = household?.timeZone ?? DECLARED_DEFAULT_ZONE;
    const thisMonday = householdWeekOf(householdToday(new Date(), zone)).start;

    try {
      const weeks: PlannerWeek[] = [];
      await db.transaction(async (tx) => {
        for (let w = 1; w <= 6; w++) {
          const [week] = await tx.insert(plannerWeeks).values({
            userId,
            householdId,
            weekNumber: w,
            weekName: `Week ${w}`,
            // Slot 1 IS this week and slot 2 IS next week — at creation, and only at
            // creation, that is exactly what the UX has always promised (TIME1 § 6.2).
            weekStartDate: formatCivilDate(addCivilDays(thisMonday, 7 * (w - 1))),
          }).returning();
          for (let d = 0; d < 7; d++) {
            await tx.insert(plannerDays).values({
              weekId: week.id,
              dayOfWeek: d,
            });
          }
          weeks.push(week);
        }
      });
      return weeks;
    } catch (err: any) {
      if (err?.code === '23505') {
        // Unique constraint on (user_id, week_number) fired. Two possible causes:
        // 1. Concurrent request — rows were just created → householdId query finds them.
        // 2. Legacy rows exist with household_id IS NULL (pre-household-system).
        //    The backfill migration covers this, but as a defensive measure we also
        //    patch any surviving null rows here and return them.
        const retried = await db.select().from(plannerWeeks).where(eq(plannerWeeks.householdId, householdId)).orderBy(plannerWeeks.weekNumber);
        if (retried.length > 0) return retried;

        // Defensive: patch null-household rows for this user and return them.
        const nullRows = await db.select().from(plannerWeeks)
          .where(and(eq(plannerWeeks.userId, userId), isNull(plannerWeeks.householdId)))
          .orderBy(plannerWeeks.weekNumber);
        if (nullRows.length > 0) {
          console.warn(`[Planner] Patching ${nullRows.length} planner_weeks with null household_id for user ${userId}`);
          // Repairs `household_id` ONLY. These are legacy rows — their creation moment
          // has passed, so their `weekStartDate` is unknowable and stays NULL (HT7).
          // Adding it to this `.set()` would be the back-fill CONV1 R5 names: it would
          // look like finishing the repair, and it would fabricate a week the household
          // never chose. The gate `ht-anchor-is-never-back-filled` fails if it appears.
          await db.update(plannerWeeks)
            .set({ householdId })
            .where(and(eq(plannerWeeks.userId, userId), isNull(plannerWeeks.householdId)));
          return db.select().from(plannerWeeks).where(eq(plannerWeeks.householdId, householdId)).orderBy(plannerWeeks.weekNumber);
        }
      }
      throw err;
    }
  }

  /**
   * PLANNER1 — the household's week for a specific real Monday, if it exists.
   * A pure lookup over the calendar coordinate (`weekStartDate`), household-scoped.
   */
  async getPlannerWeekByStartDate(userId: number, weekStartDate: string): Promise<PlannerWeek | undefined> {
    const householdId = await getHouseholdForUser(userId);
    const [result] = await db
      .select()
      .from(plannerWeeks)
      .where(and(eq(plannerWeeks.householdId, householdId), eq(plannerWeeks.weekStartDate, weekStartDate)))
      .limit(1);
    return result;
  }

  /**
   * PLANNER1 — FIND-OR-CREATE the dated week for a real Monday. The continuous timeline's
   * only new write funnel, and the extension of `createPlannerWeeks` beyond the initial six.
   *
   * HT7 — THE ANCHOR IS AN OBSERVATION OF THE PRESENT, NEVER A BACK-FILL.
   * -------------------------------------------------------------------
   * `weekStartDate` is written HERE only ever by INSERT, and only for a Monday the household
   * is currently living in or has navigated TO on the dated timeline — which is the household
   * DECLARING that week (TIME1 § 6.2), the one legitimate route to anchoring a week. It never
   * UPDATEs an existing row's anchor, so the 192/195 households' NULL weeks stay NULL forever
   * and the gate `ht-anchor-is-never-back-filled` is satisfied by construction.
   *
   * `weekNumber` is assigned in SQL as `MAX(week_number) + 1` — NOT via a JS `max(weekNumber)`
   * idiom, which the `ht-one-planner-week-owner` gate (rightly) treats as a rival "current
   * week" derivation. This function does not decide which week is CURRENT — it creates the row
   * for a Monday the caller already resolved from the owner (`householdWeekOf`). It is an id
   * allocator, not a clock.
   */
  async ensureDatedPlannerWeek(userId: number, weekStartDate: string): Promise<PlannerWeek> {
    const existing = await this.getPlannerWeekByStartDate(userId, weekStartDate);
    if (existing) return existing;

    const householdId = await getHouseholdForUser(userId);
    try {
      return await db.transaction(async (tx) => {
        // MAX(week_number)+1 in SQL: the next stable ordinal, allocated by the database so
        // no JS clock/max idiom can be mistaken for a rival "which week is current" (HT1).
        const nextResult = await tx.execute<{ next: number }>(
          sql`SELECT COALESCE(MAX(week_number), 0) + 1 AS next FROM planner_weeks WHERE user_id = ${userId}`,
        );
        const weekNumber = Number(nextResult.rows?.[0]?.next ?? 1);
        const [week] = await tx.insert(plannerWeeks).values({
          userId,
          householdId,
          weekNumber,
          weekName: `Week ${weekNumber}`,
          weekStartDate, // INSERT-only. Never revised, never back-filled (HT7).
        }).returning();
        for (let d = 0; d < 7; d++) {
          await tx.insert(plannerDays).values({ weekId: week.id, dayOfWeek: d });
        }
        return week;
      });
    } catch (err: any) {
      // Concurrent create for the same household — either the same date (unique-ish by our
      // own lookup) or a colliding week_number (23505 on planner_weeks_user_week_unique).
      // Re-read: the winning transaction has produced the row we wanted.
      if (err?.code === '23505') {
        const again = await this.getPlannerWeekByStartDate(userId, weekStartDate);
        if (again) return again;
        // The collision was on week_number, not date — retry once with a fresh MAX.
        return this.ensureDatedPlannerWeek(userId, weekStartDate);
      }
      throw err;
    }
  }

  /**
   * PLANNER1 — the household's CURRENT dated week: the landing view of the continuous timeline.
   *
   * The Monday comes from the OWNER (`householdWeekOf(householdToday(now, zone))`), so this is
   * not a new "which week is current" derivation — it is the same civil-week arithmetic every
   * Household Time consumer uses (HT1/HT11). Because the current week is CREATED on demand, the
   * six-slot window can never silently expire (TIME1 § 6.3/§ 15.1, resolved): every household —
   * including the 192/195 whose legacy weeks are undated — has a real, dated current week to
   * land on, and their undated legacy weeks are preserved alongside it.
   */
  async getCurrentDatedPlannerWeek(userId: number, now: Date = new Date()): Promise<PlannerWeek> {
    const householdId = await getHouseholdForUser(userId);
    const household = await db.query.households.findFirst({ where: eq(households.id, householdId) });
    const zone = household?.timeZone ?? DECLARED_DEFAULT_ZONE;
    const thisMonday = formatCivilDate(householdWeekOf(householdToday(now, zone)).start);
    return this.ensureDatedPlannerWeek(userId, thisMonday);
  }

  /**
   * PLANNER1 — batched day fetch for a set of weeks. Lets `/api/planner/full` load the whole
   * (now unbounded) timeline in a constant number of queries instead of one-per-week, so a
   * household accruing weeks indefinitely is not a performance regression.
   */
  async getPlannerDaysByWeekIds(weekIds: number[]): Promise<PlannerDay[]> {
    if (weekIds.length === 0) return [];
    return await db.select().from(plannerDays).where(inArray(plannerDays.weekId, weekIds)).orderBy(plannerDays.dayOfWeek);
  }

  async renamePlannerWeek(id: number, weekName: string): Promise<PlannerWeek | undefined> {
    const [result] = await db.update(plannerWeeks).set({ weekName }).where(eq(plannerWeeks.id, id)).returning();
    return result;
  }

  async deletePlannerWeeks(userId: number): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    const hhWeeks = await db.select().from(plannerWeeks).where(eq(plannerWeeks.householdId, householdId));
    for (const week of hhWeeks) {
      await db.delete(plannerDays).where(eq(plannerDays.weekId, week.id));
    }
    await db.delete(plannerWeeks).where(eq(plannerWeeks.householdId, householdId));
  }

  async getPlannerDays(weekId: number): Promise<PlannerDay[]> {
    return await db.select().from(plannerDays).where(eq(plannerDays.weekId, weekId)).orderBy(plannerDays.dayOfWeek);
  }

  async getPlannerDay(id: number): Promise<PlannerDay | undefined> {
    const [result] = await db.select().from(plannerDays).where(eq(plannerDays.id, id));
    return result;
  }

  async getPlannerEntriesForDay(dayId: number): Promise<PlannerEntry[]> {
    return await db.select().from(plannerEntries).where(eq(plannerEntries.dayId, dayId));
  }

  async getPlannerEntriesByDayIds(dayIds: number[]): Promise<PlannerEntry[]> {
    if (dayIds.length === 0) return [];
    return await db.select().from(plannerEntries).where(inArray(plannerEntries.dayId, dayIds));
  }

  async upsertPlannerEntry(dayId: number, mealType: string, audience: string, mealId: number | null, calories: number = 0, isDrink: boolean = false, drinkType: string | null = null): Promise<PlannerEntry | null> {
    if (mealId === null) {
      await db.delete(plannerEntries).where(
        and(
          eq(plannerEntries.dayId, dayId),
          eq(plannerEntries.mealType, mealType),
          eq(plannerEntries.audience, audience),
          eq(plannerEntries.isDrink, isDrink),
        )
      );
      return null;
    }
    const existing = await db.select().from(plannerEntries).where(
      and(
        eq(plannerEntries.dayId, dayId),
        eq(plannerEntries.mealType, mealType),
        eq(plannerEntries.audience, audience),
        eq(plannerEntries.isDrink, isDrink),
      )
    );
    if (existing.length > 0) {
      const [result] = await db.update(plannerEntries)
        .set({ mealId, calories, drinkType })
        .where(eq(plannerEntries.id, existing[0].id))
        .returning();
      return result;
    }
    const [result] = await db.insert(plannerEntries).values({
      dayId, mealType, audience, mealId, calories, isDrink, drinkType,
    }).returning();
    return result;
  }

  async deletePlannerEntry(id: number): Promise<void> {
    await db.delete(plannerEntries).where(eq(plannerEntries.id, id));
  }

  async addPlannerEntry(dayId: number, mealType: string, audience: string, mealId: number, position: number = 0, calories: number = 0, isDrink: boolean = false, drinkType: string | null = null): Promise<PlannerEntry> {
    const [result] = await db.insert(plannerEntries).values({
      dayId, mealType, audience, mealId, position, calories, isDrink, drinkType,
    }).returning();
    return result;
  }

  async updatePlannerEntryPosition(id: number, position: number): Promise<PlannerEntry | undefined> {
    const [result] = await db.update(plannerEntries)
      .set({ position })
      .where(eq(plannerEntries.id, id))
      .returning();
    return result;
  }

  async updatePlannerEntryLocation(id: number, dayId: number, mealType: string, position: number): Promise<PlannerEntry | undefined> {
    const [result] = await db.update(plannerEntries)
      .set({ dayId, mealType, position })
      .where(eq(plannerEntries.id, id))
      .returning();
    return result;
  }

  async reorderPlannerEntries(orderedIds: number[]): Promise<void> {
    await db.transaction(async (tx) => {
      for (let i = 0; i < orderedIds.length; i++) {
        await tx.update(plannerEntries)
          .set({ position: i })
          .where(eq(plannerEntries.id, orderedIds[i]));
      }
    });
  }

  async getPlannerEntryById(id: number): Promise<PlannerEntry | undefined> {
    const [result] = await db.select().from(plannerEntries).where(eq(plannerEntries.id, id));
    return result;
  }

  async replacePlannerEntryMeal(entryId: number, mealId: number): Promise<PlannerEntry | undefined> {
    const [result] = await db.update(plannerEntries)
      .set({ mealId })
      .where(eq(plannerEntries.id, entryId))
      .returning();
    return result;
  }

  async getPlannerEntriesForWeek(weekId: number): Promise<PlannerEntry[]> {
    const days = await this.getPlannerDays(weekId);
    if (days.length === 0) return [];
    const dayIds = days.map(d => d.id);
    return await db.select().from(plannerEntries).where(inArray(plannerEntries.dayId, dayIds));
  }

  async getUserStreak(userId: number): Promise<UserStreak | undefined> {
    const [result] = await db.select().from(userStreaks).where(eq(userStreaks.userId, userId));
    return result;
  }

  async upsertUserStreak(userId: number, data: Partial<UserStreak>): Promise<UserStreak> {
    const existing = await this.getUserStreak(userId);
    if (existing) {
      const [result] = await db.update(userStreaks).set(data).where(eq(userStreaks.userId, userId)).returning();
      return result;
    }
    const [result] = await db.insert(userStreaks).values({
      userId,
      currentEliteStreak: data.currentEliteStreak ?? 0,
      bestEliteStreak: data.bestEliteStreak ?? 0,
      lastEliteDate: data.lastEliteDate ?? null,
      weeklyEliteCount: data.weeklyEliteCount ?? 0,
      weekStartDate: data.weekStartDate ?? null,
    }).returning();
    return result;
  }

  async getUserHealthTrends(userId: number, days: number): Promise<UserHealthTrend[]> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().split('T')[0];
    return await db.select().from(userHealthTrends)
      .where(and(eq(userHealthTrends.userId, userId), sql`${userHealthTrends.date} >= ${cutoffStr}`))
      .orderBy(userHealthTrends.date);
  }

  async upsertUserHealthTrend(userId: number, date: string, thaRating: number, isElite: boolean, isProcessed: boolean): Promise<UserHealthTrend> {
    const [existing] = await db.select().from(userHealthTrends)
      .where(and(eq(userHealthTrends.userId, userId), eq(userHealthTrends.date, date)));
    if (existing) {
      const newSampleCount = existing.sampleCount + 1;
      const newAvg = ((existing.averageThaRating * existing.sampleCount) + thaRating) / newSampleCount;
      const [result] = await db.update(userHealthTrends).set({
        averageThaRating: Math.round(newAvg * 100) / 100,
        sampleCount: newSampleCount,
        eliteCount: existing.eliteCount + (isElite ? 1 : 0),
        processedCount: existing.processedCount + (isProcessed ? 1 : 0),
      }).where(eq(userHealthTrends.id, existing.id)).returning();
      return result;
    }
    const [result] = await db.insert(userHealthTrends).values({
      userId,
      date,
      averageThaRating: thaRating,
      sampleCount: 1,
      eliteCount: isElite ? 1 : 0,
      processedCount: isProcessed ? 1 : 0,
    }).returning();
    return result;
  }
  async addProductHistory(userId: number, data: InsertProductHistory): Promise<ProductHistory> {
    if (data.barcode) {
      const [existing] = await db.select().from(productHistory)
        .where(and(eq(productHistory.userId, userId), eq(productHistory.barcode, data.barcode)));
      if (existing) {
        const [result] = await db.update(productHistory).set({
          ...data,
          scannedAt: new Date().toISOString(),
        }).where(eq(productHistory.id, existing.id)).returning();
        return result;
      }
    }
    const [result] = await db.insert(productHistory).values({
      ...data,
      userId,
    }).returning();
    return result;
  }

  async getProductHistory(userId: number, limit = 50): Promise<ProductHistory[]> {
    return await db.select().from(productHistory)
      .where(eq(productHistory.userId, userId))
      .orderBy(sql`${productHistory.scannedAt} DESC`)
      .limit(limit);
  }

  async deleteProductHistory(userId: number, id: number): Promise<void> {
    await db.delete(productHistory).where(and(eq(productHistory.id, id), eq(productHistory.userId, userId)));
  }

  async clearProductHistory(userId: number): Promise<void> {
    await db.delete(productHistory).where(eq(productHistory.userId, userId));
  }

  async getFreezerMeals(userId: number): Promise<FreezerMeal[]> {
    const householdId = await getHouseholdForUser(userId);
    return await db.select().from(freezerMeals)
      .where(eq(freezerMeals.householdId, householdId))
      .orderBy(sql`${freezerMeals.frozenDate} DESC`);
  }

  async getFreezerMeal(id: number): Promise<FreezerMeal | undefined> {
    const [result] = await db.select().from(freezerMeals).where(eq(freezerMeals.id, id));
    return result;
  }

  async getFreezerMealsByMealId(userId: number, mealId: number): Promise<FreezerMeal[]> {
    const householdId = await getHouseholdForUser(userId);
    return await db.select().from(freezerMeals)
      .where(and(eq(freezerMeals.householdId, householdId), eq(freezerMeals.mealId, mealId)));
  }

  /**
   * CONV1 P6 / BEH-6 — the freezer's civil day is stamped HERE, by the server.
   *
   * It used to arrive from the client as `new Date().toISOString().split('T')[0]`
   * — the device's UTC day, authored in two places (meals-page.tsx,
   * use-planner-operations.ts). HT12 is exact about this: the device may supply
   * the *instant*; it may never decide *the day*. Freeze a meal at 20:00 in New
   * York and UTC had already recorded it as tomorrow.
   *
   * Stamping it in the single write funnel (CPuBA4) rather than at the route
   * means every caller gets the household's day, not only the one route that
   * remembered to ask. `frozenDate` is therefore no longer part of the caller's
   * input at all — which is the only way a client cannot get it wrong.
   */
  async addFreezerMeal(userId: number, data: Omit<InsertFreezerMeal, "frozenDate">): Promise<FreezerMeal> {
    const householdId = await getHouseholdForUser(userId);
    const household = await db.query.households.findFirst({ where: eq(households.id, householdId) });
    // The declared default resolves at READ time and is never written to the
    // household row (CP8/HT7): NULL means "THA has not been told", which is a
    // different fact from "the household said Europe/London".
    const frozenDate = formatCivilDate(
      householdToday(new Date(), household?.timeZone ?? DECLARED_DEFAULT_ZONE),
    );
    const [result] = await db.insert(freezerMeals).values({ ...data, frozenDate, userId, householdId }).returning();
    return result;
  }

  async updateFreezerMealPortions(id: number, remainingPortions: number): Promise<FreezerMeal | undefined> {
    const [result] = await db.update(freezerMeals).set({ remainingPortions }).where(eq(freezerMeals.id, id)).returning();
    return result;
  }

  async useFreezerMealPortion(id: number): Promise<FreezerMeal | undefined> {
    const existing = await this.getFreezerMeal(id);
    if (!existing || existing.remainingPortions <= 0) return undefined;
    const newPortions = existing.remainingPortions - 1;
    if (newPortions <= 0) {
      await db.delete(freezerMeals).where(eq(freezerMeals.id, id));
      return { ...existing, remainingPortions: 0 };
    }
    return await this.updateFreezerMealPortions(id, newPortions);
  }

  async deleteFreezerMeal(id: number): Promise<void> {
    await db.delete(freezerMeals).where(eq(freezerMeals.id, id));
  }

  async updateMealFreezerEligible(mealId: number, eligible: boolean): Promise<Meal | undefined> {
    const [result] = await db.update(meals).set({ isFreezerEligible: eligible }).where(eq(meals.id, mealId)).returning();
    return result;
  }

  async getUserByVerificationToken(token: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.emailVerificationToken, token));
    return user;
  }

  async setEmailVerificationToken(userId: number, token: string, expires: Date): Promise<void> {
    await db.update(users).set({ emailVerificationToken: token, emailVerificationExpires: expires }).where(eq(users.id, userId));
  }

  async markEmailVerified(userId: number): Promise<void> {
    await db.update(users).set({ emailVerified: true, emailVerificationToken: null, emailVerificationExpires: null }).where(eq(users.id, userId));
  }

  async setPasswordResetToken(userId: number, token: string, expires: Date): Promise<void> {
    await db.update(users).set({ passwordResetToken: token, passwordResetExpires: expires }).where(eq(users.id, userId));
  }

  async getUserByResetToken(token: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.passwordResetToken, token));
    return user;
  }

  async updatePassword(userId: number, hashedPassword: string): Promise<void> {
    await db.update(users).set({ password: hashedPassword }).where(eq(users.id, userId));
  }

  async clearPasswordResetToken(userId: number): Promise<void> {
    await db.update(users).set({ passwordResetToken: null, passwordResetExpires: null }).where(eq(users.id, userId));
  }

  // ── Meal Lookup ───────────────────────────────────────────────────────────────

  async lookupMeals(query: string): Promise<MealLookupResult[]> {
    const q = query.trim();
    const { rows } = await pool.query<{
      id: number;
      name: string;
      meal_source_type: string;
      source_url: string | null;
      created_at: Date;
    }>(
      // FOUNDATION_MEALS3 — search is the path that made retirement necessary.
      // The `library` shelf already kept the generated 500 out of browsing, but
      // it is a client-side rule and it explicitly steps aside when a search is
      // active (`meals-page.tsx`), so a household searching "rice bowl" was
      // still handed recipes that cannot be cooked from their own ingredients.
      // Retired meals are not searchable; they remain resolvable by id.
      `SELECT id, name, meal_source_type, source_url, created_at
       FROM meals
       WHERE name ILIKE $1
         AND retired_at IS NULL
       ORDER BY
         CASE WHEN lower(name) = lower($2) THEN 0 ELSE 1 END,
         id DESC
       LIMIT 20`,
      [`%${q}%`, q]
    );
    return rows.map(r => ({
      id: r.id,
      title: r.name,
      source: r.meal_source_type,
      sourceUrl: r.source_url,
      createdAt: r.created_at,
    }));
  }

  // ── Meal Plan Templates ──────────────────────────────────────────────────────

  async createOrUpdateTemplate(
    name: string,
    description: string | null,
    isDefault: boolean
  ): Promise<MealPlanTemplate> {
    if (isDefault) {
      await db
        .update(mealPlanTemplates)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(eq(mealPlanTemplates.isDefault, true));
    }
    const existing = await db
      .select()
      .from(mealPlanTemplates)
      .where(eq(mealPlanTemplates.name, name))
      .limit(1);
    if (existing.length > 0) {
      const [updated] = await db
        .update(mealPlanTemplates)
        .set({ description, isDefault, updatedAt: new Date() })
        .where(eq(mealPlanTemplates.id, existing[0].id))
        .returning();
      return updated;
    }
    const [created] = await db
      .insert(mealPlanTemplates)
      .values({ name, description, isDefault })
      .returning();
    return created;
  }

  async upsertTemplateItemsBulk(
    templateId: string,
    items: Omit<InsertMealPlanTemplateItem, "templateId">[]
  ): Promise<MealPlanTemplateItem[]> {
    if (items.length === 0) return [];
    const rows = items.map(item => ({ ...item, templateId }));
    const result = await db
      .insert(mealPlanTemplateItems)
      .values(rows)
      .onConflictDoUpdate({
        target: [
          mealPlanTemplateItems.templateId,
          mealPlanTemplateItems.weekNumber,
          mealPlanTemplateItems.dayOfWeek,
          mealPlanTemplateItems.mealSlot,
        ],
        set: { mealId: sql`EXCLUDED.meal_id` },
      })
      .returning();
    return result;
  }

  async getTemplateWithItems(
    id: string
  ): Promise<(MealPlanTemplate & { items: MealPlanTemplateItem[] }) | undefined> {
    const [template] = await db
      .select()
      .from(mealPlanTemplates)
      .where(eq(mealPlanTemplates.id, id))
      .limit(1);
    if (!template) return undefined;
    const items = await db
      .select()
      .from(mealPlanTemplateItems)
      .where(eq(mealPlanTemplateItems.templateId, id))
      .orderBy(mealPlanTemplateItems.weekNumber, mealPlanTemplateItems.dayOfWeek, mealPlanTemplateItems.mealSlot);
    return { ...template, items };
  }

  async getDefaultTemplate(): Promise<(MealPlanTemplate & { items: MealPlanTemplateItem[] }) | undefined> {
    const [template] = await db
      .select()
      .from(mealPlanTemplates)
      .where(eq(mealPlanTemplates.isDefault, true))
      .limit(1);
    if (!template) return undefined;
    return this.getTemplateWithItems(template.id);
  }

  async listTemplates(): Promise<MealPlanTemplate[]> {
    return db
      .select()
      .from(mealPlanTemplates)
      .orderBy(mealPlanTemplates.name);
  }

  async getPublishedGlobalTemplates(tier: string): Promise<(MealPlanTemplate & { itemCount: number })[]> {
    const rows = await db
      .select({
        id: mealPlanTemplates.id,
        name: mealPlanTemplates.name,
        description: mealPlanTemplates.description,
        isDefault: mealPlanTemplates.isDefault,
        isPremium: mealPlanTemplates.isPremium,
        ownerUserId: mealPlanTemplates.ownerUserId,
        season: mealPlanTemplates.season,
        status: mealPlanTemplates.status,
        createdBy: mealPlanTemplates.createdBy,
        publishedAt: mealPlanTemplates.publishedAt,
        createdAt: mealPlanTemplates.createdAt,
        updatedAt: mealPlanTemplates.updatedAt,
        shareToken: mealPlanTemplates.shareToken,
        visibility: mealPlanTemplates.visibility,
        itemCount: sql<number>`(SELECT COUNT(*) FROM meal_plan_template_items WHERE template_id = meal_plan_templates.id)`.mapWith(Number),
      })
      .from(mealPlanTemplates)
      .where(
        and(
          isNull(mealPlanTemplates.ownerUserId),
          eq(mealPlanTemplates.status, "published"),
          ...(tier === "free" ? [eq(mealPlanTemplates.isPremium, false)] : []),
        )
      )
      .orderBy(mealPlanTemplates.isDefault, mealPlanTemplates.name);
    return rows;
  }

  async getAllGlobalTemplatesAdmin(): Promise<(MealPlanTemplate & { itemCount: number })[]> {
    return db
      .select({
        id: mealPlanTemplates.id,
        name: mealPlanTemplates.name,
        description: mealPlanTemplates.description,
        isDefault: mealPlanTemplates.isDefault,
        isPremium: mealPlanTemplates.isPremium,
        ownerUserId: mealPlanTemplates.ownerUserId,
        season: mealPlanTemplates.season,
        status: mealPlanTemplates.status,
        createdBy: mealPlanTemplates.createdBy,
        publishedAt: mealPlanTemplates.publishedAt,
        createdAt: mealPlanTemplates.createdAt,
        updatedAt: mealPlanTemplates.updatedAt,
        shareToken: mealPlanTemplates.shareToken,
        visibility: mealPlanTemplates.visibility,
        itemCount: sql<number>`(SELECT COUNT(*) FROM meal_plan_template_items WHERE template_id = meal_plan_templates.id)`.mapWith(Number),
      })
      .from(mealPlanTemplates)
      .where(isNull(mealPlanTemplates.ownerUserId))
      .orderBy(mealPlanTemplates.createdAt);
  }

  async getUserPrivateTemplates(userId: number): Promise<(MealPlanTemplate & { itemCount: number })[]> {
    return db
      .select({
        id: mealPlanTemplates.id,
        name: mealPlanTemplates.name,
        description: mealPlanTemplates.description,
        isDefault: mealPlanTemplates.isDefault,
        isPremium: mealPlanTemplates.isPremium,
        ownerUserId: mealPlanTemplates.ownerUserId,
        season: mealPlanTemplates.season,
        status: mealPlanTemplates.status,
        createdBy: mealPlanTemplates.createdBy,
        publishedAt: mealPlanTemplates.publishedAt,
        createdAt: mealPlanTemplates.createdAt,
        updatedAt: mealPlanTemplates.updatedAt,
        shareToken: mealPlanTemplates.shareToken,
        visibility: mealPlanTemplates.visibility,
        itemCount: sql<number>`(SELECT COUNT(*) FROM meal_plan_template_items WHERE template_id = meal_plan_templates.id)`.mapWith(Number),
      })
      .from(mealPlanTemplates)
      .where(eq(mealPlanTemplates.ownerUserId, userId))
      .orderBy(mealPlanTemplates.createdAt);
  }

  async countUserPrivateTemplates(userId: number): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`COUNT(*)`.mapWith(Number) })
      .from(mealPlanTemplates)
      .where(eq(mealPlanTemplates.ownerUserId, userId));
    return row?.count ?? 0;
  }

  async createGlobalTemplate(data: { name: string; season?: string; description?: string; createdBy: number }): Promise<MealPlanTemplate> {
    const [row] = await db
      .insert(mealPlanTemplates)
      .values({
        name: data.name,
        description: data.description ?? null,
        season: data.season ?? null,
        status: "draft",
        createdBy: data.createdBy,
        ownerUserId: null,
        isDefault: false,
        isPremium: false,
      })
      .returning();
    return row;
  }

  async createPrivateTemplate(userId: number, data: { name: string; season?: string; description?: string }): Promise<MealPlanTemplate> {
    const [row] = await db
      .insert(mealPlanTemplates)
      .values({
        name: data.name,
        description: data.description ?? null,
        season: data.season ?? null,
        status: "draft",
        createdBy: userId,
        ownerUserId: userId,
        isDefault: false,
        isPremium: false,
      })
      .returning();
    return row;
  }

  async updateTemplateMetadata(id: string, data: Partial<{ name: string; season: string; description: string }>): Promise<MealPlanTemplate> {
    const [row] = await db
      .update(mealPlanTemplates)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(mealPlanTemplates.id, id))
      .returning();
    return row;
  }

  async setGlobalTemplateStatus(id: string, status: "draft" | "published" | "archived", publishedAt?: Date | null): Promise<MealPlanTemplate> {
    const updateData: Partial<MealPlanTemplate> = { status, updatedAt: new Date() };
    if (publishedAt !== undefined) updateData.publishedAt = publishedAt;
    const [row] = await db
      .update(mealPlanTemplates)
      .set(updateData)
      .where(and(eq(mealPlanTemplates.id, id), isNull(mealPlanTemplates.ownerUserId)))
      .returning();
    return row;
  }

  async deletePrivateTemplate(id: string, userId: number): Promise<void> {
    const [row] = await db
      .select()
      .from(mealPlanTemplates)
      .where(and(eq(mealPlanTemplates.id, id), eq(mealPlanTemplates.ownerUserId, userId)))
      .limit(1);
    if (!row) throw new Error("Template not found or not owned by user");
    await db.delete(mealPlanTemplates).where(eq(mealPlanTemplates.id, id));
  }

  async snapshotPlannerToTemplate(templateId: string, userId: number): Promise<{ itemCount: number }> {
    const weeks = await this.getPlannerWeeks(userId);
    const newItems: { templateId: string; weekNumber: number; dayOfWeek: number; mealSlot: string; mealId: number }[] = [];

    for (const week of weeks) {
      const days = await this.getPlannerDays(week.id);
      for (const day of days) {
        const entries = await this.getPlannerEntriesForDay(day.id);
        for (const entry of entries) {
          if (entry.isDrink) continue;
          const templateDay = day.dayOfWeek === 0 ? 7 : day.dayOfWeek;
          newItems.push({
            templateId,
            weekNumber: week.weekNumber,
            dayOfWeek: templateDay,
            mealSlot: entry.mealType,
            mealId: entry.mealId,
          });
        }
      }
    }

    await db.transaction(async (tx) => {
      await tx.delete(mealPlanTemplateItems).where(eq(mealPlanTemplateItems.templateId, templateId));
      if (newItems.length > 0) {
        await tx.insert(mealPlanTemplateItems).values(newItems);
      }
      await tx.update(mealPlanTemplates).set({ updatedAt: new Date() }).where(eq(mealPlanTemplates.id, templateId));
    });

    return { itemCount: newItems.length };
  }

  async snapshotWeekToTemplate(templateId: string, weekId: number): Promise<{ itemCount: number }> {
    const days = await this.getPlannerDays(weekId);
    const seenSlots = new Set<string>();
    const newItems: { templateId: string; weekNumber: number; dayOfWeek: number; mealSlot: string; mealId: number }[] = [];
    for (const day of days) {
      const entries = await this.getPlannerEntriesForDay(day.id);
      for (const entry of entries) {
        if (entry.isDrink || entry.audience !== "adult") continue;
        const templateDay = day.dayOfWeek === 0 ? 7 : day.dayOfWeek;
        const slotKey = `${templateDay}:${entry.mealType}`;
        if (seenSlots.has(slotKey)) continue;
        seenSlots.add(slotKey);
        newItems.push({ templateId, weekNumber: 1, dayOfWeek: templateDay, mealSlot: entry.mealType, mealId: entry.mealId });
      }
    }
    await db.transaction(async (tx) => {
      await tx.delete(mealPlanTemplateItems).where(eq(mealPlanTemplateItems.templateId, templateId));
      if (newItems.length > 0) await tx.insert(mealPlanTemplateItems).values(newItems);
      await tx.update(mealPlanTemplates).set({ updatedAt: new Date() }).where(eq(mealPlanTemplates.id, templateId));
    });
    return { itemCount: newItems.length };
  }

  async applyWeekTemplate(templateId: string, targetWeekId: number, mode: "replace" | "keep", userId?: number): Promise<{ createdCount: number; updatedCount: number; skippedCount: number }> {
    const items = await db.select().from(mealPlanTemplateItems)
      .where(and(eq(mealPlanTemplateItems.templateId, templateId), eq(mealPlanTemplateItems.weekNumber, 1)));
    const days = await this.getPlannerDays(targetWeekId);
    const dayMap = new Map(days.map(d => [d.dayOfWeek === 0 ? 7 : d.dayOfWeek, d.id]));

    // SYSTEM-PATH PROFILE COMPLIANCE GATE: week-template apply places THA-chosen meals.
    // Resolved once; inactive (skipped) for unrestricted users so behaviour is unchanged.
    const complianceCtx = userId != null ? await resolvePlannerComplianceContext(this, userId) : null;
    const complianceActive = complianceCtx != null && isComplianceActive(complianceCtx);

    let createdCount = 0; let updatedCount = 0; let skippedCount = 0;
    for (const item of items) {
      const dayId = dayMap.get(item.dayOfWeek);
      if (!dayId) continue;
      // Skip non-compliant meals; preserve existing compliant imports.
      if (complianceActive && complianceCtx) {
        const meal = await this.getMeal(item.mealId);
        const result = meal ? isMealCompliantForUser(meal, complianceCtx) : { compliant: false, reason: "meal-not-found" };
        if (!result.compliant) { skippedCount++; continue; }
      }
      const [existing] = await db.select().from(plannerEntries)
        .where(and(eq(plannerEntries.dayId, dayId), eq(plannerEntries.mealType, item.mealSlot), eq(plannerEntries.audience, "adult")))
        .limit(1);
      if (mode === "keep" && existing) continue;
      await this.upsertPlannerEntry(dayId, item.mealSlot, "adult", item.mealId);
      existing ? updatedCount++ : createdCount++;
    }
    return { createdCount, updatedCount, skippedCount };
  }

  async importTemplateItems(
    userId: number,
    templateId: string,
    scope: { type: "all" | "week" | "day" | "meal"; weekNumber?: number; dayOfWeek?: number; mealSlot?: string },
    mode: "replace" | "keep"
  ): Promise<{ createdCount: number; updatedCount: number; skippedCount: number }> {
    let items = await db
      .select()
      .from(mealPlanTemplateItems)
      .where(eq(mealPlanTemplateItems.templateId, templateId));

    if (scope.type === "week" && scope.weekNumber !== undefined) {
      items = items.filter(i => i.weekNumber === scope.weekNumber);
    } else if (scope.type === "day" && scope.weekNumber !== undefined && scope.dayOfWeek !== undefined) {
      items = items.filter(i => i.weekNumber === scope.weekNumber && i.dayOfWeek === scope.dayOfWeek);
    } else if (scope.type === "meal" && scope.weekNumber !== undefined && scope.dayOfWeek !== undefined && scope.mealSlot) {
      items = items.filter(i => i.weekNumber === scope.weekNumber && i.dayOfWeek === scope.dayOfWeek && i.mealSlot === scope.mealSlot);
    }

    const weeks = await this.createPlannerWeeks(userId);
    const weekMap = new Map<number, number>();
    for (const week of weeks) weekMap.set(week.weekNumber, week.id);

    const allDayIds: number[] = [];
    const dayIdMap = new Map<string, number>();
    for (const week of weeks) {
      const days = await this.getPlannerDays(week.id);
      for (const day of days) {
        dayIdMap.set(`${week.weekNumber}:${day.dayOfWeek}`, day.id);
        allDayIds.push(day.id);
      }
    }

    const existingEntries = await this.getPlannerEntriesByDayIds(allDayIds);
    const occupiedSlots = new Set(existingEntries.map(e => `${e.dayId}:${e.mealType}:${e.audience}`));

    // SYSTEM-PATH PROFILE COMPLIANCE GATE: template import places THA-chosen meals.
    // Resolved once; inactive (skipped) for unrestricted users so behaviour is unchanged.
    const complianceCtx = await resolvePlannerComplianceContext(this, userId);
    const complianceActive = isComplianceActive(complianceCtx);

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const item of items) {
      const plannerDay = item.dayOfWeek % 7;
      const dayId = dayIdMap.get(`${item.weekNumber}:${plannerDay}`);
      if (dayId === undefined) { skippedCount++; continue; }

      const slotKey = `${dayId}:${item.mealSlot}:adult`;
      const hasExisting = occupiedSlots.has(slotKey);

      if (mode === "keep" && hasExisting) { skippedCount++; continue; }

      // Skip non-compliant meals; preserve existing compliant imports.
      if (complianceActive) {
        const meal = await this.getMeal(item.mealId);
        const result = meal ? isMealCompliantForUser(meal, complianceCtx) : { compliant: false, reason: "meal-not-found" };
        if (!result.compliant) { skippedCount++; continue; }
      }

      await this.upsertPlannerEntry(dayId, item.mealSlot, "adult", item.mealId);

      if (hasExisting) {
        updatedCount++;
      } else {
        createdCount++;
        occupiedSlots.add(slotKey);
      }
    }

    return { createdCount, updatedCount, skippedCount };
  }

  async getMealsExport(source: "web" | "custom" | "all" = "all"): Promise<{ id: number; name: string; mealSourceType: string; sourceUrl: string | null; userId: number; createdAt: Date }[]> {
    const base = db
      .select({
        id: meals.id,
        name: meals.name,
        mealSourceType: meals.mealSourceType,
        sourceUrl: meals.sourceUrl,
        userId: meals.userId,
        createdAt: meals.createdAt,
      })
      .from(meals);

    if (source === "web") {
      return base.where(isNotNull(meals.sourceUrl)).orderBy(meals.id);
    }
    if (source === "custom") {
      return base.where(and(isNull(meals.sourceUrl), eq(meals.isSystemMeal, false))).orderBy(meals.id);
    }
    return base.orderBy(meals.id);
  }

  // ── Template Sharing ─────────────────────────────────────────────────────────

  async sharePlanTemplate(templateId: string, userId: number): Promise<string> {
    const [row] = await db
      .select()
      .from(mealPlanTemplates)
      .where(and(eq(mealPlanTemplates.id, templateId), eq(mealPlanTemplates.ownerUserId, userId)))
      .limit(1);
    if (!row) throw new Error("Template not found or not owned by user");

    const token = row.shareToken ?? crypto.randomUUID();
    await db
      .update(mealPlanTemplates)
      .set({ shareToken: token, visibility: "shared", updatedAt: new Date() })
      .where(eq(mealPlanTemplates.id, templateId));
    return token;
  }

  async unsharePlanTemplate(templateId: string, userId: number): Promise<void> {
    const [row] = await db
      .select()
      .from(mealPlanTemplates)
      .where(and(eq(mealPlanTemplates.id, templateId), eq(mealPlanTemplates.ownerUserId, userId)))
      .limit(1);
    if (!row) throw new Error("Template not found or not owned by user");

    await db
      .update(mealPlanTemplates)
      .set({ shareToken: null, visibility: "private", updatedAt: new Date() })
      .where(eq(mealPlanTemplates.id, templateId));
  }

  async getSharedTemplate(token: string): Promise<{ template: MealPlanTemplate; items: MealPlanTemplateItem[] } | null> {
    const [template] = await db
      .select()
      .from(mealPlanTemplates)
      .where(and(eq(mealPlanTemplates.shareToken, token), eq(mealPlanTemplates.visibility, "shared")))
      .limit(1);
    if (!template) return null;

    const items = await db
      .select()
      .from(mealPlanTemplateItems)
      .where(eq(mealPlanTemplateItems.templateId, template.id));

    return { template, items };
  }

  async countSharedTemplates(userId: number): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(mealPlanTemplates)
      .where(and(eq(mealPlanTemplates.ownerUserId, userId), eq(mealPlanTemplates.visibility, "shared")));
    return rows[0]?.count ?? 0;
  }

  // ── Admin User Management ────────────────────────────────────────────────────

  async searchUsers(query: string, limit: number, offset: number): Promise<{ users: SafeUser[]; total: number }> {
    const safeFields = {
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      role: users.role,
      subscriptionTier: users.subscriptionTier,
      subscriptionStatus: users.subscriptionStatus,
      createdAt: users.createdAt,
      lastLoginAt: users.lastLoginAt,
    };

    let baseQuery = db.select(safeFields).from(users);
    let countQuery = db.select({ count: sql<number>`COUNT(*)`.mapWith(Number) }).from(users);

    if (query) {
      const pattern = `%${query}%`;
      const condition = sql`(${users.username} ILIKE ${pattern} OR ${users.displayName} ILIKE ${pattern})`;
      baseQuery = baseQuery.where(condition) as typeof baseQuery;
      countQuery = countQuery.where(condition) as typeof countQuery;
    }

    const [rows, [{ count }]] = await Promise.all([
      baseQuery.orderBy(sql`${users.id} DESC`).limit(limit).offset(offset),
      countQuery,
    ]);

    return { users: rows, total: count };
  }

  async setUserSubscriptionTier(userId: number, tier: "free" | "premium" | "friends_family"): Promise<SafeUser> {
    const [updated] = await db
      .update(users)
      .set({ subscriptionTier: tier })
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        username: users.username,
        displayName: users.displayName,
        role: users.role,
        subscriptionTier: users.subscriptionTier,
        subscriptionStatus: users.subscriptionStatus,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
      });
    if (!updated) throw new Error(`User ${userId} not found`);
    return updated;
  }

  async updateLastLoginAt(userId: number): Promise<void> {
    await db
      .update(users)
      .set({ lastLoginAt: new Date() })
      .where(eq(users.id, userId));
  }

  async createAuditLog(entry: { adminUserId: number; action: string; targetUserId?: number; metadata?: object }): Promise<void> {
    await db.insert(adminAuditLog).values({
      adminUserId: entry.adminUserId,
      action: entry.action,
      targetUserId: entry.targetUserId ?? null,
      metadata: entry.metadata ?? null,
    });
  }

  // ── Pantry Staples ──────────────────────────────────────────────────────────
  async getPantryItems(userId: number): Promise<UserPantryItem[]> {
    const householdId = await getHouseholdForUser(userId);
    return db
      .select()
      .from(userPantryItems)
      .where(and(eq(userPantryItems.householdId, householdId), eq(userPantryItems.isDeleted, false)))
      .orderBy(userPantryItems.sortOrder, userPantryItems.createdAt);
  }

  async addPantryItem(userId: number, ingredient: string, category: string, notes?: string, displayName?: string, isDefault?: boolean, needQuantityValue?: number | null, needUnit?: string | null): Promise<UserPantryItem> {
    const householdId = await getHouseholdForUser(userId);
    const ingredientKey = normalizeIngredientKey(ingredient);
    const [item] = await db
      .insert(userPantryItems)
      .values({
        userId,
        householdId,
        ingredientKey,
        displayName: displayName ?? ingredient,
        category,
        notes: notes ?? null,
        isDefault: isDefault ?? false,
        isDeleted: false,
        needQuantityValue: needQuantityValue ?? null,
        needUnit: needUnit ?? null,
      })
      .returning();
    return item;
  }

  async updatePantryItemQuantity(userId: number, id: number, needQuantityValue: number | null, needUnit: string | null): Promise<UserPantryItem | null> {
    const householdId = await getHouseholdForUser(userId);
    const [updated] = await db
      .update(userPantryItems)
      .set({ needQuantityValue, needUnit })
      .where(and(eq(userPantryItems.id, id), eq(userPantryItems.householdId, householdId), eq(userPantryItems.isDeleted, false)))
      .returning();
    return updated ?? null;
  }

  // LARDER1 §4 — move a staple to a different storage location (its physical
  // place in the room). Writes only the `category` field of the SAME canonical
  // record — no delete, no re-insert, so the record's id, history and need-state
  // are preserved and no duplicate is ever created. The six-value category set is
  // validated at the route (Zod) and enforced by the DB CHECK constraint.
  async updatePantryItemCategory(userId: number, id: number, category: string): Promise<UserPantryItem | null> {
    const householdId = await getHouseholdForUser(userId);
    const [updated] = await db
      .update(userPantryItems)
      .set({ category })
      .where(and(eq(userPantryItems.id, id), eq(userPantryItems.householdId, householdId), eq(userPantryItems.isDeleted, false)))
      .returning();
    return updated ?? null;
  }

  // LARDER1 §4.3 — put a staple back after it was taken out of the Larder.
  // Clears the soft-delete flag on the SAME record, so Undo restores exactly the
  // item that was binned (not a fresh copy). The partial unique index
  // (…_active_unique, WHERE is_deleted = FALSE) means a restore can, in the rare
  // case where an identically-keyed active staple already exists, raise a unique
  // violation; the route surfaces that as `already_exists` (the staple is already
  // back), never as data loss.
  async restorePantryItem(userId: number, id: number): Promise<UserPantryItem | null> {
    const householdId = await getHouseholdForUser(userId);
    const [updated] = await db
      .update(userPantryItems)
      .set({ isDeleted: false })
      .where(and(eq(userPantryItems.id, id), eq(userPantryItems.householdId, householdId)))
      .returning();
    return updated ?? null;
  }

  // LARDER1 §4.2 — take a staple out of the Larder. A soft-delete for EVERY
  // staple (default or household-authored), never a hard delete: "removing a
  // staple is a soft-delete, and the household can put it back" (LARDER1 §4).
  // The row is hidden from getPantryItems (which filters is_deleted = false) and
  // restored by restorePantryItem, so the explicit Bin gesture is always
  // reversible. Previously household-authored items were destroyed here, which
  // made Undo impossible for exactly the items the household cares most about.
  async deletePantryItem(userId: number, id: number): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    await db
      .update(userPantryItems)
      .set({ isDeleted: true })
      .where(and(eq(userPantryItems.id, id), eq(userPantryItems.householdId, householdId)));
  }

  async seedDefaultHouseholdItems(userId: number): Promise<void> {
    let householdId: number;
    try {
      householdId = await getHouseholdForUser(userId);
    } catch {
      console.warn(`[Pantry Seed] No household for user ${userId}, skipping household seed`);
      return;
    }
    const defaults = [
      "Toilet roll", "Kitchen roll", "Tissues", "Washing up liquid",
      "Dishwasher tablets", "Laundry detergent", "Fabric conditioner",
      "Bin bags", "Food bags / freezer bags", "Cling film",
      "Baking paper", "Aluminium foil", "Sponges / scourers",
      "Multi-surface cleaner", "Bleach", "Hand soap",
      "Shower gel", "Shampoo", "Toothpaste",
    ];
    for (const name of defaults) {
      const ingredientKey = normalizeIngredientKey(name);
      try {
        await db
          .insert(userPantryItems)
          .values({
            userId,
            householdId,
            ingredientKey,
            displayName: name,
            category: "household",
            isDefault: true,
            isDeleted: false,
          })
          .onConflictDoNothing();
      } catch {
        // skip duplicates silently
      }
    }
  }

  async seedDefaultFoodPantryItems(userId: number): Promise<void> {
    let householdId: number;
    try {
      householdId = await getHouseholdForUser(userId);
    } catch {
      console.warn(`[Pantry Seed] No household for user ${userId}, skipping food pantry seed`);
      return;
    }
    const defaults: { name: string; category: "larder" | "fridge" | "freezer" | "household" | "fruit" | "pet"; sortOrder: number }[] = [
      // FRIDGE
      { name: "Milk", category: "fridge", sortOrder: 0 },
      { name: "Butter", category: "fridge", sortOrder: 1 },
      { name: "Eggs", category: "fridge", sortOrder: 2 },
      { name: "Cheese", category: "fridge", sortOrder: 3 },
      { name: "Greek yogurt", category: "fridge", sortOrder: 4 },
      { name: "Plain yogurt", category: "fridge", sortOrder: 5 },
      { name: "Double cream", category: "fridge", sortOrder: 6 },
      { name: "Sour cream", category: "fridge", sortOrder: 7 },
      { name: "Mayonnaise", category: "fridge", sortOrder: 8 },
      { name: "Mustard", category: "fridge", sortOrder: 9 },
      { name: "Ketchup", category: "fridge", sortOrder: 10 },
      // FREEZER
      { name: "Frozen peas", category: "freezer", sortOrder: 0 },
      { name: "Frozen sweetcorn", category: "freezer", sortOrder: 1 },
      { name: "Frozen berries", category: "freezer", sortOrder: 2 },
      { name: "Frozen spinach", category: "freezer", sortOrder: 3 },
      { name: "Frozen mixed vegetables", category: "freezer", sortOrder: 4 },
      { name: "Frozen chips", category: "freezer", sortOrder: 5 },
      { name: "Frozen bread", category: "freezer", sortOrder: 6 },
      { name: "Ice cubes", category: "freezer", sortOrder: 7 },
      // LARDER — BASICS
      { name: "Olive oil", category: "larder", sortOrder: 0 },
      { name: "Vegetable oil", category: "larder", sortOrder: 1 },
      { name: "Apple cider vinegar", category: "larder", sortOrder: 2 },
      { name: "Balsamic vinegar", category: "larder", sortOrder: 3 },
      { name: "White wine vinegar", category: "larder", sortOrder: 4 },
      { name: "Soy sauce", category: "larder", sortOrder: 5 },
      { name: "Worcestershire sauce", category: "larder", sortOrder: 6 },
      { name: "Stock cubes", category: "larder", sortOrder: 7 },
      { name: "Tinned chopped tomatoes", category: "larder", sortOrder: 8 },
      { name: "Passata", category: "larder", sortOrder: 9 },
      { name: "Tomato puree", category: "larder", sortOrder: 10 },
      { name: "Tinned baked beans", category: "larder", sortOrder: 11 },
      { name: "Tinned chickpeas", category: "larder", sortOrder: 12 },
      { name: "Tinned kidney beans", category: "larder", sortOrder: 13 },
      { name: "Tinned lentils", category: "larder", sortOrder: 14 },
      { name: "Tuna tins", category: "larder", sortOrder: 15 },
      { name: "Rice (basmati)", category: "larder", sortOrder: 16 },
      { name: "Pasta (dried)", category: "larder", sortOrder: 17 },
      { name: "Couscous", category: "larder", sortOrder: 18 },
      { name: "Oats", category: "larder", sortOrder: 19 },
      { name: "Flour — plain", category: "larder", sortOrder: 20 },
      { name: "Flour — self-raising", category: "larder", sortOrder: 21 },
      { name: "Flour — bread flour", category: "larder", sortOrder: 22 },
      { name: "Baking powder", category: "larder", sortOrder: 23 },
      { name: "Bicarbonate of soda", category: "larder", sortOrder: 24 },
      { name: "Yeast (dried)", category: "larder", sortOrder: 25 },
      { name: "Sugar (granulated)", category: "larder", sortOrder: 26 },
      { name: "Brown sugar", category: "larder", sortOrder: 27 },
      { name: "Honey", category: "larder", sortOrder: 28 },
      { name: "Peanut butter", category: "larder", sortOrder: 29 },
      { name: "Jam", category: "larder", sortOrder: 30 },
      { name: "Cornflour", category: "larder", sortOrder: 31 },
      { name: "Breadcrumbs", category: "larder", sortOrder: 32 },
      { name: "Cocoa powder", category: "larder", sortOrder: 33 },
      { name: "Vanilla extract", category: "larder", sortOrder: 34 },
      // LARDER — SPICES & HERBS (sortOrder 100+ to group together)
      { name: "Salt", category: "larder", sortOrder: 100 },
      { name: "Black pepper", category: "larder", sortOrder: 101 },
      { name: "Chilli flakes", category: "larder", sortOrder: 102 },
      { name: "Paprika", category: "larder", sortOrder: 103 },
      { name: "Smoked paprika", category: "larder", sortOrder: 104 },
      { name: "Ground cumin", category: "larder", sortOrder: 105 },
      { name: "Ground coriander", category: "larder", sortOrder: 106 },
      { name: "Turmeric", category: "larder", sortOrder: 107 },
      { name: "Curry powder", category: "larder", sortOrder: 108 },
      { name: "Garam masala", category: "larder", sortOrder: 109 },
      { name: "Cinnamon", category: "larder", sortOrder: 110 },
      { name: "Nutmeg", category: "larder", sortOrder: 111 },
      { name: "Mixed herbs", category: "larder", sortOrder: 112 },
      { name: "Oregano", category: "larder", sortOrder: 113 },
      { name: "Basil (dried)", category: "larder", sortOrder: 114 },
      { name: "Thyme (dried)", category: "larder", sortOrder: 115 },
      { name: "Rosemary (dried)", category: "larder", sortOrder: 116 },
      { name: "Garlic granules", category: "larder", sortOrder: 117 },
      { name: "Onion granules", category: "larder", sortOrder: 118 },
      { name: "Ground ginger", category: "larder", sortOrder: 119 },
      // FRUIT
      // Apples
      { name: "Gala apple", category: "fruit", sortOrder: 0 },
      { name: "Braeburn apple", category: "fruit", sortOrder: 1 },
      { name: "Granny Smith apple", category: "fruit", sortOrder: 2 },
      { name: "Pink Lady apple", category: "fruit", sortOrder: 3 },
      { name: "Fuji apple", category: "fruit", sortOrder: 4 },
      { name: "Cox apple", category: "fruit", sortOrder: 5 },
      // Berries
      { name: "Strawberries", category: "fruit", sortOrder: 10 },
      { name: "Blueberries", category: "fruit", sortOrder: 11 },
      { name: "Raspberries", category: "fruit", sortOrder: 12 },
      { name: "Blackberries", category: "fruit", sortOrder: 13 },
      { name: "Cherries", category: "fruit", sortOrder: 14 },
      { name: "Cranberries", category: "fruit", sortOrder: 15 },
      { name: "Redcurrants", category: "fruit", sortOrder: 16 },
      { name: "Blackcurrants", category: "fruit", sortOrder: 17 },
      { name: "Gooseberries", category: "fruit", sortOrder: 18 },
      // Citrus
      { name: "Orange", category: "fruit", sortOrder: 20 },
      { name: "Clementine", category: "fruit", sortOrder: 21 },
      { name: "Lemon", category: "fruit", sortOrder: 22 },
      { name: "Lime", category: "fruit", sortOrder: 23 },
      { name: "Grapefruit", category: "fruit", sortOrder: 24 },
      { name: "Satsuma", category: "fruit", sortOrder: 25 },
      // Tropical
      { name: "Banana", category: "fruit", sortOrder: 30 },
      { name: "Mango", category: "fruit", sortOrder: 31 },
      { name: "Pineapple", category: "fruit", sortOrder: 32 },
      { name: "Kiwi", category: "fruit", sortOrder: 33 },
      { name: "Papaya", category: "fruit", sortOrder: 34 },
      { name: "Passion fruit", category: "fruit", sortOrder: 35 },
      // Stone fruit
      { name: "Peach", category: "fruit", sortOrder: 40 },
      { name: "Nectarine", category: "fruit", sortOrder: 41 },
      { name: "Plum", category: "fruit", sortOrder: 42 },
      { name: "Apricot", category: "fruit", sortOrder: 43 },
      // Other
      { name: "Red grapes", category: "fruit", sortOrder: 50 },
      { name: "White grapes", category: "fruit", sortOrder: 51 },
      { name: "Pear", category: "fruit", sortOrder: 52 },
      { name: "Cantaloupe melon", category: "fruit", sortOrder: 53 },
    ];
    for (const { name, category, sortOrder } of defaults) {
      const ingredientKey = normalizeIngredientKey(name);
      try {
        await db
          .insert(userPantryItems)
          .values({
            userId,
            householdId,
            ingredientKey,
            displayName: name,
            category,
            isDefault: true,
            isDeleted: false,
            sortOrder,
          })
          .onConflictDoNothing();
      } catch {
        // skip duplicates silently
      }
    }
  }

  async syncAllPantryDefaults(): Promise<void> {
    // Find the owner user for every household. We only need one representative
    // user per household — the owner is always present.
    const owners = await db
      .select({ userId: householdMembers.userId })
      .from(householdMembers)
      .where(and(eq(householdMembers.role, "owner"), eq(householdMembers.status, "active")));

    let count = 0;
    for (const { userId } of owners) {
      try {
        await this.seedDefaultFoodPantryItems(userId);
        await this.seedDefaultHouseholdItems(userId);
        count++;
      } catch (err) {
        console.warn(`[Pantry Sync] Failed for user ${userId}:`, err);
      }
    }
    console.log(`[Pantry Sync] Synced defaults for ${count} household(s)`);
  }

  // ── Shopping List Extras ──────────────────────────────────────────────────
  async getShoppingListExtras(userId: number): Promise<ShoppingListExtra[]> {
    const householdId = await getHouseholdForUser(userId);
    return db
      .select()
      .from(shoppingListExtras)
      .where(eq(shoppingListExtras.householdId, householdId))
      .orderBy(shoppingListExtras.createdAt);
  }

  async addShoppingListExtra(userId: number, name: string, category = "household", alwaysAdd = false): Promise<ShoppingListExtra> {
    const householdId = await getHouseholdForUser(userId);
    const [item] = await db
      .insert(shoppingListExtras)
      .values({ userId, householdId, name, category, alwaysAdd, inBasket: true })
      .returning();
    return item;
  }

  async updateShoppingListExtra(userId: number, id: number, fields: { alwaysAdd?: boolean; inBasket?: boolean }): Promise<ShoppingListExtra | undefined> {
    const householdId = await getHouseholdForUser(userId);
    const updates: Partial<typeof shoppingListExtras.$inferInsert> = {};
    if (fields.alwaysAdd !== undefined) updates.alwaysAdd = fields.alwaysAdd;
    if (fields.inBasket !== undefined) updates.inBasket = fields.inBasket;
    if (Object.keys(updates).length === 0) return undefined;
    const [result] = await db
      .update(shoppingListExtras)
      .set(updates)
      .where(and(eq(shoppingListExtras.id, id), eq(shoppingListExtras.householdId, householdId)))
      .returning();
    return result;
  }

  async deleteShoppingListExtra(userId: number, id: number): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    await db
      .delete(shoppingListExtras)
      .where(and(eq(shoppingListExtras.id, id), eq(shoppingListExtras.householdId, householdId)));
  }

  // ── Meal Pairings ─────────────────────────────────────────────────────────
  async getMealPairings(mealId: number): Promise<{ pairing: MealPairing; meal: Meal }[]> {
    const rows = await db
      .select({ pairing: mealPairings, meal: meals })
      .from(mealPairings)
      .innerJoin(meals, eq(mealPairings.suggestedMealId, meals.id))
      .where(eq(mealPairings.baseMealId, mealId))
      .orderBy(sql`${mealPairings.priority} DESC`);
    return rows;
  }

  async addMealPairing(data: InsertMealPairing): Promise<MealPairing> {
    const [pairing] = await db.insert(mealPairings).values(data).returning();
    return pairing;
  }

  async deleteMealPairing(id: number): Promise<MealPairing | undefined> {
    const [deleted] = await db.delete(mealPairings).where(eq(mealPairings.id, id)).returning();
    return deleted;
  }

  // ── Ingredient Products (THA Picks) ────────────────────────────────────────

  async getIngredientProductsForKeys(keys: string[]): Promise<IngredientProduct[]> {
    if (keys.length === 0) return [];
    return db
      .select()
      .from(ingredientProducts)
      .where(and(eq(ingredientProducts.isActive, true), inArray(ingredientProducts.ingredientKey, keys)))
      .orderBy(sql`${ingredientProducts.priority} DESC`);
  }

  async getAllActiveIngredientProducts(): Promise<IngredientProduct[]> {
    return db
      .select()
      .from(ingredientProducts)
      .where(eq(ingredientProducts.isActive, true))
      .orderBy(sql`${ingredientProducts.priority} DESC`);
  }

  async searchIngredientProducts(query: string): Promise<IngredientProduct[]> {
    if (!query.trim()) {
      return db.select().from(ingredientProducts).orderBy(sql`${ingredientProducts.priority} DESC`);
    }
    const pattern = `%${query}%`;
    return db
      .select()
      .from(ingredientProducts)
      .where(sql`${ingredientProducts.ingredientKey} ILIKE ${pattern} OR ${ingredientProducts.productName} ILIKE ${pattern}`)
      .orderBy(sql`${ingredientProducts.priority} DESC`);
  }

  async createIngredientProduct(data: InsertIngredientProduct): Promise<IngredientProduct> {
    const [row] = await db.insert(ingredientProducts).values(data).returning();
    return row;
  }

  async updateIngredientProduct(id: number, data: Partial<InsertIngredientProduct>): Promise<IngredientProduct | undefined> {
    const [row] = await db.update(ingredientProducts).set(data).where(eq(ingredientProducts.id, id)).returning();
    return row;
  }

  async deactivateIngredientProduct(id: number): Promise<void> {
    await db.update(ingredientProducts).set({ isActive: false }).where(eq(ingredientProducts.id, id));
  }

  // ── Household System ────────────────────────────────────────────────────────

  async getHouseholdByUser(userId: number): Promise<{ household: Household; members: HouseholdMember[] } | null> {
    const member = await db.query.householdMembers.findFirst({
      where: and(
        eq(householdMembers.userId, userId),
        eq(householdMembers.status, "active")
      ),
    });
    if (!member) return null;

    const household = await db.query.households.findFirst({
      where: eq(households.id, member.householdId),
    });
    if (!household) return null;

    const members = await db.query.householdMembers.findMany({
      where: and(
        eq(householdMembers.householdId, household.id),
        eq(householdMembers.status, "active")
      ),
    });

    return { household, members };
  }

  async getUserHouseholdRole(userId: number): Promise<string | null> {
    const member = await db.query.householdMembers.findFirst({
      where: and(
        eq(householdMembers.userId, userId),
        eq(householdMembers.status, "active")
      ),
    });
    return member?.role ?? null;
  }

  private async generateUniqueInviteCode(): Promise<string> {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = "";
      for (let i = 0; i < 8; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
      const existing = await db.query.households.findFirst({
        where: eq(households.inviteCode, code),
      });
      if (!existing) return code;
    }
    throw new Error("Failed to generate unique invite code after 20 attempts");
  }

  /**
   * CONV1 P5 / SCH-1: `timeZone` is the household's IANA zone, detected by the
   * device at signup (HT12 — the client may detect the zone; it may never decide
   * the day). It is OPTIONAL and stays NULL when absent or unrecognised: NULL is
   * the honest "THA has not been told", and is never silently replaced by the
   * declared default (CP8). An unknown id is dropped rather than stored, so a
   * malformed zone can never become a household's civil frame.
   */
  async createHouseholdForUser(userId: number, name: string, timeZone?: string | null): Promise<Household> {
    const inviteCode = await this.generateUniqueInviteCode();
    let createdHousehold: Household;
    await db.transaction(async (tx) => {
      const [hh] = await tx.insert(households).values({
        name,
        inviteCode,
        createdByUserId: userId,
        timeZone: isKnownZone(timeZone) ? timeZone : null,
      }).returning();
      createdHousehold = hh;
      await tx.insert(householdMembers).values({
        householdId: hh.id,
        userId,
        role: "owner",
        status: "active",
        joinedAt: new Date(),
      });
      await this.ensureEaterForMemberTx(tx, hh.id, userId);
    });
    return createdHousehold!;
  }

  async getHouseholdWithMembers(householdId: number): Promise<{
    household: Household;
    members: { member: HouseholdMember; user: { id: number; displayName: string | null; username: string } }[];
  }> {
    const household = await db.query.households.findFirst({
      where: eq(households.id, householdId),
    });
    if (!household) throw new Error("Household not found");

    const activeMembers = await db.query.householdMembers.findMany({
      where: and(
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.status, "active")
      ),
    });

    const members = await Promise.all(
      activeMembers.map(async (member) => {
        const fullUser = await db.query.users.findFirst({
          where: eq(users.id, member.userId),
        });
        const user = {
          id: fullUser!.id,
          displayName: fullUser!.displayName ?? null,
          username: fullUser!.username,
        };
        return { member, user };
      })
    );

    return { household, members };
  }

  async findHouseholdByInviteCode(inviteCode: string): Promise<Household | null> {
    const code = inviteCode.trim().toLowerCase();
    const household = await db.query.households.findFirst({
      where: sql`lower(${households.inviteCode}) = ${code}`,
    });
    return household ?? null;
  }

  async joinHousehold(userId: number, inviteCode: string): Promise<{ household: Household; role: string }> {
    const target = await this.findHouseholdByInviteCode(inviteCode);
    if (!target) throw new Error("INVALID_CODE");

    let result: { household: Household; role: string };

    await db.transaction(async (tx) => {
      const currentActive = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.userId, userId),
          eq(householdMembers.status, "active")
        ),
      });

      if (currentActive && currentActive.householdId === target.id) {
        throw new Error("ALREADY_IN_HOUSEHOLD");
      }

      if (currentActive) {
        await tx.update(householdMembers)
          .set({ status: "left", leftAt: new Date() })
          .where(eq(householdMembers.id, currentActive.id));
      }

      const existingRow = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.householdId, target.id),
          eq(householdMembers.userId, userId)
        ),
      });

      if (existingRow) {
        await tx.update(householdMembers)
          .set({ status: "active", role: "member", leftAt: null, joinedAt: new Date() })
          .where(eq(householdMembers.id, existingRow.id));
      } else {
        await tx.insert(householdMembers).values({
          householdId: target.id,
          userId,
          role: "member",
          status: "active",
          joinedAt: new Date(),
        });
      }

      // CONV1 P4 (WRITE-3): membership event creates the eater row. A rejoining
      // member keeps their original row (the insert is a no-op on conflict); a
      // first-time joiner's declared diets travel with them from their previous
      // household's row.
      await this.ensureEaterForMemberTx(tx, target.id, userId, undefined, currentActive?.householdId);

      result = { household: target, role: "member" };
    });

    return result!;
  }

  async leaveHousehold(userId: number): Promise<Household> {
    let newHousehold: Household;

    await db.transaction(async (tx) => {
      const currentMembership = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.userId, userId),
          eq(householdMembers.status, "active")
        ),
      });
      if (!currentMembership) throw new Error("NO_ACTIVE_HOUSEHOLD");

      if (currentMembership.role === "owner") {
        const otherActives = await tx.query.householdMembers.findMany({
          where: and(
            eq(householdMembers.householdId, currentMembership.householdId),
            eq(householdMembers.status, "active")
          ),
        });
        const others = otherActives.filter(m => m.userId !== userId);
        if (others.length > 0) {
          throw new Error("OWNER_HAS_MEMBERS");
        }
      }

      await tx.update(householdMembers)
        .set({ status: "left", leftAt: new Date() })
        .where(eq(householdMembers.id, currentMembership.id));

      const inviteCode = await this.generateUniqueInviteCode();
      const [hh] = await tx.insert(households).values({
        name: "My Household",
        inviteCode,
        createdByUserId: userId,
      }).returning();
      newHousehold = hh;

      const existingRow = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.householdId, hh.id),
          eq(householdMembers.userId, userId)
        ),
      });

      if (existingRow) {
        await tx.update(householdMembers)
          .set({ status: "active", role: "owner", leftAt: null, joinedAt: new Date() })
          .where(eq(householdMembers.id, existingRow.id));
      } else {
        await tx.insert(householdMembers).values({
          householdId: hh.id,
          userId,
          role: "owner",
          status: "active",
          joinedAt: new Date(),
        });
      }

      // CONV1 P4 (WRITE-3): the leaver's new household gets their eater row now —
      // their diet declarations travel with them, on the row the household owns.
      await this.ensureEaterForMemberTx(tx, hh.id, userId, undefined, currentMembership.householdId);
    });

    return newHousehold!;
  }

  async renameHousehold(userId: number, householdId: number, name: string): Promise<Household> {
    const membership = await db.query.householdMembers.findFirst({
      where: and(
        eq(householdMembers.userId, userId),
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.status, "active")
      ),
    });
    if (!membership || membership.role !== "owner") {
      throw new Error("NOT_OWNER");
    }
    const [updated] = await db.update(households)
      .set({ name, updatedAt: new Date() })
      .where(eq(households.id, householdId))
      .returning();
    return updated;
  }

  /**
   * The correction path for the household's zone (CONV1 P5 / SCH-1).
   *
   * A detected zone is a guess by a device; the household is always believed over
   * it. This is the door that makes `households.timeZone` a fact the home states
   * rather than one THA inferred — without it, a wrong zone would be permanent and
   * the column would be a fabrication with a schema.
   *
   * Owner-only, following `renameHousehold`'s precedent for household-level facts:
   * the zone is a property of the HOME (HT4), shared by every member, so it is
   * governed like the household's other shared facts. This introduces no new
   * permission model.
   */
  async setHouseholdTimeZone(userId: number, householdId: number, timeZone: string): Promise<Household> {
    if (!isKnownZone(timeZone)) throw new Error("UNKNOWN_ZONE");
    const membership = await db.query.householdMembers.findFirst({
      where: and(
        eq(householdMembers.userId, userId),
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.status, "active")
      ),
    });
    if (!membership || membership.role !== "owner") {
      throw new Error("NOT_OWNER");
    }
    const [updated] = await db.update(households)
      .set({ timeZone, updatedAt: new Date() })
      .where(eq(households.id, householdId))
      .returning();
    return updated;
  }

  async removeHouseholdMember(actorUserId: number, targetUserId: number): Promise<{
    member: HouseholdMember; user: { id: number; displayName: string | null; username: string };
  }[]> {
    let householdId: number;

    await db.transaction(async (tx) => {
      const actorMembership = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.userId, actorUserId),
          eq(householdMembers.status, "active")
        ),
      });
      if (!actorMembership || actorMembership.role !== "owner") {
        throw new Error("NOT_OWNER");
      }
      if (actorUserId === targetUserId) {
        throw new Error("CANNOT_REMOVE_SELF");
      }

      const targetMembership = await tx.query.householdMembers.findFirst({
        where: and(
          eq(householdMembers.userId, targetUserId),
          eq(householdMembers.householdId, actorMembership.householdId),
          eq(householdMembers.status, "active")
        ),
      });
      if (!targetMembership) throw new Error("MEMBER_NOT_FOUND");

      await tx.update(householdMembers)
        .set({ status: "removed", leftAt: new Date() })
        .where(eq(householdMembers.id, targetMembership.id));

      const inviteCode = await this.generateUniqueInviteCode();
      const [newHh] = await tx.insert(households).values({
        name: "My Household",
        inviteCode,
        createdByUserId: targetUserId,
      }).returning();

      await tx.insert(householdMembers).values({
        householdId: newHh.id,
        userId: targetUserId,
        role: "owner",
        status: "active",
        joinedAt: new Date(),
      });

      // CONV1 P4 (WRITE-3): membership event creates the eater row; the removed
      // member's declared diets travel with them to their new household.
      await this.ensureEaterForMemberTx(tx, newHh.id, targetUserId, undefined, actorMembership.householdId);

      householdId = actorMembership.householdId;
    });

    const result = await this.getHouseholdWithMembers(householdId!);
    return result.members;
  }

  // ── Basket Attribution ───────────────────────────────────────────────────────

  async getShoppingListItemsWithAttribution(userId: number): Promise<ShoppingListItemWithAttribution[]> {
    const householdId = await getHouseholdForUser(userId);
    // Always order by id (insertion order) so that marking an item "already_got" / "in_basket"
    // never changes its position in the list after the query refetches.
    const items = await db.select().from(shoppingList).where(eq(shoppingList.householdId, householdId)).orderBy(shoppingList.id);
    if (items.length === 0) return [];

    // PLANNERPERF2 — these two queries both depend only on `items` (already
    // resolved above), never on each other, so they run concurrently instead of
    // paying two sequential round trips for independent data.
    const addedByIds = items.map(i => i.addedByUserId).filter((id): id is number => id != null);
    const [allSources, addedByUsers] = await Promise.all([
      db.select().from(ingredientSources).where(
        inArray(ingredientSources.shoppingListItemId, items.map(i => i.id))
      ),
      addedByIds.length > 0
        ? db.select({ id: users.id, displayName: users.displayName, username: users.username })
            .from(users).where(inArray(users.id, addedByIds))
        : Promise.resolve([]),
    ]);
    const userMap = new Map(addedByUsers.map(u => [u.id, u.displayName || u.username]));

    const sourcesByItem = new Map<number, typeof allSources>();
    for (const src of allSources) {
      if (!sourcesByItem.has(src.shoppingListItemId)) sourcesByItem.set(src.shoppingListItemId, []);
      sourcesByItem.get(src.shoppingListItemId)!.push(src);
    }

    return items.map(item => ({
      ...item,
      addedByDisplayName: item.addedByUserId ? (userMap.get(item.addedByUserId) ?? null) : null,
      sources: (sourcesByItem.get(item.id) ?? []).map(s => ({
        mealId: s.mealId,
        mealName: s.mealName,
        weekNumber: s.weekNumber ?? null,
        dayOfWeek: s.dayOfWeek ?? null,
        mealSlot: s.mealSlot ?? null,
      })),
    }));
  }

  async getBasketMealIds(userId: number): Promise<number[]> {
    const householdId = await getHouseholdForUser(userId);
    const items = await db.select({ id: shoppingList.id }).from(shoppingList).where(eq(shoppingList.householdId, householdId));
    if (items.length === 0) return [];
    const sources = await db.select({ mealId: ingredientSources.mealId }).from(ingredientSources)
      .where(inArray(ingredientSources.shoppingListItemId, items.map(i => i.id)));
    return Array.from(new Set(sources.map(s => s.mealId)));
  }

  /**
   * The AI-facing household dietary context.
   *
   * Delegates wholly to the canonical household safety resolver (SURF1B). This
   * method reads no diet table itself and re-derives nothing.
   *
   * Before SURF1B it assembled the context from `user_preferences` alone — a table
   * with no restrictions column — and so hardcoded the restriction field to an empty
   * array. Every allergen in the platform was dropped here, one call before the
   * Companion read it.
   *
   * Fail-safe: an unresolved safety context THROWS rather than returning an empty
   * context. A caller that cannot see the household's allergens must not be handed
   * something indistinguishable from a household that has none.
   */
  async getHouseholdDietaryContext(userId: number): Promise<HouseholdDietaryContext> {
    const safety = await resolveHouseholdSafetyContext(userId);
    if (safety.status === "unavailable") {
      throw new HouseholdSafetyUnavailableError(userId);
    }

    const members: HouseholdDietaryContext['members'] = safety.members.map(m => ({
      userId: m.userId,
      displayName: m.displayName,
      dietPattern: m.dietPattern,
      dietTypes: m.dietTypes,
      dietRestrictions: m.hardRestrictions,
      excludedIngredients: m.excludedIngredients,
    }));

    return {
      members,
      aggregated: {
        unionDietTypes: safety.preferences.dietTypes,
        unionRestrictions: safety.hardRestrictions,
        unionExclusions: safety.preferences.excludedIngredients,
      },
    };
  }

  // ── Household eaters ─────────────────────────────────────────────────────────

  /**
   * Ensure a member has an eater row in this household. CONV1 P4 (WRITE-3): eater
   * creation is a MEMBERSHIP event — called from createUser / joinHousehold /
   * leaveHousehold / removeHouseholdMember, never from a read path. This replaces
   * `syncMembersAsEaters`, which was a non-atomic read-then-insert running inside
   * GET /api/household/eaters; the partial unique index on (household_id, user_id)
   * makes the insert race-safe, so a concurrent creation is a no-op rather than a
   * duplicated person. A rejoining member keeps their original row, id, diets, and
   * planner history.
   */
  async ensureEaterForMember(householdId: number, userId: number): Promise<void> {
    await this.ensureEaterForMemberTx(db, householdId, userId);
  }

  private async ensureEaterForMemberTx(
    executor: DbExecutor,
    householdId: number,
    userId: number,
    displayName?: string,
    /**
     * Household whose eater row seeds the new row's diets. A person's declared diet
     * and allergens travel WITH them when they move household (CONV1 P4 / WRITE-2:
     * the eater row owns those facts now, so a bare new row would silently discard
     * a live allergen — the exact loss PEOPLE1 § 9.2 forbids). On a REJOIN the
     * original row survives and nothing is copied.
     */
    seedFromHouseholdId?: number,
  ): Promise<void> {
    let name = displayName;
    if (!name) {
      const [u] = await executor
        .select({ displayName: users.displayName, username: users.username })
        .from(users)
        .where(eq(users.id, userId));
      if (!u) return;
      name = u.displayName || u.username;
    }

    let defaultDietTypes: string[] = [];
    let hardRestrictions: string[] = [];
    if (seedFromHouseholdId != null && seedFromHouseholdId !== householdId) {
      const [previous] = await executor
        .select({
          defaultDietTypes: householdEaters.defaultDietTypes,
          hardRestrictions: householdEaters.hardRestrictions,
        })
        .from(householdEaters)
        .where(and(
          eq(householdEaters.householdId, seedFromHouseholdId),
          eq(householdEaters.userId, userId),
        ));
      if (previous) {
        defaultDietTypes = previous.defaultDietTypes ?? [];
        hardRestrictions = previous.hardRestrictions ?? [];
      }
    }

    await executor
      .insert(householdEaters)
      .values({
        householdId,
        displayName: name,
        userId,
        defaultDietTypes,
        hardRestrictions,
      })
      .onConflictDoNothing();
  }

  /**
   * A person's diet, read from its canonical owner: their eater row in their active
   * household (CONV1 P4 / OWN-1; Register Domain 16; Principle 2). The diet pattern
   * is DERIVED — the first canonical diet type on the row, spelled canonically —
   * never stored as its own column.
   */
  async getPersonDiet(userId: number): Promise<{ dietPattern: string | null; dietTypes: string[]; hardRestrictions: string[] }> {
    try {
      const householdId = await getHouseholdForUser(userId);
      const [row] = await db
        .select({
          defaultDietTypes: householdEaters.defaultDietTypes,
          hardRestrictions: householdEaters.hardRestrictions,
        })
        .from(householdEaters)
        .where(and(
          eq(householdEaters.householdId, householdId),
          eq(householdEaters.userId, userId),
        ));
      const dietTypes = row?.defaultDietTypes ?? [];
      return {
        dietPattern: dietPatternFromDietTypes(dietTypes),
        dietTypes,
        hardRestrictions: row?.hardRestrictions ?? [],
      };
    } catch {
      // No active household — no eater row to read. An honest empty, not a guess.
      return { dietPattern: null, dietTypes: [], hardRestrictions: [] };
    }
  }

  async getPersonReportedHealthContext(userId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]>> {
    try {
      const householdId = await getHouseholdForUser(userId);
      const [row] = await db.select({ reportedHealthContext: householdEaters.reportedHealthContext })
        .from(householdEaters)
        .where(and(eq(householdEaters.householdId, householdId), eq(householdEaters.userId, userId)));
      return row?.reportedHealthContext ?? [];
    } catch {
      return [];
    }
  }

  async addPersonReportedHealthContext(userId: number, fact: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]>> {
    const householdId = await getHouseholdForUser(userId);
    await this.ensureEaterForMemberTx(db, householdId, userId);
    const [row] = await db.select().from(householdEaters)
      .where(and(eq(householdEaters.householdId, householdId), eq(householdEaters.userId, userId)));
    if (!row) throw new Error("The profile's household eater record is unavailable.");
    const previous = row.reportedHealthContext ?? [];
    if (previous.some((entry) => entry.fact.trim().toLocaleLowerCase() === fact.trim().toLocaleLowerCase())) return previous;
    if (previous.length >= 20) throw new Error("This profile already has the maximum number of reported health entries.");
    const entry = { id: randomUUID(), fact, reportedByUserId, reportedAt: new Date().toISOString() };
    const next = [...previous, entry];
    await db.update(householdEaters).set({ reportedHealthContext: next }).where(eq(householdEaters.id, row.id));
    return next;
  }

  async addHouseholdEaterReportedHealthContext(householdId: number, eaterId: number, fact: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["reportedHealthContext"]> | undefined> {
    const [row] = await db.select().from(householdEaters)
      .where(and(eq(householdEaters.id, eaterId), eq(householdEaters.householdId, householdId), isNull(householdEaters.userId)));
    if (!row) return undefined;
    const previous = row.reportedHealthContext ?? [];
    if (previous.some((entry) => entry.fact.trim().toLocaleLowerCase() === fact.trim().toLocaleLowerCase())) return previous;
    if (previous.length >= 20) throw new Error("This child profile already has the maximum number of reported health entries.");
    const entry = { id: randomUUID(), fact, reportedByUserId, reportedAt: new Date().toISOString() };
    const next = [...previous, entry];
    await db.update(householdEaters).set({ reportedHealthContext: next })
      .where(and(eq(householdEaters.id, eaterId), eq(householdEaters.householdId, householdId), isNull(householdEaters.userId)));
    return next;
  }

  async getPersonNutritionFocuses(userId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>> {
    const householdId = await getHouseholdForUser(userId);
    const [row] = await db.select({ nutritionFocuses: householdEaters.nutritionFocuses })
      .from(householdEaters)
      .where(and(eq(householdEaters.householdId, householdId), eq(householdEaters.userId, userId)));
    return row?.nutritionFocuses ?? [];
  }

  async addPersonNutritionFocus(userId: number, focus: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>> {
    const householdId = await getHouseholdForUser(userId);
    await this.ensureEaterForMemberTx(db, householdId, userId);
    const [row] = await db.select().from(householdEaters)
      .where(and(eq(householdEaters.householdId, householdId), eq(householdEaters.userId, userId)));
    if (!row) throw new Error("The profile's household eater record is unavailable.");
    const previous = row.nutritionFocuses ?? [];
    if (previous.some((entry) => entry.focus === focus)) return previous;
    if (previous.length >= 20) throw new Error("This profile already has the maximum number of nutrition focuses.");
    const entry = { id: randomUUID(), focus, reportedByUserId, reportedAt: new Date().toISOString() };
    const next = [...previous, entry];
    await db.update(householdEaters).set({ nutritionFocuses: next }).where(eq(householdEaters.id, row.id));
    return next;
  }

  async setPersonNutritionFocuses(userId: number, focuses: string[]): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]>> {
    const householdId = await getHouseholdForUser(userId);
    await this.ensureEaterForMemberTx(db, householdId, userId);
    const [row] = await db.select().from(householdEaters)
      .where(and(eq(householdEaters.householdId, householdId), eq(householdEaters.userId, userId)));
    if (!row) throw new Error("The profile's household eater record is unavailable.");
    const existing = row.nutritionFocuses ?? [];
    const next = [...new Set(focuses)].map((focus) =>
      existing.find((entry) => entry.focus === focus) ?? {
        id: randomUUID(), focus, reportedByUserId: userId, reportedAt: new Date().toISOString(),
      },
    );
    if (next.length > 20) throw new Error("This profile already has the maximum number of nutrition focuses.");
    await db.update(householdEaters).set({ nutritionFocuses: next }).where(eq(householdEaters.id, row.id));
    return next;
  }

  async addHouseholdEaterNutritionFocus(householdId: number, eaterId: number, focus: string, reportedByUserId: number): Promise<NonNullable<HouseholdEaterRow["nutritionFocuses"]> | undefined> {
    const [row] = await db.select().from(householdEaters)
      .where(and(eq(householdEaters.id, eaterId), eq(householdEaters.householdId, householdId), isNull(householdEaters.userId)));
    if (!row) return undefined;
    const previous = row.nutritionFocuses ?? [];
    if (previous.some((entry) => entry.focus === focus)) return previous;
    if (previous.length >= 20) throw new Error("This dependent profile already has the maximum number of nutrition focuses.");
    const entry = { id: randomUUID(), focus, reportedByUserId, reportedAt: new Date().toISOString() };
    const next = [...previous, entry];
    await db.update(householdEaters).set({ nutritionFocuses: next })
      .where(and(eq(householdEaters.id, eaterId), eq(householdEaters.householdId, householdId), isNull(householdEaters.userId)));
    return next;
  }

  async clearReportedHealthContextForHouseholdMember(userId: number): Promise<void> {
    // Consent is per account: withdraw only this adult's own profile context and
    // child reports they authored; never erase another adult's private context.
    const childRows = await db.select().from(householdEaters).where(isNull(householdEaters.userId));
    for (const row of childRows) {
      const kept = (row.reportedHealthContext ?? []).filter((entry) => entry.reportedByUserId !== userId);
      const keptFocuses = (row.nutritionFocuses ?? []).filter((entry) => entry.reportedByUserId !== userId);
      if (kept.length !== (row.reportedHealthContext ?? []).length || keptFocuses.length !== (row.nutritionFocuses ?? []).length) {
        await db.update(householdEaters).set({ reportedHealthContext: kept, nutritionFocuses: keptFocuses }).where(eq(householdEaters.id, row.id));
      }
    }
    await db.update(householdEaters).set({ reportedHealthContext: [], nutritionFocuses: [] })
      .where(eq(householdEaters.userId, userId));
  }

  /**
   * The ONE write door for a person's own diet (CONV1 P4 / WRITE-2). The profile and
   * onboarding routes call this instead of writing the retired `users.diet*` shadow
   * columns. A diet pattern is stored as its canonical diet type at the HEAD of
   * `defaultDietTypes` (so derivation returns exactly what was declared); the row's
   * non-canonical soft preferences ("halal", "pescatarian") are preserved.
   */
  async updatePersonDiet(userId: number, data: { dietPattern?: string | null; hardRestrictions?: string[] }): Promise<void> {
    const householdId = await getHouseholdForUser(userId);
    await this.ensureEaterForMemberTx(db, householdId, userId);

    const [row] = await db
      .select()
      .from(householdEaters)
      .where(and(
        eq(householdEaters.householdId, householdId),
        eq(householdEaters.userId, userId),
      ));
    if (!row) return; // unreachable after ensure; refuse to invent a row shape

    const set: { defaultDietTypes?: string[]; hardRestrictions?: string[] } = {};

    if (data.dietPattern !== undefined) {
      const preserved = (row.defaultDietTypes ?? []).filter(
        t => !CANONICAL_DIET_TYPE_VALUES.has(t.toLowerCase()),
      );
      if (data.dietPattern) {
        const head = DIET_PATTERN_TO_DIET_TYPE[data.dietPattern] ?? data.dietPattern;
        set.defaultDietTypes = [head, ...preserved.filter(t => t !== head)];
      } else {
        set.defaultDietTypes = preserved;
      }
    }

    if (data.hardRestrictions !== undefined) {
      set.hardRestrictions = data.hardRestrictions;
    }

    if (Object.keys(set).length > 0) {
      await db.update(householdEaters).set(set).where(eq(householdEaters.id, row.id));
    }
  }

  /**
   * Eaters the household may currently plan for: children (userId = null) plus
   * adults who are still active members. This mirrors `syncMembersAsEaters` above,
   * which only ever creates a row for an ACTIVE member — so the read and the write
   * now agree on who is at the table.
   *
   * Membership is filtered here rather than at the departure, and the reason is not
   * tidiness. An eater row outlives its membership (`leaveHousehold` and
   * `removeHouseholdMember` do not touch this table), and for an adult the row is an
   * identity with no facts — `routes.ts` re-reads the linked account at read time. So
   * a stale row is not a stale record; it is a live feed of a former member's current
   * profile, including their allergens. Filtering closes that without:
   *   - nulling `userId`, which would flip the row to a child by `household-eater.ts`'s
   *     rule and promote it to canonical owner of allergens it stores as `[]`,
   *     silently emptying that person's restrictions while they stay plannable;
   *   - deleting the row, which `planner_entry_eaters` references and which is a
   *     data-retention decision this layer is not entitled to take.
   * A rejoining member keeps their original row, id, and planner history.
   */
  async getHouseholdEaters(householdId: number): Promise<HouseholdEaterRow[]> {
    const activeMemberUserIds = db
      .select({ userId: householdMembers.userId })
      .from(householdMembers)
      .where(and(
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.status, "active"),
      ));

    // 2026-11-21 (household relations): join with householdMembers to get relationshipLabel
    // for natural-language relation queries ("what can't my wife eat?")
    const eaters = await db.select({
      ...getTableColumns(householdEaters),
      relationshipLabel: householdMembers.relationshipLabel,
    }).from(householdEaters)
      .leftJoin(householdMembers, and(
        eq(householdMembers.householdId, householdId),
        eq(householdMembers.userId, householdEaters.userId),
        eq(householdMembers.status, "active"),
      ))
      .where(and(
        eq(householdEaters.householdId, householdId),
        or(
          isNull(householdEaters.userId),
          inArray(householdEaters.userId, activeMemberUserIds),
        ),
      ))
      .orderBy(householdEaters.id);

    // Map the extended result back to HouseholdEaterRow format
    return eaters.map(r => ({
      ...r,
      id: r.id,
      householdId: r.householdId,
      displayName: r.displayName,
      userId: r.userId,
      defaultDietTypes: r.defaultDietTypes,
      hardRestrictions: r.hardRestrictions,
      reportedHealthContext: r.reportedHealthContext,
      nutritionFocuses: r.nutritionFocuses,
      relationshipLabel: r.relationshipLabel,
    } as any));
  }

  async createHouseholdEater(
    householdId: number,
    data: { displayName: string; userId?: number; defaultDietTypes?: string[]; hardRestrictions?: string[]; dateOfBirth?: string | null; ageYears?: number | null; manualCategory?: string | null },
  ): Promise<HouseholdEaterRow> {
    // At most one of dateOfBirth/ageYears — dateOfBirth wins if both given.
    const dateOfBirth = data.dateOfBirth ?? null;
    const ageYears = dateOfBirth ? null : (data.ageYears ?? null);
    const [row] = await db.insert(householdEaters).values({
      householdId,
      displayName: data.displayName,
      userId: data.userId ?? null,
      defaultDietTypes: data.defaultDietTypes ?? [],
      hardRestrictions: data.hardRestrictions ?? [],
      dateOfBirth,
      ageYears,
      manualCategory: data.manualCategory ?? null,
    }).returning();
    return row;
  }

  async updateHouseholdEater(eaterId: number, data: { displayName?: string; defaultDietTypes?: string[]; hardRestrictions?: string[]; dateOfBirth?: string | null; ageYears?: number | null; manualCategory?: string | null }): Promise<HouseholdEaterRow | undefined> {
    const [row] = await db.update(householdEaters)
      .set({
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.defaultDietTypes !== undefined ? { defaultDietTypes: data.defaultDietTypes } : {}),
        ...(data.hardRestrictions !== undefined ? { hardRestrictions: data.hardRestrictions } : {}),
        // Setting one of dateOfBirth/ageYears clears the other — at most one is ever stored.
        ...(data.dateOfBirth !== undefined ? { dateOfBirth: data.dateOfBirth, ageYears: null } : {}),
        ...(data.ageYears !== undefined && data.dateOfBirth === undefined ? { ageYears: data.ageYears, dateOfBirth: null } : {}),
        ...(data.manualCategory !== undefined ? { manualCategory: data.manualCategory } : {}),
      })
      .where(eq(householdEaters.id, eaterId))
      .returning();
    return row;
  }

  async getPlannerEntryEaters(entryId: number): Promise<HouseholdEaterRow[]> {
    return db.select({ householdEaters })
      .from(plannerEntryEaters)
      .innerJoin(householdEaters, eq(plannerEntryEaters.householdEaterId, householdEaters.id))
      .where(eq(plannerEntryEaters.entryId, entryId))
      .then(rows => rows.map(r => r.householdEaters));
  }

  async setPlannerEntryEaters(entryId: number, eaterIds: number[]): Promise<void> {
    await db.delete(plannerEntryEaters).where(eq(plannerEntryEaters.entryId, entryId));
    if (eaterIds.length === 0) return;
    await db.insert(plannerEntryEaters).values(
      eaterIds.map(id => ({ entryId, householdEaterId: id }))
    );
  }

  async savePlannerEntryAdaptation(entryId: number, result: import("@shared/meal-adaptation").AdaptationResult): Promise<void> {
    await db.update(plannerEntries)
      .set({ adaptationResult: result })
      .where(eq(plannerEntries.id, entryId));
  }

  // ── Entry guests (Phase 5) ────────────────────────────────────────────────────

  async getEntryGuests(entryId: number): Promise<import("@shared/household-eater").GuestEater[]> {
    const [row] = await db.select({ guestEaters: plannerEntries.guestEaters })
      .from(plannerEntries)
      .where(eq(plannerEntries.id, entryId));
    return row?.guestEaters ?? [];
  }

  async setEntryGuests(entryId: number, guests: import("@shared/household-eater").GuestEater[]): Promise<void> {
    await db.update(plannerEntries)
      .set({ guestEaters: guests })
      .where(eq(plannerEntries.id, entryId));
  }

  // ── Week eater overrides (Phase 4) ───────────────────────────────────────────

  async getWeekEaterOverrides(weekId: number): Promise<WeekEaterOverride[]> {
    return db.select().from(plannerWeekEaterOverrides)
      .where(eq(plannerWeekEaterOverrides.weekId, weekId));
  }

  async setWeekEaterOverride(weekId: number, eaterId: number, dietTypes: string[]): Promise<void> {
    await db.insert(plannerWeekEaterOverrides)
      .values({ weekId, eaterId, dietTypes })
      .onConflictDoUpdate({
        target: [plannerWeekEaterOverrides.weekId, plannerWeekEaterOverrides.eaterId],
        set: { dietTypes },
      });
  }

  async deleteWeekEaterOverride(weekId: number, eaterId: number): Promise<void> {
    await db.delete(plannerWeekEaterOverrides)
      .where(and(
        eq(plannerWeekEaterOverrides.weekId, weekId),
        eq(plannerWeekEaterOverrides.eaterId, eaterId),
      ));
  }

  // ── Weekly Provisioning ───────────────────────────────────────────────────────

  async getWeekProvisioningItems(weekId: number): Promise<WeekProvisioningItem[]> {
    return db.select().from(weekProvisioningItems).where(eq(weekProvisioningItems.weekId, weekId));
  }

  async addWeekProvisioningItem(weekId: number, name: string, mealId?: number | null, note?: string | null): Promise<WeekProvisioningItem> {
    const [item] = await db.insert(weekProvisioningItems).values({ weekId, name, mealId: mealId ?? null, note: note ?? null }).returning();
    return item;
  }

  async deleteWeekProvisioningItem(weekId: number, itemId: number): Promise<void> {
    await db.delete(weekProvisioningItems).where(
      and(eq(weekProvisioningItems.id, itemId), eq(weekProvisioningItems.weekId, weekId))
    );
  }

  // ── My Diary ─────────────────────────────────────────────────────────────────

  async getFoodDiaryDay(userId: number, date: string): Promise<FoodDiaryDay | null> {
    const [day] = await db.select().from(foodDiaryDays).where(
      and(eq(foodDiaryDays.userId, userId), eq(foodDiaryDays.date, date))
    );
    return day ?? null;
  }

  async getOrCreateFoodDiaryDay(userId: number, date: string): Promise<FoodDiaryDay> {
    const existing = await this.getFoodDiaryDay(userId, date);
    if (existing) return existing;
    const [created] = await db.insert(foodDiaryDays).values({ userId, date }).returning();
    return created;
  }

  async getFoodDiaryEntries(userId: number, date: string): Promise<FoodDiaryEntry[]> {
    const day = await this.getFoodDiaryDay(userId, date);
    if (!day) return [];
    return await db.select().from(foodDiaryEntries)
      .where(and(eq(foodDiaryEntries.dayId, day.id), eq(foodDiaryEntries.userId, userId)))
      .orderBy(foodDiaryEntries.createdAt);
  }

  async createFoodDiaryEntry(userId: number, date: string, data: InsertFoodDiaryEntry): Promise<FoodDiaryEntry> {
    const day = await this.getOrCreateFoodDiaryDay(userId, date);
    const [entry] = await db.insert(foodDiaryEntries).values({ ...data, userId, dayId: day.id }).returning();
    return entry;
  }

  async updateFoodDiaryEntry(entryId: number, userId: number, data: Partial<Pick<FoodDiaryEntry, 'name' | 'notes' | 'mealSlot'>>): Promise<FoodDiaryEntry | undefined> {
    const [result] = await db.update(foodDiaryEntries)
      .set(data)
      .where(and(eq(foodDiaryEntries.id, entryId), eq(foodDiaryEntries.userId, userId)))
      .returning();
    return result;
  }

  async deleteFoodDiaryEntry(entryId: number, userId: number): Promise<void> {
    await db.delete(foodDiaryEntries)
      .where(and(eq(foodDiaryEntries.id, entryId), eq(foodDiaryEntries.userId, userId)));
  }

  async copyPlannerToFoodDiary(userId: number, date: string, slots?: string[]): Promise<{ copied: number; skipped: number }> {
    // CONV1 P6 / SCH-4 — this was:
    //   const targetDate = new Date(date);      // parses "2026-07-17" as UTC MIDNIGHT
    //   const plannerDay = targetDate.getDay(); // ...then reads it in SERVER-LOCAL
    // Two frames, one line apart. TIME2 verified it empirically: under
    // TZ=America/New_York, `new Date("2026-07-16").getDay()` is 3 and under TZ=UTC
    // it is 4 — so any server west of Greenwich copied the WRONG WEEKDAY's meals
    // into the household's diary, silently.
    //
    // A civil date's day-of-week needs no zone at all — that is the whole point of
    // asking the owner. `householdDayOfWeek` returns the DECLARED key space
    // (0 = Sunday … 6 = Saturday — HT8), which is exactly what planner_days.dayOfWeek
    // stores. The key space is declared, never renumbered (CONV1 R9).
    const targetDate = parseCivilDate(date);
    if (targetDate === null) return { copied: 0, skipped: 0 };
    const plannerDay: number = householdDayOfWeek(targetDate);

    const householdId = await getHouseholdForUser(userId);
    const weeks = await db.select().from(plannerWeeks)
      .where(eq(plannerWeeks.householdId, householdId))
      .orderBy(plannerWeeks.weekNumber);
    if (weeks.length === 0) return { copied: 0, skipped: 0 };

    // Find first week that has entries for this day
    let day: typeof plannerDays.$inferSelect | undefined;
    for (const week of weeks) {
      const [found] = await db.select().from(plannerDays)
        .where(and(eq(plannerDays.weekId, week.id), eq(plannerDays.dayOfWeek, plannerDay)));
      if (found) { day = found; break; }
    }
    if (!day) return { copied: 0, skipped: 0 };

    const entries = await db.select().from(plannerEntries).where(eq(plannerEntries.dayId, day.id));

    const existingEntries = await this.getFoodDiaryEntries(userId, date);
    const existingPlannerIds = new Set(
      existingEntries.map(e => e.sourcePlannerEntryId).filter((id): id is number => id != null)
    );

    const diaryDay = await this.getOrCreateFoodDiaryDay(userId, date);
    let copied = 0;
    let skipped = 0;

    for (const entry of entries) {
      if (existingPlannerIds.has(entry.id)) { skipped++; continue; }
      const mealName = entry.mealId ? (await db.select({ name: meals.name }).from(meals).where(eq(meals.id, entry.mealId)))[0]?.name ?? 'Planner meal' : 'Planner meal';
      const slot = entry.mealType === 'snacks' ? 'snack' : (entry.mealType ?? 'dinner');
      if (slots && slots.length > 0 && !slots.includes(slot)) { skipped++; continue; }
      await db.insert(foodDiaryEntries).values({
        dayId: diaryDay.id,
        userId,
        mealSlot: slot,
        name: mealName,
        sourceType: 'copied_from_planner',
        sourcePlannerEntryId: entry.id,
      });
      copied++;
    }
    return { copied, skipped };
  }

  async getFoodDiaryMetrics(userId: number, date: string): Promise<FoodDiaryMetrics | null> {
    const [metrics] = await db.select().from(foodDiaryMetrics)
      .where(and(eq(foodDiaryMetrics.userId, userId), eq(foodDiaryMetrics.date, date)));
    return metrics ?? null;
  }

  async upsertFoodDiaryMetrics(userId: number, date: string, data: Partial<InsertFoodDiaryMetrics>): Promise<FoodDiaryMetrics> {
    const existing = await this.getFoodDiaryMetrics(userId, date);
    if (existing) {
      const [updated] = await db.update(foodDiaryMetrics)
        .set(data)
        .where(and(eq(foodDiaryMetrics.userId, userId), eq(foodDiaryMetrics.date, date)))
        .returning();
      return updated;
    }
    const [created] = await db.insert(foodDiaryMetrics).values({ userId, date, ...data }).returning();
    return created;
  }

  async getFoodDiaryMetricsTrends(userId: number, days = 90): Promise<FoodDiaryMetrics[]> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    return await db.select().from(foodDiaryMetrics)
      .where(and(eq(foodDiaryMetrics.userId, userId), sql`${foodDiaryMetrics.date} >= ${cutoffStr}`))
      .orderBy(foodDiaryMetrics.date);
  }

  async getDiaryEntriesForDiscovery(userId: number): Promise<Array<{ id: number; userId: number; mealSlot: string; name: string; date: string }>> {
    const rows = await db
      .select({
        id: foodDiaryEntries.id,
        userId: foodDiaryEntries.userId,
        mealSlot: foodDiaryEntries.mealSlot,
        name: foodDiaryEntries.name,
        date: foodDiaryDays.date,
      })
      .from(foodDiaryEntries)
      .innerJoin(foodDiaryDays, eq(foodDiaryEntries.dayId, foodDiaryDays.id))
      .where(eq(foodDiaryEntries.userId, userId))
      .orderBy(desc(foodDiaryDays.date))
      .limit(500);
    return rows;
  }

  async bulkUpsertFoodDiaryMetrics(
    userId: number,
    rows: Array<Partial<InsertFoodDiaryMetrics> & { date: string }>,
    strategy: "skip" | "overwrite" | "merge",
  ): Promise<{ imported: number; skipped: number; failed: number }> {
    let imported = 0, skipped = 0, failed = 0;
    for (const row of rows) {
      try {
        const existing = await this.getFoodDiaryMetrics(userId, row.date);
        if (strategy === "skip" && existing) { skipped++; continue; }
        if (strategy === "merge" && existing) {
          const merged: Partial<InsertFoodDiaryMetrics> = {};
          if (existing.weightKg == null && row.weightKg != null) merged.weightKg = row.weightKg;
          if (existing.sleepHours == null && row.sleepHours != null) merged.sleepHours = row.sleepHours;
          if (existing.moodApples == null && row.moodApples != null) merged.moodApples = row.moodApples;
          if (existing.energyApples == null && row.energyApples != null) merged.energyApples = row.energyApples;
          if (existing.notes == null && row.notes != null) merged.notes = row.notes;
          if (existing.stuckToPlan == null && row.stuckToPlan != null) merged.stuckToPlan = row.stuckToPlan;
          if (Object.keys(merged).length > 0) {
            await this.upsertFoodDiaryMetrics(userId, row.date, merged);
          }
          imported++;
          continue;
        }
        const { date, ...data } = row;
        await this.upsertFoodDiaryMetrics(userId, date, data);
        imported++;
      } catch {
        failed++;
      }
    }
    return { imported, skipped, failed };
  }

  async bulkCreateFoodDiaryEntries(
    userId: number,
    rows: Array<{ date: string; mealSlot: string; name: string; notes?: string | null }>,
    strategy: "skip" | "overwrite" | "merge",
  ): Promise<{ imported: number; skipped: number; failed: number }> {
    let imported = 0, skipped = 0, failed = 0;
    for (const row of rows) {
      try {
        const existing = await this.getFoodDiaryEntries(userId, row.date);
        const match = existing.find(
          (e) => e.mealSlot === row.mealSlot && e.name.toLowerCase() === row.name.toLowerCase(),
        );
        if (strategy === "skip" && match) { skipped++; continue; }
        if (strategy === "merge" && match) { skipped++; continue; }
        if (strategy === "overwrite" && match) {
          await this.deleteFoodDiaryEntry(match.id, userId);
        }
        await this.createFoodDiaryEntry(userId, row.date, {
          dayId: 0,
          userId,
          mealSlot: row.mealSlot,
          name: row.name,
          notes: row.notes ?? null,
          sourceType: "imported",
          sourcePlannerEntryId: null,
        });
        imported++;
      } catch {
        failed++;
      }
    }
    return { imported, skipped, failed };
  }
  // ── Demo User Lifecycle ───────────────────────────────────────────────────────

  /**
   * CONV1 P5 / SCH-1: `timeZone` is the demo device's detected zone — the second
   * household-creation door, kept consistent with createUser so a demo household
   * is not born without the fact every other household gets.
   *
   * NOTE `demoExpiresAt` below is a DURATION (issue + 20 minutes) and stays an
   * INSTANT: Trial/Subscription is one of the five domains that must NEVER consume
   * household time (HT10, CP6). A trial's length must not depend on where the
   * family lives. It is correct as it is, and this change does not touch it.
   */
  async createDemoUser(timeZone?: string | null): Promise<User> {
    const { randomBytes } = await import("crypto");
    const suffix = randomBytes(6).toString("hex");
    const username = `demo_${suffix}@demo.thehealthyapples.com`;
    const password = randomBytes(24).toString("hex");
    const demoExpiresAt = new Date(Date.now() + 20 * 60 * 1000);

    return await db.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({
        username,
        password,
        displayName: "Demo User",
        isDemo: true,
        demoExpiresAt,
        onboardingCompleted: true,
        emailVerified: true,
        isBetaUser: true,
        starterMealsLoaded: true,
      }).returning();

      const inviteCode = randomBytes(4).toString("hex").toUpperCase();
      const [household] = await tx.insert(households).values({
        name: "Demo Household",
        inviteCode,
        createdByUserId: user.id,
        timeZone: isKnownZone(timeZone) ? timeZone : null,
      }).returning();

      await tx.insert(householdMembers).values({
        householdId: household.id,
        userId: user.id,
        role: "owner",
        status: "active",
        joinedAt: new Date(),
      });

      // CONV1 P4 (WRITE-3): membership event creates the eater row.
      await this.ensureEaterForMemberTx(tx, household.id, user.id, user.displayName || user.username);

      return user;
    });
  }

  async seedDemoData(userId: number): Promise<void> {
    const DEMO_MEALS = [
      {
        name: "Overnight Oats with Berries",
        ingredients: ["Rolled oats", "Oat milk", "Chia seeds", "Mixed berries", "Honey", "Vanilla extract"],
        mealSourceType: "scratch" as const,
        mealFormat: "recipe" as const,
        isReadyMeal: false,
        dietTypes: ["vegetarian", "vegan"] as string[],
        audience: "adult" as const,
        servings: 1,
      },
      {
        name: "Griddled Chicken & Avocado Salad",
        ingredients: ["Free-range chicken breast", "Avocado", "Mixed salad leaves", "Cherry tomatoes", "Cucumber", "Lemon juice", "Extra virgin olive oil", "Black pepper"],
        mealSourceType: "scratch" as const,
        mealFormat: "recipe" as const,
        isReadyMeal: false,
        dietTypes: ["gluten-free"] as string[],
        audience: "adult" as const,
        servings: 2,
      },
      {
        name: "Baked Salmon with Tenderstem Broccoli",
        ingredients: ["Salmon fillets", "Tenderstem broccoli", "Lemon", "Garlic", "Extra virgin olive oil", "Dill", "Sea salt"],
        mealSourceType: "scratch" as const,
        mealFormat: "recipe" as const,
        isReadyMeal: false,
        dietTypes: ["gluten-free", "dairy-free"] as string[],
        audience: "adult" as const,
        servings: 2,
      },
      {
        name: "Red Lentil & Spinach Soup",
        ingredients: ["Red lentils", "Baby spinach", "Tinned chopped tomatoes", "Vegetable stock", "Red onion", "Garlic", "Ground cumin", "Ground coriander", "Olive oil"],
        mealSourceType: "scratch" as const,
        mealFormat: "recipe" as const,
        isReadyMeal: false,
        dietTypes: ["vegetarian", "vegan", "gluten-free"] as string[],
        audience: "adult" as const,
        servings: 4,
      },
    ];

    const createdMeals: Meal[] = [];
    for (const mealData of DEMO_MEALS) {
      const meal = await this.createMeal(userId, {
        ...mealData,
        instructions: [],
        imageUrl: null,
        categoryId: null,
        sourceUrl: null,
        mealTemplateId: null,
        isFreezerEligible: true,
        isDrink: false,
        drinkType: null,
        barcode: null,
        brand: null,
        originalMealId: null,
        kind: "meal",
        isSystemMeal: false,
      });
      createdMeals.push(meal);
    }

    const [oats, chickenSalad, salmon, lentilSoup] = createdMeals;

    const weeks = await this.createPlannerWeeks(userId);
    const week1 = weeks[0];
    if (!week1) return;

    const days = await this.getPlannerDays(week1.id);
    // dayOfWeek is 0 = Sunday (HT8, THA_HOUSEHOLD_TIME_ARCHITECTURE.md § 264) — declared, never
    // renumbered. The key space is not visible from an integer, so it is named here: these four
    // readers previously used 0..3 and seeded Sunday–Wednesday while naming themselves Monday–
    // Thursday (CONV1 BEH-4). The planner displays Monday-first over the same stored numbering
    // (weekly-planner-page.tsx MONDAY_FIRST_ORDER), which is why the stray Sunday showed up at
    // the far end of the week.
    const monday    = days.find(d => d.dayOfWeek === 1);
    const tuesday   = days.find(d => d.dayOfWeek === 2);
    const wednesday = days.find(d => d.dayOfWeek === 3);
    const thursday  = days.find(d => d.dayOfWeek === 4);

    const entries: Array<[number, string, number]> = [
      [monday?.id ?? 0,    "breakfast", oats.id],
      [monday?.id ?? 0,    "lunch",     chickenSalad.id],
      [monday?.id ?? 0,    "dinner",    salmon.id],
      [tuesday?.id ?? 0,   "breakfast", oats.id],
      [tuesday?.id ?? 0,   "dinner",    lentilSoup.id],
      [wednesday?.id ?? 0, "lunch",     lentilSoup.id],
      [wednesday?.id ?? 0, "dinner",    chickenSalad.id],
      [thursday?.id ?? 0,  "breakfast", oats.id],
      [thursday?.id ?? 0,  "dinner",    salmon.id],
    ];

    // SYSTEM-PATH PROFILE COMPLIANCE GATE: demo seed places THA-chosen meals.
    // Resolved once; inactive (skipped) for unrestricted users — a brand-new demo
    // account has no dietPattern/restrictions, so seeding is unchanged in practice.
    const complianceCtx = await resolvePlannerComplianceContext(this, userId);
    const complianceActive = isComplianceActive(complianceCtx);

    for (const [dayId, mealType, mealId] of entries) {
      if (!dayId) continue;
      if (complianceActive) {
        const meal = await this.getMeal(mealId);
        const result = meal ? isMealCompliantForUser(meal, complianceCtx) : { compliant: false, reason: "meal-not-found" };
        if (!result.compliant) continue;
      }
      await this.addPlannerEntry(dayId, mealType, "adult", mealId);
    }

    const shoppingItems: Omit<InsertShoppingListItem, "userId">[] = [
      { productName: "Free Range Eggs (12)", normalizedName: "eggs", quantity: 1, category: "dairy-eggs", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 2.49, thaRating: 4 },
      { productName: "Oat Milk (1L)", normalizedName: "oat milk", quantity: 2, category: "dairy-eggs", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Waitrose", matchedPrice: 1.45, thaRating: 3 },
      { productName: "Rolled Oats (1kg)", normalizedName: "rolled oats", quantity: 1, category: "grains", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 1.09, thaRating: 5 },
      { productName: "Mixed Berries (400g)", normalizedName: "mixed berries", quantity: 1, category: "fruit", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 2.99, thaRating: 5 },
      { productName: "Salmon Fillets (2 pack)", normalizedName: "salmon", quantity: 1, category: "fish", selectedTier: "premium", checked: false, needsReview: false, matchedStore: "Waitrose", matchedPrice: 5.49, thaRating: 5 },
      { productName: "Chicken Breast (500g)", normalizedName: "chicken breast", quantity: 1, category: "meat", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 3.79, thaRating: 4 },
      { productName: "Tenderstem Broccoli (200g)", normalizedName: "broccoli", quantity: 1, category: "vegetables", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 1.99, thaRating: 5 },
      { productName: "Avocado (2 pack)", normalizedName: "avocado", quantity: 1, category: "fruit", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 1.89, thaRating: 5 },
      { productName: "Red Split Lentils (500g)", normalizedName: "red lentils", quantity: 1, category: "pulses", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 1.29, thaRating: 5 },
      { productName: "Baby Spinach (200g)", normalizedName: "spinach", quantity: 1, category: "vegetables", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 1.49, thaRating: 5 },
      { productName: "Tinned Chopped Tomatoes (400g)", normalizedName: "chopped tomatoes", quantity: 2, category: "tinned", selectedTier: "standard", checked: false, needsReview: false, matchedStore: "Tesco", matchedPrice: 0.55, thaRating: 4 },
      { productName: "Extra Virgin Olive Oil (500ml)", normalizedName: "olive oil", quantity: 1, category: "oils", selectedTier: "premium", checked: true, needsReview: false, matchedStore: "Waitrose", matchedPrice: 5.99, thaRating: 5 },
    ];

    for (const item of shoppingItems) {
      await this.addShoppingListItem(userId, { ...item } as InsertShoppingListItem);
    }

    await this.upsertUserPreferences(userId, {
      dietTypes: [],
      excludedIngredients: [],
      healthGoals: ["eat_healthier", "reduce_processed"],
      budgetLevel: "standard",
      preferredStores: ["Tesco", "Waitrose"],
      upfSensitivity: "moderate",
      qualityPreference: "standard",
      calorieTarget: 2000,
      calorieMode: "auto",
      adultsCount: 2,
      childrenCount: 0,
      babiesCount: 0,
      soundEnabled: false,
      eliteTrackingEnabled: true,
      healthTrendEnabled: true,
      barcodeScannerEnabled: true,
      plannerShowCalories: true,
      plannerEnableBabyMeals: false,
      plannerEnableChildMeals: false,
      plannerEnableDrinks: false,
    });
  }

  /**
   * BUS1 — RETIRED IMPLEMENTATION. This method is now a thin alias over the
   * canonical account erasure service (Principle 8 — evolution over
   * replacement; the predecessor is migrated, not left beside its successor).
   *
   * WHAT IT USED TO DO, AND WHY THAT COULD NOT BE KEPT:
   *   It hand-deleted 13 tables out of the ~45 that hold data attributable to a
   *   person. It was written for demo accounts, where that was survivable, and
   *   it was the ONLY multi-table user deletion in the platform — so it was also
   *   the thing a GDPR erasure would inevitably have been built on top of.
   *
   *   Three defects made that unsafe:
   *     1. It found planner weeks by `household_id` alone. That column is
   *        NULLABLE, so every week created before a household existed was
   *        invisible to it and survived deletion, along with its days and
   *        entries — none of which declares a foreign key, so nothing cascaded.
   *     2. It deleted the WHOLE household and every membership of it, even when
   *        other real people were members. As a template for erasure that would
   *        have destroyed other households' data on one person's request.
   *     3. It left ~30 tables untouched, including the food diary, the pantry,
   *        the freezer, Companion conversations, and — most seriously —
   *        `household_eaters`, whose ON DELETE SET NULL meant a person's
   *        declared ALLERGIES (Art. 9 health data) outlived their account.
   *
   * The canonical service fixes all three, and is declaration-driven from
   * server/privacy/personal-data-registry.ts so that export and erasure can
   * never disagree about what THA holds.
   *
   * The signature is unchanged, so both existing callers — DELETE
   * /api/demo/cleanup and DELETE /api/admin/demo/cleanup-expired in
   * server/auth.ts — are unaffected and now erase demo accounts COMPLETELY,
   * which they never previously did.
   */
  async cleanupDemoUser(userId: number): Promise<void> {
    const { eraseAccount } = await import("./privacy/account-erasure-service");
    await eraseAccount(userId);
  }

  async getFoodKnowledgeAll(): Promise<FoodKnowledge[]> {
    return db.select().from(foodKnowledge)
      .where(eq(foodKnowledge.isActive, true))
      .orderBy(foodKnowledge.type, foodKnowledge.title);
  }

  async getFoodKnowledgeBySlug(slug: string): Promise<FoodKnowledge | null> {
    const [row] = await db.select().from(foodKnowledge)
      .where(and(eq(foodKnowledge.slug, slug), eq(foodKnowledge.isActive, true)));
    return row ?? null;
  }

  async searchFoodKnowledge(q: string): Promise<FoodKnowledge[]> {
    const pattern = `%${q}%`;
    return db.select().from(foodKnowledge)
      .where(and(
        eq(foodKnowledge.isActive, true),
        or(
          ilike(foodKnowledge.title, pattern),
          ilike(foodKnowledge.shortSummary, pattern),
          ilike(foodKnowledge.type, pattern),
        )
      ))
      .orderBy(foodKnowledge.title);
  }

  async getPantryIngredientKnowledge(ingredientKey: string): Promise<PantryIngredientKnowledge | null> {
    const [row] = await db.select().from(pantryIngredientKnowledge)
      .where(eq(pantryIngredientKnowledge.ingredientKey, ingredientKey))
      .limit(1);
    return row ?? null;
  }

  async upsertPantryIngredientKnowledge(
    ingredientKey: string,
    fields: {
      supports: string[];
      highlights?: string[];
      whyItMatters: string;
      goodToKnow?: string;
      howToChoose?: string[];
      tags: string[];
    },
    source: "ai" | "manual",
  ): Promise<PantryIngredientKnowledge> {
    const now = new Date();
    const [row] = await db.insert(pantryIngredientKnowledge)
      .values({
        ingredientKey,
        supports: fields.supports,
        highlights: fields.highlights ?? null,
        whyItMatters: fields.whyItMatters,
        goodToKnow: fields.goodToKnow ?? null,
        howToChoose: fields.howToChoose ?? null,
        tags: fields.tags,
        lastEnrichedAt: now,
        enrichmentSource: source,
      })
      .onConflictDoUpdate({
        target: pantryIngredientKnowledge.ingredientKey,
        set: {
          supports: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.supports} ELSE EXCLUDED.supports END`,
          highlights: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.highlights} ELSE EXCLUDED.highlights END`,
          whyItMatters: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.whyItMatters} ELSE EXCLUDED.why_it_matters END`,
          goodToKnow: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.goodToKnow} ELSE EXCLUDED.good_to_know END`,
          howToChoose: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.howToChoose} ELSE EXCLUDED.how_to_choose END`,
          tags: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.tags} ELSE EXCLUDED.tags END`,
          lastEnrichedAt: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.lastEnrichedAt} ELSE EXCLUDED.last_enriched_at END`,
          enrichmentSource: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.enrichmentSource} ELSE EXCLUDED.enrichment_source END`,
          enrichmentVersion: sql`CASE WHEN ${pantryIngredientKnowledge.isLocked} THEN ${pantryIngredientKnowledge.enrichmentVersion} ELSE ${pantryIngredientKnowledge.enrichmentVersion} + 1 END`,
        },
      })
      .returning();
    return row;
  }

  async seedStaticPantryKnowledge(
    entries: Array<{
      ingredientKey: string;
      supports: string[];
      highlights?: string[];
      whyItMatters: string;
      goodToKnow?: string;
      howToChoose?: string[];
      tags: string[];
    }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    await db.insert(pantryIngredientKnowledge)
      .values(entries.map(e => ({
        ingredientKey: e.ingredientKey,
        supports: e.supports,
        highlights: e.highlights ?? null,
        whyItMatters: e.whyItMatters,
        goodToKnow: e.goodToKnow ?? null,
        howToChoose: e.howToChoose ?? null,
        tags: e.tags,
        enrichmentSource: "manual",
        isLocked: true,
      })))
      .onConflictDoNothing();
  }

  async getSiteSetting(key: string): Promise<string | null> {
    const [row] = await db.select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, key));
    return row?.value ?? null;
  }

  async setSiteSetting(key: string, value: string): Promise<void> {
    await db.insert(siteSettings)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value, updatedAt: new Date() } });
  }

  // ── Meal Items (Epic 1) ──────────────────────────────────────────────────
  async getMealItems(mealId: number): Promise<MealItem[]> {
    return db.select().from(mealItems)
      .where(eq(mealItems.mealId, mealId))
      .orderBy(mealItems.id);
  }

  async logMealToDiary(userId: number, date: string, mealId: number, mealSlot: string): Promise<{ logged: string[] }> {
    const meal = await this.getMeal(mealId);
    if (!meal) throw new Error('Meal not found');

    const items = await this.getMealItems(mealId); // ordered by id (insertion order)

    // Build entry names, preserving quantity as a suffix when present.
    // Duplicate item names are kept as separate entries (intentional: two of
    // the same item in a meal means two portions logged).
    const names: string[] = items.length > 0
      ? items.map(i => i.quantity ? `${i.name} (${i.quantity})` : i.name)
      : [meal.name]; // legacy meal with no structured items — log meal name

    // Ensure diary day exists (idempotent; harmless if the transaction below fails)
    const day = await this.getOrCreateFoodDiaryDay(userId, date);

    // Insert all entries atomically — either all succeed or none are committed
    await db.transaction(async (tx) => {
      for (const name of names) {
        await tx.insert(foodDiaryEntries).values({
          dayId: day.id,
          userId,
          name,
          mealSlot,
          notes: null,
          sourceType: 'manual' as const,
          sourcePlannerEntryId: null,
        });
      }
    });

    // Record usage for each item (fire-and-forget; failure doesn't affect the log)
    for (const name of names) {
      this.recordItemUsage(userId, 'manual', name).catch(() => {});
    }

    return { logged: names };
  }

  async addMealItem(data: InsertMealItem): Promise<MealItem> {
    const [row] = await db.insert(mealItems).values(data).returning();
    return row;
  }

  async deleteMealItem(id: number, mealId: number): Promise<void> {
    await db.delete(mealItems).where(and(eq(mealItems.id, id), eq(mealItems.mealId, mealId)));
  }

  // ── User Item Usage (Epic 3) ─────────────────────────────────────────────
  async recordItemUsage(userId: number, itemType: string, itemName: string, itemId?: number | null): Promise<void> {
    await db.insert(userItemUsage)
      .values({ userId, itemType, itemName, itemId: itemId ?? null, lastUsedAt: new Date(), useCount: 1 })
      .onConflictDoUpdate({
        target: [userItemUsage.userId, userItemUsage.itemName, userItemUsage.itemType],
        set: {
          lastUsedAt: new Date(),
          useCount: sql`${userItemUsage.useCount} + 1`,
          itemId: itemId ?? null,
        },
      });
  }

  async getRecentItems(userId: number, limit = 20): Promise<typeof userItemUsage.$inferSelect[]> {
    return db.select().from(userItemUsage)
      .where(eq(userItemUsage.userId, userId))
      .orderBy(sql`${userItemUsage.lastUsedAt} DESC`)
      .limit(limit);
  }

  async getFrequentItems(userId: number, limit = 20): Promise<typeof userItemUsage.$inferSelect[]> {
    return db.select().from(userItemUsage)
      .where(eq(userItemUsage.userId, userId))
      .orderBy(sql`${userItemUsage.useCount} DESC`)
      .limit(limit);
  }

  // ── Savings Events ─────────────────────────────────────────────────────────

  async createSavingsEvent(userId: number, data: InsertSavingsEvent): Promise<SavingsEvent> {
    const [row] = await db.insert(savingsEvents).values({ ...data, userId }).returning();
    return row;
  }

  async hasSavingsEventForSource(userId: number, sourceType: string, sourceId: number): Promise<boolean> {
    const [row] = await db
      .select({ id: savingsEvents.id })
      .from(savingsEvents)
      .where(
        and(
          eq(savingsEvents.userId, userId),
          eq(savingsEvents.sourceType, sourceType),
          eq(savingsEvents.sourceId, sourceId),
        )
      )
      .limit(1);
    return !!row;
  }

  async getSavingsAggregates(userId: number): Promise<SavingsAggregates> {
    const today = new Date();

    // Monday of current week
    const dow = today.getDay(); // 0=Sun
    const daysToMonday = dow === 0 ? 6 : dow - 1;
    const thisWeekStart = new Date(today);
    thisWeekStart.setDate(today.getDate() - daysToMonday);
    const thisWeekStartStr = thisWeekStart.toISOString().slice(0, 10);

    // Monday of previous week
    const prevWeekStart = new Date(thisWeekStart);
    prevWeekStart.setDate(prevWeekStart.getDate() - 7);
    const prevWeekStartStr = prevWeekStart.toISOString().slice(0, 10);

    // First day of current month
    const thisMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const thisMonthStartStr = thisMonthStart.toISOString().slice(0, 10);

    // Fetch events from prev week start onwards (covers all needed windows)
    const events = await db
      .select()
      .from(savingsEvents)
      .where(
        and(
          eq(savingsEvents.userId, userId),
          sql`${savingsEvents.date} >= ${prevWeekStartStr}`,
        )
      );

    let thisWeekTotal = 0;
    let prevWeekTotal = 0;
    let hasPrevWeekData = false;
    let thisMonthTotal = 0;
    const thisWeekCountsByType = { takeaway_avoided: 0, pantry_used: 0, smart_swap: 0 };

    for (const event of events) {
      const isThisWeek = event.date >= thisWeekStartStr;
      const isPrevWeek = event.date >= prevWeekStartStr && event.date < thisWeekStartStr;
      const isThisMonth = event.date >= thisMonthStartStr;

      if (isThisWeek) {
        thisWeekTotal += event.amount;
        const t = event.type as keyof typeof thisWeekCountsByType;
        if (t in thisWeekCountsByType) thisWeekCountsByType[t]++;
      }
      if (isPrevWeek) {
        prevWeekTotal += event.amount;
        hasPrevWeekData = true;
      }
      if (isThisMonth) {
        thisMonthTotal += event.amount;
      }
    }

    return {
      thisWeekTotal,
      prevWeekTotal: hasPrevWeekData ? prevWeekTotal : null,
      thisMonthTotal,
      thisWeekCountsByType,
    };
  }

  // ── Uplift Applications ────────────────────────────────────────────────────

  async createUpliftApplication(data: InsertMealUpliftApplication): Promise<MealUpliftApplication> {
    const [row] = await db.insert(mealUpliftApplications).values(data).returning();
    return row;
  }

  async getMealUpliftApplications(mealId: number): Promise<MealUpliftApplication[]> {
    return db
      .select()
      .from(mealUpliftApplications)
      .where(
        and(
          eq(mealUpliftApplications.mealId, mealId),
          eq(mealUpliftApplications.status, 'accepted'),
        )
      );
  }

  async getUpliftApplication(id: number): Promise<MealUpliftApplication | undefined> {
    const [row] = await db
      .select()
      .from(mealUpliftApplications)
      .where(eq(mealUpliftApplications.id, id));
    return row;
  }

  async removeUpliftApplication(id: number): Promise<MealUpliftApplication | undefined> {
    const [row] = await db
      .update(mealUpliftApplications)
      .set({ status: 'removed', removedAt: new Date() })
      .where(eq(mealUpliftApplications.id, id))
      .returning();
    return row;
  }

  async updatePlannerEntryMealId(entryId: number, mealId: number): Promise<PlannerEntry | undefined> {
    const [row] = await db
      .update(plannerEntries)
      .set({ mealId })
      .where(eq(plannerEntries.id, entryId))
      .returning();
    return row;
  }

  async acceptHouseholdSafeVariant(entryId: number, variantMealId: number, originalMealId: number): Promise<void> {
    await db
      .update(plannerEntries)
      .set({ mealId: variantMealId, originalMealIdBeforeVariant: originalMealId })
      .where(eq(plannerEntries.id, entryId));
  }

  async updateHouseholdSafeVariantContent(
    variantMealId: number,
    data: { ingredients: string[]; instructions: string[]; householdSafeFor: import("@shared/meal-adaptation").HouseholdSafeForSnapshot; dietTypes?: string[] },
  ): Promise<void> {
    const setFields: Record<string, unknown> = {
      ingredients: data.ingredients,
      instructions: data.instructions,
      householdSafeFor: data.householdSafeFor as any,
    };
    if (data.dietTypes !== undefined) {
      setFields.dietTypes = data.dietTypes;
    }
    await db.update(meals).set(setFields as any).where(eq(meals.id, variantMealId));
  }

  async setMealShowInCookbook(mealId: number, userId: number, show: boolean): Promise<Meal | undefined> {
    const [result] = await db
      .update(meals)
      .set({ showInCookbook: show })
      .where(and(eq(meals.id, mealId), eq(meals.userId, userId)))
      .returning();
    return result;
  }

  async updateMealName(mealId: number, userId: number, name: string): Promise<Meal | undefined> {
    const [result] = await db
      .update(meals)
      .set({ name })
      .where(and(eq(meals.id, mealId), eq(meals.userId, userId)))
      .returning();
    return result;
  }
}

export const storage = new DatabaseStorage();
