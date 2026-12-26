export const syncDaysError = "Enter a whole number from 1 to 365 for Meta sync history.";

export function validSyncDays(days: number) {
  return Number.isInteger(days) && days >= 1 && days <= 365;
}
