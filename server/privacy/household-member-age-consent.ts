/** Writing a household eater's dateOfBirth/ageYears/manualCategory requires this consent. */
export async function hasHouseholdMemberAgeConsent(userId: number): Promise<boolean> {
  try {
    const { currentConsents } = await import("./consent-service.js");
    const consent = (await currentConsents(userId)).find((item) => item.consentType === "household-member-age");
    return Boolean(consent?.granted);
  } catch {
    return false;
  }
}
