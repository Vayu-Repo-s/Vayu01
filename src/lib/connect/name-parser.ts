/**
 * Suggest (editor, product, role) for an ad or ad set from its name, e.g.
 * "Manish_ProductX_Hook#1" → Manish + Product X + hook.
 *
 * Pure and deterministic. Suggestions are only ever shown for 1-click
 * approval; nothing here (or in the endpoint) saves a link.
 */

export type EditorRole = "full" | "hook" | "body" | "cta";

export type Candidate = { id: number; name: string };

export type MatchKind = "exact" | "first_word" | "prefix";

export type CandidateMatch = {
  id: number;
  name: string;
  match: MatchKind;
  /** 1 = exact words, 0.7 = first word of a multi-word name, 0.5 = prefix. */
  score: number;
};

export type FieldSuggestion = {
  best: CandidateMatch;
  /** Other candidates that matched just as well: the UI should ask. */
  ambiguous: boolean;
  alternatives: CandidateMatch[];
};

export type NameSuggestion = {
  editor: FieldSuggestion | null;
  product: FieldSuggestion | null;
  role: { value: EditorRole; source: "keyword" | "default" };
  /** min(editor score, product score); 0 when either is missing. */
  confidence: number;
};

const SCORES: Record<MatchKind, number> = { exact: 1, first_word: 0.7, prefix: 0.5 };
const MIN_PREFIX = 3;
const MAX_WINDOW = 6;
const MAX_ALTERNATIVES = 3;

// A Map, not an object literal: tokens such as "constructor" or "__proto__"
// must never resolve to an inherited Object.prototype property.
const ROLE_WORDS: ReadonlyMap<string, EditorRole> = new Map<string, EditorRole>([
  ["hook", "hook"],
  ["hooks", "hook"],
  ["hk", "hook"],
  ["body", "body"],
  ["cta", "cta"],
  ["calltoaction", "cta"],
  ["full", "full"],
  ["fullvideo", "full"],
]);

/** Fuzzy (non-exact) matches never consume a role word such as "hook". */
function isRoleWord(token: string): boolean {
  return ROLE_WORDS.has(token);
}

/**
 * Words of a name: diacritics stripped, camelCase and letter/digit
 * boundaries split ("ProductX" → product x, "Hook#1" → hook 1), lowercased.
 */
export function tokenize(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .replace(/(\d)([A-Za-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== "");
}

type Span = { start: number; end: number }; // token indexes, end exclusive

type SpanMatch = CandidateMatch & { span: Span };

function bestSpanMatch(tokens: string[], blocked: Set<number>, candidate: Candidate): SpanMatch | null {
  const words = tokenize(candidate.name);
  if (words.length === 0) return null;
  const compact = words.join("");
  const free = (start: number, end: number) => {
    for (let i = start; i < end; i += 1) if (blocked.has(i)) return false;
    return true;
  };
  const found = (match: MatchKind, span: Span): SpanMatch => ({
    id: candidate.id,
    name: candidate.name,
    match,
    score: SCORES[match],
    span,
  });

  // Exact: the same words in a row, or the same letters across separators
  // ("Product X" vs "ProductX", "Glow Serum" vs "glowserum").
  for (let start = 0; start < tokens.length; start += 1) {
    for (let end = start + 1; end <= Math.min(tokens.length, start + MAX_WINDOW); end += 1) {
      if (free(start, end) && tokens.slice(start, end).join("") === compact) return found("exact", { start, end });
    }
  }
  // First word of a multi-word name ("Manish" for "Manish Kumar").
  const first = words[0];
  if (words.length > 1 && first !== undefined && first.length >= MIN_PREFIX) {
    const index = tokens.findIndex((t, i) => !blocked.has(i) && !isRoleWord(t) && t === first);
    if (index >= 0) return found("first_word", { start: index, end: index + 1 });
  }
  // Prefix either way, at least 3 letters ("Mani" ~ "Manish", "Serums" ~ "Serum").
  const index = tokens.findIndex(
    (t, i) =>
      !blocked.has(i) &&
      !isRoleWord(t) &&
      /[a-z]/.test(t) &&
      ((t.length >= MIN_PREFIX && compact.startsWith(t)) || (compact.length >= MIN_PREFIX && t.startsWith(compact))),
  );
  if (index >= 0) return found("prefix", { start: index, end: index + 1 });
  return null;
}

function pick(
  tokens: string[],
  blocked: Set<number>,
  candidates: readonly Candidate[],
): { suggestion: FieldSuggestion; span: Span } | null {
  const matches = candidates
    .map((c) => bestSpanMatch(tokens, blocked, c))
    .filter((m): m is SpanMatch => m !== null)
    // Best score first; then the longer match ("Product X Pro" over "Product X"); then id for stability.
    .sort(
      (a, b) =>
        b.score - a.score || b.span.end - b.span.start - (a.span.end - a.span.start) || a.id - b.id,
    );
  const [top, ...rest] = matches;
  if (top === undefined) return null;
  const strip = ({ id, name, match, score }: SpanMatch): CandidateMatch => ({ id, name, match, score });
  const tied = rest.filter((m) => m.score === top.score && m.span.end - m.span.start === top.span.end - top.span.start);
  return {
    suggestion: {
      best: strip(top),
      ambiguous: tied.length > 0,
      alternatives: rest.slice(0, MAX_ALTERNATIVES).map(strip),
    },
    span: top.span,
  };
}

/**
 * The last role word not used by a name match, preferring the longer form
 * ("full video" over "full"). Role tags usually end a name ("..._Hook#1").
 */
function findRole(tokens: string[], blocked: Set<number>): EditorRole | null {
  for (let start = tokens.length - 1; start >= 0; start -= 1) {
    for (let end = Math.min(tokens.length, start + 3); end > start; end -= 1) {
      let free = true;
      for (let i = start; i < end; i += 1) if (blocked.has(i)) free = false;
      const role = free ? ROLE_WORDS.get(tokens.slice(start, end).join("")) : undefined;
      if (role !== undefined) return role;
    }
  }
  return null;
}

function block(blocked: Set<number>, span: Span) {
  for (let i = span.start; i < span.end; i += 1) blocked.add(i);
}

export function suggestFromName({
  name,
  editors,
  products,
}: {
  name: string;
  editors: readonly Candidate[];
  products: readonly Candidate[];
}): NameSuggestion {
  const tokens = tokenize(name);
  const blocked = new Set<number>();

  // Names first (an exact "Body Lotion" may use a role word), then the role
  // from what is left.
  const editor = pick(tokens, blocked, editors);
  if (editor) block(blocked, editor.span);
  const product = pick(tokens, blocked, products);
  if (product) block(blocked, product.span);
  const role = findRole(tokens, blocked);

  return {
    editor: editor?.suggestion ?? null,
    product: product?.suggestion ?? null,
    role: role === null ? { value: "full", source: "default" } : { value: role, source: "keyword" },
    // The product is optional on a link: an editor alone scores on the editor match.
    confidence: editor
      ? Math.min(editor.suggestion.best.score, product?.suggestion.best.score ?? editor.suggestion.best.score)
      : 0,
  };
}
