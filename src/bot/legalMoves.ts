import { GameState } from "../model/gameState";
import { Player } from "../model/player";
import { Card } from "../model/card";
import { Location } from "../model/location";
import { sumResources } from "../model/gameStatePlayHelpers";
import { Rng, random, shuffle } from "../model/random";
import { assertUnreachable } from "../utils";
import {
  CardCost,
  CardName,
  CardPaymentOptions,
  CardType,
  CardWithSource,
  EventName,
  GameInput,
  GameInputMultiStep,
  GameInputPlayCard,
  GameInputSelectPaymentForCard,
  GameInputType,
  LocationName,
  ResourceType,
  RiverDestinationName,
  Season,
} from "../model/types";

export type LegalMovesOptions = {
  // Cap on the number of moves generated for a single combinatorial input
  // (card subsets, resource splits). Above the cap, moves are sampled.
  maxPerInput?: number;
  rng?: Rng;
};

const DEFAULT_MAX_PER_INPUT = 64;

// Their play() throws with an empty hand, but the engine lists them anyway.
const LOCATIONS_NEEDING_CARDS_IN_HAND: LocationName[] = [
  LocationName.HAVEN,
  LocationName.FOREST_DISCARD_ANY_THEN_DRAW_TWO_PER_CARD,
  LocationName.FOREST_DISCARD_UP_TO_THREE_CARDS_TO_GAIN_WILD_PER_CARD,
];

// Order used for the resource vectors below.
const PAYABLE_RESOURCES = [
  ResourceType.TWIG,
  ResourceType.RESIN,
  ResourceType.PEBBLE,
  ResourceType.BERRY,
] as const;
type PayableResource = typeof PAYABLE_RESOURCES[number];
type ResourceVec = number[];

type PaymentDiscount = "ANY 3" | "ANY 1" | "BERRY" | null;

/**
 * Expands the input templates returned by `gameState.getPossibleGameInputs()`
 * into concrete `GameInput`s that `gameState.next()` will accept.
 */
export function getLegalMoves(
  gameState: GameState,
  opts: LegalMovesOptions = {}
): GameInput[] {
  const { maxPerInput = DEFAULT_MAX_PER_INPUT, rng = random } = opts;
  if (gameState.isGameOver()) {
    return [];
  }
  const player = gameState.getActivePlayer();
  const moves: GameInput[] = [];

  if (gameState.pendingGameInputs.length !== 0) {
    gameState.pendingGameInputs.forEach((pendingInput) => {
      moves.push(
        ...getPendingInputMoves(gameState, pendingInput, maxPerInput, rng)
      );
    });
    return dedupeMoves(moves);
  }

  gameState.getPossibleGameInputs().forEach((template) => {
    switch (template.inputType) {
      case GameInputType.PLACE_WORKER:
        gameState
          .getPlayableLocations()
          .filter((location) => canTriggerLocation(gameState, location))
          .forEach((location) => {
            moves.push({
              inputType: GameInputType.PLACE_WORKER,
              clientOptions: { location },
            });
          });
        break;
      case GameInputType.VISIT_DESTINATION_CARD:
        gameState.getVisitableDestinationCards().forEach((playedCard) => {
          moves.push({
            inputType: GameInputType.VISIT_DESTINATION_CARD,
            clientOptions: { playedCard },
          });
        });
        break;
      case GameInputType.CLAIM_EVENT:
        gameState.getClaimableEvents().forEach((event) => {
          moves.push({
            inputType: GameInputType.CLAIM_EVENT,
            clientOptions: { event },
          });
        });
        break;
      case GameInputType.PLAY_CARD:
        gameState.getPlayableCards().forEach((cardWithSource) => {
          moves.push(...getPlayCardMoves(player, cardWithSource));
        });
        break;
      case GameInputType.PLAY_ADORNMENT:
        gameState.getPlayableAdornments().forEach((adornment) => {
          moves.push({
            inputType: GameInputType.PLAY_ADORNMENT,
            clientOptions: { adornment },
          });
        });
        break;
      case GameInputType.PLACE_AMBASSADOR:
        gameState.getPlayableAmbassadorLocations().forEach((loc) => {
          moves.push({
            inputType: GameInputType.PLACE_AMBASSADOR,
            clientOptions: { loc },
          });
        });
        break;
      case GameInputType.PLAY_TRAIN_TICKET:
        player.getRecallableWorkers().forEach((selectedOption) => {
          moves.push({
            inputType: GameInputType.PLAY_TRAIN_TICKET,
            clientOptions: { selectedOption },
          });
        });
        break;
      case GameInputType.RESERVE_CARD:
        gameState.getCardsWithSource(false, false).forEach((selectedOption) => {
          moves.push({
            inputType: GameInputType.RESERVE_CARD,
            clientOptions: { selectedOption },
          });
        });
        break;
      case GameInputType.PREPARE_FOR_SEASON:
      case GameInputType.GAME_END:
        moves.push(template);
        break;
      case GameInputType.UNDO:
        // Never offered to bots.
        break;
      default:
        // Multi-step inputs only appear via pendingGameInputs (handled above).
        break;
    }
  });

  return dedupeMoves(moves);
}

// ---------------------------------------------------------------------------
// PLAY_CARD payments
// ---------------------------------------------------------------------------

function getPlayCardMoves(
  player: Player,
  cardWithSource: CardWithSource
): GameInputPlayCard[] {
  const card = Card.fromName(cardWithSource.card);
  const cost = toResourceVec(card.baseCost);
  const have = PAYABLE_RESOURCES.map((r) => player.getNumResourcesByType(r));
  const hasJudge = player.hasCardInCity(CardName.JUDGE);
  const payments: CardPaymentOptions[] = [];

  const addResourcePayments = (
    discount: PaymentDiscount,
    extra: Omit<CardPaymentOptions, "resources"> = {}
  ) => {
    getResourcePayments(cost, have, discount, hasJudge).forEach((vec) => {
      payments.push({ ...extra, resources: toCardCost(vec) });
    });
  };

  addResourcePayments(cardWithSource.source === "RESERVED" ? "ANY 1" : null);

  if (card.isCritter) {
    const associated = card.associatedCard;
    if (
      player.hasUnoccupiedConstruction(CardName.EVERTREE) ||
      (associated.type === "CARD" &&
        player.hasUnoccupiedConstruction(associated.cardName))
    ) {
      payments.push({ useAssociatedCard: true, resources: {} });
    }
    uniq(player.getUnoccupiedConstructionUsingGoldenLeaf(card.name)).forEach(
      (occupyCardWithGoldenLeaf) => {
        payments.push({ occupyCardWithGoldenLeaf, resources: {} });
      }
    );
    if (
      player.hasCardInCity(CardName.INNKEEPER) &&
      (card.baseCost[ResourceType.BERRY] || 0) > 0
    ) {
      addResourcePayments("BERRY", { cardToUse: CardName.INNKEEPER });
    }
  }
  if (card.isConstruction && player.hasCardInCity(CardName.CRANE)) {
    addResourcePayments("ANY 3", { cardToUse: CardName.CRANE });
  }
  if (player.hasCardInCity(CardName.INVENTOR)) {
    addResourcePayments("ANY 3", { cardToUse: CardName.INVENTOR });
  }
  if (
    card.baseVP <= 3 &&
    player.hasCardInCity(CardName.QUEEN) &&
    player.canPlaceWorkerOnCard(player.getFirstPlayedCard(CardName.QUEEN))
  ) {
    payments.push({ cardToUse: CardName.QUEEN, resources: {} });
  }
  if (player.canInvokeDungeon()) {
    const dungeon = player.getFirstPlayedCard(CardName.DUNGEON);
    const isSecondSpot = (dungeon.pairedCards?.length || 0) === 1;
    uniq(player.getPlayedCritters().map((x) => x.cardName))
      .filter((name) => !(isSecondSpot && name === CardName.RANGER))
      .forEach((cardToDungeon) => {
        addResourcePayments("ANY 3", { cardToDungeon });
      });
  }

  const fitsAfterRemoving = new Map<CardName, boolean>();
  const fitsInCity = (paymentOptions: CardPaymentOptions): boolean => {
    if (player.canAddToCity(card.name, true /* strict */)) {
      return true;
    }
    // A full city only accepts payments that remove a card that actually frees a space
    // (not e.g. a Wanderer, or a Husband sharing a space with a Wife).
    const removed =
      paymentOptions.cardToDungeon ??
      (paymentOptions.cardToUse === CardName.INNKEEPER ||
      paymentOptions.cardToUse === CardName.CRANE ||
      paymentOptions.cardToUse === CardName.INVENTOR
        ? paymentOptions.cardToUse
        : undefined);
    if (!removed) {
      return false;
    }
    if (!fitsAfterRemoving.has(removed)) {
      const json = player.toJSON(true);
      const after = Player.fromJSON({
        ...json,
        playedCards: {
          ...json.playedCards,
          [removed]: (json.playedCards[removed] || []).slice(1),
        },
      });
      fitsAfterRemoving.set(removed, after.canAddToCity(card.name, true));
    }
    return fitsAfterRemoving.get(removed)!;
  };

  return payments.filter(fitsInCity).map((paymentOptions) => ({
    inputType: GameInputType.PLAY_CARD,
    clientOptions: {
      card: cardWithSource.card,
      source: cardWithSource.source,
      ...(cardWithSource.sourceIdx !== undefined
        ? { sourceIdx: cardWithSource.sourceIdx }
        : {}),
      paymentOptions,
    },
  }));
}

// Every distinct payment the player can afford that
// `Player.validatePaidResources` accepts for the given discount.
function getResourcePayments(
  cost: ResourceVec,
  have: ResourceVec,
  discount: PaymentDiscount,
  hasJudge: boolean
): ResourceVec[] {
  let candidates: ResourceVec[];
  switch (discount) {
    case "ANY 3":
      candidates = getWildDiscountPayments(cost, 3);
      break;
    case "ANY 1":
      candidates = getWildDiscountPayments(cost, 1);
      break;
    case "BERRY": {
      const berryIdx = PAYABLE_RESOURCES.indexOf(ResourceType.BERRY);
      const reduced = cost.slice();
      reduced[berryIdx] = Math.max(0, reduced[berryIdx] - 3);
      candidates = [reduced];
      break;
    }
    case null:
      candidates = [cost, ...(hasJudge ? getJudgePayments(cost) : [])];
      break;
    default:
      assertUnreachable(discount, `Unexpected discount: ${discount}`);
  }
  return dedupeVecs(
    candidates.filter((vec) => vec.every((n, i) => n <= have[i]))
  );
}

// All ways of paying `cost` with `k` fewer resources of any type.
function getWildDiscountPayments(cost: ResourceVec, k: number): ResourceVec[] {
  if (sum(cost) <= k) {
    return [cost.map(() => 0)];
  }
  const ret: ResourceVec[] = [];
  const recurse = (idx: number, remaining: number, acc: ResourceVec) => {
    if (idx === cost.length) {
      if (remaining === 0) {
        ret.push(acc.slice());
      }
      return;
    }
    const maxDrop = Math.min(cost[idx], remaining);
    for (let drop = 0; drop <= maxDrop; drop++) {
      acc.push(cost[idx] - drop);
      recurse(idx + 1, remaining - drop, acc);
      acc.pop();
    }
  };
  recurse(0, k, []);
  return ret;
}

// Judge: replace exactly 1 resource of the cost with 1 of another type.
function getJudgePayments(cost: ResourceVec): ResourceVec[] {
  const ret: ResourceVec[] = [];
  cost.forEach((count, fromIdx) => {
    if (count === 0) {
      return;
    }
    cost.forEach((_, toIdx) => {
      if (toIdx === fromIdx) {
        return;
      }
      const vec = cost.slice();
      vec[fromIdx] -= 1;
      vec[toIdx] += 1;
      ret.push(vec);
    });
  });
  return ret;
}

// ---------------------------------------------------------------------------
// Pending (multi-step) inputs
// ---------------------------------------------------------------------------

function getPendingInputMoves(
  gameState: GameState,
  pending: GameInputMultiStep,
  maxPerInput: number,
  rng: Rng
): GameInputMultiStep[] {
  const player = gameState.getActivePlayer();
  switch (pending.inputType) {
    case GameInputType.SELECT_OPTION_GENERIC:
      return pending.options.map((selectedOption) => ({
        ...pending,
        clientOptions: { selectedOption },
      }));
    case GameInputType.SELECT_PLAYER: {
      const choices: (string | null)[] = [...pending.playerOptions];
      if (!pending.mustSelectOne) {
        choices.push(null);
      }
      return choices.map((selectedPlayer) => ({
        ...pending,
        clientOptions: { selectedPlayer },
      }));
    }
    case GameInputType.SELECT_LOCATION:
      // Selecting a location always means "activate it".
      return pending.locationOptions
        .filter((location) => canTriggerLocation(gameState, location))
        .map((selectedLocation) => ({
          ...pending,
          clientOptions: { selectedLocation },
        }));
    case GameInputType.SELECT_VISITOR:
      return pending.visitorOptions.map((selectedVisitor) => ({
        ...pending,
        clientOptions: { selectedVisitor },
      }));
    case GameInputType.SELECT_PLAYED_ADORNMENT:
      return [...pending.adornmentOptions, null].map((adornment) => ({
        ...pending,
        clientOptions: { adornment },
      }));
    case GameInputType.SELECT_RIVER_DESTINATION:
      return pending.options.map((riverDestination) => ({
        ...pending,
        clientOptions: { riverDestination },
      }));
    case GameInputType.SELECT_TRAIN_CAR_TILE:
      return pending.options
        .map((tile, trainCarTileIdx) =>
          tile ? { ...pending, clientOptions: { trainCarTileIdx } } : null
        )
        .filter((x): x is NonNullable<typeof x> => !!x);
    case GameInputType.SELECT_WORKER_PLACEMENT: {
      // Clock Tower, train ticket and Ranger's second step activate the chosen spot;
      // Ranger's first step and A Wee Run City only pick a worker to recall.
      const activatesSpot =
        pending.prevInputType !== GameInputType.PLAY_CARD &&
        pending.prevInputType !== GameInputType.CLAIM_EVENT;
      const choices = [
        ...pending.options.filter(
          (option) =>
            !activatesSpot ||
            !option.location ||
            canTriggerLocation(gameState, option.location)
        ),
        ...(pending.mustSelectOne ? [] : [null]),
      ];
      return choices.map((selectedOption) => ({
        ...pending,
        clientOptions: { selectedOption },
      }));
    }
    case GameInputType.SELECT_CARDS: {
      let minToSelect = pending.minToSelect;
      // River destinations: discard exactly N matching cards, or none.
      const allOrNothing =
        !!pending.riverDestinationContext &&
        pending.prevInputType === GameInputType.PLACE_AMBASSADOR &&
        pending.minToSelect === 0;
      if (allOrNothing) {
        minToSelect = pending.maxToSelect;
      }
      // Giving 0 re-asks the same question forever; declining is the SELECT_PLAYER null option.
      if (pending.eventContext === EventName.SPECIAL_MASQUERADE_INVITATIONS) {
        minToSelect = Math.max(1, minToSelect);
      }
      // Preparing for Summer offers up to 2 free Meadow cards (already capped by
      // remaining hand capacity); taking fewer than maxToSelect throws away free cards.
      if (
        pending.prevInputType === GameInputType.PREPARE_FOR_SEASON &&
        !pending.cardContext &&
        !pending.eventContext &&
        !pending.adornmentContext &&
        !pending.locationContext
      ) {
        minToSelect = Math.min(pending.maxToSelect, pending.cardOptions.length);
      }
      // Filtered below, so enumerate every pair first: capping before filtering can leave nothing.
      const drawTwoFromMeadow =
        pending.locationContext ===
          LocationName.FOREST_DRAW_TWO_MEADOW_PLAY_ONE_FOR_ONE_LESS &&
        pending.prevInputType === GameInputType.PLACE_WORKER;
      const givingOrDiscarding =
        allOrNothing ||
        pending.cardContext === CardName.POST_OFFICE ||
        pending.eventContext === EventName.SPECIAL_MASQUERADE_INVITATIONS;
      const orderedOptions = rankCards(
        gameState,
        player,
        pending.cardOptions,
        givingOrDiscarding ? "discard" : "keep"
      );
      let subsets = drawTwoFromMeadow
        ? pickSubsets(
            orderedOptions,
            minToSelect,
            pending.maxToSelect,
            Infinity,
            rng
          )
        : pickGuidedSubsets(
            orderedOptions,
            minToSelect,
            pending.maxToSelect,
            () => true,
            maxPerInput,
            rng,
            (c) => c
          );
      if (allOrNothing) {
        if (
          pending.riverDestinationContext ===
          RiverDestinationName.BOSLEY_THE_ARTIST
        ) {
          subsets = subsets.filter(
            (cards) =>
              uniq(cards.map((c) => Card.fromName(c).cardType)).length ===
              cards.length
          );
        }
        subsets.push([]);
      }
      if (drawTwoFromMeadow) {
        // The location insists that one of the 2 drawn cards is playable.
        subsets = capList(
          subsets.filter((cards) =>
            cards.some(
              (cardName) =>
                player.canAffordCard(cardName, null, "ANY 1") &&
                Card.fromName(cardName).canPlayIgnoreCostAndSource(gameState)
            )
          ),
          maxPerInput,
          rng
        );
      }
      return subsets.map((selectedCards) => ({
        ...pending,
        clientOptions: { selectedCards },
      }));
    }
    case GameInputType.SELECT_CARDS_WITH_SOURCE: {
      // Options are computed when the input is queued and can go stale
      // (eg. 2 Lamplighters producing in the same turn).
      const cardOptions = pending.cardOptions.filter((option) => {
        if (option === "FROM_DECK") {
          return true;
        }
        switch (option.source) {
          case "MEADOW":
            return gameState.meadowCards.indexOf(option.card) !== -1;
          case "STATION":
            return (
              option.sourceIdx !== undefined &&
              gameState.stationCards[option.sourceIdx] === option.card
            );
          default:
            return true;
        }
      });
      const rankedOptions = cardOptions.slice().sort((a, b) => {
        const sa =
          a === "FROM_DECK"
            ? 2.5
            : cardKeepUtility(gameState, player, a.card, false);
        const sb =
          b === "FROM_DECK"
            ? 2.5
            : cardKeepUtility(gameState, player, b.card, false);
        return sb - sa;
      });
      return pickGuidedSubsets(
        rankedOptions,
        pending.minToSelect,
        pending.maxToSelect,
        () => true,
        maxPerInput,
        rng,
        (opt) =>
          opt === "FROM_DECK"
            ? "DECK"
            : `${opt.source}:${opt.sourceIdx ?? ""}:${opt.card}`
      ).map((selectedCards) => ({
        ...pending,
        clientOptions: { selectedCards },
      }));
    }
    case GameInputType.SELECT_PLAYED_CARDS: {
      const sacrificing = isSacrificePlayedCardsMove(pending);
      const ordered = pending.cardOptions.slice().sort((a, b) => {
        const va = playedCardRetentionValue(a.cardName, a.resources);
        const vb = playedCardRetentionValue(b.cardName, b.resources);
        return sacrificing ? va - vb : vb - va;
      });
      return pickGuidedSubsets(
        ordered,
        pending.minToSelect,
        pending.maxToSelect,
        () => true,
        maxPerInput,
        rng,
        (opt) =>
          `${opt.cardOwnerId}:${opt.cardName}:${opt.usedForCritter ? 1 : 0}`
      ).map((selectedCards) => ({
        ...pending,
        clientOptions: { selectedCards },
      }));
    }
    case GameInputType.DISCARD_CARDS: {
      const hand = player.getCardsInHand();
      let minCards = pending.minCards;
      const isHaven = pending.locationContext === LocationName.HAVEN;
      const isForestDiscard =
        pending.locationContext ===
          LocationName.FOREST_DISCARD_UP_TO_THREE_CARDS_TO_GAIN_WILD_PER_CARD ||
        pending.locationContext ===
          LocationName.FOREST_DISCARD_ANY_THEN_DRAW_TWO_PER_CARD;
      if (isHaven && hand.length >= 2) {
        minCards = Math.max(2, minCards);
      } else if (isForestDiscard && hand.length >= 1) {
        minCards = Math.max(1, minCards);
      }
      const sizeFilter = (k: number) =>
        isHaven && hand.length >= 2 ? k >= 2 && k % 2 === 0 : true;
      const rankedHand = rankCards(gameState, player, hand, "discard");
      return pickGuidedSubsets(
        rankedHand,
        minCards,
        pending.maxCards,
        sizeFilter,
        maxPerInput,
        rng,
        (c) => c
      ).map((cardsToDiscard) => ({
        ...pending,
        clientOptions: { cardsToDiscard },
      }));
    }
    case GameInputType.SELECT_RESOURCES: {
      const types: PayableResource[] = pending.specificResource
        ? [pending.specificResource as PayableResource]
        : PAYABLE_RESOURCES.filter((r) => r !== pending.excludeResource);
      // Freight Car hands out what is stored on the card, not from the supply.
      const onCard =
        pending.cardContext === CardName.FREIGHT_CAR &&
        pending.playedCardContext?.resources &&
        sumResources(pending.playedCardContext.resources) > 0
          ? pending.playedCardContext.resources
          : null;
      const limits = types.map((r) =>
        pending.toSpend
          ? player.getNumResourcesByType(r)
          : onCard
          ? onCard[r] || 0
          : pending.maxResources
      );
      // Donating 0 re-asks the same question forever; declining is the SELECT_PLAYER null option.
      // When gaining free resources from the supply (!toSpend && !onCard), taking fewer than
      // maxResources is strictly dominated.
      const minResources =
        pending.eventContext === EventName.SPECIAL_A_BRILLIANT_MARKETING_PLAN
          ? Math.max(1, pending.minResources)
          : !pending.toSpend && !onCard
          ? pending.maxResources
          : pending.minResources;
      return capList(
        getResourceSplits(limits, minResources, pending.maxResources),
        maxPerInput,
        rng
      ).map((vec) => {
        const resources: CardCost = {};
        vec.forEach((n, i) => {
          if (n > 0) {
            resources[types[i]] = n;
          }
        });
        return { ...pending, clientOptions: { resources } };
      });
    }
    case GameInputType.SELECT_PAYMENT_FOR_CARD:
      return getPaymentForCardOptions(gameState, pending).map((resources) => ({
        ...pending,
        clientOptions: {
          card: pending.card,
          paymentOptions: { resources },
        },
      }));
    default:
      assertUnreachable(
        pending,
        `Unhandled pending input: ${JSON.stringify(pending)}`
      );
  }
}

// ---------------------------------------------------------------------------
// Combinatorics helpers
// ---------------------------------------------------------------------------

/**
 * The resource payments offered for a pending SELECT_PAYMENT_FOR_CARD, in the
 * order getLegalMoves() lists them (deterministic).
 */
export function getPaymentForCardOptions(
  gameState: GameState,
  pending: GameInputSelectPaymentForCard
): CardCost[] {
  const player = gameState.getActivePlayer();
  // Inn / Hotel / Locomotive give 3 fewer ANY, the forest location 1 fewer.
  const discount: PaymentDiscount = pending.cardContext ? "ANY 3" : "ANY 1";
  const cost = toResourceVec(Card.fromName(pending.card).baseCost);
  const have = PAYABLE_RESOURCES.map((r) => player.getNumResourcesByType(r));
  return getResourcePayments(cost, have, discount, false).map(toCardCost);
}

// Whether triggering the location's effect would be accepted by the engine.
// Ignores occupancy / worker availability (irrelevant when copying).
function canTriggerLocation(
  gameState: GameState,
  location: LocationName
): boolean {
  if (location === LocationName.HAVEN) {
    // Haven yields 1 resource per 2 discarded cards; < 2 cards can only gain 0.
    if (gameState.getActivePlayer().numCardsInHand < 2) {
      return false;
    }
  } else if (
    LOCATIONS_NEEDING_CARDS_IN_HAND.indexOf(location) !== -1 &&
    gameState.getActivePlayer().numCardsInHand < 1
  ) {
    return false;
  }
  return !Location.fromName(location).canPlayCheck(gameState, {
    inputType: GameInputType.PLACE_WORKER,
    clientOptions: { location },
  });
}

export function isSacrificePlayedCardsMove(move: {
  cardContext?: CardName;
  eventContext?: EventName;
}): boolean {
  return (
    move.cardContext === CardName.RUINS ||
    move.cardContext === CardName.UNIVERSITY ||
    move.cardContext === CardName.AIR_BALLOON ||
    move.cardContext === CardName.MAGICIAN ||
    move.eventContext === EventName.SPECIAL_CROAK_WART_CURE ||
    move.eventContext === EventName.SPECIAL_CAPTURE_OF_THE_ACORN_THIEVES ||
    move.eventContext === EventName.SPECIAL_RIVER_RACE
  );
}

function playedCardRetentionValue(
  cardName: CardName,
  stored?: Partial<Record<ResourceType, number>>
): number {
  const card = Card.fromName(cardName);
  let v = card.baseVP;
  if (card.cardType === CardType.PROSPERITY) {
    v += 3;
  } else if (card.cardType === CardType.GOVERNANCE) {
    v += 1.5;
  }
  if (stored) {
    Object.values(stored).forEach((n) => {
      if (n) {
        v += n;
      }
    });
  }
  return v;
}

// Fast heuristic value of keeping/acquiring a card, used only to order options
// before subset capping so top/bottom candidates are never lost to sampling.
function cardKeepUtility(
  gameState: GameState,
  player: Player,
  cardName: CardName,
  duplicateInList: boolean
): number {
  const card = Card.fromName(cardName);
  // Dead card: unique card already in our city cannot be played again.
  if (card.isUnique && player.hasCardInCity(cardName)) {
    return -20;
  }
  if (card.isUnique && duplicateInList) {
    return -5;
  }
  let score = card.baseVP;
  if (card.isCritter) {
    if (
      player.hasUnoccupiedConstruction(CardName.EVERTREE) ||
      (card.associatedCard.type === "CARD" &&
        player.hasUnoccupiedConstruction(card.associatedCard.cardName))
    ) {
      score += 5;
    }
  } else if (card.associatedCard.type === "CARD") {
    const critter = card.associatedCard.cardName;
    if (
      player.getCardsInHand().indexOf(critter) !== -1 ||
      gameState.meadowCards.indexOf(critter) !== -1
    ) {
      score += 2.5;
    }
  }
  const season = player.currentSeason;
  switch (card.cardType) {
    case CardType.PRODUCTION:
      score +=
        season === Season.WINTER
          ? 3.5
          : season === Season.SPRING || season === Season.SUMMER
          ? 1.8
          : -0.5;
      break;
    case CardType.GOVERNANCE:
      score += season === Season.WINTER || season === Season.SPRING ? 3.0 : 1.2;
      break;
    case CardType.PROSPERITY:
      score += season === Season.AUTUMN || season === Season.SUMMER ? 3.5 : 2.0;
      break;
    default:
      break;
  }
  if (season === Season.AUTUMN && !player.canAffordCard(cardName, "HAND")) {
    score -= 2.5;
  }
  return score;
}

function rankCards(
  gameState: GameState,
  player: Player,
  cards: readonly CardName[],
  mode: "discard" | "keep"
): CardName[] {
  const seenUnique = new Set<CardName>();
  const scored = cards.map((cardName, idx) => {
    const isUnique = Card.fromName(cardName).isUnique;
    const dup = isUnique && seenUnique.has(cardName);
    if (isUnique) {
      seenUnique.add(cardName);
    }
    return {
      cardName,
      idx,
      score: cardKeepUtility(gameState, player, cardName, dup),
    };
  });
  scored.sort((a, b) =>
    mode === "discard"
      ? a.score - b.score || a.idx - b.idx
      : b.score - a.score || a.idx - b.idx
  );
  return scored.map((x) => x.cardName);
}

// Like pickSubsets, but filters allowed sizes, deduplicates identical multiset
// selections before hitting `cap`, and seeds priority prefixes when capped.
function pickGuidedSubsets<T>(
  items: readonly T[],
  minSize: number,
  maxSize: number,
  sizeAllowed: (k: number) => boolean,
  cap: number,
  rng: Rng,
  itemKey: (item: T) => string
): T[][] {
  const n = items.length;
  const lo = Math.max(0, minSize);
  const hi = Math.min(n, maxSize);
  if (lo > hi) {
    return [];
  }
  const validSizes: number[] = [];
  let total = 0;
  for (let k = lo; k <= hi; k++) {
    if (sizeAllowed(k)) {
      validSizes.push(k);
      total += binomial(n, k);
    }
  }
  if (validSizes.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const results: T[][] = [];
  const tryAdd = (indices: number[]) => {
    const subset = indices.map((i) => items[i]);
    const sig = subset.map(itemKey).sort().join("|");
    if (!seen.has(sig)) {
      seen.add(sig);
      results.push(subset);
    }
  };

  if (total <= cap) {
    const validSet = new Set(validSizes);
    const maxValid = validSizes[validSizes.length - 1];
    const recurse = (start: number, acc: number[]) => {
      if (validSet.has(acc.length)) {
        tryAdd(acc);
      }
      if (acc.length === maxValid) {
        return;
      }
      for (let i = start; i < n; i++) {
        acc.push(i);
        recurse(i + 1, acc);
        acc.pop();
      }
    };
    recurse(0, []);
    return results;
  }

  // 1. Always include the greedy prefix of each valid size (items are already ranked),
  //    plus 1-swap neighbors around the boundary for local alternatives.
  for (const k of validSizes) {
    if (results.length >= cap) {
      break;
    }
    const prefix = Array.from({ length: k }, (_, i) => i);
    tryAdd(prefix);
    if (k > 0 && k < n && results.length < Math.ceil(cap * 0.6)) {
      for (let out = Math.max(0, k - 2); out < k; out++) {
        for (let rep = k; rep < Math.min(n, k + 3); rep++) {
          if (results.length >= Math.ceil(cap * 0.6)) {
            break;
          }
          const alt = prefix.slice();
          alt[out] = rep;
          alt.sort((a, b) => a - b);
          tryAdd(alt);
        }
      }
    }
  }

  // 2. Fill remaining budget with diverse random subsets of valid sizes.
  const allIdx = items.map((_, i) => i);
  for (let attempt = 0; attempt < cap * 6 && results.length < cap; attempt++) {
    const k = validSizes[Math.floor(rng() * validSizes.length)];
    const subset = shuffle(allIdx, rng)
      .slice(0, k)
      .sort((a, b) => a - b);
    tryAdd(subset);
  }
  return results;
}

// Subsets of `items` (treated as a multiset, by index) with a size in
// [minSize, maxSize]. Enumerates everything when small enough, else samples.
function pickSubsets<T>(
  items: readonly T[],
  minSize: number,
  maxSize: number,
  cap: number,
  rng: Rng
): T[][] {
  const n = items.length;
  const lo = Math.max(0, minSize);
  const hi = Math.min(n, maxSize);
  if (lo > hi) {
    return [];
  }
  let total = 0;
  for (let k = lo; k <= hi; k++) {
    total += binomial(n, k);
  }
  const indexSubsets: number[][] = [];
  if (total <= cap) {
    const recurse = (start: number, acc: number[]) => {
      if (acc.length >= lo) {
        indexSubsets.push(acc.slice());
      }
      if (acc.length === hi) {
        return;
      }
      for (let i = start; i < n; i++) {
        acc.push(i);
        recurse(i + 1, acc);
        acc.pop();
      }
    };
    recurse(0, []);
  } else {
    const seen = new Set<string>();
    const allIdx = items.map((_, i) => i);
    for (let attempt = 0; attempt < cap * 4 && seen.size < cap; attempt++) {
      const k = lo + Math.floor(rng() * (hi - lo + 1));
      const subset = shuffle(allIdx, rng)
        .slice(0, k)
        .sort((a, b) => a - b);
      const key = subset.join(",");
      if (!seen.has(key)) {
        seen.add(key);
        indexSubsets.push(subset);
      }
    }
  }
  return indexSubsets.map((subset) => subset.map((i) => items[i]));
}

// Vectors v with 0 <= v[i] <= limits[i] and minTotal <= sum(v) <= maxTotal.
function getResourceSplits(
  limits: number[],
  minTotal: number,
  maxTotal: number
): ResourceVec[] {
  const ret: ResourceVec[] = [];
  const recurse = (idx: number, total: number, acc: ResourceVec) => {
    if (idx === limits.length) {
      if (total >= minTotal && total <= maxTotal) {
        ret.push(acc.slice());
      }
      return;
    }
    const maxHere = Math.min(limits[idx], maxTotal - total);
    for (let n = 0; n <= maxHere; n++) {
      acc.push(n);
      recurse(idx + 1, total + n, acc);
      acc.pop();
    }
  };
  recurse(0, 0, []);
  return ret;
}

function binomial(n: number, k: number): number {
  if (k < 0 || k > n) {
    return 0;
  }
  let ret = 1;
  for (let i = 1; i <= k; i++) {
    ret = (ret * (n - k + i)) / i;
  }
  return ret;
}

function capList<T>(items: T[], cap: number, rng: Rng): T[] {
  return items.length <= cap ? items : shuffle(items, rng).slice(0, cap);
}

function toResourceVec(cost: CardCost): ResourceVec {
  return PAYABLE_RESOURCES.map((r) => cost[r] || 0);
}

function toCardCost(vec: ResourceVec): CardCost {
  const ret: CardCost = {};
  vec.forEach((n, i) => {
    if (n > 0) {
      ret[PAYABLE_RESOURCES[i]] = n;
    }
  });
  return ret;
}

function sum(vec: ResourceVec): number {
  return vec.reduce((a, b) => a + b, 0);
}

function uniq<T>(items: T[]): T[] {
  return items.filter((x, i) => items.indexOf(x) === i);
}

function dedupeVecs(vecs: ResourceVec[]): ResourceVec[] {
  const seen = new Set<string>();
  return vecs.filter((vec) => {
    const key = vec.join(",");
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function dedupeMoves<T extends GameInput>(moves: T[]): T[] {
  const seen = new Set<string>();
  return moves.filter((move) => {
    const key = JSON.stringify(move);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

// Exposed for unit tests.
export const legalMovesInternals = {
  getWildDiscountPayments,
  getJudgePayments,
  getResourceSplits,
  pickSubsets,
  pickGuidedSubsets,
  rankCards,
};
