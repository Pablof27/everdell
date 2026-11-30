import { GameState } from "../model/gameState";
import { CardName, GameLogEntry, TextPart } from "../model/types";
import { Rng, random, shuffle } from "../model/random";

export type OpponentBeliefs = ReadonlyMap<string, readonly CardName[]>;

export type GiftedCardRecord = {
  afterLogLen: number;
  oppId: string;
  cards: readonly CardName[];
};

/**
 * Infers cards that opponents are known to hold from the visible game log
 * (eg. cards drawn face-up from the Meadow during Prepare for Season,
 * Undertaker, Lamplighter, or Observatory) plus any cards `viewerPlayerId`
 * personally handed to an opponent (eg. Teacher, Post Office), conservatively
 * clearing unknown hand discards/transfers so we never pin a shed card.
 */
export function inferKnownOpponentCards(
  gameState: GameState,
  viewerPlayerId: string,
  giftedHistory: readonly GiftedCardRecord[] = []
): OpponentBeliefs {
  const logs: GameLogEntry[] = gameState.getGameLog() || [];
  const result = new Map<string, CardName[]>();
  if (logs.length === 0 && giftedHistory.length === 0) {
    return result;
  }
  const oppIdByName = new Map<string, string>();
  gameState.players.forEach((p) => {
    if (p.playerId !== viewerPlayerId) {
      oppIdByName.set(p.name, p.playerId);
      result.set(p.playerId, []);
    }
  });
  if (oppIdByName.size === 0) {
    return result;
  }

  let giftPtr = 0;
  const applyGiftsUpTo = (logIdx: number) => {
    while (
      giftPtr < giftedHistory.length &&
      giftedHistory[giftPtr].afterLogLen <= logIdx
    ) {
      const g = giftedHistory[giftPtr++];
      const arr = result.get(g.oppId);
      if (arr) {
        g.cards.forEach((c) => arr.push(c));
      }
    }
  };

  for (let logIdx = 0; logIdx < logs.length; logIdx++) {
    applyGiftsUpTo(logIdx);
    const { entry } = logs[logIdx];
    const playersInEntry: string[] = [];
    const cardsInEntry: CardName[] = [];
    let textJoined = "";
    entry.forEach((part: TextPart) => {
      if (part.type === "player") {
        playersInEntry.push(part.name);
        textJoined += `<P:${part.name}>`;
      } else if (part.type === "entity" && part.entityType === "card") {
        cardsInEntry.push(part.card);
        textJoined += `<C:${part.card}>`;
      } else if (part.type === "symbol") {
        textJoined += part.symbol;
      } else if (
        part.type === "text" ||
        part.type === "em" ||
        part.type === "i"
      ) {
        textJoined += part.text;
      }
    });
    if (playersInEntry.length === 0) {
      continue;
    }
    const actorName = playersInEntry[0];
    const oppId = oppIdByName.get(actorName);
    if (!oppId) {
      continue;
    }
    const known = result.get(oppId)!;

    // 1. Public face-up draws from the Meadow into hand (not "played ... from the Meadow"
    //    and not "to play from the Meadow" or "discarded ... from the Meadow").
    const isMeadowToHand =
      (textJoined.includes(" selected ") || textJoined.includes(" drew ")) &&
      textJoined.includes(" from the Meadow.") &&
      !textJoined.includes("to play from the Meadow") &&
      !textJoined.includes("discarded ");
    if (isMeadowToHand && cardsInEntry.length > 0) {
      cardsInEntry.forEach((c) => known.push(c));
      continue;
    }

    // 2. Playing a card from hand removes one copy of that card if tracked
    //    (base game logs "<P> played <C>." while Newleaf logs "... from their hand").
    if (
      textJoined.includes(" played ") &&
      !textJoined.includes(" from the Meadow") &&
      !textJoined.includes(" from the Station") &&
      !textJoined.includes(" (reserved)")
    ) {
      if (cardsInEntry.length > 0) {
        const played = cardsInEntry[0];
        const idx = known.indexOf(played);
        if (idx !== -1) {
          known.splice(idx, 1);
        }
      }
      continue;
    }

    // 3. Hand card transfers (eg. Post Office "gave <P> 2 CARD", Teacher "drew 2 CARD and gave 1")
    //    vs resource transfers (Monk/Monastery/Shepherd: "gave 2 BERRY" -> must NOT clear hand!).
    const isCardGive =
      textJoined.includes(" gave ") &&
      (textJoined.includes(" CARD") ||
        textJoined.includes("drew 2 CARD and gave 1"));
    const isHandDiscard =
      textJoined.includes(" discarded ") &&
      !textJoined.includes("discarded 0 CARD") &&
      !textJoined.includes("discarded reserved ") &&
      !textJoined.includes("from the Meadow") &&
      !textJoined.includes("from the Station") &&
      !textJoined.includes("from their city") &&
      !textJoined.includes("from your city");

    if (isCardGive || isHandDiscard) {
      if (
        isHandDiscard &&
        cardsInEntry.length > 0 &&
        textJoined.includes("from their hand")
      ) {
        cardsInEntry.forEach((c) => {
          const idx = known.indexOf(c);
          if (idx !== -1) {
            known.splice(idx, 1);
          }
        });
      } else {
        known.length = 0;
      }
    }
  }
  applyGiftsUpTo(logs.length);

  return result;
}

/**
 * Returns a copy of `gameState` where everything `viewerPlayerId` cannot see
 * is re-sampled: opponents' unknown hand slots and the deck are pooled and
 * re-dealt (preserving hand sizes and any publicly inferred opponent cards),
 * likewise opponents' adornments (Pearlbrook) and Newleaf hidden stacks.
 */
export function determinize(
  gameState: GameState,
  viewerPlayerId: string,
  rng: Rng = random,
  beliefs?: OpponentBeliefs
): GameState {
  const copy = gameState.cloneForSearch();
  const opponents = copy.players.filter((p) => p.playerId !== viewerPlayerId);
  const resolvedBeliefs =
    beliefs ?? inferKnownOpponentCards(gameState, viewerPlayerId);

  const cardPool = [...copy.deck.getCardsRaw()];
  opponents.forEach((p) => cardPool.push(...p.getCardsInHand()));

  // Pin publicly known opponent cards first (only if still present in the pool).
  const pinnedByOpp = new Map<string, CardName[]>();
  opponents.forEach((p) => {
    const candidates = resolvedBeliefs.get(p.playerId) || [];
    const pinned: CardName[] = [];
    for (const c of candidates) {
      if (pinned.length >= p.numCardsInHand) {
        break;
      }
      const poolIdx = cardPool.indexOf(c);
      if (poolIdx !== -1) {
        pinned.push(c);
        cardPool.splice(poolIdx, 1);
      }
    }
    pinnedByOpp.set(p.playerId, pinned);
  });

  const cards = shuffle(cardPool, rng);
  let idx = 0;
  opponents.forEach((p) => {
    const pinned = pinnedByOpp.get(p.playerId) || [];
    const need = Math.max(0, p.numCardsInHand - pinned.length);
    const dealt =
      pinned.length > 0
        ? shuffle([...pinned, ...cards.slice(idx, idx + need)], rng)
        : cards.slice(idx, idx + need);
    p.setCardsInHandForSearch(dealt);
    idx += need;
  });
  copy.deck.setCardsRaw(cards.slice(idx));

  if (copy.adornmentsPile) {
    const adornmentPool = [...copy.adornmentsPile.getCardsRaw()];
    opponents.forEach((p) => adornmentPool.push(...p.getAdornmentsInHand()));
    const adornments = shuffle(adornmentPool, rng);
    let adornmentIdx = 0;
    opponents.forEach((p) => {
      const n = p.numAdornmentsInHand;
      p.setAdornmentsInHandForSearch(
        adornments.slice(adornmentIdx, adornmentIdx + n)
      );
      adornmentIdx += n;
    });
    copy.adornmentsPile.setCardsRaw(adornments.slice(adornmentIdx));
  }

  if (copy.trainCarTileStack) {
    copy.trainCarTileStack.shuffleRest(rng);
  }
  if (copy.visitorStack) {
    copy.visitorStack.shuffleRest(rng);
  }

  return copy;
}
