import type { GameState } from "../model/gameState";
import {
  CardName,
  CardType,
  EventName,
  EventType,
  PlayerStatus,
  ResourceType,
  Season,
} from "../model/types";
import { Card } from "../model/card";
import { Event } from "../model/event";
import { sumResources } from "../model/gameStatePlayHelpers";

const CARD_RESOURCES = [
  ResourceType.TWIG,
  ResourceType.RESIN,
  ResourceType.PEBBLE,
  ResourceType.BERRY,
] as const;

const BASIC_EVENT_CARD_TYPE: Partial<Record<EventName, [CardType, number]>> = {
  [EventName.BASIC_FOUR_PRODUCTION]: [CardType.PRODUCTION, 4],
  [EventName.BASIC_THREE_DESTINATION]: [CardType.DESTINATION, 3],
  [EventName.BASIC_THREE_GOVERNANCE]: [CardType.GOVERNANCE, 3],
  [EventName.BASIC_THREE_TRAVELER]: [CardType.TRAVELER, 3],
};

// evaluate() relies on "points" being first and "bestOponentsPoints" last.
// Keeping all historical names intact lets weightsFromJSON() load run1..run5 seamlessly.
export const FEATURE_NAMES: string[] = [
  "points",
  "twigs",
  "resin",
  "pebbles",
  "berries",
  "handCards",
  "availableWorkers",
  "cityProductionCards",
  "cityGovernanceCards",
  "freeDestinations",
  "freeCitySpaces",
  "affordableHandCards",
  "usefulResources",
  "excessResources",
  "remainingGameWorkers",
  "upcomingProduction",
  "freeCritterCombos",
  "cardTriggers",
  "discountPower",
  "highValueHand",
  "storedOnCards",
  "eventProgress",
  "earlyCityClog",
  "bestOponentsPoints",
];

function futureSeasonPrepares(
  season: Season,
  status: PlayerStatus
): { prepares: number; futureWorkers: number; productions: number } {
  if (status === PlayerStatus.GAME_ENDED) {
    return { prepares: 0, futureWorkers: 0, productions: 0 };
  }
  switch (season) {
    case Season.WINTER:
      return { prepares: 3, futureWorkers: 3 + 4 + 6, productions: 2 };
    case Season.SPRING:
      return { prepares: 2, futureWorkers: 4 + 6, productions: 1 };
    case Season.SUMMER:
      return { prepares: 1, futureWorkers: 6, productions: 1 };
    case Season.AUTUMN:
      return { prepares: 0, futureWorkers: 0, productions: 0 };
  }
}

export function extractFeatures(
  gameState: GameState,
  playerId: string
): number[] {
  const me = gameState.getPlayer(playerId);
  const status = me.getStatus();
  const season = me.currentSeason;
  const hand = me.getCardsInHand();
  const occupied = me.getNumOccupiedSpacesInCity();
  const freeSpaces = Math.max(0, me.maxCitySize - occupied);
  const capFrac = freeSpaces / 15;

  let usefulResources = 0;
  let excessResources = 0;
  for (const resource of CARD_RESOURCES) {
    // Units of this resource the cards in hand could absorb; anything above it is hoarding.
    const demand = hand.reduce(
      (sum, card) => sum + (Card.fromName(card).baseCost[resource] || 0),
      0
    );
    const have = me.getNumResourcesByType(resource);
    usefulResources += Math.min(have, demand);
    excessResources += Math.max(0, have - demand);
  }

  const { prepares, futureWorkers, productions } = futureSeasonPrepares(
    season,
    status
  );
  const permanentLocked = me.getNumPermanentWorkers();
  const remainingGameWorkers =
    me.numAvailableWorkers +
    Math.max(0, futureWorkers - permanentLocked * prepares);

  // Expected yield of green production cards across remaining production phases.
  let perProdYield = 0;
  let storedOnCards = 0;
  let lowVpClogCards = 0;
  const numFarms =
    me.getNumPlayedCard(CardName.FARM) +
    me.getNumPlayedCard(CardName.GREENHOUSE);
  const hasWifePair = me.getNumHusbandWifePairs() > 0;

  me.forEachPlayedCard((info) => {
    const { cardName, resources } = info;
    const card = Card.fromName(cardName);
    if (resources) {
      const storedRes =
        (resources[ResourceType.TWIG] || 0) * 0.7 +
        (resources[ResourceType.RESIN] || 0) * 0.9 +
        (resources[ResourceType.PEBBLE] || 0) * 1.2 +
        (resources[ResourceType.BERRY] || 0) * 0.85;
      if (cardName === CardName.STOREHOUSE && remainingGameWorkers > 0) {
        storedOnCards += storedRes;
      }
      if (cardName === CardName.CHAPEL && productions > 0) {
        storedOnCards += (resources[ResourceType.VP] || 0) * 0.8 * productions;
      }
    }
    if (card.cardType === CardType.PRODUCTION && productions > 0) {
      switch (cardName) {
        case CardName.MINE:
          perProdYield += 1.65;
          break;
        case CardName.STOREHOUSE:
          perProdYield += remainingGameWorkers > 0 ? 1.7 : 0.4;
          break;
        case CardName.TWIG_BARGE:
        case CardName.CHIP_SWEEP:
        case CardName.MINER_MOLE:
          perProdYield += 1.45;
          break;
        case CardName.BARGE_TOAD:
          perProdYield += Math.min(2, numFarms) * 0.85;
          break;
        case CardName.GENERAL_STORE:
          perProdYield += numFarms > 0 ? 1.5 : 0.8;
          break;
        case CardName.RESIN_REFINERY:
        case CardName.PEDDLER:
        case CardName.MONK:
        case CardName.DOCTOR:
        case CardName.WOODCARVER:
          perProdYield += 1.25;
          break;
        case CardName.HUSBAND:
          perProdYield += hasWifePair ? 1.4 : 0;
          break;
        case CardName.CHAPEL:
          perProdYield +=
            0.6 * ((info.resources && info.resources[ResourceType.VP]) || 0);
          break;
        default:
          perProdYield += 0.95;
          break;
      }
    }
    if (
      season !== Season.AUTUMN &&
      card.baseVP <= 1 &&
      card.cardType !== CardType.GOVERNANCE &&
      card.cardType !== CardType.PROSPERITY &&
      cardName !== CardName.STOREHOUSE &&
      cardName !== CardName.MINE
    ) {
      lowVpClogCards += 1;
    }
  });
  const upcomingProduction = perProdYield * productions;

  // Unoccupied Construction -> Critter free plays available in Hand or Meadow.
  let freeCritterCombos = 0;
  const seenCritters = new Set<CardName>();
  const scoreFreeCritter = (cardName: CardName, weight: number) => {
    if (seenCritters.has(cardName)) {
      return;
    }
    const card = Card.fromName(cardName);
    if (!card.isCritter || !me.canAddToCity(cardName, false)) {
      return;
    }
    if (
      card.associatedCard.type === "CARD" &&
      me.hasUnoccupiedConstruction(card.associatedCard.cardName)
    ) {
      seenCritters.add(cardName);
      freeCritterCombos +=
        weight *
        (0.6 + card.baseVP * 0.25 + sumResources(card.baseCost) * 0.25);
    }
  };
  hand.forEach((c) => scoreFreeCritter(c, 1.0));
  gameState.meadowCards.forEach((c) => scoreFreeCritter(c, 0.55));

  // Active blue governance triggers & cost-reduction engines scaled by remaining city slots.
  const triggerRaw =
    (me.hasCardInCity(CardName.COURTHOUSE) ? 1.6 : 0) +
    (me.hasCardInCity(CardName.SHOPKEEPER) ? 1.35 : 0) +
    (me.hasCardInCity(CardName.HISTORIAN) ? 1.45 : 0) +
    (me.hasCardInCity(CardName.MUSEUM) ? 1.4 : 0) +
    (me.hasCardInCity(CardName.CITY_HALL) ? 1.4 : 0);
  const cardTriggers = triggerRaw * capFrac;

  const hasOpenQueen =
    me.hasCardInCity(CardName.QUEEN) &&
    me.canPlaceWorkerOnCard(me.getFirstPlayedCard(CardName.QUEEN));
  const discountRaw =
    (me.hasCardInCity(CardName.CRANE) ? 1.25 : 0) +
    (me.hasCardInCity(CardName.INNKEEPER) ? 1.15 : 0) +
    (me.hasCardInCity(CardName.INVENTOR) ? 1.25 : 0) +
    (me.hasCardInCity(CardName.JUDGE) ? 0.85 : 0) +
    (hasOpenQueen ? 1.3 : 0) +
    (me.canInvokeDungeon() ? 1.0 : 0);
  const discountPower = discountRaw * Math.min(1, capFrac * 1.6 + 0.15);

  // High-VP / Prosperity cards held in hand (protects King/Palace/Castle/School/Wife from trashing).
  let highValueHand = 0;
  if (freeSpaces > 0 || discountRaw > 0) {
    const seenHigh = new Set<CardName>();
    for (const cardName of hand) {
      const card = Card.fromName(cardName);
      if (
        card.isUnique &&
        (me.hasCardInCity(cardName) || seenHigh.has(cardName))
      ) {
        continue;
      }
      if (card.isUnique) {
        seenHigh.add(cardName);
      }
      if (card.cardType === CardType.PROSPERITY) {
        highValueHand += 1.3 + Math.max(0, card.baseVP) * 0.25;
      } else if (card.baseVP >= 3) {
        highValueHand += 0.75 + (card.baseVP - 3) * 0.25;
      }
    }
  }

  // Fractional progress toward unclaimed Basic & Special events.
  let eventProgress = 0;
  if (remainingGameWorkers > 0) {
    const eventKeys = Object.keys(gameState.eventsMap) as EventName[];
    for (const evName of eventKeys) {
      if (gameState.eventsMap[evName]) {
        continue;
      }
      const basicReq = BASIC_EVENT_CARD_TYPE[evName];
      if (basicReq) {
        const [cType, needed] = basicReq;
        const have = me.getNumCardType(cType);
        if (have >= needed) {
          eventProgress += me.numAvailableWorkers > 0 ? 1.15 : 0.85;
        } else if (have === needed - 1 && freeSpaces > 0) {
          eventProgress += 0.3;
        }
      } else {
        const ev = Event.fromName(evName);
        if (
          ev.type === EventType.SPECIAL &&
          ev.requiredCards &&
          ev.requiredCards.length > 0
        ) {
          let inCity = 0;
          let inReach = 0;
          for (const reqCard of ev.requiredCards) {
            if (me.hasCardInCity(reqCard)) {
              inCity++;
            } else if (
              hand.indexOf(reqCard) !== -1 ||
              gameState.meadowCards.indexOf(reqCard) !== -1
            ) {
              inReach++;
            }
          }
          if (inCity === ev.requiredCards.length) {
            eventProgress += me.numAvailableWorkers > 0 ? 1.5 : 1.1;
          } else if (
            inCity >= 1 &&
            inCity + inReach === ev.requiredCards.length &&
            freeSpaces > 0
          ) {
            eventProgress += 0.55;
          }
        }
      }
    }
  }

  // Penalizes filling the last 5 city spaces prematurely before Autumn with 1-VP filler.
  const earlyCityClog =
    season === Season.AUTUMN || status === PlayerStatus.GAME_ENDED
      ? 0
      : Math.max(0, occupied - 9) * 0.55 +
        Math.max(0, lowVpClogCards - 6) * 0.45;

  const oppPoints = Math.max(
    0,
    ...gameState.players
      .filter((p) => p.playerId !== playerId)
      .map((p) => p.getPoints(gameState))
  );

  return [
    me.getPoints(gameState) / 12,
    me.getNumResourcesByType(ResourceType.TWIG) / 2,
    me.getNumResourcesByType(ResourceType.RESIN) / 2,
    me.getNumResourcesByType(ResourceType.PEBBLE) / 2,
    me.getNumResourcesByType(ResourceType.BERRY) / 2,
    (me.numCardsInHand / 8) * 3,
    me.numAvailableWorkers / 2,
    me.getNumCardType(CardType.PRODUCTION) / 2,
    me.getNumCardType(CardType.GOVERNANCE) / 2,
    me.getAllAvailableDestinationCards().length / 3,
    freeSpaces / 4,
    hand.filter(
      (card) => me.canAffordCard(card, "HAND") && me.canAddToCity(card, false)
    ).length / 2,
    usefulResources / 4,
    excessResources / 4,
    remainingGameWorkers / 4,
    upcomingProduction / 4,
    freeCritterCombos / 2,
    cardTriggers / 3,
    discountPower / 2,
    highValueHand / 4,
    storedOnCards / 3,
    eventProgress / 2,
    earlyCityClog / 3,
    oppPoints / 12,
  ];
}
