export const HELD_WRITE_THRESHOLD_MS = 500;
export const HELD_WRITE_TTL_MS = 90_000;

let heldUntilMs = 0;

export function noteHeldFileWrite(now = Date.now()): void {
  heldUntilMs = Math.max(heldUntilMs, now + HELD_WRITE_TTL_MS);
}

export function shouldWriteThrough(now = Date.now()): boolean {
  return now < heldUntilMs;
}

export function resetHeldFileWrites(): void {
  heldUntilMs = 0;
}
