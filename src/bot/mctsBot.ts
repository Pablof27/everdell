// A Bot that searches with MCTS on K determinizations of the hidden
// information and plays the most visited move (MCTS_V and AZ).
import { GameState } from "../model/gameState";
import { GameInput } from "../model/types";
import { Rng, random, withRng } from "../model/random";
import { Bot } from "./bot";
import { determinize, inferKnownOpponentCards } from "./determinize";
import { encodeStateRaw } from "./encodeState";
import { runIsMcts } from "./ismcts";
import { Evaluator, MctsNode, runMcts, sampleIndex, visitPolicy } from "./mcts";
import { EverdellSearchGame, SEARCH_MAX_PER_INPUT } from "./everdellGame";

export const DEFAULT_SIMULATIONS = 200;
export const DEFAULT_C_PUCT = 1.5;
export const DEFAULT_FPU_REDUCTION = 0.15;

export type MctsBotOptions = {
  name?: string;
  rng?: Rng;
  evaluator: Evaluator<GameState, GameInput>;
  // Per determinization (or total when ismcts=true and determinizations=1).
  simulations?: number;
  determinizations?: number;
  cPuct?: number;
  fpuValue?: "parent" | "zero";
  fpuReduction?: number;
  reuseTree?: boolean;
  gumbel?: boolean;
  ismcts?: boolean;
  maxPerInput?: number;
};

export type SearchOverrides = {
  simulations?: number;
  determinizations?: number;
  // Root exploration noise (PUCT self-play).
  dirichletAlpha?: number;
  dirichletEpsilon?: number;
  // Gumbel AlphaZero overrides.
  gumbel?: boolean;
  gumbelSample?: boolean;
  ismcts?: boolean;
};

export type MctsSearch = {
  // The root moves, as passed in.
  moves: GameInput[];
  keys: (string | null)[];
  // Summed over determinizations (including reused subtree visits when active).
  visits: number[];
  // Analytical improved policy (Gumbel completedQ), averaged across searches.
  improvedPolicy: number[];
  // Action index selected by Gumbel Sequential Halving (when gumbel is active).
  selectedIdx: number;
  gumbel: boolean;
  // Number of determinizations that reused a matching child subtree from the prior decision.
  reusedTrees?: number;
  // Mean value of each move for the player to move (null: never visited).
  moveValues: (number | null)[];
  // Mean value per seat at the root, averaged over determinizations.
  rootValue: number[];
  // Seat to move.
  player: number;
};

function sameUint8(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export class MctsBot implements Bot {
  readonly name: string;
  private readonly rng: Rng;
  private readonly evaluator: Evaluator<GameState, GameInput>;
  private readonly simulations: number;
  private readonly determinizations: number;
  private readonly cPuct: number;
  private readonly fpuValue: "parent" | "zero";
  private readonly fpuReduction: number;
  private readonly reuseTree: boolean;
  private readonly gumbel: boolean;
  private readonly ismcts: boolean;
  private readonly maxPerInput: number;
  private prevRoots: MctsNode<GameState, GameInput>[] = [];

  constructor({
    name = "MCTS",
    rng = random,
    evaluator,
    simulations = DEFAULT_SIMULATIONS,
    determinizations = 1,
    cPuct = DEFAULT_C_PUCT,
    fpuValue = "parent",
    fpuReduction = DEFAULT_FPU_REDUCTION,
    reuseTree = true,
    gumbel = false,
    ismcts = false,
    maxPerInput = SEARCH_MAX_PER_INPUT,
  }: MctsBotOptions) {
    this.name = name;
    this.rng = rng;
    this.evaluator = evaluator;
    this.simulations = simulations;
    this.determinizations = determinizations;
    this.cPuct = cPuct;
    this.fpuValue = fpuValue;
    this.fpuReduction = fpuReduction;
    this.reuseTree = reuseTree;
    this.gumbel = gumbel;
    this.ismcts = ismcts;
    this.maxPerInput = maxPerInput;
  }

  private findReusableSubtree(
    prevRoot: MctsNode<GameState, GameInput> | undefined,
    seat: number,
    targetObs: Uint8Array,
    legalJson: string[]
  ): MctsNode<GameState, GameInput> | undefined {
    if (!prevRoot || !prevRoot.expanded) {
      return undefined;
    }
    for (let i = 0; i < prevRoot.children.length; i++) {
      const child = prevRoot.children[i];
      if (
        !child ||
        !child.expanded ||
        child.dead ||
        child.terminal ||
        child.player !== seat ||
        child.actions.length !== legalJson.length
      ) {
        continue;
      }
      if (!sameUint8(encodeStateRaw(child.state, seat), targetObs)) {
        continue;
      }
      let actionsMatch = true;
      for (let j = 0; j < legalJson.length; j++) {
        if (JSON.stringify(child.actions[j]) !== legalJson[j]) {
          actionsMatch = false;
          break;
        }
      }
      if (actionsMatch) {
        return child;
      }
    }
    return undefined;
  }

  chooseMove(gameState: GameState, legalMoves: GameInput[]): GameInput {
    if (legalMoves.length === 0) {
      throw new Error("No legal moves to choose from");
    }
    if (legalMoves.length === 1) {
      return legalMoves[0];
    }
    const search = this.search(gameState, legalMoves);
    return legalMoves[pickMove(search, 0, this.rng)];
  }

  /**
   * Runs one search per determinization of what the active player cannot see,
   * every one rooted at `legalMoves`, and sums the root visits by move.
   */
  search(
    gameState: GameState,
    legalMoves: GameInput[],
    overrides: SearchOverrides = {}
  ): MctsSearch {
    const {
      simulations = this.simulations,
      determinizations = this.determinizations,
      dirichletAlpha,
      dirichletEpsilon,
      gumbel = this.gumbel,
      gumbelSample = false,
      ismcts = this.ismcts,
    } = overrides;
    const me = gameState.activePlayerId;
    const visits = legalMoves.map(() => 0);
    const valueSums = legalMoves.map(() => 0);
    const improvedPolicy = legalMoves.map(() => 0);
    const rootValue = gameState.players.map(() => 0);
    let keys: (string | null)[] = legalMoves.map(() => null);
    let player = gameState.players.findIndex((p) => p.playerId === me);
    let selectedIdx = 0;
    let reusedTrees = 0;

    // Infer publicly known opponent cards once per search from the game log.
    const beliefs = inferKnownOpponentCards(gameState, me);

    if (ismcts) {
      const totalSims = simulations * Math.max(1, determinizations);
      withRng(this.rng, () => {
        const result = runIsMcts(
          gameState,
          () => determinize(gameState, me, this.rng, beliefs),
          (s) =>
            new EverdellSearchGame(s, {
              rng: this.rng,
              maxPerInput: this.maxPerInput,
            }),
          this.evaluator,
          {
            viewerPlayerId: me,
            simulations: totalSims,
            cPuct: this.cPuct,
            fpuValue: this.fpuValue,
            fpuReduction: this.fpuReduction,
            rootDirichletAlpha: dirichletAlpha,
            rootDirichletEpsilon: dirichletEpsilon,
            gumbel,
            gumbelSample,
            rng: this.rng,
            rootActions: legalMoves,
          }
        );
        keys = result.keys;
        player = result.player;
        selectedIdx = result.selectedIdx;
        result.visits.forEach((n, i) => {
          visits[i] = n;
          const value = result.childValues[i];
          if (value) {
            valueSums[i] = value[player] * n;
          }
        });
        result.improvedPolicy.forEach((p, i) => {
          improvedPolicy[i] = p;
        });
        result.rootValue.forEach((v, seat) => {
          rootValue[seat] = v;
        });
      });
      this.prevRoots = [];
      return {
        moves: legalMoves,
        keys,
        visits,
        improvedPolicy,
        selectedIdx,
        gumbel,
        reusedTrees: 0,
        moveValues: visits.map((n, i) => (n > 0 ? valueSums[i] / n : null)),
        rootValue,
        player,
      };
    }

    const targetObs =
      this.reuseTree && this.prevRoots.length > 0 && player >= 0
        ? encodeStateRaw(gameState, player)
        : null;
    const legalJson = targetObs ? legalMoves.map((m) => JSON.stringify(m)) : [];
    const nextRoots: MctsNode<GameState, GameInput>[] = [];

    // Engine randomness during the search (eg. reshuffling the discard pile)
    // must come from the bot, not from the game being played.
    withRng(this.rng, () => {
      for (let k = 0; k < determinizations; k++) {
        const reused =
          targetObs && k < this.prevRoots.length
            ? this.findReusableSubtree(
                this.prevRoots[k],
                player,
                targetObs,
                legalJson
              )
            : undefined;
        if (reused) {
          reusedTrees++;
        }
        const root = reused
          ? reused.state
          : determinize(gameState, me, this.rng, beliefs);
        const game = new EverdellSearchGame(root, {
          rng: this.rng,
          maxPerInput: this.maxPerInput,
        });
        const result = runMcts(game, this.evaluator, root, {
          simulations,
          cPuct: this.cPuct,
          fpuValue: this.fpuValue,
          fpuReduction: this.fpuReduction,
          gumbel,
          gumbelSample,
          rootDirichletAlpha: dirichletAlpha,
          rootDirichletEpsilon: dirichletEpsilon,
          rng: this.rng,
          rootActions: legalMoves,
          reuseRoot: reused,
        });
        nextRoots.push(result.rootNode);
        keys = result.keys;
        player = result.player;
        selectedIdx = result.selectedIdx;
        result.visits.forEach((n, i) => {
          visits[i] += n;
          const value = result.childValues[i];
          if (value) {
            valueSums[i] += value[player] * n;
          }
        });
        result.improvedPolicy.forEach((p, i) => {
          improvedPolicy[i] += p / determinizations;
        });
        result.rootValue.forEach((v, seat) => {
          rootValue[seat] += v / determinizations;
        });
      }
    });
    this.prevRoots = this.reuseTree ? nextRoots : [];

    if (gumbel && determinizations > 1 && improvedPolicy.length > 0) {
      let bestP = -Infinity;
      improvedPolicy.forEach((p, i) => {
        if (p > bestP) {
          bestP = p;
          selectedIdx = i;
        }
      });
    }

    return {
      moves: legalMoves,
      keys,
      visits,
      improvedPolicy,
      selectedIdx,
      gumbel,
      reusedTrees,
      moveValues: visits.map((n, i) => (n > 0 ? valueSums[i] / n : null)),
      rootValue,
      player,
    };
  }
}

/**
 * Index of the move to play: when Gumbel Sequential Halving ran, uses its
 * selected winner; otherwise temperature 0 = most visited (ties broken by
 * value, then at random), temperature > 0 = sampled from N^(1/temperature).
 */
export function pickMove(
  search: MctsSearch,
  temperature: number,
  rng: Rng
): number {
  if (
    search.gumbel &&
    search.selectedIdx >= 0 &&
    search.selectedIdx < search.moves.length
  ) {
    return search.selectedIdx;
  }
  const { visits, moveValues } = search;
  if (temperature > 0) {
    return sampleIndex(visitPolicy(visits, temperature), rng);
  }
  const maxVisits = Math.max(...visits);
  const value = (i: number) => moveValues[i] ?? -Infinity;
  const mostVisited = visits
    .map((_, i) => i)
    .filter((i) => visits[i] === maxVisits);
  const maxValue = Math.max(...mostVisited.map(value));
  const best = mostVisited.filter((i) => value(i) === maxValue);
  // Without any signal (eg. equal values everywhere) the first enumerated
  // move would always win the tie: a strong systematic bias.
  return best.length === 1 ? best[0] : best[Math.floor(rng() * best.length)];
}
