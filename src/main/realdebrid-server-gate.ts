const REFUSALS_BEFORE_HOLD = 3;
const HOLD_STEPS_MS = [2_000, 4_000, 8_000, 10_000];
const QUIET_BEFORE_RESET_MS = 60_000;
export const SERVER_TURN_MAX_WAIT_MS = 20_000;

interface ServerState {
  refusals: number;
  holds: number;
  heldAt: number;
  heldUntil: number;
  trial: ServerTurn | null;
  waiters: Set<() => void>;
}

export interface ServerTurn {
  answered(): void;
  refused(): void;
  leave(): void;
}

const servers = new Map<string, ServerState>();

function serverOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function wake(state: ServerState): void {
  const waiters = [...state.waiters];
  state.waiters.clear();
  for (const waiter of waiters) waiter();
}

function isHeld(state: ServerState): boolean {
  return state.heldUntil > 0;
}

function openTurn(state: ServerState, now: number): ServerTurn {
  let settled = false;
  const settle = (): boolean => {
    if (settled) return false;
    settled = true;
    if (state.trial === turn) state.trial = null;
    return true;
  };
  const turn: ServerTurn = {
    answered: () => {
      if (!settle()) return;
      state.holds = Math.max(0, state.holds - (isHeld(state) ? 1 : 0));
      state.refusals = state.holds > 0 ? REFUSALS_BEFORE_HOLD - 1 : 0;
      state.heldUntil = 0;
      wake(state);
    },
    refused: () => {
      const wasTrial = state.trial === turn;
      if (!settle()) return;
      const refusedAt = Date.now();
      if (isHeld(state) && !wasTrial) return;
      if (!wasTrial && now < state.heldAt) return;
      if (state.holds > 0 && !wasTrial && refusedAt - state.heldAt >= QUIET_BEFORE_RESET_MS) {
        state.holds = 0;
        state.refusals = 0;
      }
      state.refusals += 1;
      if (!wasTrial && state.refusals < REFUSALS_BEFORE_HOLD) return;
      state.heldAt = refusedAt;
      state.heldUntil = refusedAt + HOLD_STEPS_MS[Math.min(state.holds, HOLD_STEPS_MS.length - 1)];
      state.holds += 1;
      wake(state);
    },
    leave: () => {
      if (settle()) wake(state);
    }
  };
  if (isHeld(state)) state.trial = turn;
  return turn;
}

function pause(state: ServerState, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      state.waiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(1, ms));
    signal.addEventListener("abort", finish, { once: true });
    state.waiters.add(finish);
  });
}

export async function takeRealDebridServerTurn(
  url: string,
  signal: AbortSignal,
  onWait: (remainingMs: number) => void = () => undefined,
  maxWaitMs = SERVER_TURN_MAX_WAIT_MS
): Promise<ServerTurn | null> {
  const server = serverOf(url);
  const state = servers.get(server) || { refusals: 0, holds: 0, heldAt: 0, heldUntil: 0, trial: null, waiters: new Set() };
  servers.set(server, state);
  const giveUpAt = Date.now() + maxWaitMs;
  while (!signal.aborted) {
    const now = Date.now();
    const holdMs = state.heldUntil - now;
    if (!isHeld(state) || (holdMs <= 0 && !state.trial)) return openTurn(state, now);
    if (now >= giveUpAt) return null;
    onWait(Math.max(0, holdMs));
    await pause(state, Math.min(holdMs > 0 ? holdMs : giveUpAt - now, giveUpAt - now), signal);
  }
  return null;
}

export function resetRealDebridServerGate(): void {
  for (const state of servers.values()) wake(state);
  servers.clear();
}
