// A Bot that searches with MCTS on K determinizations of the hidden
// information and plays the most visited move (MCTS_V and AZ).
import { GameState } from "../model/gameState";
import {
  CardName,
  EventName,
  GameInput,
  GameInputType,
  Season,
} from "../model/types";
import { Rng, random, withRng } from "../model/random";
import { Bot } from "./bot";
import {
  GiftedCardRecord,
  determinize,
  inferKnownOpponentCards,
} from "./determinize";
import { EncodingProfile, encodeStateRaw } from "./encodeState";
import {
  IsNode,
  moveSignature,
  runIsMcts,
  viewerObservationKey,
} from "./ismcts";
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
  adaptiveBudget?: boolean;
  encodingProfile?: EncodingProfile;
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

export function adaptiveSimulations(
  baseSimulations: number,
  gameState: GameState,
  numLegalMoves: number
): number {
  if (numLegalMoves <= 2) {
    return Math.max(16, Math.round(baseSimulations * 0.45));
  }
  const active = gameState.getActivePlayer();
  const isMainTurn = gameState.pendingGameInputs.length === 0;
  if (numLegalMoves <= 4) {
    return Math.max(24, Math.round(baseSimulations * 0.65));
  }
  if (numLegalMoves <= 8) {
    return Math.round(
      baseSimulations *
        (active.currentSeason === Season.AUTUMN &&
        active.numAvailableWorkers === 0
          ? 0.8
          : 0.95)
    );
  }
  if (numLegalMoves >= 16) {
    return Math.round(baseSimulations * (isMainTurn ? 1.5 : 1.35));
  }
  return Math.round(baseSimulations * 1.25);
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
  private readonly adaptiveBudget: boolean;
  private readonly encodingProfile: EncodingProfile;
  private readonly maxPerInput: number;
  private prevRoots: MctsNode<GameState, GameInput>[] = [];
  private prevIsChildren: Map<string, IsNode>[] = [];
  private giftedHistory: GiftedCardRecord[] = [];
  private lastSeenLogLen = 0;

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
    adaptiveBudget = false,
    encodingProfile = "full",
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
    this.adaptiveBudget = adaptiveBudget;
    this.encodingProfile = encodingProfile;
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
      if (
        !sameUint8(
          encodeStateRaw(child.state, seat, this.encodingProfile),
          targetObs
        )
      ) {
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

  private findReusableIsNode(
    gameState: GameState,
    viewerId: string,
    seat: number,
    targetObs: Uint8Array
  ): IsNode | undefined {
    const obsKey = viewerObservationKey(gameState, viewerId);
    for (let i = 0; i < this.prevIsChildren.length; i++) {
      const cand = this.prevIsChildren[i].get(obsKey);
      if (
        cand &&
        cand.player === seat &&
        cand.anchorRaw !== null &&
        sameUint8(cand.anchorRaw, targetObs)
      ) {
        return cand;
      }
    }
    return undefined;
  }

  private syncLogAndRecordGift(gameState: GameState, chosen?: GameInput): void {
    const logLen = gameState.getGameLog()?.length ?? 0;
    if (logLen < this.lastSeenLogLen) {
      this.giftedHistory = [];
    }
    this.lastSeenLogLen = logLen;
    if (!chosen || chosen.inputType !== GameInputType.SELECT_CARDS) {
      return;
    }
    const me = gameState.activePlayerId;
    if (
      chosen.cardContext === CardName.TEACHER &&
      gameState.players.length === 2
    ) {
      const opp = gameState.players.find((p) => p.playerId !== me);
      if (!opp) {
        return;
      }
      const remaining = (chosen.cardOptions as CardName[]).slice();
      chosen.clientOptions.selectedCards.forEach((kept) => {
        const idx = remaining.indexOf(kept);
        if (idx !== -1) {
          remaining.splice(idx, 1);
        }
      });
      if (remaining.length > 0) {
        this.giftedHistory.push({
          afterLogLen: logLen,
          oppId: opp.playerId,
          cards: remaining,
        });
      }
    } else if (
      (chosen.cardContext === CardName.POST_OFFICE ||
        chosen.eventContext === EventName.SPECIAL_MASQUERADE_INVITATIONS) &&
      chosen.prevInput?.inputType === GameInputType.SELECT_PLAYER &&
      chosen.prevInput.clientOptions.selectedPlayer &&
      chosen.clientOptions.selectedCards.length > 0
    ) {
      this.giftedHistory.push({
        afterLogLen: logLen,
        oppId: chosen.prevInput.clientOptions.selectedPlayer,
        cards: chosen.clientOptions.selectedCards.slice(),
      });
    }
  }

  chooseMove(gameState: GameState, legalMoves: GameInput[]): GameInput {
    if (legalMoves.length === 0) {
      throw new Error("No legal moves to choose from");
    }
    if (legalMoves.length === 1) {
      if (this.reuseTree && this.prevIsChildren.length > 0) {
        const me = gameState.activePlayerId;
        const seat = gameState.players.findIndex((p) => p.playerId === me);
        if (seat >= 0) {
          const cand = this.findReusableIsNode(
            gameState,
            me,
            seat,
            encodeStateRaw(gameState, seat, this.encodingProfile)
          );
          const nextMap = cand?.edges.get(moveSignature(legalMoves[0]))
            ?.childrenByObs;
          this.prevIsChildren = nextMap ? [nextMap] : [];
        }
      }
      this.syncLogAndRecordGift(gameState, legalMoves[0]);
      return legalMoves[0];
    }
    const search = this.search(gameState, legalMoves);
    const chosen = legalMoves[pickMove(search, 0, this.rng)];
    this.syncLogAndRecordGift(gameState, chosen);
    return chosen;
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
      simulations = this.adaptiveBudget
        ? adaptiveSimulations(this.simulations, gameState, legalMoves.length)
        : this.simulations,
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

    // Infer publicly known + viewer-gifted opponent cards once per search.
    this.syncLogAndRecordGift(gameState);
    const beliefs = inferKnownOpponentCards(gameState, me, this.giftedHistory);

    if (ismcts) {
      const totalSims = simulations * Math.max(1, determinizations);
      const numWorlds = Math.max(2, determinizations);
      const reusableIsNode =
        this.reuseTree && this.prevIsChildren.length > 0 && player >= 0
          ? this.findReusableIsNode(
              gameState,
              me,
              player,
              encodeStateRaw(gameState, player, this.encodingProfile)
            )
          : undefined;
      if (reusableIsNode) {
        reusedTrees = 1;
      }
      let nextIsChildren: Map<string, IsNode>[] = [];
      withRng(this.rng, () => {
        const result = runIsMcts(
          gameState,
          () => determinize(gameState, me, this.rng, beliefs),
          (s) =>
            new EverdellSearchGame(s, {
              rng: this.rng,
              maxPerInput: this.maxPerInput,
              encodingProfile: this.encodingProfile,
            }),
          this.evaluator,
          {
            viewerPlayerId: me,
            simulations: totalSims,
            numWorlds,
            reuseIsNode: reusableIsNode,
            encodingProfile: this.encodingProfile,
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
        nextIsChildren = result.rootChildrenByObs;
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
      this.prevIsChildren = this.reuseTree ? nextIsChildren : [];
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

    this.prevIsChildren = [];

    const targetObs =
      this.reuseTree && this.prevRoots.length > 0 && player >= 0
        ? encodeStateRaw(gameState, player, this.encodingProfile)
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
          encodingProfile: this.encodingProfile,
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
