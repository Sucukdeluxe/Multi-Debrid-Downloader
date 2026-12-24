import type { ExtractionRequestResult } from "../shared/types";

type ExtractNow = (packageId: string) => Promise<ExtractionRequestResult>;

export function describeExtractionRefusal(result: ExtractionRequestResult): string | null {
  if (result.started) return null;
  return result.reason ? `Entpacken nicht gestartet: ${result.reason}` : "Entpacken nicht gestartet";
}

export async function requestExtraction(packageId: string, extractNow: ExtractNow): Promise<string | null> {
  try {
    return describeExtractionRefusal(await extractNow(packageId));
  } catch (error) {
    return `Entpacken konnte nicht gestartet werden: ${String(error)}`;
  }
}
