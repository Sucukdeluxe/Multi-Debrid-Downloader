const MISSING_SPACE_TEXTS = [
  "nicht genug speicherplatz",
  "zu wenig speicherplatz",
  "speicher-kontingent",
  "disk full",
  "no space left",
  "not enough space",
  "disk quota exceeded",
  "enospc",
  "edquot"
];

export function isDiskSpaceErrorText(text: unknown): boolean {
  const lower = String(text ?? "").toLowerCase();
  return MISSING_SPACE_TEXTS.some((entry) => lower.includes(entry));
}
