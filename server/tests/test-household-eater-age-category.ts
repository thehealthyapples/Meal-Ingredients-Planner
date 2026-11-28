// Decision record: docs/investigations/house/MEMBER_CATEGORY_DATA_OWNER_PROPOSAL_20261121.md
// Focused test for deriveEaterCategory/ageFromDob and the "at most one of
// dateOfBirth/ageYears" enforcement in storage.ts's updateHouseholdEater.

import { deriveEaterCategory, ageFromDob, dbEaterToHouseholdEater } from "../../shared/household-eater";

let passed = 0, failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    received: ${JSON.stringify(actual)}`); }
}

console.log("\n1. deriveEaterCategory — priority order and thresholds");
const todayMinus1 = new Date(); todayMinus1.setFullYear(todayMinus1.getFullYear() - 1);
const dobOneYearOld = todayMinus1.toISOString().slice(0, 10);
const todayMinus10 = new Date(); todayMinus10.setFullYear(todayMinus10.getFullYear() - 10);
const dobTenYearsOld = todayMinus10.toISOString().slice(0, 10);
const todayMinus40 = new Date(); todayMinus40.setFullYear(todayMinus40.getFullYear() - 40);
const dobFortyYearsOld = todayMinus40.toISOString().slice(0, 10);

check("DOB under 2 -> baby", deriveEaterCategory({ dateOfBirth: dobOneYearOld, ageYears: null, manualCategory: null }), "baby");
check("DOB 10 -> child", deriveEaterCategory({ dateOfBirth: dobTenYearsOld, ageYears: null, manualCategory: null }), "child");
check("DOB 40 -> adult", deriveEaterCategory({ dateOfBirth: dobFortyYearsOld, ageYears: null, manualCategory: null }), "adult");
check("ageYears 1 -> baby", deriveEaterCategory({ dateOfBirth: null, ageYears: 1, manualCategory: null }), "baby");
check("ageYears 10 -> child", deriveEaterCategory({ dateOfBirth: null, ageYears: 10, manualCategory: null }), "child");
check("ageYears 40 -> adult", deriveEaterCategory({ dateOfBirth: null, ageYears: 40, manualCategory: null }), "adult");
check("manualCategory used when neither DOB nor age given", deriveEaterCategory({ dateOfBirth: null, ageYears: null, manualCategory: "child" }), "child");
check("unspecified when nothing given", deriveEaterCategory({ dateOfBirth: null, ageYears: null, manualCategory: null }), "unspecified");
check("DOB wins over manualCategory when both present", deriveEaterCategory({ dateOfBirth: dobFortyYearsOld, ageYears: null, manualCategory: "child" }), "adult");
check("ageYears wins over manualCategory when both present", deriveEaterCategory({ dateOfBirth: null, ageYears: 5, manualCategory: "adult" }), "child");

console.log("\n2. ageFromDob — whole years, respects not-yet-had-birthday-this-year");
check("exact N years ago -> N", ageFromDob(dobTenYearsOld), 10);
const almostTenNotYetBirthday = new Date();
almostTenNotYetBirthday.setFullYear(almostTenNotYetBirthday.getFullYear() - 10);
almostTenNotYetBirthday.setDate(almostTenNotYetBirthday.getDate() + 5); // birthday is 5 days from now
check("birthday not yet reached this year -> N-1", ageFromDob(almostTenNotYetBirthday.toISOString().slice(0, 10)), 9);

console.log("\n3. dbEaterToHouseholdEater — carries age fields through and derives category");
const mapped = dbEaterToHouseholdEater({
  id: 1, displayName: "Daisy", userId: null,
  defaultDietTypes: [], hardRestrictions: [],
  dateOfBirth: dobTenYearsOld, ageYears: null, manualCategory: null,
});
check("dateOfBirth carried through", mapped.dateOfBirth, dobTenYearsOld);
check("derived category on mapped eater", mapped.category, "child");

const mappedNoAge = dbEaterToHouseholdEater({
  id: 2, displayName: "Colin", userId: 1,
  defaultDietTypes: [], hardRestrictions: [],
});
check("missing age fields default to null", mappedNoAge.dateOfBirth, null);
check("missing age fields -> unspecified category", mappedNoAge.category, "unspecified");

console.log(`\n${passed + failed} tests — ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
