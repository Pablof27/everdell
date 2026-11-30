import { GameState } from "../model/gameState";
import { PlayerStatus, Season } from "../model/types";
import { extractFeatures, FEATURE_NAMES } from "./features";

export const SEASONS: Season[] = [
  Season.WINTER,
  Season.SPRING,
  Season.SUMMER,
  Season.AUTUMN,
];

export type Weights = number[][];

const REMAINING_WORKERS_IDX = FEATURE_NAMES.indexOf("remainingGameWorkers");

export function usesContinuousHorizon(weights: Weights): boolean {
  return (
    REMAINING_WORKERS_IDX !== -1 &&
    weights.some((row) => (row[REMAINING_WORKERS_IDX] ?? 0) !== 0)
  );
}

export function evaluate(
  gameState: GameState,
  playerId: string,
  weights: Weights,
  seasonOverride?: Season
): number {
  const features = extractFeatures(gameState, playerId);
  const player = gameState.getPlayer(playerId);
  const season = seasonOverride ?? player.currentSeason;
  const row = weights[SEASONS.indexOf(season)];
  const lastIdx = features.length - 1;
  if (
    gameState.isGameOver() ||
    player.getStatus() === PlayerStatus.GAME_ENDED
  ) {
    const oppWeight = row[lastIdx] < 0 ? row[lastIdx] : -1;
    return features[0] + features[lastIdx] * oppWeight;
  }
  let sum = 0;
  for (let i = 0; i < features.length; i++) {
    sum += features[i] * (row[i] ?? 0);
  }
  return sum;
}

const FEATURE_BOUNDS: Record<string, [number, number]> = {
  points: [1, 1],
  twigs: [0, 1.5],
  resin: [0, 1.8],
  pebbles: [0, 2.2],
  berries: [0, 1.5],
  handCards: [0, 1.2],
  // Keep `availableWorkers` small when `remainingGameWorkers` carries worker value,
  // avoiding a fake PREPARE_FOR_SEASON recall spike.
  availableWorkers: [0, 0.35],
  cityProductionCards: [-0.2, 1.5],
  cityGovernanceCards: [0, 1.8],
  freeDestinations: [0, 1.2],
  freeCitySpaces: [0, 1.5],
  affordableHandCards: [-0.2, 1.0],
  usefulResources: [0, 1.2],
  excessResources: [-0.4, 0.6],
  remainingGameWorkers: [0.1, 2.5],
  upcomingProduction: [0, 2.0],
  freeCritterCombos: [0, 2.0],
  cardTriggers: [0, 2.2],
  discountPower: [0, 2.0],
  highValueHand: [0, 1.8],
  storedOnCards: [0, 1.8],
  eventProgress: [0, 2.2],
  earlyCityClog: [-2.0, 0],
  bestOponentsPoints: [-2.0, -0.35],
};

// Projects candidate weights onto domain-consistent sign bounds so CMA-ES never
// learns degenerate exploits (eg. trashing King/Castle at Haven for negative hand weights).
export function clampWeights(weights: Weights): Weights {
  return weights.map((row) =>
    row.map((w, idx) => {
      const bounds = FEATURE_BOUNDS[FEATURE_NAMES[idx]];
      if (!bounds) {
        return w;
      }
      return Math.max(bounds[0], Math.min(bounds[1], w));
    })
  );
}

export function handTunedWeights(): Weights {
  // Calibrated in exact VP-equivalents: weight = target_VP_per_unit * (divisor / 12),
  // since `points` is scaled by 1/12 with fixed weight 1.0.
  const byName: Record<string, [number, number, number, number]> = {
    points: [1, 1, 1, 1],
    twigs: [0.13, 0.12, 0.09, 0.01],
    resin: [0.16, 0.15, 0.12, 0.02],
    pebbles: [0.23, 0.21, 0.18, 0.03],
    berries: [0.13, 0.13, 0.1, 0.02],
    handCards: [0.11, 0.1, 0.08, 0.01],
    availableWorkers: [0.05, 0.05, 0.05, 0.05],
    cityProductionCards: [0.12, 0.06, 0.04, 0.0],
    cityGovernanceCards: [0.18, 0.14, 0.08, 0.0],
    freeDestinations: [0.08, 0.08, 0.06, 0.02],
    freeCitySpaces: [0.08, 0.12, 0.15, 0.04],
    affordableHandCards: [0.04, 0.05, 0.05, 0.04],
    usefulResources: [0.06, 0.06, 0.06, 0.02],
    excessResources: [-0.02, -0.02, -0.04, -0.04],
    remainingGameWorkers: [0.65, 0.65, 0.68, 0.72],
    upcomingProduction: [0.38, 0.34, 0.36, 0.0],
    freeCritterCombos: [0.32, 0.35, 0.38, 0.25],
    cardTriggers: [0.55, 0.45, 0.3, 0.08],
    discountPower: [0.35, 0.35, 0.28, 0.1],
    highValueHand: [0.22, 0.28, 0.32, 0.12],
    storedOnCards: [0.25, 0.25, 0.25, 0.15],
    eventProgress: [0.3, 0.36, 0.42, 0.48],
    earlyCityClog: [-0.22, -0.2, -0.14, 0.0],
    bestOponentsPoints: [-0.9, -0.95, -1.0, -1.0],
  };
  return SEASONS.map((_, sIdx) =>
    FEATURE_NAMES.map((name) => byName[name][sIdx])
  );
}

// Flattens to the optimizer's search vector; the points weight stays fixed at 1 in every season.
export function toFree(weights: Weights): number[] {
  return weights.reduce<number[]>((free, row) => free.concat(row.slice(1)), []);
}

export function fromFree(free: number[]): Weights {
  const k = free.length / SEASONS.length;
  return SEASONS.map((_, s) => [1, ...free.slice(s * k, (s + 1) * k)]);
}

const AUTUMN_DECAY_INDICES = [1, 2, 3, 4, 5]; // twigs, resin, pebbles, berries, handCards
const AUTUMN_ZERO_FEATURES = new Set([
  "cityProductionCards",
  "upcomingProduction",
  "earlyCityClog",
]);

// Compact 28-parameter representation: 23 base weights + 5 Autumn resource/hand weights,
// smoothly interpolated across Winter -> Spring -> Summer -> Autumn.
export function toTiedFree(weights: Weights): number[] {
  const base = weights[0].slice(1);
  const autumn = AUTUMN_DECAY_INDICES.map((idx) => weights[3][idx]);
  return [...base, ...autumn];
}

export function fromTiedFree(free: number[]): Weights {
  const k = FEATURE_NAMES.length - 1;
  const base = free.slice(0, k);
  const autumnMap = new Map<number, number>();
  AUTUMN_DECAY_INDICES.forEach((featIdx, j) => {
    autumnMap.set(featIdx, free[k + j] ?? 0);
  });
  const blends = [0, 0.12, 0.3, 1.0];
  return blends.map((alpha, sIdx) => {
    const row = [1, ...base];
    AUTUMN_DECAY_INDICES.forEach((featIdx) => {
      const w0 = row[featIdx];
      const w3 = autumnMap.get(featIdx)!;
      row[featIdx] = (1 - alpha) * w0 + alpha * w3;
    });
    if (sIdx === 3) {
      FEATURE_NAMES.forEach((name, idx) => {
        if (AUTUMN_ZERO_FEATURES.has(name)) {
          row[idx] = 0;
        }
      });
    }
    return row;
  });
}

export function weightsToJSON(
  w: Weights
): { featureNames: string[]; seasons: Season[]; weights: Weights } {
  return {
    featureNames: FEATURE_NAMES,
    seasons: SEASONS,
    weights: w,
  };
}

// Matches columns by feature name. Features missing from the file get weight 0, so weights saved
// before a feature existed play exactly as they did (warm start for a new evolution run).
export function weightsFromJSON(json: {
  featureNames: string[];
  seasons: Season[];
  weights: Weights;
}): Weights {
  const unknown = json.featureNames.filter(
    (name) => !FEATURE_NAMES.includes(name)
  );
  if (unknown.length > 0) {
    throw new Error(
      `Weights were saved for features [${json.featureNames}]; [${unknown}] no longer exist`
    );
  }
  if (JSON.stringify(json.seasons) !== JSON.stringify(SEASONS)) {
    throw new Error(
      `Weights were saved for seasons [${json.seasons}], expected [${SEASONS}]`
    );
  }
  return json.weights.map((row) =>
    FEATURE_NAMES.map((name) => {
      const idx = json.featureNames.indexOf(name);
      return idx === -1 ? 0 : row[idx];
    })
  );
}
