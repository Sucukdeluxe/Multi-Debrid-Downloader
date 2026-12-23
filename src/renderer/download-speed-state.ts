export interface DownloadSpeedHistoryState {
  history: number[];
  display: number;
}

export const DOWNLOAD_SPEED_MAX_SAMPLES = 160;

export function updateDownloadSpeedHistory(
  state: DownloadSpeedHistoryState,
  target: number,
  maxSamples = DOWNLOAD_SPEED_MAX_SAMPLES
): DownloadSpeedHistoryState {
  const safeTarget = Math.max(0, Number.isFinite(target) ? target : 0);
  const alpha = safeTarget > state.display ? 0.45 : 0.12;
  let display = state.display + (safeTarget - state.display) * alpha;
  if (display < 1) {
    display = 0;
  }
  if (display === 0 && state.display === 0 && state.history.length >= maxSamples) {
    let allZero = true;
    for (let i = 0; i < state.history.length; i += 1) {
      if (state.history[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return state;
  }
  const history = state.history.length >= maxSamples
    ? [...state.history.slice(state.history.length - maxSamples + 1), display]
    : [...state.history, display];
  return { history, display };
}
