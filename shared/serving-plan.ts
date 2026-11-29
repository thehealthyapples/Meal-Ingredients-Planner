/** All freezer quantities are person servings. Legacy count means whole recipe batches. */
export function planServings(
  recipeServings: number,
  count: number,
  frozenAvailable: number,
  servingsNeeded?: number,
  freezerEligibleServings?: number,
) {
  const recipeSize = Math.max(1, recipeServings);
  const requested = servingsNeeded ?? count * recipeSize;
  const eligible = Math.min(requested, freezerEligibleServings ?? requested);
  const deducted = Math.min(Math.max(0, frozenAvailable), eligible);
  const toCook = requested - deducted;
  return { requested, deducted, toCook, recipeMultiplier: toCook / recipeSize, frozenRemaining: frozenAvailable - deducted };
}
