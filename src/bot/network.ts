// Inference of the policy/value MLP trained by train/train.py: a hand-written,
// synchronous forward pass over Float32Arrays (fits Bot.chooseMove).
//
// Export format: a JSON manifest plus one binary file of little-endian float32
// parameters. Offsets are in float32 elements; like PyTorch's nn.Linear,
// weights have shape (out, in), row-major: output j = b[j] + sum_i W[j*in+i] x[i].
import { GameState } from "../model/gameState";
import { GameInput, GameInputPlayCard, GameInputType } from "../model/types";
import { Evaluation, Evaluator } from "./mcts";
import {
  MarginalMove,
  actionKeyIndexForProfile,
  actionKeysForProfile,
  marginalKeysForProfile,
  marginalMove,
  paymentVariantLogit,
  paymentVariantMarginalKeys,
} from "./actionKey";
import {
  EncodingProfile,
  encodeStateRaw,
  featureScales,
  stateDim,
} from "./encodeState";

export const MODEL_FORMAT = "everdell-az-mlp";

export type LayerSpec = {
  name: string;
  type?: "linear" | "layernorm" | "resblock";
  in: number;
  out: number;
  offsetW: number;
  offsetB: number;
  // Used by `resblock` (FC1 -> LN1 -> act -> FC2 -> LN2 -> +x -> act).
  offsetLN1W?: number;
  offsetLN1B?: number;
  offsetW2?: number;
  offsetB2?: number;
  offsetLN2W?: number;
  offsetLN2B?: number;
  eps?: number;
  activation: "relu" | "silu" | "tanh" | "linear";
};

export type ModelManifest = {
  format: typeof MODEL_FORMAT;
  version: 1;
  encodingProfile?: EncodingProfile;
  numPlayers: number;
  stateDim: number;
  // Action vocabulary (policy outputs), optional marginal vocabulary, and
  // feature scaling table the model was trained with.
  keys: string[];
  marginalKeys?: string[];
  scales: number[];
  // Trunk layers in order, then the heads.
  layers: LayerSpec[];
  heads: { policy: string; marginal?: string; value: string; margin?: string };
  // Parameters file, relative to the manifest.
  weightsFile: string;
  numParams: number;
  // Provenance (generation, training metrics, ...).
  info?: Record<string, unknown>;
};

export type ForwardOutput = {
  logits: Float32Array;
  marginalLogits: Float32Array;
  // tanh, the value for the player to move.
  value: number;
  // Predicted final VP margin / 20 (0 without a margin head).
  margin: number;
};

function arraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export class AzModel {
  readonly manifest: ModelManifest;
  readonly encodingProfile: EncodingProfile;
  readonly numPlayers: number;
  readonly stateDim: number;
  private readonly params: Float32Array;
  private readonly trunk: LayerSpec[];
  private readonly policy: LayerSpec;
  private readonly marginal: LayerSpec | null;
  private readonly value: LayerSpec;
  private readonly margin: LayerSpec | null;
  // First trunk layer transposed to (in, out): sparse inputs touch one row each.
  private readonly firstT: Float32Array;
  private readonly invScales: Float32Array;
  private readonly hidden: Float32Array[];
  private readonly scratchA: Float32Array[];
  private readonly scratchB: Float32Array[];
  private readonly resW1T: (Float32Array | null)[];
  private readonly resW2T: (Float32Array | null)[];

  constructor(manifest: ModelManifest, params: Float32Array) {
    if (manifest.format !== MODEL_FORMAT || manifest.version !== 1) {
      throw new Error(
        `Unsupported model format ${manifest.format} v${manifest.version}`
      );
    }
    const profile: EncodingProfile = manifest.encodingProfile ?? "full";
    const expectedKeys = actionKeysForProfile(profile);
    const expectedMarginalKeys = marginalKeysForProfile(profile);
    if (!arraysEqual(manifest.keys, expectedKeys)) {
      throw new Error(
        `The model's action vocabulary (${manifest.keys.length} keys) differs ` +
          `from the ${profile} one (${expectedKeys.length} keys)`
      );
    }
    if (
      manifest.heads.marginal !== undefined &&
      !arraysEqual(manifest.marginalKeys || [], expectedMarginalKeys)
    ) {
      throw new Error(
        `The model's marginal vocabulary differs from the ${profile} one (${expectedMarginalKeys.length} keys)`
      );
    }
    const dim = stateDim(manifest.numPlayers, profile);
    if (
      manifest.stateDim !== dim ||
      !arraysEqual(manifest.scales, featureScales(manifest.numPlayers, profile))
    ) {
      throw new Error(
        `The model's state encoding (${manifest.stateDim} features) differs ` +
          `from the ${profile} one (${dim} features)`
      );
    }
    if (params.length !== manifest.numParams) {
      throw new Error(
        `Expected ${manifest.numParams} parameters, got ${params.length}`
      );
    }
    const byName = new Map(manifest.layers.map((l) => [l.name, l]));
    const head = (name: string | undefined, out: number): LayerSpec | null => {
      if (name === undefined) {
        return null;
      }
      const layer = byName.get(name);
      if (!layer || layer.out !== out) {
        throw new Error(`Bad head layer ${name}`);
      }
      return layer;
    };
    const headNames = Object.values(manifest.heads).filter(
      (x): x is string => x !== undefined
    );
    this.trunk = manifest.layers.filter((l) => !headNames.includes(l.name));
    this.policy = head(manifest.heads.policy, expectedKeys.length)!;
    this.marginal = head(manifest.heads.marginal, expectedMarginalKeys.length);
    this.value = head(manifest.heads.value, 1)!;
    this.margin = head(manifest.heads.margin, 1);
    let width = dim;
    this.trunk.forEach((layer) => {
      if (layer.in !== width) {
        throw new Error(
          `Layer ${layer.name} expects ${layer.in} inputs, gets ${width}`
        );
      }
      width = layer.out;
    });
    [this.policy, this.marginal, this.value, this.margin].forEach((layer) => {
      if (layer && layer.in !== width) {
        throw new Error(
          `Head ${layer.name} expects ${layer.in} inputs, gets ${width}`
        );
      }
    });
    manifest.layers.forEach((l) => {
      const kind = l.type ?? "linear";
      if (kind === "layernorm") {
        if (
          l.in !== l.out ||
          l.offsetW + l.out > params.length ||
          l.offsetB + l.out > params.length
        ) {
          throw new Error(`LayerNorm ${l.name} is out of the parameter range`);
        }
      } else if (kind === "resblock") {
        const d = l.out;
        if (
          l.in !== d ||
          l.offsetW + d * d > params.length ||
          l.offsetB + d > params.length ||
          l.offsetLN1W === undefined ||
          l.offsetLN1B === undefined ||
          l.offsetW2 === undefined ||
          l.offsetB2 === undefined ||
          l.offsetLN2W === undefined ||
          l.offsetLN2B === undefined ||
          l.offsetLN1W + d > params.length ||
          l.offsetLN1B + d > params.length ||
          l.offsetW2 + d * d > params.length ||
          l.offsetB2 + d > params.length ||
          l.offsetLN2W + d > params.length ||
          l.offsetLN2B + d > params.length
        ) {
          throw new Error(`ResBlock ${l.name} is out of the parameter range`);
        }
      } else if (
        l.offsetW + l.in * l.out > params.length ||
        l.offsetB + l.out > params.length
      ) {
        throw new Error(`Layer ${l.name} is out of the parameter range`);
      }
    });
    if (
      this.trunk.length === 0 ||
      (this.trunk[0].type ?? "linear") !== "linear"
    ) {
      throw new Error("The model must start with a linear stem layer");
    }

    this.manifest = manifest;
    this.encodingProfile = profile;
    this.numPlayers = manifest.numPlayers;
    this.stateDim = dim;
    this.params = params;
    const first = this.trunk[0];
    this.firstT = new Float32Array(first.in * first.out);
    for (let j = 0; j < first.out; j++) {
      for (let i = 0; i < first.in; i++) {
        this.firstT[i * first.out + j] =
          params[first.offsetW + j * first.in + i];
      }
    }
    this.invScales = Float32Array.from(manifest.scales, (s) => 1 / s);
    this.hidden = this.trunk.map((l) => new Float32Array(l.out));
    this.scratchA = this.trunk.map((l) => new Float32Array(l.out));
    this.scratchB = this.trunk.map((l) => new Float32Array(l.out));
    const transposeSquare = (offW: number, d: number): Float32Array => {
      const wt = new Float32Array(d * d);
      for (let j = 0; j < d; j++) {
        const srcRow = offW + j * d;
        for (let i = 0; i < d; i++) {
          wt[i * d + j] = params[srcRow + i];
        }
      }
      return wt;
    };
    this.resW1T = this.trunk.map((l) =>
      l.type === "resblock" ? transposeSquare(l.offsetW, l.out) : null
    );
    this.resW2T = this.trunk.map((l) =>
      l.type === "resblock" ? transposeSquare(l.offsetW2!, l.out) : null
    );
  }

  get hasMarginalHead(): boolean {
    return this.marginal !== null;
  }

  // Dense forward pass of a scaled input, every logit (for tests and tools).
  forward(x: Float32Array): ForwardOutput {
    let h = x;
    this.trunk.forEach((layer, idx) => {
      const out = new Float32Array(layer.out);
      this.applyTrunkLayer(layer, idx, h, out);
      h = out;
    });
    const logits = new Float32Array(this.policy.out);
    this.linear(this.policy, h, logits);
    const marginalLogits = this.marginal
      ? new Float32Array(this.marginal.out)
      : new Float32Array(0);
    if (this.marginal) {
      this.linear(this.marginal, h, marginalLogits);
    }
    return this.heads(h, logits, marginalLogits);
  }

  /**
   * Computes trunk hidden vector + scalar value/margin heads from raw features.
   * Returned `h` is an internal scratch buffer; callers caching it must copy it.
   */
  evaluateTrunkRaw(
    raw: Uint8Array
  ): {
    h: Float32Array;
    value: number;
    margin: number;
  } {
    const first = this.trunk[0];
    const p = this.params;
    let h = this.hidden[0];
    for (let j = 0; j < first.out; j++) {
      h[j] = p[first.offsetB + j];
    }
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== 0) {
        const xi = raw[i] * this.invScales[i];
        const row = i * first.out;
        for (let j = 0; j < first.out; j++) {
          h[j] += this.firstT[row + j] * xi;
        }
      }
    }
    activate(first.activation, h);
    for (let l = 1; l < this.trunk.length; l++) {
      this.applyTrunkLayer(this.trunk[l], l, h, this.hidden[l]);
      h = this.hidden[l];
    }
    const value = new Float32Array(1);
    this.linear(this.value, h, value);
    const margin = new Float32Array(1);
    if (this.margin) {
      this.linear(this.margin, h, margin);
    }
    return { h, value: Math.tanh(value[0]), margin: margin[0] };
  }

  evaluateSelectedHeads(
    h: Float32Array,
    keyIndices: readonly number[],
    marginalIndices: readonly number[] = []
  ): { logits: Float32Array; marginalLogits: Float32Array } {
    const p = this.params;
    const policy = this.policy;
    const logits = new Float32Array(keyIndices.length);
    for (let idx = 0; idx < keyIndices.length; idx++) {
      const k = keyIndices[idx];
      let s = p[policy.offsetB + k];
      const row = policy.offsetW + k * policy.in;
      for (let i = 0; i < policy.in; i++) {
        s += p[row + i] * h[i];
      }
      logits[idx] = s;
    }
    const marginal = this.marginal;
    const marginalLogits =
      marginal && marginalIndices.length > 0
        ? new Float32Array(marginalIndices.length)
        : new Float32Array(0);
    if (marginal && marginalIndices.length > 0) {
      for (let idx = 0; idx < marginalIndices.length; idx++) {
        const m = marginalIndices[idx];
        let s = p[marginal.offsetB + m];
        const row = marginal.offsetW + m * marginal.in;
        for (let i = 0; i < marginal.in; i++) {
          s += p[row + i] * h[i];
        }
        marginalLogits[idx] = s;
      }
    }
    return { logits, marginalLogits };
  }

  /**
   * Forward pass of raw (unscaled) features, computing the logits of the
   * given vocabulary indices (and optional marginal indices) only.
   */
  evaluateRaw(
    raw: Uint8Array,
    keyIndices: readonly number[],
    marginalIndices: readonly number[] = []
  ): ForwardOutput {
    const { h, value, margin } = this.evaluateTrunkRaw(raw);
    const { logits, marginalLogits } = this.evaluateSelectedHeads(
      h,
      keyIndices,
      marginalIndices
    );
    return { logits, marginalLogits, value, margin };
  }

  private heads(
    h: Float32Array,
    logits: Float32Array,
    marginalLogits: Float32Array
  ): ForwardOutput {
    const value = new Float32Array(1);
    this.linear(this.value, h, value);
    const margin = new Float32Array(1);
    if (this.margin) {
      this.linear(this.margin, h, margin);
    }
    return {
      logits,
      marginalLogits,
      value: Math.tanh(value[0]),
      margin: margin[0],
    };
  }

  private applyTrunkLayer(
    layer: LayerSpec,
    idx: number,
    x: Float32Array,
    out: Float32Array
  ): void {
    const kind = layer.type ?? "linear";
    if (kind === "layernorm") {
      this.layerNorm(x, out, layer.offsetW, layer.offsetB, layer.eps ?? 1e-5);
      activate(layer.activation, out);
    } else if (kind === "resblock") {
      const d = layer.out;
      const buf1 = this.scratchA[idx];
      const buf2 = this.scratchB[idx];
      this.linearTransposedSparse(d, this.resW1T[idx]!, layer.offsetB, x, buf1);
      this.layerNorm(
        buf1,
        buf1,
        layer.offsetLN1W!,
        layer.offsetLN1B!,
        layer.eps ?? 1e-5
      );
      activate(layer.activation, buf1);
      this.linearTransposedSparse(
        d,
        this.resW2T[idx]!,
        layer.offsetB2!,
        buf1,
        buf2
      );
      this.layerNorm(
        buf2,
        buf2,
        layer.offsetLN2W!,
        layer.offsetLN2B!,
        layer.eps ?? 1e-5
      );
      for (let i = 0; i < d; i++) {
        out[i] = x[i] + buf2[i];
      }
      activate(layer.activation, out);
    } else {
      this.linear(layer, x, out);
    }
  }

  private linearTransposedSparse(
    d: number,
    wT: Float32Array,
    offsetB: number,
    x: Float32Array,
    out: Float32Array
  ): void {
    const p = this.params;
    for (let j = 0; j < d; j++) {
      out[j] = p[offsetB + j];
    }
    const limit = d - 3;
    for (let i = 0; i < d; i++) {
      const xi = x[i];
      if (xi !== 0) {
        const col = i * d;
        let j = 0;
        for (; j < limit; j += 4) {
          out[j] += wT[col + j] * xi;
          out[j + 1] += wT[col + j + 1] * xi;
          out[j + 2] += wT[col + j + 2] * xi;
          out[j + 3] += wT[col + j + 3] * xi;
        }
        for (; j < d; j++) {
          out[j] += wT[col + j] * xi;
        }
      }
    }
  }

  private linearRaw(
    inDim: number,
    outDim: number,
    offsetW: number,
    offsetB: number,
    x: Float32Array,
    out: Float32Array
  ): void {
    const p = this.params;
    const limit = inDim - 3;
    for (let j = 0; j < outDim; j++) {
      let s0 = p[offsetB + j];
      let s1 = 0;
      let s2 = 0;
      let s3 = 0;
      const row = offsetW + j * inDim;
      let i = 0;
      for (; i < limit; i += 4) {
        s0 += p[row + i] * x[i];
        s1 += p[row + i + 1] * x[i + 1];
        s2 += p[row + i + 2] * x[i + 2];
        s3 += p[row + i + 3] * x[i + 3];
      }
      for (; i < inDim; i++) {
        s0 += p[row + i] * x[i];
      }
      out[j] = s0 + s1 + s2 + s3;
    }
  }

  private layerNorm(
    x: Float32Array,
    out: Float32Array,
    offsetGamma: number,
    offsetBeta: number,
    eps: number
  ): void {
    const p = this.params;
    const n = x.length;
    let mean = 0;
    for (let i = 0; i < n; i++) {
      mean += x[i];
    }
    mean /= n;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const d = x[i] - mean;
      varSum += d * d;
    }
    const invStd = 1 / Math.sqrt(varSum / n + eps);
    for (let i = 0; i < n; i++) {
      out[i] = (x[i] - mean) * invStd * p[offsetGamma + i] + p[offsetBeta + i];
    }
  }

  private linear(layer: LayerSpec, x: Float32Array, out: Float32Array): void {
    this.linearRaw(layer.in, layer.out, layer.offsetW, layer.offsetB, x, out);
    activate(layer.activation, out);
  }
}

function activate(activation: LayerSpec["activation"], v: Float32Array): void {
  if (activation === "relu") {
    for (let i = 0; i < v.length; i++) {
      if (v[i] < 0) {
        v[i] = 0;
      }
    }
  } else if (activation === "silu") {
    for (let i = 0; i < v.length; i++) {
      const x = v[i];
      v[i] = x / (1 + Math.exp(-x));
    }
  } else if (activation === "tanh") {
    for (let i = 0; i < v.length; i++) {
      v[i] = Math.tanh(v[i]);
    }
  }
}

// Parses the parameters file (little-endian float32, any alignment).
export function decodeParams(bytes: ArrayBuffer | Uint8Array): Float32Array {
  const view =
    bytes instanceof Uint8Array
      ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new DataView(bytes);
  const params = new Float32Array(view.byteLength / 4);
  for (let i = 0; i < params.length; i++) {
    params[i] = view.getFloat32(i * 4, true);
  }
  return params;
}

// Softmax restricted to the given logits (the legal keys).
export function softmax(logits: ArrayLike<number>): number[] {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    max = Math.max(max, logits[i]);
  }
  const exps = Array.from(logits, (l) => Math.exp(l - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / total);
}

const MAX_TRUNK_CACHE = 4096;

type TrunkCacheEntry = {
  raw: Uint8Array;
  h: Float32Array;
  value: number;
  margin: number;
};

function hashRawObservation(raw: Uint8Array): number {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
  }
  // Safe 53-bit integer combining both 32-bit hashes.
  return (h1 >>> 0) * 2097152 + ((h2 >>> 0) & 0x1fffff);
}

function sameRawBytes(a: Uint8Array, b: Uint8Array): boolean {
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

/**
 * Priors from the masked softmax over the legal keys (moves sharing a key
 * split its probability, weighted by payment quality for PLAY_CARD) and the
 * value head for the player to move: [v, -v] in a 2-player game.
 */
export class NetworkEvaluator implements Evaluator<GameState, GameInput> {
  private readonly model: AzModel;
  private readonly trunkCache = new Map<number, TrunkCacheEntry>();

  constructor(model: AzModel) {
    this.model = model;
  }

  private getTrunk(raw: Uint8Array): { h: Float32Array; value: number } {
    const hash = hashRawObservation(raw);
    const hit = this.trunkCache.get(hash);
    if (hit && sameRawBytes(hit.raw, raw)) {
      return hit;
    }
    const { h, value, margin } = this.model.evaluateTrunkRaw(raw);
    if (this.trunkCache.size >= MAX_TRUNK_CACHE) {
      // Evict oldest half in insertion order.
      let drop = MAX_TRUNK_CACHE >> 1;
      for (const k of Array.from(this.trunkCache.keys())) {
        this.trunkCache.delete(k);
        if (--drop <= 0) {
          break;
        }
      }
    }
    const entry: TrunkCacheEntry = {
      raw: raw.slice(),
      h: h.slice(),
      value,
      margin,
    };
    this.trunkCache.set(hash, entry);
    return entry;
  }

  evaluate(
    s: GameState,
    legal: GameInput[],
    keys: (string | null)[]
  ): Evaluation {
    const n = s.players.length;
    if (n !== this.model.numPlayers) {
      throw new Error(
        `The model plays ${this.model.numPlayers}-player games, not ${n}`
      );
    }
    const profile = this.model.encodingProfile;
    const keyIndexTable = actionKeyIndexForProfile(profile);
    const seat = s.players.findIndex((p) => p.playerId === s.activePlayerId);
    const slotOfKey = new Map<string, number>();
    const keyIndices: number[] = [];
    const counts: number[] = [];
    const membersBySlot: number[][] = [];
    let numKeyed = 0;
    let hasMultiPaymentPlay = false;
    keys.forEach((key, moveIdx) => {
      const k = key === null ? undefined : keyIndexTable.get(key);
      if (k === undefined) {
        return;
      }
      numKeyed++;
      const slot = slotOfKey.get(key!);
      if (slot === undefined) {
        slotOfKey.set(key!, keyIndices.length);
        keyIndices.push(k);
        counts.push(1);
        membersBySlot.push([moveIdx]);
      } else {
        counts[slot]++;
        membersBySlot[slot].push(moveIdx);
        if (legal[moveIdx].inputType === GameInputType.PLAY_CARD) {
          hasMultiPaymentPlay = true;
        }
      }
    });

    const hasUnkeyed = numKeyed < legal.length;
    const useMarginal =
      this.model.hasMarginalHead && (hasUnkeyed || hasMultiPaymentPlay);
    const decomps: (MarginalMove | null)[] =
      this.model.hasMarginalHead && hasUnkeyed
        ? legal.map((m, i) =>
            keys[i] === null || !keyIndexTable.has(keys[i]!)
              ? marginalMove(s, m, profile)
              : null
          )
        : [];
    const slotOfMarginal = new Map<number, number>();
    const marginalIndices: number[] = [];
    const addM = (mIdx: number) => {
      if (!slotOfMarginal.has(mIdx)) {
        slotOfMarginal.set(mIdx, marginalIndices.length);
        marginalIndices.push(mIdx);
      }
    };
    if (useMarginal) {
      decomps.forEach((d) => {
        if (d) {
          addM(d.sizeKey);
          d.elemWeights.forEach(([eIdx]) => addM(eIdx));
        }
      });
      if (hasMultiPaymentPlay) {
        membersBySlot.forEach((members) => {
          if (
            members.length > 1 &&
            legal[members[0]].inputType === GameInputType.PLAY_CARD
          ) {
            members.forEach((mi) => {
              paymentVariantMarginalKeys(
                legal[mi] as GameInputPlayCard,
                profile
              ).forEach(addM);
            });
          }
        });
      }
    }

    const raw = encodeStateRaw(s, seat, profile);
    const { h, value } = this.getTrunk(raw);
    const { logits, marginalLogits } = this.model.evaluateSelectedHeads(
      h,
      keyIndices,
      marginalIndices
    );
    const probs = keyIndices.length > 0 ? softmax(logits) : [];
    const values = s.players.map((_, i) =>
      i === seat ? value : -value / (n - 1)
    );
    const getMLogit = (mIdx: number): number => {
      const slot = slotOfMarginal.get(mIdx);
      return slot !== undefined ? marginalLogits[slot] : 0;
    };

    const keyedShare = hasUnkeyed
      ? legal.length > 0
        ? numKeyed / legal.length
        : 0
      : 1;
    const priors = new Array(legal.length).fill(0);
    membersBySlot.forEach((members, slot) => {
      const mass = probs[slot] * keyedShare;
      if (members.length === 1) {
        priors[members[0]] = mass;
      } else if (legal[members[0]].inputType === GameInputType.PLAY_CARD) {
        const vScores = members.map((mi) =>
          paymentVariantLogit(
            s,
            legal[mi] as GameInputPlayCard,
            getMLogit,
            profile
          )
        );
        const weights = softmax(vScores);
        members.forEach((mi, j) => {
          priors[mi] = mass * weights[j];
        });
      } else {
        const each = mass / members.length;
        members.forEach((mi) => {
          priors[mi] = each;
        });
      }
    });

    if (!hasUnkeyed || !this.model.hasMarginalHead) {
      return { priors, values };
    }

    const unkeyedIndices: number[] = [];
    const unkeyedScores: number[] = [];
    decomps.forEach((d, i) => {
      if (keys[i] === null || !keyIndexTable.has(keys[i]!)) {
        unkeyedIndices.push(i);
        if (!d) {
          unkeyedScores.push(0);
        } else {
          let sc = marginalLogits[slotOfMarginal.get(d.sizeKey)!];
          for (const [eIdx, w] of d.elemWeights) {
            sc += w * marginalLogits[slotOfMarginal.get(eIdx)!];
          }
          unkeyedScores.push(sc);
        }
      }
    });
    const mProbs = softmax(unkeyedScores);
    const unkeyedShare = 1 - keyedShare;
    unkeyedIndices.forEach((moveIdx, j) => {
      priors[moveIdx] = mProbs[j] * unkeyedShare;
    });
    return { priors, values, unkeyedPriors: true };
  }
}
