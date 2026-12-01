// The policy head's fixed output layer: every legal move maps to a key of a
// fixed vocabulary (or null for set-valued decisions, which get uniform priors
// and no policy target). Moves that only differ by how they are paid share
// their card's key.
import { GameState } from "../model/gameState";
import { Card } from "../model/card";
import {
  AdornmentName,
  CardName,
  EventName,
  GameInput,
  GameInputPlayCard,
  GameInputType,
  LocationName,
  ResourceType,
  RiverDestinationName,
  RiverDestinationSpotName,
  VisitorName,
  WorkerPlacementInfo,
} from "../model/types";
import {
  getPaymentForCardOptions,
  isSacrificePlayedCardsMove,
} from "./legalMoves";
import {
  BASE_CARDS,
  BASE_EVENTS,
  BASE_LOCATIONS,
  EncodingProfile,
} from "./encodeState";

const MAX_GENERIC_OPTIONS = 8;
const MAX_PAYMENT_VARIANTS = 4;
const MAX_RELATIVE_SEAT = 3;
const NUM_STATION_TILES = 3;

const CARDS = Object.values(CardName);
const LOCATIONS = Object.values(LocationName);
const EVENTS = Object.values(EventName);

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

const workerPlacementKeys = (
  prefix: string,
  locs: readonly LocationName[] = LOCATIONS,
  cards: readonly CardName[] = CARDS,
  events: readonly EventName[] = EVENTS
) => [
  ...locs.map((l) => `${prefix}:${l}`),
  ...cards.map((c) => `${prefix}CARD:${c}`),
  ...events.map((e) => `${prefix}EVENT:${e}`),
  `${prefix}:none`,
];

// Built from the enums: a model stores this list in its manifest and refuses
// to load against a different one.
export const ACTION_KEYS: readonly string[] = [
  ...CARDS.map((c) => `PLAY:${c}`),
  ...LOCATIONS.map((l) => `LOC:${l}`),
  ...CARDS.flatMap((c) => [`VISIT:${c}:own`, `VISIT:${c}:opp`]),
  ...EVENTS.map((e) => `EVENT:${e}`),
  "PREPARE",
  "END",
  ...range(MAX_RELATIVE_SEAT).map((i) => `PLAYER:${i + 1}`),
  "PLAYER:none",
  ...LOCATIONS.map((l) => `SLOC:${l}`),
  ...range(MAX_GENERIC_OPTIONS).map((i) => `OPT:${i}`),
  ...workerPlacementKeys("WP"),
  ...range(MAX_PAYMENT_VARIANTS).map((i) => `PAYVARIANT:${i}`),
  // Pearlbrook
  ...Object.values(AdornmentName).map((a) => `ADORN:${a}`),
  "ADORN:none",
  ...Object.values(RiverDestinationSpotName).map((s) => `AMB:${s}`),
  "AMB:ferry",
  ...Object.values(RiverDestinationName).map((r) => `RIVER:${r}`),
  // Newleaf
  ...workerPlacementKeys("TICKET"),
  ...CARDS.map((c) => `RESERVE:${c}`),
  ...Object.values(VisitorName).map((v) => `VISITOR:${v}`),
  ...range(NUM_STATION_TILES).map((i) => `TILE:${i}`),
];

export const BASE2P_ACTION_KEYS: readonly string[] = [
  ...BASE_CARDS.map((c) => `PLAY:${c}`),
  ...BASE_LOCATIONS.map((l) => `LOC:${l}`),
  ...BASE_CARDS.flatMap((c) => [`VISIT:${c}:own`, `VISIT:${c}:opp`]),
  ...BASE_EVENTS.map((e) => `EVENT:${e}`),
  "PREPARE",
  "END",
  "PLAYER:1",
  "PLAYER:none",
  ...BASE_LOCATIONS.map((l) => `SLOC:${l}`),
  ...range(MAX_GENERIC_OPTIONS).map((i) => `OPT:${i}`),
  ...workerPlacementKeys("WP", BASE_LOCATIONS, BASE_CARDS, BASE_EVENTS),
  ...range(MAX_PAYMENT_VARIANTS).map((i) => `PAYVARIANT:${i}`),
];

export const NUM_ACTION_KEYS = ACTION_KEYS.length;

export const ACTION_KEY_INDEX: ReadonlyMap<string, number> = new Map(
  ACTION_KEYS.map((key, idx) => [key, idx])
);

export const BASE2P_ACTION_KEY_INDEX: ReadonlyMap<string, number> = new Map(
  BASE2P_ACTION_KEYS.map((key, idx) => [key, idx])
);

export function actionKeysForProfile(
  profile: EncodingProfile = "full"
): readonly string[] {
  return profile === "base2p" ? BASE2P_ACTION_KEYS : ACTION_KEYS;
}

export function actionKeyIndexForProfile(
  profile: EncodingProfile = "full"
): ReadonlyMap<string, number> {
  return profile === "base2p" ? BASE2P_ACTION_KEY_INDEX : ACTION_KEY_INDEX;
}

function workerPlacementKey(
  prefix: string,
  info: WorkerPlacementInfo | null
): string {
  if (!info) {
    return `${prefix}:none`;
  }
  if (info.location) {
    return `${prefix}:${info.location}`;
  }
  if (info.playedCard) {
    return `${prefix}CARD:${info.playedCard.cardName}`;
  }
  return `${prefix}EVENT:${info.event}`;
}

/**
 * The vocabulary key of a legal move of `gameState`'s active player, or null
 * for set-valued decisions (card subsets, resource splits). Deterministic.
 */
export function actionKey(
  gameState: GameState,
  move: GameInput
): string | null {
  switch (move.inputType) {
    case GameInputType.PLAY_CARD:
      return `PLAY:${move.clientOptions.card}`;
    case GameInputType.PLACE_WORKER:
      return `LOC:${move.clientOptions.location}`;
    case GameInputType.VISIT_DESTINATION_CARD: {
      const playedCard = move.clientOptions.playedCard;
      if (!playedCard) {
        return null;
      }
      const owner =
        playedCard.cardOwnerId === gameState.activePlayerId ? "own" : "opp";
      return `VISIT:${playedCard.cardName}:${owner}`;
    }
    case GameInputType.CLAIM_EVENT:
      return `EVENT:${move.clientOptions.event}`;
    case GameInputType.PREPARE_FOR_SEASON:
      return "PREPARE";
    case GameInputType.GAME_END:
      return "END";
    case GameInputType.SELECT_PLAYER: {
      const selected = move.clientOptions.selectedPlayer;
      if (selected === null) {
        return "PLAYER:none";
      }
      const players = gameState.players;
      const me = players.findIndex(
        (p) => p.playerId === gameState.activePlayerId
      );
      const them = players.findIndex((p) => p.playerId === selected);
      const relative = (them - me + players.length) % players.length;
      return them === -1 || relative === 0 ? null : `PLAYER:${relative}`;
    }
    case GameInputType.SELECT_LOCATION:
      return `SLOC:${move.clientOptions.selectedLocation}`;
    case GameInputType.SELECT_OPTION_GENERIC: {
      const idx = move.options.indexOf(move.clientOptions.selectedOption!);
      return idx >= 0 && idx < MAX_GENERIC_OPTIONS ? `OPT:${idx}` : null;
    }
    case GameInputType.SELECT_WORKER_PLACEMENT:
      return workerPlacementKey("WP", move.clientOptions.selectedOption);
    case GameInputType.SELECT_PAYMENT_FOR_CARD: {
      const paid = JSON.stringify(move.clientOptions.paymentOptions.resources);
      const idx = getPaymentForCardOptions(gameState, move).findIndex(
        (resources) => JSON.stringify(resources) === paid
      );
      return idx >= 0 && idx < MAX_PAYMENT_VARIANTS
        ? `PAYVARIANT:${idx}`
        : null;
    }
    case GameInputType.PLAY_ADORNMENT:
    case GameInputType.SELECT_PLAYED_ADORNMENT:
      return `ADORN:${move.clientOptions.adornment ?? "none"}`;
    case GameInputType.PLACE_AMBASSADOR: {
      const loc = move.clientOptions.loc;
      if (!loc) {
        return null;
      }
      return loc.type === "spot" ? `AMB:${loc.spot}` : "AMB:ferry";
    }
    case GameInputType.SELECT_RIVER_DESTINATION:
      return `RIVER:${move.clientOptions.riverDestination}`;
    case GameInputType.PLAY_TRAIN_TICKET:
      return workerPlacementKey("TICKET", move.clientOptions.selectedOption);
    case GameInputType.RESERVE_CARD:
      return move.clientOptions.selectedOption
        ? `RESERVE:${move.clientOptions.selectedOption.card}`
        : null;
    case GameInputType.SELECT_VISITOR:
      return `VISITOR:${move.clientOptions.selectedVisitor}`;
    case GameInputType.SELECT_TRAIN_CAR_TILE: {
      const idx = move.clientOptions.trainCarTileIdx;
      return idx >= 0 && idx < NUM_STATION_TILES ? `TILE:${idx}` : null;
    }
    case GameInputType.SELECT_CARDS:
    case GameInputType.SELECT_CARDS_WITH_SOURCE:
    case GameInputType.SELECT_PLAYED_CARDS:
    case GameInputType.DISCARD_CARDS:
    case GameInputType.SELECT_RESOURCES:
    case GameInputType.UNDO:
      return null;
    default:
      return null;
  }
}

// actionKey() restricted to the vocabulary (anything else counts as unkeyed).
export function vocabularyKey(
  gameState: GameState,
  move: GameInput,
  profile: EncodingProfile = "full"
): string | null {
  const key = actionKey(gameState, move);
  const table = actionKeyIndexForProfile(profile);
  return key !== null && table.has(key) ? key : null;
}

// ---------------------------------------------------------------------------
// Marginal vocabulary for set-valued decisions (SELECT_CARDS*, DISCARD_CARDS,
// SELECT_RESOURCES), giving informed priors and policy targets to the ~23% of
// decisions whose atomic actionKey() is null.
// ---------------------------------------------------------------------------

export const NUM_MARGINAL_SIZES = 9; // SIZE:0 .. SIZE:8

const MARGINAL_RESOURCES = [
  ResourceType.TWIG,
  ResourceType.RESIN,
  ResourceType.PEBBLE,
  ResourceType.BERRY,
] as const;

export const MARGINAL_KEYS: readonly string[] = [
  ...range(NUM_MARGINAL_SIZES).map((i) => `SIZE:${i}`),
  ...CARDS.map((c) => `PICK:${c}`),
  ...CARDS.map((c) => `GIVE:${c}`),
  ...CARDS.map((c) => `DROP:${c}`),
  "PICK:FROM_DECK",
  ...MARGINAL_RESOURCES.map((r) => `GAIN:${r}`),
  ...MARGINAL_RESOURCES.map((r) => `SPEND:${r}`),
];

export const BASE2P_MARGINAL_KEYS: readonly string[] = [
  ...range(NUM_MARGINAL_SIZES).map((i) => `SIZE:${i}`),
  ...BASE_CARDS.map((c) => `PICK:${c}`),
  ...BASE_CARDS.map((c) => `GIVE:${c}`),
  ...BASE_CARDS.map((c) => `DROP:${c}`),
  ...BASE_CARDS.map((c) => `ACTIVATE:${c}`),
  ...MARGINAL_RESOURCES.map((r) => `GAIN:${r}`),
  ...MARGINAL_RESOURCES.map((r) => `SPEND:${r}`),
];

export const NUM_MARGINAL_KEYS = MARGINAL_KEYS.length;

export const MARGINAL_KEY_INDEX: ReadonlyMap<string, number> = new Map(
  MARGINAL_KEYS.map((key, idx) => [key, idx])
);

export const BASE2P_MARGINAL_KEY_INDEX: ReadonlyMap<string, number> = new Map(
  BASE2P_MARGINAL_KEYS.map((key, idx) => [key, idx])
);

export function marginalKeysForProfile(
  profile: EncodingProfile = "full"
): readonly string[] {
  return profile === "base2p" ? BASE2P_MARGINAL_KEYS : MARGINAL_KEYS;
}

export function marginalKeyIndexForProfile(
  profile: EncodingProfile = "full"
): ReadonlyMap<string, number> {
  return profile === "base2p" ? BASE2P_MARGINAL_KEY_INDEX : MARGINAL_KEY_INDEX;
}

export type MarginalMove = {
  // Index in 0..NUM_MARGINAL_SIZES-1 ("SIZE:0" .. "SIZE:8").
  sizeKey: number;
  // [index in NUM_MARGINAL_SIZES..NUM_MARGINAL_KEYS-1, weight], summing to 1 when non-empty.
  elemWeights: [number, number][];
};

function packElemWeights(
  rawKeys: string[],
  table: ReadonlyMap<string, number>
): [number, number][] {
  if (rawKeys.length === 0) {
    return [];
  }
  const counts = new Map<number, number>();
  let valid = 0;
  for (const key of rawKeys) {
    const idx = table.get(key);
    if (idx !== undefined) {
      counts.set(idx, (counts.get(idx) || 0) + 1);
      valid++;
    }
  }
  if (valid === 0) {
    return [];
  }
  const out: [number, number][] = [];
  counts.forEach((cnt, idx) => {
    out.push([idx, cnt / valid]);
  });
  return out;
}

/**
 * Factorized representation of a set-valued move whose `actionKey` is null,
 * or null if the move uses the primary action vocabulary.
 */
export function marginalMove(
  _gameState: GameState,
  move: GameInput,
  profile: EncodingProfile = "full"
): MarginalMove | null {
  const table = marginalKeyIndexForProfile(profile);
  switch (move.inputType) {
    case GameInputType.DISCARD_CARDS: {
      const cards = move.clientOptions.cardsToDiscard;
      const sizeKey = Math.min(NUM_MARGINAL_SIZES - 1, cards.length);
      return {
        sizeKey,
        elemWeights: packElemWeights(
          cards.map((c) => `DROP:${c}`),
          table
        ),
      };
    }
    case GameInputType.SELECT_CARDS: {
      const cards = move.clientOptions.selectedCards;
      const giving =
        move.cardContext === CardName.POST_OFFICE ||
        move.eventContext === EventName.SPECIAL_MASQUERADE_INVITATIONS ||
        !!move.riverDestinationContext;
      const prefix = giving ? "GIVE" : "PICK";
      const sizeKey = Math.min(NUM_MARGINAL_SIZES - 1, cards.length);
      return {
        sizeKey,
        elemWeights: packElemWeights(
          cards.map((c) => `${prefix}:${c}`),
          table
        ),
      };
    }
    case GameInputType.SELECT_CARDS_WITH_SOURCE: {
      const items = move.clientOptions.selectedCards;
      const sizeKey = Math.min(NUM_MARGINAL_SIZES - 1, items.length);
      return {
        sizeKey,
        elemWeights: packElemWeights(
          items.map((it) =>
            it === "FROM_DECK" ? "PICK:FROM_DECK" : `PICK:${it.card}`
          ),
          table
        ),
      };
    }
    case GameInputType.SELECT_PLAYED_CARDS: {
      const items = move.clientOptions.selectedCards;
      const prefix = isSacrificePlayedCardsMove(move)
        ? "DROP"
        : profile === "base2p"
        ? "ACTIVATE"
        : "PICK";
      const sizeKey = Math.min(NUM_MARGINAL_SIZES - 1, items.length);
      return {
        sizeKey,
        elemWeights: packElemWeights(
          items.map((it) => `${prefix}:${it.cardName}`),
          table
        ),
      };
    }
    case GameInputType.SELECT_RESOURCES: {
      const res = move.clientOptions.resources;
      const prefix = move.toSpend ? "SPEND" : "GAIN";
      let total = 0;
      const expanded: string[] = [];
      for (const r of MARGINAL_RESOURCES) {
        const cnt = res[r] || 0;
        if (cnt > 0) {
          total += cnt;
          for (let i = 0; i < cnt; i++) {
            expanded.push(`${prefix}:${r}`);
          }
        }
      }
      const sizeKey = Math.min(NUM_MARGINAL_SIZES - 1, total);
      return {
        sizeKey,
        elemWeights: packElemWeights(expanded, table),
      };
    }
    default:
      return null;
  }
}

const SCARCITY_PENALTY: Record<string, number> = {
  [ResourceType.TWIG]: 0.0,
  [ResourceType.RESIN]: 0.03,
  [ResourceType.BERRY]: 0.05,
  [ResourceType.PEBBLE]: 0.1,
};

/**
 * Marginal key indices (`DROP:<card>`, `SPEND:<res>`) consulted when ranking
 * multiple `PLAY_CARD` payment variants sharing `PLAY:<card>`.
 */
export function paymentVariantMarginalKeys(
  move: GameInputPlayCard,
  profile: EncodingProfile = "full"
): number[] {
  const table = marginalKeyIndexForProfile(profile);
  const out: number[] = [];
  const p = move.clientOptions.paymentOptions;
  if (p.cardToDungeon) {
    const k = table.get(`DROP:${p.cardToDungeon}`);
    if (k !== undefined) {
      out.push(k);
    }
  }
  if (p.cardToUse) {
    const k = table.get(`DROP:${p.cardToUse}`);
    if (k !== undefined) {
      out.push(k);
    }
  }
  if (p.resources) {
    for (const r of MARGINAL_RESOURCES) {
      if ((p.resources[r] || 0) > 0) {
        const k = table.get(`SPEND:${r}`);
        if (k !== undefined) {
          out.push(k);
        }
      }
    }
  }
  return out;
}

/**
 * Relative log-preference among distinct payment options for the same card.
 * Identical `paymentOptions` yield identical scores.
 */
export function paymentVariantLogit(
  gameState: GameState,
  move: GameInputPlayCard,
  getMarginalLogit: (mIdx: number) => number,
  profile: EncodingProfile = "full"
): number {
  if (!move.clientOptions.card) {
    return 0;
  }
  const table = marginalKeyIndexForProfile(profile);
  const player = gameState.getActivePlayer();
  const card = Card.fromName(move.clientOptions.card);
  const p = move.clientOptions.paymentOptions;
  const baseCost =
    (card.baseCost[ResourceType.TWIG] || 0) +
    (card.baseCost[ResourceType.RESIN] || 0) +
    (card.baseCost[ResourceType.PEBBLE] || 0) +
    (card.baseCost[ResourceType.BERRY] || 0);
  const occupiedSpaces = player.getNumOccupiedSpacesInCity();
  let score = 0;

  if (p.useAssociatedCard) {
    score += 1.5;
  }
  if (p.occupyCardWithGoldenLeaf) {
    score += 1.0;
  }

  let resourcesPaid = 0;
  let spendLogitSum = 0;
  if (p.resources) {
    for (const r of MARGINAL_RESOURCES) {
      const cnt = p.resources[r] || 0;
      if (cnt > 0) {
        resourcesPaid += cnt;
        const mIdx = table.get(`SPEND:${r}`);
        if (mIdx !== undefined) {
          spendLogitSum += cnt * getMarginalLogit(mIdx);
        }
        const stock = player.getNumResourcesByType(r);
        score += cnt * (0.02 * Math.min(8, stock) - (SCARCITY_PENALTY[r] || 0));
      }
    }
  }
  score -= 0.12 * resourcesPaid;
  if (resourcesPaid > 0) {
    score += 0.15 * (spendLogitSum / resourcesPaid);
  }

  if (p.cardToUse) {
    if (p.cardToUse === CardName.INN || p.cardToUse === CardName.HOTEL) {
      score += 0.8;
    } else if (p.cardToUse === CardName.QUEEN) {
      // Queen spends an entire worker placement; when raw resources are also
      // affordable, prefer saving the worker unless saving >= 4 scarce resources.
      score -= 1.0;
    } else {
      const saved = Math.max(0, baseCost - resourcesPaid);
      score += 0.35 * (saved - 2.5) + (occupiedSpaces >= 14 ? 0.6 : -0.2);
    }
  }

  if (p.cardToDungeon) {
    const victim = Card.fromName(p.cardToDungeon);
    const dropIdx = table.get(`DROP:${p.cardToDungeon}`);
    const dropLogit = dropIdx !== undefined ? getMarginalLogit(dropIdx) : 0;
    const saved = Math.max(0, baseCost - resourcesPaid);
    score +=
      0.3 * (saved - 2.2) -
      0.5 * victim.baseVP +
      0.2 * dropLogit +
      (occupiedSpaces >= 14 ? 0.6 : -0.6);
  }

  return score;
}
