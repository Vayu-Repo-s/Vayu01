// v1 encodes 40 silhouettes × 12 expressions × 6 eyewear options × 4 facial hair options.
export const PEEP_COUNT = 11520;

export function isPeepPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^\/peeps\/v1\/(0|[1-9]\d{0,4})\.svg$/.exec(value);
  return match !== null && Number(match[1]) < PEEP_COUNT;
}
