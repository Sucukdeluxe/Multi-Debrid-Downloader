export const HELD_WRITE_THRESHOLD_MS = 500;

let cachedWritesHeld = false;

export function noteHeldFileWrite(): void {
  cachedWritesHeld = true;
}

export function shouldWriteThrough(): boolean {
  return cachedWritesHeld;
}

export function resetHeldFileWrites(): void {
  cachedWritesHeld = false;
}
