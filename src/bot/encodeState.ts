// Network input: the game from the point of view of one seat (the player to
// move). Every feature is a small non-negative integer (a count or a flag),
// stored as-is in self-play files (Uint8) and divided by its scale for the
// network. Never encodes hidden information: other players' hands, the deck
// and the discard pile only contribute their sizes.
import { GameState } from "../model/gameState";
import { Card } from "../model/card";
import { Event } from "../model/event";
import { Location } from "../model/location";
import { Player } from "../model/player";
import {
  CardName,
  CardType,
  EventName,
  GameInputMultiStep,
  GameInputType,
  LocationName,
  PlayerStatus,
  ResourceType,
  Season,
} from "../model/types";

export type EncodingProfile = "full" | "base2p";

export const ENCODING_PROFILES: readonly EncodingProfile[] = ["full", "base2p"];

const CARDS = Object.values(CardName);
const LOCATIONS = Object.values(LocationName);
const EVENTS = Object.values(EventName);

export const BASE_CARDS = CARDS.filter((c) => !Card.fromName(c).expansion);
export const BASE_LOCATIONS = LOCATIONS.filter(
  (l) => !Location.fromName(l).expansion
);
export const BASE_EVENTS = EVENTS.filter((e) => !Event.fromName(e).expansion);

const CARD_TYPES_ORDER = [
  CardType.TRAVELER,
  CardType.PRODUCTION,
  CardType.DESTINATION,
  CardType.GOVERNANCE,
  CardType.PROSPERITY,
] as const;

const PLANNING_LABELS = [
  "freeCitySpaces",
  "cityNearFull",
  "cityFull",
  "spaceOpeners",
  "typeTraveler",
  "typeProduction",
  "typeDestination",
  "typeGovernance",
  "typeProsperity",
  "uniqueCount",
  "commonCount",
  "totalActionsLeft",
] as const;

const PLANNING_SCALES = [15, 1, 1, 3, 6, 6, 6, 6, 6, 10, 10, 10] as const;

const HAND_STATS_LABELS = [
  "freeCritterChains",
  "handProsperity",
  "handConstructions",
  "handCritters",
] as const;

const HAND_STATS_SCALES = [4, 4, 8, 8] as const;
const SEASONS = [Season.WINTER, Season.SPRING, Season.SUMMER, Season.AUTUMN];
const STATUSES = [
  PlayerStatus.DURING_SEASON,
  PlayerStatus.PREPARING_FOR_SEASON,
  PlayerStatus.GAME_ENDED,
];
const RESOURCES = Object.values(ResourceType);
const STORED_RESOURCES = [
  ResourceType.TWIG,
  ResourceType.RESIN,
  ResourceType.PEBBLE,
  ResourceType.BERRY,
] as const;
const DECISION_FLAGS = [
  "toSpend",
  "startingResources",
  "mustSelectOne",
  "fromDeckOption",
] as const;
const PENDING_TYPES: (GameInputMultiStep["inputType"] | "none")[] = [
  "none",
  GameInputType.SELECT_CARDS,
  GameInputType.SELECT_CARDS_WITH_SOURCE,
  GameInputType.SELECT_PLAYED_CARDS,
  GameInputType.SELECT_PLAYER,
  GameInputType.SELECT_RESOURCES,
  GameInputType.SELECT_LOCATION,
  GameInputType.SELECT_WORKER_PLACEMENT,
  GameInputType.DISCARD_CARDS,
  GameInputType.SELECT_PAYMENT_FOR_CARD,
  GameInputType.SELECT_OPTION_GENERIC,
  GameInputType.SELECT_PLAYED_ADORNMENT,
  GameInputType.SELECT_RIVER_DESTINATION,
  GameInputType.SELECT_TRAIN_CAR_TILE,
  GameInputType.SELECT_VISITOR,
];

const BASE_PENDING_TYPES: (GameInputMultiStep["inputType"] | "none")[] = [
  "none",
  GameInputType.SELECT_CARDS,
  GameInputType.SELECT_PLAYED_CARDS,
  GameInputType.SELECT_PLAYER,
  GameInputType.SELECT_RESOURCES,
  GameInputType.SELECT_LOCATION,
  GameInputType.SELECT_WORKER_PLACEMENT,
  GameInputType.DISCARD_CARDS,
  GameInputType.SELECT_PAYMENT_FOR_CARD,
  GameInputType.SELECT_OPTION_GENERIC,
];

const CARD_INDEX = new Map(CARDS.map((c, i) => [c, i]));
const EVENT_INDEX = new Map(EVENTS.map((e, i) => [e, i]));
const LOCATION_INDEX = new Map(LOCATIONS.map((l, i) => [l, i]));

const BASE_CARD_INDEX = new Map(BASE_CARDS.map((c, i) => [c, i]));
const BASE_EVENT_INDEX = new Map(BASE_EVENTS.map((e, i) => [e, i]));
const BASE_LOCATION_INDEX = new Map(BASE_LOCATIONS.map((l, i) => [l, i]));

type BaseEventMeta =
  | { kind: "basic"; typeIdx: number; target: number }
  | { kind: "special"; reqIndices: number[] };

const BASE_EVENT_META: BaseEventMeta[] = BASE_EVENTS.map((ev) => {
  if (ev === EventName.BASIC_THREE_GOVERNANCE) {
    return { kind: "basic", typeIdx: 3, target: 3 };
  }
  if (ev === EventName.BASIC_THREE_DESTINATION) {
    return { kind: "basic", typeIdx: 2, target: 3 };
  }
  if (ev === EventName.BASIC_THREE_TRAVELER) {
    return { kind: "basic", typeIdx: 0, target: 3 };
  }
  if (ev === EventName.BASIC_FOUR_PRODUCTION) {
    return { kind: "basic", typeIdx: 1, target: 4 };
  }
  const req = Event.fromName(ev).requiredCards || [];
  return {
    kind: "special",
    reqIndices: req
      .map((c) => BASE_CARD_INDEX.get(c))
      .filter((x): x is number => x !== undefined),
  };
});

type Block = {
  name: string;
  size: number;
  scale: number;
  scales?: readonly number[];
  labels?: readonly string[];
};

function playerBlocks(
  prefix: string,
  withHand: boolean,
  profile: EncodingProfile = "full"
): Block[] {
  const cards = profile === "base2p" ? BASE_CARDS : CARDS;
  const events = profile === "base2p" ? BASE_EVENTS : EVENTS;
  const base: Block[] = [
    { name: `${prefix}.season`, size: 4, scale: 1, labels: SEASONS },
    { name: `${prefix}.status`, size: 3, scale: 1, labels: STATUSES },
    { name: `${prefix}.availableWorkers`, size: 1, scale: 6 },
    { name: `${prefix}.handSize`, size: 1, scale: 8 },
    { name: `${prefix}.points`, size: 1, scale: 50 },
    { name: `${prefix}.resources`, size: 6, scale: 10, labels: RESOURCES },
    { name: `${prefix}.city`, size: cards.length, scale: 3, labels: cards },
    {
      name: `${prefix}.unoccupiedConstructions`,
      size: cards.length,
      scale: 3,
      labels: cards,
    },
    {
      name: `${prefix}.openDestinations`,
      size: cards.length,
      scale: 2,
      labels: cards,
    },
    {
      name: `${prefix}.citySize`,
      size: 3,
      scale: 15,
      labels: ["occupiedSpaces", "critters", "constructions"],
    },
    { name: `${prefix}.storedVP`, size: 1, scale: 12 },
    {
      name: `${prefix}.storedResources`,
      size: STORED_RESOURCES.length,
      scale: 6,
      labels: [...STORED_RESOURCES],
    },
    { name: `${prefix}.dungeonUsed`, size: 1, scale: 2 },
    { name: `${prefix}.permanentWorkers`, size: 1, scale: 4 },
    { name: `${prefix}.productionsLeft`, size: 1, scale: 2 },
    ...(withHand
      ? [
          {
            name: `${prefix}.hand`,
            size: cards.length,
            scale: 3,
            labels: cards,
          },
        ]
      : []),
    {
      name: `${prefix}.claimedEvents`,
      size: events.length,
      scale: 1,
      labels: events,
    },
  ];
  if (profile === "base2p") {
    base.push(
      {
        name: `${prefix}.planning`,
        size: PLANNING_LABELS.length,
        scale: 1,
        scales: PLANNING_SCALES,
        labels: PLANNING_LABELS,
      },
      {
        name: `${prefix}.eventProgress`,
        size: events.length,
        scale: 2,
        labels: events,
      }
    );
    if (withHand) {
      base.push(
        {
          name: `${prefix}.handEventComplete`,
          size: events.length,
          scale: 1,
          labels: events,
        },
        {
          name: `${prefix}.handStats`,
          size: HAND_STATS_LABELS.length,
          scale: 1,
          scales: HAND_STATS_SCALES,
          labels: HAND_STATS_LABELS,
        }
      );
    }
  }
  return base;
}

function boardBlocks(profile: EncodingProfile = "full"): Block[] {
  const cards = profile === "base2p" ? BASE_CARDS : CARDS;
  const locs = profile === "base2p" ? BASE_LOCATIONS : LOCATIONS;
  const events = profile === "base2p" ? BASE_EVENTS : EVENTS;
  const pendingTypes =
    profile === "base2p" ? BASE_PENDING_TYPES : PENDING_TYPES;
  return [
    { name: "board.meadow", size: cards.length, scale: 4, labels: cards },
    {
      name: "board.presentLocations",
      size: locs.length,
      scale: 1,
      labels: locs,
    },
    {
      name: "board.myWorkers",
      size: locs.length,
      scale: 2,
      labels: locs,
    },
    {
      name: "board.otherWorkers",
      size: locs.length,
      scale: 3,
      labels: locs,
    },
    {
      name: "board.unclaimedEvents",
      size: events.length,
      scale: 1,
      labels: events,
    },
    { name: "board.deckSize", size: 1, scale: 60 },
    { name: "board.discardSize", size: 1, scale: 60 },
    ...(profile === "full"
      ? [{ name: "board.station", size: cards.length, scale: 3, labels: cards }]
      : []),
    {
      name: "decision.type",
      size: pendingTypes.length,
      scale: 1,
      labels: pendingTypes,
    },
    { name: "decision.card", size: cards.length, scale: 1, labels: cards },
    {
      name: "decision.location",
      size: locs.length,
      scale: 1,
      labels: locs,
    },
    { name: "decision.event", size: events.length, scale: 1, labels: events },
    {
      name: "decision.select",
      size: 2,
      scale: 8,
      labels: ["min", "max"],
    },
    {
      name: "decision.cardOptions",
      size: cards.length,
      scale: 4,
      labels: cards,
    },
    {
      name: "decision.flags",
      size: DECISION_FLAGS.length,
      scale: 1,
      labels: [...DECISION_FLAGS],
    },
  ];
}

function layout(
  numPlayers: number,
  profile: EncodingProfile = "full"
): Block[] {
  const blocks = playerBlocks("me", true, profile);
  for (let i = 1; i < numPlayers; i++) {
    blocks.push(...playerBlocks(`opp${i}`, false, profile));
  }
  return blocks.concat(boardBlocks(profile));
}

export function stateDim(
  numPlayers: number,
  profile: EncodingProfile = "full"
): number {
  return layout(numPlayers, profile).reduce((n, b) => n + b.size, 0);
}

// 2-player full game: 1309; 2-player base game profile: 810.
export const STATE_DIM = stateDim(2, "full");
export const BASE2P_STATE_DIM = stateDim(2, "base2p");

export function featureNames(
  numPlayers: number,
  profile: EncodingProfile = "full"
): string[] {
  return layout(numPlayers, profile).flatMap(({ name, size, labels }) =>
    labels ? labels.map((l) => `${name}.${l}`) : size === 1 ? [name] : []
  );
}

// Divisor of each raw feature: the scaling table shared with the trainer.
export function featureScales(
  numPlayers: number,
  profile: EncodingProfile = "full"
): number[] {
  return layout(numPlayers, profile).flatMap(({ size, scale, scales }) =>
    scales ? Array.from(scales) : new Array(size).fill(scale)
  );
}

function productionsRemaining(player: Player): number {
  if (player.getStatus() === PlayerStatus.GAME_ENDED) {
    return 0;
  }
  switch (player.currentSeason) {
    case Season.WINTER:
      return 2;
    case Season.SPRING:
    case Season.SUMMER:
      return 1;
    case Season.AUTUMN:
      return 0;
  }
}

function totalActionsRemaining(player: Player): number {
  if (player.getStatus() === PlayerStatus.GAME_ENDED) {
    return 0;
  }
  let future = 0;
  switch (player.currentSeason) {
    case Season.WINTER:
      future = 4; // +1 Spring, +1 Summer, +2 Autumn
      break;
    case Season.SPRING:
      future = 3; // +1 Summer, +2 Autumn
      break;
    case Season.SUMMER:
      future = 2; // +2 Autumn
      break;
    case Season.AUTUMN:
      future = 0;
      break;
  }
  return player.numAvailableWorkers + future;
}

const BASE_EVERTREE_IDX = BASE_CARD_INDEX.get(CardName.EVERTREE) ?? -1;
const BASE_UNIVERSITY_IDX = BASE_CARD_INDEX.get(CardName.UNIVERSITY) ?? -1;
const BASE_DUNGEON_IDX = BASE_CARD_INDEX.get(CardName.DUNGEON) ?? -1;
const BASE_MONK_IDX = BASE_CARD_INDEX.get(CardName.MONK) ?? -1;
const BASE_RUINS_IDX = BASE_CARD_INDEX.get(CardName.RUINS) ?? -1;

function writePlayer(
  out: Uint8Array,
  offset: number,
  gameState: GameState,
  player: Player,
  withHand: boolean,
  profile: EncodingProfile = "full"
): number {
  const cards = profile === "base2p" ? BASE_CARDS : CARDS;
  const cardIndex = profile === "base2p" ? BASE_CARD_INDEX : CARD_INDEX;
  const events = profile === "base2p" ? BASE_EVENTS : EVENTS;
  const eventIndex = profile === "base2p" ? BASE_EVENT_INDEX : EVENT_INDEX;

  const put = (idx: number, value: number) => {
    out[idx] = value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
  };
  let o = offset;
  put(o + SEASONS.indexOf(player.currentSeason), 1);
  o += SEASONS.length;
  put(o + STATUSES.indexOf(player.getStatus()), 1);
  o += STATUSES.length;
  put(o++, player.numAvailableWorkers);
  put(o++, player.numCardsInHand);
  put(o++, player.getPoints(gameState));
  RESOURCES.forEach((r, i) => put(o + i, player.getNumResourcesByType(r)));
  o += RESOURCES.length;

  const cityOffset = o;
  const unoccOffset = cityOffset + cards.length;
  const openDestOffset = unoccOffset + cards.length;
  let storedVP = 0;
  const storedRes = [0, 0, 0, 0];
  let dungeonUsed = 0;
  const typeCounts = [0, 0, 0, 0, 0];
  let uniqueCount = 0;
  let commonCount = 0;

  player.forEachPlayedCard((info) => {
    const { cardName, usedForCritter, workers, resources, pairedCards } = info;
    const card = Card.fromName(cardName);
    const cIdx = cardIndex.get(cardName);
    if (cIdx !== undefined) {
      out[cityOffset + cIdx]++;
      if (card.isConstruction && !usedForCritter) {
        out[unoccOffset + cIdx]++;
      }
      if (card.cardType === CardType.DESTINATION) {
        const maxSpots = card.getNumWorkerSpotsForPlayer(player);
        const freeSpots = Math.max(
          0,
          maxSpots - (workers ? workers.length : 0)
        );
        if (freeSpots > 0) {
          out[openDestOffset + cIdx] += freeSpots;
        }
      }
    }
    if (profile === "base2p") {
      const tIdx = CARD_TYPES_ORDER.indexOf(card.cardType);
      if (tIdx !== -1) {
        typeCounts[tIdx]++;
      }
      if (card.isUnique) {
        uniqueCount++;
      } else {
        commonCount++;
      }
    }
    if (resources) {
      storedVP += resources[ResourceType.VP] || 0;
      STORED_RESOURCES.forEach((r, rIdx) => {
        storedRes[rIdx] += resources[r] || 0;
      });
    }
    if (cardName === CardName.DUNGEON && pairedCards) {
      dungeonUsed += pairedCards.length;
    }
  });
  (Object.keys(player.claimedEvents) as EventName[]).forEach((evName) => {
    const evInfo = player.claimedEvents[evName];
    if (evInfo && evInfo.storedResources) {
      storedVP += evInfo.storedResources[ResourceType.VP] || 0;
      STORED_RESOURCES.forEach((r, rIdx) => {
        storedRes[rIdx] += evInfo.storedResources![r] || 0;
      });
    }
  });
  o = openDestOffset + cards.length;

  const occupiedSpaces = player.getNumOccupiedSpacesInCity();
  put(o++, occupiedSpaces);
  put(o++, player.getNumPlayedCritters());
  put(o++, player.getNumPlayedConstructions());
  put(o++, Math.min(36, storedVP));
  storedRes.forEach((val, i) => put(o + i, Math.min(18, val)));
  o += STORED_RESOURCES.length;
  put(o++, dungeonUsed);
  put(o++, player.getNumPermanentWorkers());
  put(o++, productionsRemaining(player));

  let handOffset = -1;
  const handTypeCounts = [0, 0, 0, 0, 0];
  let handConstructions = 0;
  let handCritters = 0;
  if (withHand) {
    handOffset = o;
    player.getCardsInHand().forEach((cardName) => {
      const cIdx = cardIndex.get(cardName);
      if (cIdx !== undefined) {
        out[o + cIdx]++;
      }
      if (profile === "base2p") {
        const card = Card.fromName(cardName);
        const tIdx = CARD_TYPES_ORDER.indexOf(card.cardType);
        if (tIdx !== -1) {
          handTypeCounts[tIdx]++;
        }
        if (card.isConstruction) {
          handConstructions++;
        } else {
          handCritters++;
        }
      }
    });
    o += cards.length;
  }
  (Object.keys(player.claimedEvents) as EventName[]).forEach((event) => {
    const eIdx = eventIndex.get(event);
    if (eIdx !== undefined) {
      put(o + eIdx, 1);
    }
  });
  o += events.length;

  if (profile === "base2p") {
    // 1. Planning & slot-budget block (12 features).
    put(o++, Math.max(0, 15 - occupiedSpaces));
    put(o++, occupiedSpaces >= 13 ? 1 : 0);
    put(o++, occupiedSpaces >= 15 ? 1 : 0);
    let spaceOpeners = 0;
    if (BASE_UNIVERSITY_IDX >= 0 && out[cityOffset + BASE_UNIVERSITY_IDX] > 0) {
      spaceOpeners++;
    }
    if (BASE_DUNGEON_IDX >= 0 && out[cityOffset + BASE_DUNGEON_IDX] > 0) {
      const maxPrisoners =
        BASE_MONK_IDX >= 0 && out[cityOffset + BASE_MONK_IDX] > 0 ? 2 : 1;
      spaceOpeners += Math.max(0, maxPrisoners - dungeonUsed);
    }
    if (
      withHand &&
      BASE_RUINS_IDX >= 0 &&
      (out[handOffset + BASE_RUINS_IDX] > 0 ||
        gameState.meadowCards.indexOf(CardName.RUINS) !== -1)
    ) {
      spaceOpeners++;
    }
    put(o++, Math.min(4, spaceOpeners));
    for (let t = 0; t < 5; t++) {
      put(o++, typeCounts[t]);
    }
    put(o++, uniqueCount);
    put(o++, commonCount);
    put(o++, totalActionsRemaining(player));

    // 2. Unclaimed board event race readiness (0 / 1 / 2).
    for (let eIdx = 0; eIdx < BASE_EVENTS.length; eIdx++) {
      const ev = BASE_EVENTS[eIdx];
      if (!(ev in gameState.eventsMap) || gameState.eventsMap[ev]) {
        continue;
      }
      const meta = BASE_EVENT_META[eIdx];
      let prog = 0;
      if (meta.kind === "basic") {
        const have = typeCounts[meta.typeIdx];
        prog = have >= meta.target ? 2 : have === meta.target - 1 ? 1 : 0;
      } else if (meta.reqIndices.length > 0) {
        let met = 0;
        for (let r = 0; r < meta.reqIndices.length; r++) {
          if (out[cityOffset + meta.reqIndices[r]] > 0) {
            met++;
          }
        }
        prog =
          met >= meta.reqIndices.length
            ? 2
            : met === meta.reqIndices.length - 1
            ? 1
            : 0;
      }
      if (prog > 0) {
        put(o + eIdx, prog);
      }
    }
    o += BASE_EVENTS.length;

    if (withHand) {
      // 3. Hand completes an unclaimed board event (20 features).
      for (let eIdx = 0; eIdx < BASE_EVENTS.length; eIdx++) {
        const ev = BASE_EVENTS[eIdx];
        if (!(ev in gameState.eventsMap) || gameState.eventsMap[ev]) {
          continue;
        }
        const meta = BASE_EVENT_META[eIdx];
        if (meta.kind === "basic") {
          const have = typeCounts[meta.typeIdx];
          if (
            have < meta.target &&
            have + handTypeCounts[meta.typeIdx] >= meta.target
          ) {
            put(o + eIdx, 1);
          }
        } else if (meta.reqIndices.length > 0) {
          let missingInCity = false;
          let allCoveredWithHand = true;
          for (let r = 0; r < meta.reqIndices.length; r++) {
            const ri = meta.reqIndices[r];
            if (out[cityOffset + ri] === 0) {
              missingInCity = true;
              if (out[handOffset + ri] === 0) {
                allCoveredWithHand = false;
                break;
              }
            }
          }
          if (missingInCity && allCoveredWithHand) {
            put(o + eIdx, 1);
          }
        }
      }
      o += BASE_EVENTS.length;

      // 4. Viewer hand playability & free-chain synergy stats (4 features).
      const hasFreeEvertree =
        BASE_EVERTREE_IDX >= 0 && out[unoccOffset + BASE_EVERTREE_IDX] > 0;
      const seenChainCritters = new Set<CardName>();
      const checkChain = (cName: CardName) => {
        if (seenChainCritters.has(cName)) {
          return;
        }
        const c = Card.fromName(cName);
        if (!c.isCritter || (c.isUnique && player.hasCardInCity(cName))) {
          return;
        }
        if (hasFreeEvertree) {
          seenChainCritters.add(cName);
          return;
        }
        if (c.associatedCard.type === "CARD") {
          const assocIdx = BASE_CARD_INDEX.get(c.associatedCard.cardName);
          if (assocIdx !== undefined && out[unoccOffset + assocIdx] > 0) {
            seenChainCritters.add(cName);
          }
        }
      };
      player.getCardsInHand().forEach(checkChain);
      gameState.meadowCards.forEach(checkChain);
      put(o++, Math.min(8, seenChainCritters.size));
      put(o++, handTypeCounts[4]);
      put(o++, handConstructions);
      put(o++, handCritters);
    }
  }
  return o;
}

/**
 * Raw (unscaled) features of `gameState` seen by `seat`: "me" first, then the
 * other players in turn order starting after me, then the board and the
 * pending decision.
 */
export function encodeStateRaw(
  gameState: GameState,
  seat: number,
  profile: EncodingProfile = "full"
): Uint8Array {
  const cards = profile === "base2p" ? BASE_CARDS : CARDS;
  const cardIndex = profile === "base2p" ? BASE_CARD_INDEX : CARD_INDEX;
  const locs = profile === "base2p" ? BASE_LOCATIONS : LOCATIONS;
  const locIndex = profile === "base2p" ? BASE_LOCATION_INDEX : LOCATION_INDEX;
  const events = profile === "base2p" ? BASE_EVENTS : EVENTS;
  const eventIndex = profile === "base2p" ? BASE_EVENT_INDEX : EVENT_INDEX;
  const pendingTypes =
    profile === "base2p" ? BASE_PENDING_TYPES : PENDING_TYPES;

  const players = gameState.players;
  const n = players.length;
  const out = new Uint8Array(stateDim(n, profile));
  const me = players[seat];
  let o = writePlayer(out, 0, gameState, me, true, profile);
  for (let i = 1; i < n; i++) {
    o = writePlayer(out, o, gameState, players[(seat + i) % n], false, profile);
  }
  const put = (idx: number, value: number) => {
    out[idx] = value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
  };

  gameState.meadowCards.forEach((cardName) => {
    const idx = cardIndex.get(cardName);
    if (idx !== undefined) {
      out[o + idx]++;
    }
  });
  o += cards.length;
  const presentLocOffset = o;
  const myWorkersOffset = presentLocOffset + locs.length;
  const otherWorkersOffset = myWorkersOffset + locs.length;
  (Object.keys(gameState.locationsMap) as LocationName[]).forEach((loc) => {
    const idx = locIndex.get(loc);
    if (idx === undefined) {
      return;
    }
    out[presentLocOffset + idx] = 1;
    gameState.locationsMap[loc]!.forEach((playerId) => {
      if (playerId === me.playerId) {
        out[myWorkersOffset + idx]++;
      } else {
        out[otherWorkersOffset + idx]++;
      }
    });
  });
  o = otherWorkersOffset + locs.length;
  (Object.keys(gameState.eventsMap) as EventName[]).forEach((event) => {
    if (!gameState.eventsMap[event]) {
      const idx = eventIndex.get(event);
      if (idx !== undefined) {
        put(o + idx, 1);
      }
    }
  });
  o += events.length;
  put(o++, gameState.deck.length);
  put(o++, gameState.discardPile.length);
  if (profile === "full") {
    gameState.stationCards.forEach((cardName) => {
      if (cardName) {
        const idx = cardIndex.get(cardName);
        if (idx !== undefined) {
          out[o + idx]++;
        }
      }
    });
    o += cards.length;
  }

  const pending = gameState.pendingGameInputs[0];
  const pTypeIdx = pendingTypes.indexOf(pending ? pending.inputType : "none");
  if (pTypeIdx !== -1) {
    put(o + pTypeIdx, 1);
  }
  o += pendingTypes.length;
  if (pending?.cardContext) {
    const idx = cardIndex.get(pending.cardContext);
    if (idx !== undefined) {
      put(o + idx, 1);
    }
  }
  o += cards.length;
  if (pending?.locationContext) {
    const idx = locIndex.get(pending.locationContext);
    if (idx !== undefined) {
      put(o + idx, 1);
    }
  }
  o += locs.length;
  if (pending?.eventContext) {
    const idx = eventIndex.get(pending.eventContext);
    if (idx !== undefined) {
      put(o + idx, 1);
    }
  }
  o += events.length;
  const [min, max] = pending ? selectionBounds(pending) : [0, 0];
  put(o++, min);
  put(o++, max);
  if (pending) {
    if (pending.inputType === GameInputType.SELECT_CARDS) {
      pending.cardOptions.forEach((c) => {
        const idx = cardIndex.get(c);
        if (idx !== undefined && out[o + idx] < 12) {
          out[o + idx]++;
        }
      });
    } else if (pending.inputType === GameInputType.SELECT_CARDS_WITH_SOURCE) {
      pending.cardOptions.forEach((opt) => {
        if (opt !== "FROM_DECK") {
          const idx = cardIndex.get(opt.card);
          if (idx !== undefined && out[o + idx] < 12) {
            out[o + idx]++;
          }
        }
      });
    } else if (pending.inputType === GameInputType.SELECT_PLAYED_CARDS) {
      pending.cardOptions.forEach((opt) => {
        const idx = cardIndex.get(opt.cardName);
        if (idx !== undefined && out[o + idx] < 12) {
          out[o + idx]++;
        }
      });
    }
  }
  o += cards.length;
  if (pending) {
    if (
      pending.inputType === GameInputType.SELECT_RESOURCES &&
      pending.toSpend
    ) {
      out[o] = 1;
    }
    if (pending.startingResourcesContext) {
      out[o + 1] = 1;
    }
    if (
      (pending.inputType === GameInputType.SELECT_PLAYER ||
        pending.inputType === GameInputType.SELECT_WORKER_PLACEMENT) &&
      pending.mustSelectOne
    ) {
      out[o + 2] = 1;
    }
    if (
      pending.inputType === GameInputType.SELECT_CARDS_WITH_SOURCE &&
      pending.cardOptions.indexOf("FROM_DECK") !== -1
    ) {
      out[o + 3] = 1;
    }
  }
  o += DECISION_FLAGS.length;
  return out;
}

function selectionBounds(pending: GameInputMultiStep): [number, number] {
  switch (pending.inputType) {
    case GameInputType.SELECT_CARDS:
    case GameInputType.SELECT_CARDS_WITH_SOURCE:
    case GameInputType.SELECT_PLAYED_CARDS:
      return [pending.minToSelect, pending.maxToSelect];
    case GameInputType.DISCARD_CARDS:
      return [pending.minCards, pending.maxCards];
    case GameInputType.SELECT_RESOURCES:
      return [pending.minResources, pending.maxResources];
    default:
      return [0, 0];
  }
}

const SCALES_BY_KEY = new Map<string, Float32Array>();

function inverseScales(
  numPlayers: number,
  profile: EncodingProfile = "full"
): Float32Array {
  const k = `${profile}:${numPlayers}`;
  let inv = SCALES_BY_KEY.get(k);
  if (!inv) {
    inv = Float32Array.from(featureScales(numPlayers, profile), (s) => 1 / s);
    SCALES_BY_KEY.set(k, inv);
  }
  return inv;
}

// Raw features divided by their scales: the network input.
export function scaleFeatures(
  raw: Uint8Array,
  numPlayers: number,
  profile: EncodingProfile = "full"
): Float32Array {
  const inv = inverseScales(numPlayers, profile);
  const x = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    x[i] = raw[i] * inv[i];
  }
  return x;
}

export function encodeState(
  gameState: GameState,
  seat: number,
  profile: EncodingProfile = "full"
): Float32Array {
  return scaleFeatures(
    encodeStateRaw(gameState, seat, profile),
    gameState.players.length,
    profile
  );
}

const PLAYER_BLOCK_SIZE = playerBlocks("x", false, "full").reduce(
  (n, b) => n + b.size,
  0
);

// Offsets of the per-player blocks, for tests.
export const encodeStateInternals = { PLAYER_BLOCK_SIZE, layout };
