import { Bot } from "./bot";
import { getLegalMoves } from "./legalMoves";
import { determinize } from "./determinize";
import { random, Rng } from "../model/random";
import { GameState } from "../model/gameState";
import { GameInput } from "../model/types";
import { Weights, evaluate, usesContinuousHorizon } from "./evaluations";
import { Season } from "../model/types";
import cloneDeep from "lodash/cloneDeep";
import maxBy from "lodash/maxBy";

const MAX_DEPTH = 6;

export class GreedyBot implements Bot {
  readonly name: string;
  private rng: Rng;
  private weights: Weights;
  private numDeterminizations: number;

  constructor({
    name = "Greedy",
    rng = random,
    weights,
    numDeterminizations = 3,
  }: {
    name?: string;
    rng?: Rng;
    weights: Weights;
    numDeterminizations?: number;
  }) {
    this.name = name;
    this.rng = rng;
    this.weights = weights;
    this.numDeterminizations = numDeterminizations;
  }

  chooseMove(_gameState: GameState, legalMoves: GameInput[]): GameInput {
    const scores = this.scoreMoves(_gameState, legalMoves);
    let best = -1;
    let bestScore = -Infinity;
    scores.forEach((score, i) => {
      if (score !== null && bestScore < score) {
        bestScore = score;
        best = i;
      }
    });

    return best === -1 ? legalMoves[0] : legalMoves[best];
  }

  // Evaluation of each move after resolving its follow-up inputs greedily, averaged
  // across `numDeterminizations` worlds when hidden draws occur, plus a tiny random
  // tie-breaker; null for moves the engine rejects.
  scoreMoves(
    _gameState: GameState,
    legalMoves: GameInput[]
  ): (number | null)[] {
    const me = _gameState.getActivePlayer().playerId;
    const rootSeason: Season | undefined = usesContinuousHorizon(this.weights)
      ? _gameState.getPlayer(me).currentSeason
      : undefined;
    const k = Math.max(1, this.numDeterminizations);
    const roots: GameState[] = [];
    for (let i = 0; i < k; i++) {
      roots.push(determinize(_gameState, me, this.rng));
    }
    const initialDeckLen = roots[0].deck.length;
    const initialAdornLen = roots[0].adornmentsPile
      ? roots[0].adornmentsPile.length
      : 0;

    return legalMoves.map((move) => {
      if (move.inputType === "UNDO") {
        return null;
      }
      let firstState: GameState;
      try {
        firstState = roots[0].nextForSearch(cloneDeep(move));
      } catch (e) {
        return null;
      }
      const resolved0 = this.resolvePendingGreedily(firstState, me, rootSeason);
      let sumScore = evaluate(resolved0, me, this.weights, rootSeason);

      // Only re-simulate on additional determinizations if the move (or its
      // pending chain) actually drew from the hidden deck or adornments pile.
      const touchedHidden =
        k > 1 &&
        (resolved0.deck.length !== initialDeckLen ||
          (resolved0.adornmentsPile
            ? resolved0.adornmentsPile.length !== initialAdornLen
            : false));

      if (touchedHidden) {
        let count = 1;
        for (let i = 1; i < k; i++) {
          try {
            const si = roots[i].nextForSearch(cloneDeep(move));
            const ri = this.resolvePendingGreedily(si, me, rootSeason);
            sumScore += evaluate(ri, me, this.weights, rootSeason);
            count++;
          } catch (e) {
            continue;
          }
        }
        return sumScore / count + this.rng() * 1e-6;
      }

      return sumScore + this.rng() * 1e-6;
    });
  }

  resolvePendingGreedily(
    s: GameState,
    me: string,
    seasonOverride?: Season
  ): GameState {
    let depth = 0;

    while (
      !s.isGameOver() &&
      s.pendingGameInputs.length > 0 &&
      s.getActivePlayer().playerId === me &&
      depth < MAX_DEPTH
    ) {
      const successors: GameState[] = [];
      for (const option of getLegalMoves(s, {
        maxPerInput: 20,
        rng: this.rng,
      })) {
        if (option.inputType === "UNDO") {
          continue;
        }
        try {
          successors.push(s.nextForSearch(cloneDeep(option)));
        } catch (e) {
          continue;
        }
      }
      const best = maxBy(successors, (g) =>
        this.valueFor(g, me, seasonOverride)
      );
      if (!best) {
        break;
      }
      s = best;
      depth++;
    }

    return s;
  }

  valueFor(s: GameState, me: string, seasonOverride?: Season): number {
    return evaluate(s, me, this.weights, seasonOverride);
  }
}
