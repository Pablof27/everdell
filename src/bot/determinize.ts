import { GameState } from "../model/gameState";
import { Rng, random, shuffle } from "../model/random";

/**
 * Returns a copy of `gameState` where everything `viewerPlayerId` cannot see
 * is re-sampled: opponents' hands and the deck are pooled and re-dealt
 * (preserving hand sizes), likewise opponents' adornments (Pearlbrook).
 * Public information is untouched.
 *
 * Bots running on the server hold the full private state, so they must
 * search on determinized copies rather than the real state.
 *
 * Not yet hidden: the order of the Newleaf visitor / train car tile stacks,
 * and cards the viewer could infer (eg. ones they handed to an opponent).
 */
export function determinize(
  gameState: GameState,
  viewerPlayerId: string,
  rng: Rng = random
): GameState {
  const copy = gameState.cloneForSearch();
  const opponents = copy.players.filter((p) => p.playerId !== viewerPlayerId);

  const cardPool = [...copy.deck.getCardsRaw()];
  opponents.forEach((p) => cardPool.push(...p.getCardsInHand()));
  const cards = shuffle(cardPool, rng);
  let idx = 0;
  opponents.forEach((p) => {
    const n = p.numCardsInHand;
    p.setCardsInHandForSearch(cards.slice(idx, idx + n));
    idx += n;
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

  return copy;
}
