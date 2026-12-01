// Single-Observer Information-Set Monte Carlo Tree Search (Cowling et al., 2012)
// with PUCT + availability counts N_avail(u, a), optional Gumbel Sequential Halving
// at the root (Danihelka et al., 2022), and viewer-observation chance branching so
// deck-revealing plays average Q over many sampled worlds without strategy fusion.
import { GameState } from "../model/gameState";
import { CardName, GameInput, GameInputType } from "../model/types";
import { EncodingProfile, encodeStateRaw } from "./encodeState";
import {
  Evaluator,
  MctsNode,
  MctsOptions,
  MctsResult,
  SearchGame,
  gumbelImprovedPolicy,
  normalizePriors,
  sampleDirichlet,
  sampleGumbel,
  selectGumbelCandidates,
} from "./mcts";

type WorldNodeCache = {
  obsHash: number;
  raw: Uint8Array | null;
  values: number[];
  legal: GameInput[];
  edges: IsEdge[];
  priors: number[];
  nextStates: (GameState | null | "INVALID")[];
};

export type IsEdge = {
  sig: string;
  key: string | null;
  N: number;
  Navail: number;
  W: number[];
  childrenByObs: Map<string, IsNode>;
};

export class IsNode {
  readonly player: number;
  anchorRaw: Uint8Array | null = null;
  N = 0;
  readonly W: number[];
  valueSum: number[];
  valueCount = 0;
  readonly edges = new Map<string, IsEdge>();
  readonly worldCache = new Map<number, WorldNodeCache>();

  constructor(numPlayers: number, player: number) {
    this.player = player;
    this.W = new Array(numPlayers).fill(0);
    this.valueSum = new Array(numPlayers).fill(0);
  }

  addValueEstimate(v: number[]): void {
    for (let i = 0; i < v.length; i++) {
      this.valueSum[i] += v[i];
    }
    this.valueCount += 1;
  }

  meanValue(seat: number): number {
    return this.valueCount > 0 ? this.valueSum[seat] / this.valueCount : 0;
  }
}

export function clearIsTreeWorldCaches(node: IsNode): void {
  const stack: IsNode[] = [node];
  const seen = new Set<IsNode>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) {
      continue;
    }
    seen.add(cur);
    cur.worldCache.clear();
    cur.edges.forEach((edge) => {
      edge.childrenByObs.forEach((child) => stack.push(child));
    });
  }
}

function hashObsBytes(raw: Uint8Array): number {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
  }
  return (h1 >>> 0) * 2097152 + ((h2 >>> 0) & 0x1fffff);
}

function sameObsBytes(a: Uint8Array, b: Uint8Array): boolean {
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

export function moveSignature(move: GameInput): string {
  switch (move.inputType) {
    case GameInputType.PLAY_CARD: {
      const o = move.clientOptions;
      const p = o.paymentOptions;
      return `PC:${o.card}:${o.source ?? ""}:${o.sourceIdx ?? ""}:${
        p.useAssociatedCard ? "A" : ""
      }:${p.cardToUse ?? ""}:${p.cardToDungeon ?? ""}:${
        p.occupyCardWithGoldenLeaf ?? ""
      }:${JSON.stringify(p.resources)}`;
    }
    case GameInputType.PLACE_WORKER:
      return `PW:${move.clientOptions.location}`;
    case GameInputType.VISIT_DESTINATION_CARD: {
      const pc = move.clientOptions.playedCard;
      return pc ? `VD:${pc.cardOwnerId}:${pc.cardName}` : "VD:null";
    }
    case GameInputType.CLAIM_EVENT:
      return `CE:${move.clientOptions.event}`;
    case GameInputType.PREPARE_FOR_SEASON:
      return "PREPARE";
    case GameInputType.GAME_END:
      return "END";
    default:
      return `${move.inputType}:${JSON.stringify((move as any).clientOptions)}`;
  }
}

// Information-set transition key: merges worlds that differ only by opponent
// hidden cards or random Meadow refills into a shared IsNode (using N_avail
// inside the node, Cowling et al. 2012), while splitting when `viewerPlayerId`
// directly observes revealed deck/discard cards (eg. Postal Pigeon, Teacher,
// Cemetery) so distinct viewer information sets never mix FPU or edge Q-values.
export function viewerObservationKey(
  state: GameState,
  viewerPlayerId: string
): string {
  if (state.isGameOver()) {
    return "TERM";
  }
  const pending = state.pendingGameInputs[0];
  if (!pending) {
    return `${state.activePlayerId}|MAIN`;
  }
  if (state.activePlayerId !== viewerPlayerId) {
    return `${state.activePlayerId}|${pending.inputType}`;
  }
  const ctx =
    pending.cardContext ??
    pending.locationContext ??
    pending.eventContext ??
    "";
  if (
    pending.inputType === GameInputType.SELECT_CARDS &&
    pending.prevInputType !== GameInputType.PREPARE_FOR_SEASON &&
    pending.cardOptions.length <= 6
  ) {
    const revealed = (pending.cardOptions as CardName[])
      .slice()
      .sort()
      .join(",");
    return `${state.activePlayerId}|SC:${ctx}:${revealed}`;
  }
  if (
    pending.inputType === GameInputType.SELECT_CARDS_WITH_SOURCE &&
    pending.cardOptions.length <= 6
  ) {
    const revealed = pending.cardOptions
      .map((o) => (o === "FROM_DECK" ? "DECK" : `${o.source}:${o.card}`))
      .sort()
      .join(",");
    return `${state.activePlayerId}|SCS:${ctx}:${revealed}`;
  }
  return `${state.activePlayerId}|${pending.inputType}:${ctx}`;
}

export type IsMctsOptions = Omit<
  MctsOptions<GameInput, GameState>,
  "reuseRoot"
> & {
  viewerPlayerId: string;
  numWorlds?: number;
  reuseIsNode?: IsNode;
  encodingProfile?: EncodingProfile;
};

export type IsMctsResult = MctsResult<GameInput, GameState> & {
  rootChildrenByObs: Map<string, IsNode>[];
};

export function runIsMcts(
  rootState: GameState,
  sampleWorld: () => GameState,
  makeGame: (s: GameState) => SearchGame<GameState, GameInput>,
  evaluator: Evaluator<GameState, GameInput>,
  opts: IsMctsOptions
): IsMctsResult {
  const {
    viewerPlayerId,
    simulations,
    numWorlds = 4,
    cPuct,
    rootDirichletAlpha,
    rootDirichletEpsilon = 0.25,
    fpuValue = "parent",
    fpuReduction = 0.15,
    gumbel = false,
    gumbelSample = false,
    gumbelMaxActions = 16,
    gumbelCVisit = 50,
    gumbelCScale = 0.1,
    rng,
    rootActions,
    reuseIsNode,
    encodingProfile = "full",
  } = opts;

  const baseGame = makeGame(rootState);
  const numPlayers = baseGame.numPlayers;
  const rootMirror = new MctsNode(baseGame, rootState);
  evaluator.beginSearch?.(rootState);

  const actions = rootActions
    ? rootActions.slice()
    : baseGame.legalActions(rootState);
  const poolSize = Math.max(2, Math.min(numWorlds, Math.max(2, simulations)));
  const worlds: GameState[] = Array.from({ length: poolSize }, () =>
    sampleWorld()
  );
  const games = worlds.map((w) => makeGame(w));
  // Cached root step states: rootStepStates[w][rIdx]
  const rootStepStates: (GameState | null | "INVALID")[][] = worlds.map(() =>
    new Array(actions.length).fill(null)
  );
  const rootChildrenByObs: Map<string, IsNode>[] = actions.map(
    () => new Map<string, IsNode>()
  );

  if (!rootMirror.terminal) {
    rootMirror.expanded = true;
    if (actions.length === 0) {
      rootMirror.dead = true;
      rootMirror.value = evaluator.evaluate(rootState, [], []).values;
    } else {
      const keys = actions.map((a) => baseGame.actionKey(rootState, a));
      const { priors, values, unkeyedPriors } = evaluator.evaluate(
        rootState,
        actions,
        keys
      );
      rootMirror.actions = actions;
      rootMirror.keys = keys;
      rootMirror.rawPriors = normalizePriors(priors, keys, !!unkeyedPriors);
      rootMirror.priors = rootMirror.rawPriors.slice();
      rootMirror.children = actions.map(() => null);
      rootMirror.invalid = actions.map(() => false);
      rootMirror.value = values;
      if (
        !gumbel &&
        rootDirichletAlpha &&
        rootDirichletAlpha > 0 &&
        actions.length > 1
      ) {
        const noise = sampleDirichlet(actions.length, rootDirichletAlpha, rng);
        rootMirror.priors = rootMirror.rawPriors.map(
          (p, i) =>
            (1 - rootDirichletEpsilon) * p + rootDirichletEpsilon * noise[i]
        );
      }
    }
    rootMirror.N = 1;
    for (let i = 0; i < numPlayers; i++) {
      rootMirror.W[i] += rootMirror.value[i];
    }
    if (
      reuseIsNode &&
      reuseIsNode.player === rootMirror.player &&
      actions.length > 0
    ) {
      clearIsTreeWorldCaches(reuseIsNode);
      actions.forEach((act, i) => {
        const prevEdge = reuseIsNode.edges.get(moveSignature(act));
        if (!prevEdge) {
          return;
        }
        prevEdge.childrenByObs.forEach((child, obs) => {
          rootChildrenByObs[i].set(obs, child);
        });
      });
    }
  } else {
    rootMirror.N = 1;
    for (let i = 0; i < numPlayers; i++) {
      rootMirror.W[i] += rootMirror.value[i];
    }
  }

  const selectRootPuct = (): number => {
    const p = rootMirror.player;
    const sqrtN = Math.sqrt(rootMirror.N);
    let fpu = fpuValue === "zero" ? 0 : rootMirror.value[p];
    const isNoisyRoot = !!rootDirichletAlpha && rootDirichletAlpha > 0;
    if (
      fpuReduction > 0 &&
      fpuValue !== "zero" &&
      !isNoisyRoot &&
      rootMirror.N > 1
    ) {
      let visitedPrior = 0;
      for (let i = 0; i < actions.length; i++) {
        const c = rootMirror.children[i];
        if (c && c.N > 0) {
          visitedPrior += rootMirror.priors[i];
        }
      }
      if (visitedPrior > 0) {
        fpu = Math.max(-1, fpu - fpuReduction * Math.sqrt(visitedPrior));
      }
    }
    let best = -1;
    let bestScore = -Infinity;
    let ties = 0;
    for (let i = 0; i < actions.length; i++) {
      if (rootMirror.invalid[i]) {
        continue;
      }
      const c = rootMirror.children[i];
      const n = c ? c.N : 0;
      const q = n > 0 ? c!.W[p] / n : fpu;
      const score = q + (cPuct * rootMirror.priors[i] * sqrtN) / (1 + n);
      if (score > bestScore) {
        bestScore = score;
        best = i;
        ties = 1;
      } else if (score === bestScore && rng() * ++ties < 1) {
        best = i;
      }
    }
    return best;
  };

  const canShareViewerLegal =
    !rootState.gameOptions.pearlbrook &&
    !rootState.gameOptions.newleaf?.visitors &&
    !rootState.gameOptions.newleaf?.station;

  const ensureWorldCache = (
    node: IsNode,
    wIdx: number,
    s: GameState,
    game: SearchGame<GameState, GameInput>
  ): { cache: WorldNodeCache; evalValues: number[] | null } => {
    const existing = node.worldCache.get(wIdx);
    if (existing) {
      return { cache: existing, evalValues: null };
    }
    let viewerRaw: Uint8Array | null = null;
    let obsHash = 0;
    if (canShareViewerLegal && node.player === rootMirror.player) {
      viewerRaw = encodeStateRaw(s, node.player, encodingProfile);
      if (node.anchorRaw === null) {
        node.anchorRaw = viewerRaw;
      }
      obsHash = hashObsBytes(viewerRaw);
      let foundShared: WorldNodeCache | null = null;
      node.worldCache.forEach((otherCache) => {
        if (
          !foundShared &&
          otherCache.obsHash === obsHash &&
          otherCache.raw !== null &&
          sameObsBytes(otherCache.raw, viewerRaw!)
        ) {
          foundShared = {
            obsHash,
            raw: otherCache.raw,
            values: otherCache.values,
            legal: otherCache.legal,
            edges: otherCache.edges,
            priors: otherCache.priors,
            nextStates: new Array(otherCache.legal.length).fill(null),
          };
        }
      });
      if (foundShared) {
        const shared: WorldNodeCache = foundShared;
        node.addValueEstimate(shared.values);
        node.worldCache.set(wIdx, shared);
        return { cache: shared, evalValues: shared.values };
      }
    }
    const legal = game.legalActions(s);
    if (legal.length === 0) {
      const vals = evaluator.evaluate(s, [], []).values;
      node.addValueEstimate(vals);
      const emptyCache: WorldNodeCache = {
        obsHash,
        raw: viewerRaw,
        values: vals,
        legal: [],
        edges: [],
        priors: [],
        nextStates: [],
      };
      node.worldCache.set(wIdx, emptyCache);
      return { cache: emptyCache, evalValues: vals };
    }
    const keys = legal.map((a) => game.actionKey(s, a));
    const { priors, values, unkeyedPriors } = evaluator.evaluate(
      s,
      legal,
      keys
    );
    const norm = normalizePriors(priors, keys, !!unkeyedPriors);
    node.addValueEstimate(values);
    const edges = legal.map((a, i) => {
      const sig = moveSignature(a);
      let e = node.edges.get(sig);
      if (!e) {
        e = {
          sig,
          key: keys[i],
          N: 0,
          Navail: 0,
          W: new Array(numPlayers).fill(0),
          childrenByObs: new Map(),
        };
        node.edges.set(sig, e);
      }
      return e;
    });
    const cache: WorldNodeCache = {
      obsHash,
      raw: viewerRaw,
      values,
      legal,
      edges,
      priors: norm,
      nextStates: new Array(legal.length).fill(null),
    };
    node.worldCache.set(wIdx, cache);
    return { cache, evalValues: values };
  };

  let simCounter = 0;

  const simulateOnce = (forcedRootIdx?: number): boolean => {
    const wIdx = simCounter++ % poolSize;
    const game = games[wIdx];

    const rIdx = forcedRootIdx !== undefined ? forcedRootIdx : selectRootPuct();
    if (rIdx === -1 || rootMirror.invalid[rIdx]) {
      if (rIdx === -1) {
        rootMirror.dead = true;
      }
      return false;
    }

    let cachedRootStep = rootStepStates[wIdx][rIdx];
    if (cachedRootStep === null) {
      try {
        cachedRootStep = game.apply(worlds[wIdx], actions[rIdx]);
        rootStepStates[wIdx][rIdx] = cachedRootStep;
      } catch (e) {
        rootStepStates[wIdx][rIdx] = "INVALID";
        rootMirror.invalid[rIdx] = true;
        return false;
      }
    } else if (cachedRootStep === "INVALID") {
      rootMirror.invalid[rIdx] = true;
      return false;
    }
    let s: GameState = cachedRootStep;

    let rootStatChild = rootMirror.children[rIdx];
    if (!rootStatChild) {
      rootStatChild = new MctsNode(game, s);
      rootMirror.children[rIdx] = rootStatChild;
    }

    const innerTrail: { node: IsNode; edge: IsEdge }[] = [];
    let leafValue: number[] | null = null;

    if (game.isTerminal(s)) {
      leafValue = game.terminalValues(s);
    } else {
      const obs0 = viewerObservationKey(s, viewerPlayerId);
      let curr = rootChildrenByObs[rIdx].get(obs0);
      if (!curr) {
        curr = new IsNode(numPlayers, game.playerToMove(s));
        rootChildrenByObs[rIdx].set(obs0, curr);
        const { evalValues } = ensureWorldCache(curr, wIdx, s, game);
        const vals = evalValues!;
        curr.N = 1;
        for (let i = 0; i < numPlayers; i++) {
          curr.W[i] += vals[i];
        }
        leafValue = vals;
      } else {
        for (let depth = 0; depth < 64; depth++) {
          const { cache, evalValues } = ensureWorldCache(curr, wIdx, s, game);
          // First time world `wIdx` reaches `curr`: use its network evaluation as
          // this simulation's leaf backup (1 NN eval per simulation, zero wasted evals!).
          if (evalValues !== null) {
            curr.N += 1;
            for (let i = 0; i < numPlayers; i++) {
              curr.W[i] += evalValues[i];
            }
            leafValue = evalValues;
            break;
          }
          if (cache.legal.length === 0) {
            const vals = Array.from({ length: numPlayers }, (_, i) =>
              curr!.meanValue(i)
            );
            curr.N += 1;
            for (let i = 0; i < numPlayers; i++) {
              curr.W[i] += vals[i];
            }
            leafValue = vals;
            break;
          }

          const availEdges = cache.edges;
          for (let i = 0; i < availEdges.length; i++) {
            availEdges[i].Navail += 1;
          }
          const p = curr.player;
          let fpu = fpuValue === "zero" ? 0 : curr.meanValue(p);
          if (fpuReduction > 0 && fpuValue !== "zero" && curr.N > 1) {
            let visitedPrior = 0;
            for (let i = 0; i < availEdges.length; i++) {
              if (availEdges[i].N > 0) {
                visitedPrior += cache.priors[i];
              }
            }
            if (visitedPrior > 0) {
              fpu = Math.max(-1, fpu - fpuReduction * Math.sqrt(visitedPrior));
            }
          }

          let chosenIdx = -1;
          let bestScore = -Infinity;
          let ties = 0;
          for (let i = 0; i < availEdges.length; i++) {
            if (cache.nextStates[i] === "INVALID") {
              continue;
            }
            const e = availEdges[i];
            const q = e.N > 0 ? e.W[p] / e.N : fpu;
            const score =
              q +
              (cPuct * cache.priors[i] * Math.sqrt(Math.max(1, e.Navail))) /
                (1 + e.N);
            if (score > bestScore) {
              bestScore = score;
              chosenIdx = i;
              ties = 1;
            } else if (score === bestScore && rng() * ++ties < 1) {
              chosenIdx = i;
            }
          }
          if (chosenIdx === -1) {
            leafValue = Array.from({ length: numPlayers }, (_, i) =>
              curr!.meanValue(i)
            );
            break;
          }

          let nextStep = cache.nextStates[chosenIdx];
          if (nextStep === null) {
            try {
              nextStep = game.apply(s, cache.legal[chosenIdx]);
              cache.nextStates[chosenIdx] = nextStep;
            } catch (err) {
              cache.nextStates[chosenIdx] = "INVALID";
              continue;
            }
          } else if (nextStep === "INVALID") {
            continue;
          }

          const chosenEdge = availEdges[chosenIdx];
          innerTrail.push({ node: curr, edge: chosenEdge });
          s = nextStep;

          if (game.isTerminal(s)) {
            leafValue = game.terminalValues(s);
            break;
          }

          const nextObs = viewerObservationKey(s, viewerPlayerId);
          let nextNode = chosenEdge.childrenByObs.get(nextObs);
          if (!nextNode) {
            nextNode = new IsNode(numPlayers, game.playerToMove(s));
            chosenEdge.childrenByObs.set(nextObs, nextNode);
            const { evalValues } = ensureWorldCache(nextNode, wIdx, s, game);
            const vals = evalValues!;
            nextNode.N = 1;
            for (let i = 0; i < numPlayers; i++) {
              nextNode.W[i] += vals[i];
            }
            leafValue = vals;
            break;
          }
          curr = nextNode;
        }
        if (!leafValue) {
          leafValue = Array.from({ length: numPlayers }, (_, i) =>
            curr!.meanValue(i)
          );
        }
      }
    }

    const v = leafValue!;
    rootMirror.N += 1;
    rootStatChild.N += 1;
    for (let i = 0; i < numPlayers; i++) {
      rootMirror.W[i] += v[i];
      rootStatChild.W[i] += v[i];
    }
    // Note: when leafValue came from a newly evaluated curr (not a child), curr already
    // incremented curr.N/W above; innerTrail only contains strictly ancestor (node, edge) pairs.
    for (const { node, edge } of innerTrail) {
      node.N += 1;
      edge.N += 1;
      for (let i = 0; i < numPlayers; i++) {
        node.W[i] += v[i];
        edge.W[i] += v[i];
      }
    }
    return true;
  };

  let gumbelWinner = -1;

  if (!rootMirror.terminal && !rootMirror.dead && simulations > 0) {
    if (!gumbel || actions.length <= 1) {
      for (
        let sim = 0;
        sim < simulations && !rootMirror.terminal && !rootMirror.dead;
        sim++
      ) {
        simulateOnce();
      }
    } else {
      const gNoise = actions.map(() => (gumbelSample ? sampleGumbel(rng) : 0));
      const { logActionPriors: logPriors } = gumbelImprovedPolicy(
        rootMirror,
        gumbelCVisit,
        gumbelCScale
      );
      const tieJitter = actions.map(() => rng() * 1e-11);

      const candidates = actions
        .map((_, i) => i)
        .filter((i) => !rootMirror.invalid[i]);
      candidates.sort(
        (a, b) =>
          gNoise[b] +
          logPriors[b] +
          tieJitter[b] -
          (gNoise[a] + logPriors[a] + tieJitter[a])
      );
      const m = Math.min(
        candidates.length,
        Math.max(1, gumbelMaxActions),
        Math.max(1, simulations)
      );
      let alive = selectGumbelCandidates(candidates, rootMirror.keys, m);
      const numPhases =
        alive.length <= 1 ? 1 : Math.ceil(Math.log2(alive.length));
      let simsLeft = simulations;

      for (
        let phase = 0;
        phase < numPhases && simsLeft > 0 && alive.length > 0;
        phase++
      ) {
        const phasesLeft = numPhases - phase;
        const perAction = Math.max(
          1,
          Math.floor(simsLeft / (phasesLeft * alive.length))
        );
        const nextAlive: number[] = [];
        for (const aIdx of alive) {
          let valid = !rootMirror.invalid[aIdx];
          for (let r = 0; r < perAction && simsLeft > 0 && valid; r++) {
            valid = simulateOnce(aIdx);
            if (valid) {
              simsLeft--;
            }
          }
          if (valid && !rootMirror.invalid[aIdx]) {
            nextAlive.push(aIdx);
          }
        }
        alive = nextAlive;
        if (alive.length === 0) {
          alive = actions
            .map((_, i) => i)
            .filter((i) => !rootMirror.invalid[i]);
          if (alive.length === 0) {
            rootMirror.dead = true;
            break;
          }
        }
        const { scores } = gumbelImprovedPolicy(
          rootMirror,
          gumbelCVisit,
          gumbelCScale
        );
        alive.sort(
          (a, b) =>
            gNoise[b] +
            scores[b] +
            tieJitter[b] -
            (gNoise[a] + scores[a] + tieJitter[a])
        );
        if (phase < numPhases - 1 && alive.length > 1) {
          alive = alive.slice(0, Math.max(1, Math.ceil(alive.length / 2)));
        }
      }

      let ptr = 0;
      while (simsLeft > 0 && alive.length > 0 && !rootMirror.dead) {
        const aIdx = alive[ptr % alive.length];
        if (simulateOnce(aIdx)) {
          simsLeft--;
          ptr++;
        } else {
          alive = alive.filter((x) => x !== aIdx);
        }
      }

      if (alive.length > 0) {
        const { scores } = gumbelImprovedPolicy(
          rootMirror,
          gumbelCVisit,
          gumbelCScale
        );
        alive.sort(
          (a, b) =>
            gNoise[b] +
            scores[b] +
            tieJitter[b] -
            (gNoise[a] + scores[a] + tieJitter[a])
        );
        gumbelWinner = alive[0];
      } else if (actions.length > 0) {
        gumbelWinner = 0;
      }
    }
  }

  const rootVisits = new Map<string, number>();
  const visits = actions.map((a, i) => {
    const n = rootMirror.children[i]?.N ?? 0;
    const key = rootMirror.keys[i] ?? "#" + JSON.stringify(a);
    rootVisits.set(key, (rootVisits.get(key) || 0) + n);
    return n;
  });
  const { policy: improvedPolicy } =
    actions.length > 0
      ? gumbelImprovedPolicy(rootMirror, gumbelCVisit, gumbelCScale)
      : { policy: [] };
  if (gumbelWinner === -1 && visits.length > 0) {
    const maxV = Math.max(...visits);
    gumbelWinner = visits.indexOf(maxV);
  }
  return {
    actions,
    keys: rootMirror.keys,
    visits,
    priors: rootMirror.priors,
    improvedPolicy,
    selectedIdx: gumbelWinner,
    childValues: rootMirror.children.map((c) =>
      c && c.N > 0 ? c.W.map((w) => w / c.N) : null
    ),
    valid: rootMirror.invalid.map((x) => !x),
    rootValue: rootMirror.W.map((w) => w / Math.max(1, rootMirror.N)),
    rootVisits,
    player: rootMirror.player,
    rootNode: rootMirror,
    rootChildrenByObs,
  };
}
