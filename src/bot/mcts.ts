// Game-agnostic Monte Carlo Tree Search with PUCT selection (AlphaZero style).
//
// Values are vectors with one entry per seat: the player to move at a node
// maximizes their own entry (max^n). For 2-player zero-sum games this is the
// textbook algorithm, and it stays correct when the same player moves several
// times in a row (multi-step inputs).
import { Rng } from "../model/random";

export interface SearchGame<S, A> {
  readonly numPlayers: number;
  // Seat index 0..numPlayers-1.
  playerToMove(s: S): number;
  isTerminal(s: S): boolean;
  // Per seat, in [-1, 1]; only called when isTerminal.
  terminalValues(s: S): number[];
  legalActions(s: S): A[];
  // May throw: the search then drops that action.
  apply(s: S, a: A): S;
  // Stable id for priors/targets; null = "no prior for this action".
  actionKey(s: S, a: A): string | null;
}

export type Evaluation = {
  // Aligned with `legal`. Keyed actions share a probability mass of 1 (actions
  // with the same key split their key's probability); entries of null-keyed
  // actions are ignored and receive 1/n each unless `unkeyedPriors` is true.
  priors: number[];
  // Per seat, in [-1, 1].
  values: number[];
  // When true, `priors` already carries valid weights for null-keyed actions
  // (eg. from a marginal policy head or 1-ply heuristic priors).
  unkeyedPriors?: boolean;
};

export interface Evaluator<S, A> {
  // `keys[i]` is `game.actionKey(s, legal[i])`, computed once by the search.
  evaluate(s: S, legal: A[], keys: (string | null)[]): Evaluation;
  // Called once at the start of every search.
  beginSearch?(root: S): void;
}

export type MctsOptions<A = unknown, S = unknown> = {
  simulations: number;
  // 1.5 to start, tune in [1, 2.5].
  cPuct: number;
  // undefined = no noise (evaluation), ~1.0 for self-play.
  rootDirichletAlpha?: number;
  rootDirichletEpsilon?: number;
  // Q of unvisited children: the evaluator's value at the parent (default) or 0.
  fpuValue?: "parent" | "zero";
  // KataGo-style FPU reduction: V_parent - fpuReduction * sqrt(visitedPriorSum).
  fpuReduction?: number;
  // Gumbel AlphaZero + Sequential Halving at the root (Danihelka et al., 2022).
  gumbel?: boolean;
  // Sample Gumbel(0, 1) noise at the root (self-play exploration); false = deterministic g=0.
  gumbelSample?: boolean;
  // Max root actions considered by Sequential Halving (m <= K).
  gumbelMaxActions?: number;
  gumbelCVisit?: number;
  gumbelCScale?: number;
  rng: Rng;
  // Actions at the root instead of game.legalActions(root), e.g. the exact
  // moves the caller has to choose from.
  rootActions?: A[];
  // Previously searched child node matching rootState & rootActions, reused across
  // consecutive decisions.
  reuseRoot?: MctsNode<S, A>;
};

export type MctsResult<A, S = unknown> = {
  // Aligned with the root actions.
  actions: A[];
  keys: (string | null)[];
  visits: number[];
  // Root priors used by the search (after noise).
  priors: number[];
  // Analytical Gumbel policy improvement target softmax(log pi + sigma(completedQ)).
  improvedPolicy: number[];
  // Action index chosen by Sequential Halving (when gumbel=true) or most visited.
  selectedIdx: number;
  // Mean value vector of each root child (W / N); null when never visited.
  childValues: (number[] | null)[];
  // False for root actions whose `apply` threw.
  valid: boolean[];
  // Mean value vector at the root.
  rootValue: number[];
  // Visits summed by action key; null-keyed actions use "#" + JSON of the action.
  rootVisits: Map<string, number>;
  // Seat to move at the root (-1 when the root is terminal).
  player: number;
  // Root tree node, exposed for optional intra-turn subtree reuse.
  rootNode: MctsNode<S, A>;
};

export class MctsNode<S, A> {
  readonly state: S;
  readonly player: number;
  readonly terminal: boolean;
  N = 0;
  readonly W: number[];
  expanded = false;
  // Non-terminal node without any action the game accepts.
  dead = false;
  // Evaluator (or terminal) value of this node; parent FPU.
  value: number[] = [];
  actions: A[] = [];
  keys: (string | null)[] = [];
  rawPriors: number[] = [];
  priors: number[] = [];
  children: (MctsNode<S, A> | null)[] = [];
  invalid: boolean[] = [];

  constructor(game: SearchGame<S, A>, state: S) {
    this.state = state;
    this.terminal = game.isTerminal(state);
    this.player = this.terminal ? -1 : game.playerToMove(state);
    this.W = new Array(game.numPlayers).fill(0);
    if (this.terminal) {
      this.value = game.terminalValues(state);
    }
  }
}

export function runMcts<S, A>(
  game: SearchGame<S, A>,
  evaluator: Evaluator<S, A>,
  rootState: S,
  opts: MctsOptions<A, S>
): MctsResult<A, S> {
  const {
    simulations,
    cPuct,
    rootDirichletAlpha,
    rootDirichletEpsilon = 0.25,
    fpuValue = "parent",
    fpuReduction = 0,
    gumbel = false,
    gumbelSample = false,
    gumbelMaxActions = 16,
    gumbelCVisit = 50,
    gumbelCScale = 0.1,
    rng,
    rootActions,
    reuseRoot,
  } = opts;
  const numPlayers = game.numPlayers;

  const expand = (node: MctsNode<S, A>, actions: A[]): number[] => {
    node.expanded = true;
    if (actions.length === 0) {
      node.dead = true;
      node.value = evaluator.evaluate(node.state, [], []).values;
      return node.value;
    }
    const keys = actions.map((a) => game.actionKey(node.state, a));
    const { priors, values, unkeyedPriors } = evaluator.evaluate(
      node.state,
      actions,
      keys
    );
    node.actions = actions;
    node.keys = keys;
    node.rawPriors = normalizePriors(priors, keys, !!unkeyedPriors);
    node.priors = node.rawPriors.slice();
    node.children = new Array(actions.length).fill(null);
    node.invalid = new Array(actions.length).fill(false);
    node.value = values;
    return values;
  };

  let rootRef: MctsNode<S, A> | null = null;

  // Index of the child maximizing Q + U, or -1 when every child is invalid.
  // Exact ties (eg. unvisited children with equal priors) are broken
  // uniformly at random: in enumeration order, the first legal moves would
  // systematically get explored, and chosen, first.
  const select = (node: MctsNode<S, A>): number => {
    const p = node.player;
    const sqrtN = Math.sqrt(node.N);
    let fpu = fpuValue === "zero" ? 0 : node.value[p];
    const isNoisyRoot =
      node === rootRef && !!rootDirichletAlpha && rootDirichletAlpha > 0;
    if (fpuReduction > 0 && fpuValue !== "zero" && !isNoisyRoot && node.N > 1) {
      let visitedPrior = 0;
      for (let i = 0; i < node.actions.length; i++) {
        const c = node.children[i];
        if (c && c.N > 0) {
          visitedPrior += node.priors[i];
        }
      }
      if (visitedPrior > 0) {
        fpu = Math.max(-1, fpu - fpuReduction * Math.sqrt(visitedPrior));
      }
    }
    let best = -1;
    let bestScore = -Infinity;
    let ties = 0;
    for (let i = 0; i < node.actions.length; i++) {
      if (node.invalid[i]) {
        continue;
      }
      const child = node.children[i];
      const n = child ? child.N : 0;
      const q = n > 0 ? child!.W[p] / n : fpu;
      const score = q + (cPuct * node.priors[i] * sqrtN) / (1 + n);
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

  const backup = (path: MctsNode<S, A>[], v: number[]) => {
    for (const node of path) {
      node.N += 1;
      for (let i = 0; i < numPlayers; i++) {
        node.W[i] += v[i];
      }
    }
  };

  const root = reuseRoot ?? new MctsNode(game, rootState);
  rootRef = root;
  evaluator.beginSearch?.(rootState);
  if (!root.terminal) {
    if (!root.expanded) {
      backup(
        [root],
        expand(
          root,
          rootActions ? rootActions.slice() : game.legalActions(rootState)
        )
      );
    } else {
      root.priors = root.rawPriors.slice();
    }
    if (
      !gumbel &&
      rootDirichletAlpha &&
      rootDirichletAlpha > 0 &&
      root.actions.length > 1
    ) {
      const noise = sampleDirichlet(
        root.actions.length,
        rootDirichletAlpha,
        rng
      );
      root.priors = root.rawPriors.map(
        (p, i) =>
          (1 - rootDirichletEpsilon) * p + rootDirichletEpsilon * noise[i]
      );
    }
  } else if (root.N === 0) {
    backup([root], root.value);
  }

  const simulateOnce = (forcedRootIdx?: number): boolean => {
    const path = [root];
    let node = root;
    let atRoot = forcedRootIdx !== undefined;
    while (node.expanded && !node.dead) {
      const idx = atRoot ? forcedRootIdx! : select(node);
      atRoot = false;
      if (idx === -1) {
        node.dead = true;
        break;
      }
      if (node.invalid[idx]) {
        return false;
      }
      let child = node.children[idx];
      if (!child) {
        try {
          child = new MctsNode(game, game.apply(node.state, node.actions[idx]));
        } catch (e) {
          node.invalid[idx] = true;
          if (node === root && forcedRootIdx !== undefined) {
            return false;
          }
          continue;
        }
        node.children[idx] = child;
      }
      node = child;
      path.push(node);
      if (node.terminal) {
        break;
      }
    }
    let v: number[];
    if (node.terminal || node.dead) {
      v = node.value;
    } else {
      v = expand(node, game.legalActions(node.state));
    }
    backup(path, v);
    return true;
  };

  let gumbelWinner = -1;

  if (!root.terminal && !root.dead && simulations > 0) {
    if (!gumbel || root.actions.length <= 1) {
      for (
        let sim = 0;
        sim < simulations && !root.terminal && !root.dead;
        sim++
      ) {
        simulateOnce();
      }
    } else {
      const gNoise = root.actions.map(() =>
        gumbelSample ? sampleGumbel(rng) : 0
      );
      const { logActionPriors: logPriors } = gumbelImprovedPolicy(
        root,
        gumbelCVisit,
        gumbelCScale
      );
      const tieJitter = root.actions.map(() => rng() * 1e-11);

      const candidates = root.actions
        .map((_, i) => i)
        .filter((i) => !root.invalid[i]);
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
      let alive = selectGumbelCandidates(candidates, root.keys, m);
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
          let valid = !root.invalid[aIdx];
          for (let r = 0; r < perAction && simsLeft > 0 && valid; r++) {
            valid = simulateOnce(aIdx);
            if (valid) {
              simsLeft--;
            }
          }
          if (valid && !root.invalid[aIdx]) {
            nextAlive.push(aIdx);
          }
        }
        alive = nextAlive;
        if (alive.length === 0) {
          alive = root.actions.map((_, i) => i).filter((i) => !root.invalid[i]);
          if (alive.length === 0) {
            root.dead = true;
            break;
          }
        }
        const { scores } = gumbelImprovedPolicy(
          root,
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
      while (simsLeft > 0 && alive.length > 0 && !root.dead) {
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
          root,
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
      } else if (root.actions.length > 0) {
        gumbelWinner = 0;
      }
    }
  }

  const rootVisits = new Map<string, number>();
  const visits = root.actions.map((a, i) => {
    const n = root.children[i]?.N ?? 0;
    const key = root.keys[i] ?? "#" + JSON.stringify(a);
    rootVisits.set(key, (rootVisits.get(key) || 0) + n);
    return n;
  });
  const { policy: improvedPolicy } =
    root.actions.length > 0
      ? gumbelImprovedPolicy(root, gumbelCVisit, gumbelCScale)
      : { policy: [] };
  if (gumbelWinner === -1 && visits.length > 0) {
    const maxV = Math.max(...visits);
    gumbelWinner = visits.indexOf(maxV);
  }
  return {
    actions: root.actions,
    keys: root.keys,
    visits,
    priors: root.priors,
    improvedPolicy,
    selectedIdx: gumbelWinner,
    childValues: root.children.map((c) =>
      c && c.N > 0 ? c.W.map((w) => w / c.N) : null
    ),
    valid: root.invalid.map((x) => !x),
    rootValue: root.W.map((w) => w / Math.max(1, root.N)),
    rootVisits,
    player: root.player,
    rootNode: root,
  };
}

// Null-keyed actions get 1/n each by default; keyed actions share the remaining
// (n-m)/n in proportion to the evaluator's priors (uniformly if all zero).
// When `unkeyedPriors` is true, `priors` is normalized directly across all actions.
export function normalizePriors(
  priors: number[],
  keys: (string | null)[],
  unkeyedPriors = false
): number[] {
  const n = keys.length;
  if (n === 0) {
    return [];
  }
  if (unkeyedPriors) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      const p = priors[i];
      total += p > 0 ? p : 0;
    }
    if (!(total > 0)) {
      return keys.map(() => 1 / n);
    }
    return priors.map((p) => (p > 0 ? p / total : 0));
  }
  let keyedSum = 0;
  let numKeyed = 0;
  keys.forEach((key, i) => {
    if (key !== null) {
      numKeyed++;
      const p = priors[i];
      keyedSum += p > 0 ? p : 0;
    }
  });
  const keyedMass = numKeyed / n;
  return keys.map((key, i) => {
    if (key === null || !(keyedSum > 0)) {
      return 1 / n;
    }
    const p = priors[i];
    return ((p > 0 ? p : 0) / keyedSum) * keyedMass;
  });
}

// pi(a) ∝ N(a)^(1/temperature); temperature 0 = argmax (ties split evenly).
export function visitPolicy(visits: number[], temperature: number): number[] {
  if (temperature <= 0) {
    const max = Math.max(...visits);
    const numMax = visits.filter((n) => n === max).length;
    return visits.map((n) => (n === max ? 1 / numMax : 0));
  }
  const powered = visits.map((n) => Math.pow(n, 1 / temperature));
  const total = powered.reduce((a, b) => a + b, 0);
  if (!(total > 0)) {
    return visits.map(() => 1 / visits.length);
  }
  return powered.map((x) => x / total);
}

export function sampleIndex(probs: number[], rng: Rng): number {
  let u = rng() * probs.reduce((a, b) => a + b, 0);
  for (let i = 0; i < probs.length; i++) {
    u -= probs[i];
    if (u < 0) {
      return i;
    }
  }
  // Rounding: the last index with a positive probability.
  for (let i = probs.length - 1; i >= 0; i--) {
    if (probs[i] > 0) {
      return i;
    }
  }
  return probs.length - 1;
}

export function sampleGumbel(rng: Rng): number {
  const u = Math.max(1e-12, Math.min(1 - 1e-12, rng()));
  return -Math.log(-Math.log(u));
}

/**
 * Completed Q-values q_hat(a) at `node` (Danihelka et al. 2022, eq. 10):
 * visited actions use their empirical mean W[p]/N; unvisited actions use the
 * prior-weighted value mix v_mix of the evaluator value and visited Qs.
 */
export function completedQValues<S, A>(node: MctsNode<S, A>): number[] {
  const p = node.player;
  const vNet = node.value[p] ?? 0;
  let sumVisits = 0;
  let priorVisited = 0;
  let weightedQ = 0;
  for (let i = 0; i < node.actions.length; i++) {
    if (node.invalid[i]) {
      continue;
    }
    const c = node.children[i];
    if (c && c.N > 0) {
      sumVisits += c.N;
      const pr = node.rawPriors[i] ?? node.priors[i] ?? 0;
      priorVisited += pr;
      weightedQ += pr * (c.W[p] / c.N);
    }
  }
  const vMix =
    sumVisits > 0 && priorVisited > 0
      ? (vNet + sumVisits * (weightedQ / priorVisited)) / (1 + sumVisits)
      : vNet;
  return node.actions.map((_, i) => {
    if (node.invalid[i]) {
      return -Infinity;
    }
    const c = node.children[i];
    return c && c.N > 0 ? c.W[p] / c.N : vMix;
  });
}

/**
 * Gumbel AlphaZero's analytical policy improvement:
 *   scores[a] = log(rawPriors[a]) + (cVisit + max_b N(b)) * cScale * completedQ(a)
 *   policy    = maskedSoftmax(scores)
 */
export function selectGumbelCandidates(
  orderedIndices: readonly number[],
  keys: readonly (string | null)[],
  m: number,
  maxPerKey = 2
): number[] {
  if (orderedIndices.length <= m) {
    return orderedIndices.slice();
  }
  const picked: number[] = [];
  const overflow: number[] = [];
  const usedByKey = new Map<string, number>();
  for (const idx of orderedIndices) {
    if (picked.length >= m) {
      break;
    }
    const k = keys[idx];
    if (k === null) {
      picked.push(idx);
      continue;
    }
    const cnt = usedByKey.get(k) || 0;
    if (cnt < maxPerKey) {
      usedByKey.set(k, cnt + 1);
      picked.push(idx);
    } else {
      overflow.push(idx);
    }
  }
  for (let i = 0; i < overflow.length && picked.length < m; i++) {
    picked.push(overflow[i]);
  }
  return picked;
}

/**
 * Gumbel AlphaZero's `qtransform_completed_by_mix_value` (DeepMind `mctx`):
 *   1. Complete unvisited Q-values with v_mix (eq. 10).
 *   2. Rescale completed Q-values to [0, 1] via (q - minQ) / max(1e-8, maxQ - minQ).
 *   3. scores[a] = log(P(key) * p(a)/max_{b in key} p(b)) + (cVisit + max_b N(b)) * cScale * rescaledQ(a),
 *      preserving full card mass log P(key) on the top payment variant while
 *      penalizing inferior payment variants and summing back to P(key) at Q = const.
 */
export function gumbelImprovedPolicy<S, A>(
  node: MctsNode<S, A>,
  cVisit = 50,
  cScale = 0.1
): { policy: number[]; scores: number[]; logActionPriors: number[] } {
  const n = node.actions.length;
  if (n === 0) {
    return { policy: [], scores: [], logActionPriors: [] };
  }
  const keyMass = new Map<string, number>();
  const keyMax = new Map<string, number>();
  const keyCounts = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const k = node.keys[i];
    if (k !== null && !node.invalid[i]) {
      const pr = Math.max(0, node.rawPriors[i] ?? node.priors[i] ?? 0);
      keyMass.set(k, (keyMass.get(k) || 0) + pr);
      if (pr > (keyMax.get(k) || 0)) {
        keyMax.set(k, pr);
      }
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  const logActionPriors = node.actions.map((_, i) => {
    const k = node.keys[i];
    const pr = Math.max(0, node.rawPriors[i] ?? node.priors[i] ?? 1 / n);
    let baseP = pr;
    if (k !== null && keyMass.has(k)) {
      const mass = keyMass.get(k)!;
      const mx = keyMax.get(k) || 0;
      baseP = mx > 0 ? mass * (pr / mx) : mass / (keyCounts.get(k) || 1);
    }
    return Math.log(Math.max(1e-12, baseP));
  });

  const qHat = completedQValues(node);
  let minQ = Infinity;
  let maxQ = -Infinity;
  let maxN = 0;
  for (let i = 0; i < n; i++) {
    if (node.invalid[i]) {
      continue;
    }
    if (qHat[i] < minQ) {
      minQ = qHat[i];
    }
    if (qHat[i] > maxQ) {
      maxQ = qHat[i];
    }
    const c = node.children[i];
    if (c && c.N > maxN) {
      maxN = c.N;
    }
  }
  const spanQ = maxQ > minQ ? maxQ - minQ : 0;
  const sigmaScale = (cVisit + maxN) * cScale;
  let maxScore = -Infinity;
  const scores = node.actions.map((_, i) => {
    if (node.invalid[i]) {
      return -Infinity;
    }
    const normQ = spanQ > 1e-8 ? (qHat[i] - minQ) / spanQ : 0;
    const sc = logActionPriors[i] + sigmaScale * normQ;
    if (sc > maxScore) {
      maxScore = sc;
    }
    return sc;
  });
  if (!Number.isFinite(maxScore)) {
    return {
      policy: node.actions.map(() => 1 / n),
      scores,
      logActionPriors,
    };
  }
  let sumExp = 0;
  const exps = scores.map((sc, i) => {
    if (!Number.isFinite(sc)) {
      return 0;
    }
    let mult = 1;
    const k = node.keys[i];
    if (k !== null && keyMass.has(k)) {
      const mass = keyMass.get(k)!;
      const mx = keyMax.get(k) || 0;
      mult = mx > 0 ? mass / mx : keyCounts.get(k) || 1;
    }
    const e = Math.exp(sc - maxScore) / mult;
    sumExp += e;
    return e;
  });
  return {
    policy:
      sumExp > 0 ? exps.map((e) => e / sumExp) : node.actions.map(() => 1 / n),
    scores,
    logActionPriors,
  };
}

export function sampleDirichlet(n: number, alpha: number, rng: Rng): number[] {
  const x = new Array(n)
    .fill(0)
    .map(() => (alpha === 1 ? -Math.log(1 - rng()) : sampleGamma(alpha, rng)));
  const total = x.reduce((a, b) => a + b, 0);
  return total > 0 ? x.map((v) => v / total) : x.map(() => 1 / n);
}

// Marsaglia & Tsang (2000); alpha < 1 via the boost Gamma(a) = Gamma(a+1) U^(1/a).
export function sampleGamma(alpha: number, rng: Rng): number {
  if (alpha < 1) {
    return sampleGamma(alpha + 1, rng) * Math.pow(1 - rng(), 1 / alpha);
  }
  const d = alpha - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = sampleGaussian(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = 1 - rng();
    if (u < 1 - 0.0331 * x * x * x * x) {
      return d * v;
    }
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
}

function sampleGaussian(rng: Rng): number {
  const u1 = 1 - rng();
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
