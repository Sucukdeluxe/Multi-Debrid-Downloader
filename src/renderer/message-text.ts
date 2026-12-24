const LONG_DASHES = /[\u2013\u2014]/g;

export function withPlainDashes(text: string): string {
  return text.replace(LONG_DASHES, "-");
}
