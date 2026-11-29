import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PlanToShoppingReviewItem, PlanShoppingSelection } from "@/lib/plan-to-shopping-review-model";

interface PlanToShoppingReviewDialogProps {
  open: boolean;
  weekName: string;
  items: PlanToShoppingReviewItem[];
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (selections: PlanShoppingSelection[]) => void;
}

export function PlanToShoppingReviewDialog({
  open,
  weekName,
  items,
  pending = false,
  onOpenChange,
  onConfirm,
}: PlanToShoppingReviewDialogProps) {
  const dayCount = new Set(items.map((item) => item.dayName)).size;
  const itemKeys = items.map(item => item.key).join(",");
  const [servings, setServings] = useState<Record<string, string>>({});
  const [futureMeals, setFutureMeals] = useState<Record<string, string>>({});
  useEffect(() => {
    if (open) {
      setServings({});
      setFutureMeals({});
    }
  }, [open, itemKeys]);
  const itemComplete = (item: PlanToShoppingReviewItem) => {
    const people = Number(servings[item.key]);
    const future = Number(futureMeals[item.key] ?? "0");
    return Number.isInteger(people) && people > 0 && Number.isInteger(future) && future >= 0;
  };
  const valid = items.length > 0 && items.every(itemComplete);
  const incompleteCount = items.length - items.filter(itemComplete).length;
  const anyTouched = Object.keys(servings).length > 0;
  const totalToCook = valid ? items.reduce((sum, item) => sum + Number(servings[item.key]) * (1 + Number(futureMeals[item.key] ?? "0")), 0) : null;
  const totalToFreeze = valid ? items.reduce((sum, item) => sum + Number(servings[item.key]) * Number(futureMeals[item.key] ?? "0"), 0) : null;
  const confirm = () => {
    if (!valid) return;
    onConfirm(items.map(item => {
      const people = Number(servings[item.key]);
      const future = Number(futureMeals[item.key] ?? "0");
      return {
        mealId: item.mealId,
        count: 1,
        servingsNeeded: people * (1 + future),
        freezerEligibleServings: people,
        // P3 — the per-meal half of totalToFreeze below, carried through to the
        // post-add freezer-recording handoff instead of being display-only.
        toFreeze: people * future,
        mealName: item.mealName,
      };
    }));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto" data-testid="dialog-plan-to-shopping-review">
        <DialogHeader>
          <DialogTitle>Review this week for shopping</DialogTitle>
          <DialogDescription>
            {weekName}: confirm how many people will eat each planned meal, then choose how many more full meals to cook for the freezer. Shopping amounts use person servings.
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-2" aria-label="Meals being added to the shopping list">
          {items.map((item) => {
            const complete = itemComplete(item);
            return (
            <li
              key={item.key}
              className={`flex items-start gap-3 rounded-md border px-3 py-2 ${!complete && anyTouched ? "border-destructive/50" : ""}`}
              data-testid="shopping-review-meal"
            >
              <span className="w-20 shrink-0 text-xs font-medium text-muted-foreground">
                {item.dayName} · {item.slotName}
              </span>
              <span className="min-w-0 flex-1 text-sm">
                <span className="block">{item.mealName}</span>
                <span className="block text-xs text-muted-foreground">Recipe serves {item.recipeServings}</span>
                <span className="mt-2 grid grid-cols-2 gap-2">
                  <label className="text-xs">People eating now
                    <Input type="number" min="1" step="1" value={servings[item.key] ?? ""} onChange={event => setServings(previous => ({ ...previous, [item.key]: event.target.value }))} aria-label={`${item.mealName}: people eating now`} className="mt-1 h-8" />
                  </label>
                  <label className="text-xs">More family meals to freeze
                    <Input type="number" min="0" step="1" value={futureMeals[item.key] ?? "0"} onChange={event => setFutureMeals(previous => ({ ...previous, [item.key]: event.target.value }))} aria-label={`${item.mealName}: more family meals to freeze`} className="mt-1 h-8" />
                  </label>
                </span>
                {!complete && anyTouched && (
                  <span className="mt-1 block text-xs text-destructive">
                    Enter how many people are eating this meal to include it.
                  </span>
                )}
                {item.exactPantryMatches.length > 0 && (
                  <span className="mt-1 block text-xs text-muted-foreground">
                    Exact pantry name match: {item.exactPantryMatches.join(", ")}
                  </span>
                )}
              </span>
            </li>
            );
          })}
        </ul>
        {valid && <p className="text-sm font-medium" data-testid="shopping-review-serving-total">Cook {totalToCook} person serving{totalToCook === 1 ? "" : "s"} total. After cooking, record up to {totalToFreeze} actually frozen serving{totalToFreeze === 1 ? "" : "s"} in Freezer.</p>}
        {!valid && anyTouched && incompleteCount > 0 && (
          <p className="text-sm font-medium text-destructive" data-testid="shopping-review-incomplete-notice">
            {incompleteCount} of {items.length} meal{items.length === 1 ? "" : "s"} still need{incompleteCount === 1 ? "s" : ""} a serving count before you can add this list.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          Existing freezer portions can cover today's servings; extra meals remain on the cooking list. Pantry matches use exact ingredient names only. Review ingredient quantities in Shopping after adding.
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            Keep planning
          </Button>
          <Button variant="default" onClick={confirm} disabled={pending || !valid} data-testid="button-confirm-plan-to-shopping">
            {pending ? "Adding…" : "Add meals to shopping list"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
