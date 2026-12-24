/**
 * The TypeSafe questions that map an ad set name to a workspace editor, and
 * the thresholds the classifier acts on. Every question string lives here:
 * changing one (or the model) changes QUESTION_SET_VERSION's hash input, so
 * the cache re-classifies every ad set on the next run.
 */

export const TYPESAFE_MODEL = "jev-1.16.0";

/** Bump when a question or criterion wording changes, so cached answers are re-asked. */
export const QUESTION_SET_VERSION = 1;

/** Auto-link only when the name clearly names one editor AND the choice is this likely. */
export const AUTO_LINK_NOUL_THRESHOLD = 0.8;
export const AUTO_LINK_CHOICE_THRESHOLD = 0.85;
/** At or above this (but not auto-linked): kept for an Owner/Admin to review. Below: unmatched. */
export const REVIEW_NOUL_THRESHOLD = 0.5;

export const EDITOR_PRESENT_INSTRUCTIONS =
  "Does the ad set name clearly identify exactly one active workspace editor from the active_editors roster?";

export const EDITOR_CHOICE_INSTRUCTIONS = "Which active workspace editor is identified by the ad set name?";

/** The roster key the model answers with. Parsed back by {@link editorIdFromKey}. */
export function editorKey(editorId: number): string {
  return `editor_${editorId}`;
}

export function editorIdFromKey(key: string): number | null {
  const match = /^editor_([1-9]\d{0,15})$/.exec(key);
  if (!match?.[1]) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * "Karan Mehta (matches Karan or Karan Mehta; use only listed roster names, not unconfirmed initials)".
 * A one-word name matches itself only.
 */
export function editorCriterion(name: string): string {
  const full = name.trim().replace(/\s+/g, " ");
  const first = full.split(" ")[0] ?? full;
  const matches = first === full ? full : `${first} or ${full}`;
  return `${full} (matches ${matches}; use only listed roster names, not unconfirmed initials)`;
}
