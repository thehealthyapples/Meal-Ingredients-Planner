import assert from "node:assert/strict";
import { planServings } from "../../shared/serving-plan";
import { scaleIngredient, hasScalableQuantity } from "../../shared/scale-ingredient";
import { consolidateAndNormalize } from "../lib/ingredient-normalization-service";

const familyBatch = planServings(4, 1, 0, 12, 4);
assert.deepEqual(familyBatch, {
  requested: 12, deducted: 0, toCook: 12, recipeMultiplier: 3, frozenRemaining: 0,
});
assert.equal(scaleIngredient("2 onions", 4, familyBatch.toCook), "6 onions");
assert.equal(consolidateAndNormalize([scaleIngredient("200 g rice", 4, familyBatch.toCook)])[0].quantity, 600);

const withFrozenDinner = planServings(4, 1, 2, 12, 4);
assert.equal(withFrozenDinner.deducted, 2);
assert.equal(withFrozenDinner.toCook, 10);
assert.equal(withFrozenDinner.frozenRemaining, 0);
assert.equal(scaleIngredient("200 g rice", 4, withFrozenDinner.toCook), "500 g rice");

const firstDinner = planServings(4, 1, 4, 4, 4);
const secondDinner = planServings(4, 1, firstDinner.frozenRemaining, 4, 4);
assert.equal(firstDinner.toCook, 0);
assert.equal(secondDinner.toCook, 4);

const legacyBatch = planServings(4, 2, 0);
assert.equal(legacyBatch.requested, 8);
assert.equal(legacyBatch.recipeMultiplier, 2);
assert.equal(hasScalableQuantity("salt to taste"), false);
assert.equal(scaleIngredient("salt to taste", 4, 12), "salt to taste");

console.log("P3 person-serving arithmetic passed");
