const ARCHIVES_PER_TURN = 25;

export async function leaveRoomForOtherWork(handledArchives: number): Promise<void> {
  if (handledArchives > 0 && handledArchives % ARCHIVES_PER_TURN === 0) await new Promise<void>((resolve) => setImmediate(resolve));
}
