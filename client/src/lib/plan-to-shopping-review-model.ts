import type { Meal } from "@shared/schema";
import type { FullDay } from "@/lib/planner-types";

export interface PlanToShoppingReviewItem {
  key: string;
  mealId: number;
  recipeServings: number;
  dayName: string;
  mealName: string;
  slotName: string;
  exactPantryMatches: string[];
}

export interface PlanShoppingSelection {
  mealId: number;
  count: number;
  servingsNeeded: number;
  freezerEligibleServings: number;
  /**
   * 2026-11-27 (P3) — person-servings this meal's cook should yield for the FREEZER,
   * not for eating now ("4 eaters, 2 further family meals" → 8). Computed client-side
   * only (people * futureMeals); the server's shopping-list schema ignores unknown
   * fields, so this rides along in the same selection object without a schema change.
   * Lets the post-add handoff panel pre-fill the freezer-recording dialog with the
   * number the household already entered, instead of asking them to retype it from
   * the review dialog's own summary text.
   */
  toFreeze: number;
  /** Carried through for the same reason — the freezer handoff needs a display name
   *  and this is the one place that already has it without a second lookup. */
  mealName: string;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function exactNameKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-GB");
}

export function buildPlanToShoppingReview(
  days: FullDay[],
  meals: Meal[],
  pantryNames: string[] = [],
): PlanToShoppingReviewItem[] {
  const mealById = new Map(meals.map((meal) => [meal.id, meal]));
  const pantryByKey = new Map(pantryNames.map((name) => [exactNameKey(name), name.trim()]));

  return days
    .slice()
    .sort((a, b) => ((a.dayOfWeek + 6) % 7) - ((b.dayOfWeek + 6) % 7))
    .flatMap((day) => day.entries
      .slice()
      .sort((a, b) => a.position - b.position || a.id - b.id)
      .map((entry) => {
        const meal = mealById.get(entry.mealId);
        const exactPantryMatches = Array.from(new Set((meal?.ingredients ?? [])
          .map((ingredient) => pantryByKey.get(exactNameKey(ingredient)))
          .filter((name): name is string => Boolean(name))));

        return {
          key: String(entry.id),
          mealId: entry.mealId,
          recipeServings: Math.max(1, meal?.servings ?? 1),
          dayName: DAY_NAMES[day.dayOfWeek] ?? "Day",
          mealName: meal?.name ?? "Saved meal unavailable",
          slotName: entry.isDrink ? "Drink" : entry.mealType.charAt(0).toUpperCase() + entry.mealType.slice(1),
          exactPantryMatches,
        };
      }),
    );
}
