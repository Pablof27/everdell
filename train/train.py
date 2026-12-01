"""Trains the Everdell AlphaZero-style network on self-play data.

    train/.venv/bin/python train/train.py --data data/az/run1 --window 3000 \
        --out weights/az/run1/gen-003 [--init weights/az/run1/gen-002/model.json]

Reads the binary files written by src/bot/selfplay.ts (newest first, until the
window holds --window games), trains an MLP with a policy head (masked
softmax over the legal action keys), a value head (tanh, outcome z for the
player to move) and an auxiliary margin head (final VP margin / 20), and
exports it in the format src/bot/network.ts loads:

    <out>/model.json         manifest (keys, scaling table, layer offsets)
    <out>/model.bin          parameters, little-endian float32
    <out>/test_vectors.json  inputs and PyTorch outputs, for the TS forward pass
    <out>/metrics.json       training / held-out metrics

Other modes:
    --random-init            export an untrained network (generation 0)
    --overfit 64 --steps 200 sanity check: fit 64 positions, report the losses
    --export-fixture DIR     tiny random model + test vectors for network.test.ts
"""

import argparse
import glob
import json
import math
import os
import struct
import sys
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

MODEL_FORMAT = "everdell-az-mlp"
SELFPLAY_FORMAT = "everdell-az-selfplay"


# ---------------------------------------------------------------------------
# Data
# ---------------------------------------------------------------------------


def encoding_hash(enc):
    """FNV-1a of the encoding, identical to encodingHash() in selfplay.ts
    (over the UTF-16 code units of JSON.stringify's output)."""
    text = json.dumps(
        [
            enc["numPlayers"],
            enc["stateDim"],
            enc["scales"],
            enc["keys"],
            enc["marginalKeys"],
        ],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    units = text.encode("utf-16-le")
    h = 0x811C9DC5
    for i in range(0, len(units), 2):
        h ^= units[i] | (units[i + 1] << 8)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return "%08x" % h


def read_header(path):
    with open(path, "rb") as f:
        pre = f.read(12)
        if pre[:4] != b"AZSP":
            raise ValueError(f"{path} is not a self-play file")
        version, header_bytes = struct.unpack("<II", pre[4:12])
        if version != 1:
            raise ValueError(f"{path}: unsupported version {version}")
        header = json.loads(f.read(header_bytes).decode("utf-8"))
    return header, 12 + header_bytes


def read_file(path):
    header, data_start = read_header(path)
    buf = np.fromfile(path, dtype=np.uint8)
    out = {}
    for sec in header["sections"]:
        dtype = np.dtype(sec["dtype"])
        start = data_start + sec["offset"]
        out[sec["name"]] = buf[start : start + sec["count"] * dtype.itemsize].view(dtype)
    return header, out


def find_encoding(path, roots):
    d = os.path.dirname(os.path.abspath(path))
    stops = {os.path.abspath(r) for r in roots}
    while True:
        candidate = os.path.join(d, "encoding.json")
        if os.path.exists(candidate):
            return candidate
        if d in stops or os.path.dirname(d) == d:
            raise FileNotFoundError(f"No encoding.json above {path}")
        d = os.path.dirname(d)


class Dataset:
    """Every position of the chosen files, as numpy arrays."""

    def __init__(self, files, encoding):
        self.encoding = encoding
        self.dim = encoding["stateDim"]
        self.num_keys = len(encoding["keys"])
        self.num_mkeys = len(encoding["marginalKeys"])
        self.num_msizes = int(encoding.get("numMarginalSizes", 9))
        self.mask_bytes = (self.num_keys + 7) // 8
        self.mmask_bytes = (self.num_mkeys + 7) // 8
        expected_hash = encoding_hash(encoding)
        parts = {k: [] for k in ["states", "seat", "hasPolicy", "legalMask",
                                 "hasMarginal", "legalMarginalMask",
                                 "z", "margin", "rootValue", "game", "move"]}
        pol_keys, pol_probs, pol_counts = [], [], []
        mpol_keys, mpol_probs, mpol_counts = [], [], []
        game_offset = 0
        self.games = []
        for path in files:
            header, sec = read_file(path)
            if header["encodingHash"] != expected_hash:
                raise ValueError(
                    f"{path} was written with another state encoding / vocabulary "
                    f"({header['encodingHash']} != {expected_hash})"
                )
            n = header["numPositions"]
            parts["states"].append(sec["states"].reshape(n, self.dim))
            parts["legalMask"].append(sec["legalMask"].reshape(n, self.mask_bytes))
            parts["hasMarginal"].append(sec["hasMarginal"])
            parts["legalMarginalMask"].append(sec["legalMarginalMask"].reshape(n, self.mmask_bytes))
            for k in ["seat", "hasPolicy", "z", "margin", "rootValue", "move"]:
                parts[k].append(sec[k])
            parts["game"].append(sec["game"].astype(np.int64) + game_offset)
            offsets = sec["policyOffsets"].astype(np.int64)
            pol_counts.append(offsets[1:] - offsets[:-1])
            pol_keys.append(sec["policyKeys"])
            pol_probs.append(sec["policyProbs"])
            moffsets = sec["marginalOffsets"].astype(np.int64)
            mpol_counts.append(moffsets[1:] - moffsets[:-1])
            mpol_keys.append(sec["marginalKeys"])
            mpol_probs.append(sec["marginalProbs"])
            for g in header["games"]:
                self.games.append({**g, "file": path})
            game_offset += len(header["games"])
        if not files:
            raise ValueError("No self-play files")
        self.states = np.concatenate(parts["states"])
        self.legal_mask = np.concatenate(parts["legalMask"])
        self.has_marginal = np.concatenate(parts["hasMarginal"])
        self.legal_mmask = np.concatenate(parts["legalMarginalMask"])
        self.seat = np.concatenate(parts["seat"])
        self.has_policy = np.concatenate(parts["hasPolicy"]).astype(bool)
        self.z = np.concatenate(parts["z"]).astype(np.float32)
        self.margin = np.concatenate(parts["margin"]).astype(np.float32)
        self.root_value = np.concatenate(parts["rootValue"]).astype(np.float32)
        self.game = np.concatenate(parts["game"])
        self.move = np.concatenate(parts["move"]).astype(np.int64)
        counts = np.concatenate(pol_counts)
        self.pol_offsets = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
        self.pol_keys = np.concatenate(pol_keys).astype(np.int64)
        self.pol_probs = np.concatenate(pol_probs).astype(np.float32)
        mcounts = np.concatenate(mpol_counts)
        self.mpol_offsets = np.concatenate([[0], np.cumsum(mcounts)]).astype(np.int64)
        self.mpol_keys = np.concatenate(mpol_keys).astype(np.int64)
        self.mpol_probs = np.concatenate(mpol_probs).astype(np.float32)
        self.inv_scales = (1.0 / np.asarray(encoding["scales"], dtype=np.float32))
        # Position index within its game, as a fraction of the game length.
        lengths = np.bincount(self.game)
        self.progress = (self.move + 1) / np.maximum(1, lengths[self.game])

        # KataGo-style auxiliary targets per game (VP scores, city saturation, event ownership).
        events_list = encoding.get("events") or [
            k[6:] for k in encoding["keys"] if k.startswith("EVENT:")
        ]
        ev_index = {ev: i for i, ev in enumerate(events_list)}
        self.num_events = len(events_list)
        G = len(self.games)
        P = int(encoding.get("numPlayers", 2))
        game_pts = np.zeros((G, P), dtype=np.float32)
        game_city = np.zeros((G, P), dtype=np.float32)
        has_g_city = np.zeros(G, dtype=bool)
        game_evs = np.zeros((G, P, self.num_events), dtype=np.float32)
        has_g_evs = np.zeros(G, dtype=bool)
        for g_idx, g in enumerate(self.games):
            pts = g.get("points", [])
            for p_i in range(min(P, len(pts))):
                game_pts[g_idx, p_i] = float(pts[p_i]) / 70.0
            cs = g.get("finalCitySpaces")
            if cs is not None and len(cs) >= P:
                has_g_city[g_idx] = True
                for p_i in range(P):
                    game_city[g_idx, p_i] = float(cs[p_i]) / 15.0
            fe = g.get("finalEvents")
            if fe is not None and len(fe) >= P and self.num_events > 0:
                has_g_evs[g_idx] = True
                for p_i in range(P):
                    for ev_name in fe[p_i]:
                        ei = ev_index.get(ev_name)
                        if ei is not None:
                            game_evs[g_idx, p_i, ei] = 1.0
        opp_seat = (self.seat + 1) % P
        self.aux_scores = np.stack(
            [game_pts[self.game, self.seat], game_pts[self.game, opp_seat]], axis=1
        )
        self.aux_city = np.stack(
            [game_city[self.game, self.seat], game_city[self.game, opp_seat]], axis=1
        )
        self.has_aux_city = has_g_city[self.game]
        if self.num_events > 0:
            self.aux_events = np.concatenate(
                [game_evs[self.game, self.seat], game_evs[self.game, opp_seat]], axis=1
            )
        else:
            self.aux_events = np.zeros((len(self.z), 0), dtype=np.float32)
        self.has_aux_events = has_g_evs[self.game]

    def __len__(self):
        return len(self.z)

    def _sparse_to_dense(self, idx, offsets, keys_arr, probs_arr, width):
        starts = offsets[idx]
        counts = offsets[idx + 1] - starts
        total = int(counts.sum())
        target = torch.zeros(len(idx), width)
        if total:
            rows = np.repeat(np.arange(len(idx)), counts)
            first = np.repeat(np.cumsum(counts) - counts, counts)
            pos = np.arange(total) - first + np.repeat(starts, counts)
            target[torch.from_numpy(rows), torch.from_numpy(keys_arr[pos])] = (
                torch.from_numpy(probs_arr[pos])
            )
        return target

    def batch(self, idx, device, q_weight=0.0, margin_blend=0.0):
        x = torch.from_numpy(self.states[idx].astype(np.float32) * self.inv_scales)
        mask = np.unpackbits(self.legal_mask[idx], axis=1, bitorder="little")
        mask = torch.from_numpy(mask[:, : self.num_keys].astype(bool))
        target = self._sparse_to_dense(idx, self.pol_offsets, self.pol_keys, self.pol_probs, self.num_keys)
        mmask = np.unpackbits(self.legal_mmask[idx], axis=1, bitorder="little")
        mmask = torch.from_numpy(mmask[:, : self.num_mkeys].astype(bool))
        mtarget = self._sparse_to_dense(idx, self.mpol_offsets, self.mpol_keys, self.mpol_probs, self.num_mkeys)
        hm = self.has_marginal[idx]
        has_msize = (hm & 1) != 0
        has_melem = (hm & 2) != 0
        z = self.z[idx]
        if margin_blend > 0:
            shaped = np.tanh(self.margin[idx] / 12.0)
            z = (1.0 - margin_blend) * z + margin_blend * shaped
        if q_weight > 0:
            q = self.root_value[idx]
            z = np.where(np.isnan(q), z, (1 - q_weight) * z + q_weight * q)
        return (
            x.to(device),
            mask.to(device),
            target.to(device),
            torch.from_numpy(self.has_policy[idx]).to(device),
            mmask.to(device),
            mtarget.to(device),
            torch.from_numpy(has_msize).to(device),
            torch.from_numpy(has_melem).to(device),
            torch.from_numpy(np.asarray(z, dtype=np.float32)).to(device),
            torch.from_numpy(self.margin[idx] / 20.0).to(device),
            torch.from_numpy(self.aux_scores[idx]).to(device),
            torch.from_numpy(self.aux_city[idx]).to(device),
            torch.from_numpy(self.has_aux_city[idx]).to(device),
            torch.from_numpy(self.aux_events[idx]).to(device),
            torch.from_numpy(self.has_aux_events[idx]).to(device),
        )


def select_files(data_dirs, window_games):
    """Newest files first until the window holds `window_games` games."""
    files = []
    for d in data_dirs:
        if os.path.isfile(d):
            files.append(d)
        else:
            files.extend(glob.glob(os.path.join(d, "**", "batch-*.bin"), recursive=True))
    files.sort(key=lambda f: (os.path.getmtime(f), f), reverse=True)
    chosen, games = [], 0
    for f in files:
        if window_games and games >= window_games:
            break
        header, _ = read_header(f)
        chosen.append(f)
        games += len(header["games"])
    return sorted(chosen), games


# ---------------------------------------------------------------------------
# Model
# ---------------------------------------------------------------------------


class ResBlock(nn.Module):
    def __init__(self, width, eps=1e-5):
        super().__init__()
        self.fc1 = nn.Linear(width, width)
        self.ln1 = nn.LayerNorm(width, eps=eps)
        self.fc2 = nn.Linear(width, width)
        self.ln2 = nn.LayerNorm(width, eps=eps)
        self.eps = eps

    def forward(self, x):
        h = F.relu(self.ln1(self.fc1(x)))
        h = self.ln2(self.fc2(h))
        return F.relu(x + h)


class ResNet(nn.Module):
    def __init__(self, state_dim, num_keys, num_mkeys, width=256, blocks=2, num_events=20, eps=1e-5):
        super().__init__()
        self.width = width
        self.num_blocks = blocks
        self.eps = eps
        self.fc1 = nn.Linear(state_dim, width)
        self.ln1 = nn.LayerNorm(width, eps=eps)
        self.blocks = nn.ModuleList([ResBlock(width, eps=eps) for _ in range(blocks)])
        self.policy = nn.Linear(width, num_keys)
        self.marginal = nn.Linear(width, num_mkeys)
        self.value = nn.Linear(width, 1)
        self.margin = nn.Linear(width, 1)
        # Training-only KataGo auxiliary head: [myVP, oppVP, myCity, oppCity, meEvents..., oppEvents...]
        self.aux_head = nn.Linear(width, 4 + 2 * num_events)

    def _trunk(self, x):
        h = F.relu(self.ln1(self.fc1(x)))
        for block in self.blocks:
            h = block(h)
        return h

    def forward(self, x):
        h = self._trunk(x)
        return (
            self.policy(h),
            self.marginal(h),
            torch.tanh(self.value(h)).squeeze(-1),
            self.margin(h).squeeze(-1),
        )

    def forward_with_aux(self, x):
        h = self._trunk(x)
        return (
            self.policy(h),
            self.marginal(h),
            torch.tanh(self.value(h)).squeeze(-1),
            self.margin(h).squeeze(-1),
            self.aux_head(h),
        )


class Net(nn.Module):
    def __init__(self, state_dim, num_keys, num_mkeys, hidden=(256, 128), num_events=20):
        super().__init__()
        layers, width = [], state_dim
        for h in hidden:
            layers.append(nn.Linear(width, h))
            width = h
        self.trunk = nn.ModuleList(layers)
        self.policy = nn.Linear(width, num_keys)
        self.marginal = nn.Linear(width, num_mkeys)
        self.value = nn.Linear(width, 1)
        self.margin = nn.Linear(width, 1)
        self.aux_head = nn.Linear(width, 4 + 2 * num_events)

    def _trunk(self, x):
        for layer in self.trunk:
            x = F.relu(layer(x))
        return x

    def forward(self, x):
        x = self._trunk(x)
        return (
            self.policy(x),
            self.marginal(x),
            torch.tanh(self.value(x)).squeeze(-1),
            self.margin(x).squeeze(-1),
        )

    def forward_with_aux(self, x):
        x = self._trunk(x)
        return (
            self.policy(x),
            self.marginal(x),
            torch.tanh(self.value(x)).squeeze(-1),
            self.margin(x).squeeze(-1),
            self.aux_head(x),
        )


def build_net(args, encoding):
    state_dim = encoding["stateDim"]
    num_keys = len(encoding["keys"])
    num_mkeys = len(encoding["marginalKeys"])
    events_list = encoding.get("events") or [
        k[6:] for k in encoding["keys"] if k.startswith("EVENT:")
    ]
    num_events = len(events_list)
    if args.init:
        with open(args.init) as f:
            manifest = json.load(f)
        has_res = any(
            l.get("type") in ("layernorm", "resblock")
            for l in manifest["layers"]
        )
        if has_res:
            width = manifest["layers"][0]["out"]
            blocks = sum(1 for l in manifest["layers"] if l.get("type") == "resblock")
            return ResNet(state_dim, num_keys, num_mkeys, width=width, blocks=blocks, num_events=num_events)
        heads = set(manifest["heads"].values())
        hidden = tuple(l["out"] for l in manifest["layers"] if l["name"] not in heads)
        return Net(state_dim, num_keys, num_mkeys, hidden, num_events=num_events)
    if args.arch == "resnet":
        return ResNet(state_dim, num_keys, num_mkeys, width=args.width, blocks=args.blocks, num_events=num_events)
    hidden = tuple(int(h) for h in args.hidden.split(","))
    return Net(state_dim, num_keys, num_mkeys, hidden, num_events=num_events)


def json_default(o):
    """numpy scalars and arrays (in the metrics) as plain JSON values."""
    if hasattr(o, "tolist"):
        return o.tolist()
    raise TypeError(f"{type(o).__name__} is not JSON serializable")


def _pack_linear(chunks, offset, layer):
    w = layer.weight.detach().cpu().numpy().astype("<f4")
    b = layer.bias.detach().cpu().numpy().astype("<f4")
    off_w = offset
    off_b = offset + w.size
    chunks += [w.ravel(), b.ravel()]
    return off_w, off_b, offset + w.size + b.size, int(w.shape[1]), int(w.shape[0])


def _pack_ln(chunks, offset, ln):
    g = ln.weight.detach().cpu().numpy().astype("<f4")
    b = ln.bias.detach().cpu().numpy().astype("<f4")
    off_g = offset
    off_b = offset + g.size
    chunks += [g.ravel(), b.ravel()]
    return off_g, off_b, offset + g.size + b.size, int(g.shape[0])


def export_model(net, encoding, out_dir, info, test_inputs=None):
    """model.json + model.bin (+ test_vectors.json) in the format of network.ts."""
    os.makedirs(out_dir, exist_ok=True)
    chunks, layers, offset = [], [], 0
    if isinstance(net, ResNet):
        off_w, off_b, offset, in_d, out_d = _pack_linear(chunks, offset, net.fc1)
        layers.append({
            "name": "fc1", "type": "linear", "in": in_d, "out": out_d,
            "offsetW": off_w, "offsetB": off_b, "activation": "linear",
        })
        off_g, off_lb, offset, ln_d = _pack_ln(chunks, offset, net.ln1)
        layers.append({
            "name": "ln1", "type": "layernorm", "in": ln_d, "out": ln_d,
            "offsetW": off_g, "offsetB": off_lb, "eps": net.eps, "activation": "relu",
        })
        for i, block in enumerate(net.blocks):
            w1, b1, offset, _, d = _pack_linear(chunks, offset, block.fc1)
            lg1, lb1, offset, _ = _pack_ln(chunks, offset, block.ln1)
            w2, b2, offset, _, _ = _pack_linear(chunks, offset, block.fc2)
            lg2, lb2, offset, _ = _pack_ln(chunks, offset, block.ln2)
            layers.append({
                "name": f"res{i + 1}", "type": "resblock", "in": d, "out": d,
                "offsetW": w1, "offsetB": b1,
                "offsetLN1W": lg1, "offsetLN1B": lb1,
                "offsetW2": w2, "offsetB2": b2,
                "offsetLN2W": lg2, "offsetLN2B": lb2,
                "eps": block.eps, "activation": "relu",
            })
    else:
        for i, layer in enumerate(net.trunk):
            off_w, off_b, offset, in_d, out_d = _pack_linear(chunks, offset, layer)
            layers.append({
                "name": f"fc{i + 1}", "in": in_d, "out": out_d,
                "offsetW": off_w, "offsetB": off_b, "activation": "relu",
            })
    for name, head in [
        ("policy", net.policy),
        ("marginal", net.marginal),
        ("value", net.value),
        ("margin", net.margin),
    ]:
        off_w, off_b, offset, in_d, out_d = _pack_linear(chunks, offset, head)
        layers.append({
            "name": name, "in": in_d, "out": out_d,
            "offsetW": off_w, "offsetB": off_b, "activation": "linear",
        })
    params = np.concatenate(chunks).astype("<f4")
    params.tofile(os.path.join(out_dir, "model.bin"))
    if hasattr(net, "aux_head"):
        torch.save(net.aux_head.state_dict(), os.path.join(out_dir, "aux_head.pt"))
    manifest = {
        "format": MODEL_FORMAT,
        "version": 1,
        **({"encodingProfile": encoding["encodingProfile"]} if encoding.get("encodingProfile") else {}),
        "numPlayers": encoding["numPlayers"],
        "stateDim": encoding["stateDim"],
        "keys": encoding["keys"],
        "marginalKeys": encoding["marginalKeys"],
        "scales": encoding["scales"],
        "layers": layers,
        "heads": {
            "policy": "policy",
            "marginal": "marginal",
            "value": "value",
            "margin": "margin",
        },
        "weightsFile": "model.bin",
        "numParams": int(params.size),
        "info": info,
    }
    with open(os.path.join(out_dir, "model.json"), "w") as f:
        json.dump(manifest, f, default=json_default)
    if test_inputs is not None:
        net.eval()
        with torch.no_grad():
            x = torch.as_tensor(test_inputs, dtype=torch.float32)
            logits, mlogits, value, margin = net(x.to(next(net.parameters()).device))
        with open(os.path.join(out_dir, "test_vectors.json"), "w") as f:
            json.dump({
                "inputs": test_inputs.tolist(),
                "logits": logits.cpu().numpy().tolist(),
                "marginalLogits": mlogits.cpu().numpy().tolist(),
                "value": value.cpu().numpy().tolist(),
                "margin": margin.cpu().numpy().tolist(),
            }, f)
    return manifest


def _copy_linear(params, off_w, off_b, in_d, out_d, layer):
    w = params[off_w : off_w + in_d * out_d]
    b = params[off_b : off_b + out_d]
    layer.weight.copy_(torch.from_numpy(w.reshape(out_d, in_d).copy()))
    layer.bias.copy_(torch.from_numpy(b.copy()))


def _copy_ln(params, off_g, off_b, d, ln):
    g = params[off_g : off_g + d]
    b = params[off_b : off_b + d]
    ln.weight.copy_(torch.from_numpy(g.copy()))
    ln.bias.copy_(torch.from_numpy(b.copy()))


def load_exported(net, manifest_path):
    with open(manifest_path) as f:
        manifest = json.load(f)
    params = np.fromfile(os.path.join(os.path.dirname(manifest_path),
                                      manifest["weightsFile"]), dtype="<f4")
    by_name = {l["name"]: l for l in manifest["layers"]}
    with torch.no_grad():
        if isinstance(net, ResNet):
            fc1 = by_name["fc1"]
            _copy_linear(params, fc1["offsetW"], fc1["offsetB"], fc1["in"], fc1["out"], net.fc1)
            ln1 = by_name["ln1"]
            _copy_ln(params, ln1["offsetW"], ln1["offsetB"], ln1["out"], net.ln1)
            for i, block in enumerate(net.blocks):
                spec = by_name[f"res{i + 1}"]
                d = spec["out"]
                _copy_linear(params, spec["offsetW"], spec["offsetB"], d, d, block.fc1)
                _copy_ln(params, spec["offsetLN1W"], spec["offsetLN1B"], d, block.ln1)
                _copy_linear(params, spec["offsetW2"], spec["offsetB2"], d, d, block.fc2)
                _copy_ln(params, spec["offsetLN2W"], spec["offsetLN2B"], d, block.ln2)
        else:
            for i, layer in enumerate(net.trunk):
                name = f"fc{i + 1}"
                if name not in by_name:
                    continue
                spec = by_name[name]
                if (spec["out"], spec["in"]) != tuple(layer.weight.shape):
                    raise ValueError(f"{manifest_path}: layer {name} has another shape")
                _copy_linear(params, spec["offsetW"], spec["offsetB"], spec["in"], spec["out"], layer)
        for name, head in [
            ("policy", net.policy),
            ("marginal", net.marginal),
            ("value", net.value),
            ("margin", net.margin),
        ]:
            if name not in by_name:
                continue
            spec = by_name[name]
            if (spec["out"], spec["in"]) != tuple(head.weight.shape):
                raise ValueError(f"{manifest_path}: layer {name} has another shape")
            _copy_linear(params, spec["offsetW"], spec["offsetB"], spec["in"], spec["out"], head)
        aux_path = os.path.join(os.path.dirname(manifest_path), "aux_head.pt")
        if hasattr(net, "aux_head") and os.path.exists(aux_path):
            state = torch.load(aux_path, map_location=next(net.parameters()).device, weights_only=True)
            if tuple(state["weight"].shape) == tuple(net.aux_head.weight.shape):
                net.aux_head.load_state_dict(state)
    return manifest


def hidden_sizes_of(manifest_path):
    with open(manifest_path) as f:
        manifest = json.load(f)
    heads = set(manifest["heads"].values())
    return tuple(l["out"] for l in manifest["layers"] if l["name"] not in heads)


# ---------------------------------------------------------------------------
# Training
# ---------------------------------------------------------------------------


def losses(net, batch, margin_weight, aux_weight=0.0, num_msizes=9):
    (
        x, mask, target, has_policy, mmask, mtarget, has_msize, has_melem,
        z, margin, aux_scores, aux_city, has_aux_city, aux_events, has_aux_events,
    ) = batch
    logits, mlogits, value, pred_margin, pred_aux = net.forward_with_aux(x)
    # Masked softmax over the legal primary keys.
    logp = torch.log_softmax(logits.masked_fill(~mask, -1e9), dim=1)
    ce_rows = -(target * logp).sum(dim=1)
    n_pol = has_policy.sum()
    policy_loss = (ce_rows * has_policy).sum() / n_pol.clamp(min=1)

    # Marginal head: separate masked softmaxes for subset size and element choice.
    s_logits = mlogits[:, :num_msizes]
    s_mask = mmask[:, :num_msizes]
    s_target = mtarget[:, :num_msizes]
    s_logp = torch.log_softmax(s_logits.masked_fill(~s_mask, -1e9), dim=1)
    s_ce = -(s_target * s_logp).sum(dim=1)
    size_loss = (s_ce * has_msize).sum() / has_msize.sum().clamp(min=1)

    e_logits = mlogits[:, num_msizes:]
    e_mask = mmask[:, num_msizes:]
    e_target = mtarget[:, num_msizes:]
    e_logp = torch.log_softmax(e_logits.masked_fill(~e_mask, -1e9), dim=1)
    e_ce = -(e_target * e_logp).sum(dim=1)
    elem_loss = (e_ce * has_melem).sum() / has_melem.sum().clamp(min=1)

    marginal_loss = 0.5 * size_loss + elem_loss
    value_loss = F.mse_loss(value, z)
    margin_loss = F.huber_loss(pred_margin, margin)

    aux_loss = pred_margin.new_tensor(0.0)
    if aux_weight > 0:
        score_l = F.huber_loss(pred_aux[:, 0:2], aux_scores)
        city_l = (
            F.huber_loss(pred_aux[has_aux_city, 2:4], aux_city[has_aux_city])
            if has_aux_city.any()
            else score_l.new_tensor(0.0)
        )
        ev_l = (
            F.binary_cross_entropy_with_logits(
                pred_aux[has_aux_events, 4:], aux_events[has_aux_events]
            )
            if has_aux_events.any() and aux_events.shape[1] > 0
            else score_l.new_tensor(0.0)
        )
        aux_loss = score_l + 0.5 * city_l + 0.5 * ev_l

    total = (
        policy_loss
        + marginal_loss
        + value_loss
        + margin_weight * margin_loss
        + aux_weight * aux_loss
    )
    return total, policy_loss, marginal_loss, value_loss, margin_loss, aux_loss, logp, s_logp, e_logp, value


@torch.no_grad()
def evaluate(net, data, idx, device, batch_size=4096):
    net.eval()
    S = data.num_msizes
    sums = {"ce": 0.0, "kl": 0.0, "n_pol": 0,
            "mce": 0.0, "mkl": 0.0, "n_mpol": 0,
            "mse": 0.0, "n": 0, "sign_ok": 0,
            "n_sign": 0, "end_ok": 0, "n_end": 0, "entropy": 0.0, "n_ent": 0}
    bins = np.linspace(-1, 1, 6)
    calib = [[0.0, 0] for _ in range(len(bins) - 1)]
    for s in range(0, len(idx), batch_size):
        b = idx[s : s + batch_size]
        batch = data.batch(b, device)
        (
            x, mask, target, has_policy, mmask, mtarget, has_msize, has_melem,
            z, margin, _, _, _, _, _,
        ) = batch
        _, pl, mpl, vl, _, _, logp, s_logp, e_logp, value = losses(net, batch, 0.0, 0.0, S)
        hp = has_policy.cpu().numpy()
        if hp.any():
            t = target[has_policy]
            ce = -(t * logp[has_policy]).sum(dim=1)
            ent_t = -(t * torch.log(t.clamp(min=1e-12))).sum(dim=1)
            sums["ce"] += float(ce.sum())
            sums["kl"] += float((ce - ent_t).sum())
            sums["n_pol"] += int(hp.sum())
        if has_melem.any():
            et = mtarget[has_melem, S:]
            ece = -(et * e_logp[has_melem]).sum(dim=1)
            eent = -(et * torch.log(et.clamp(min=1e-12))).sum(dim=1)
            sums["mce"] += float(ece.sum())
            sums["mkl"] += float((ece - eent).sum())
            sums["n_mpol"] += int(has_melem.sum())
        multi = mask.sum(dim=1) > 1
        p = logp.exp().masked_fill(~mask, 0.0)
        ent = -(p * logp).sum(dim=1)
        sums["entropy"] += float(ent[multi].sum())
        sums["n_ent"] += int(multi.sum())
        v = value.cpu().numpy()
        zz = z.cpu().numpy()
        sums["mse"] += float(((v - zz) ** 2).sum())
        sums["n"] += len(b)
        decided = zz != 0
        sums["sign_ok"] += int((np.sign(v[decided]) == np.sign(zz[decided])).sum())
        sums["n_sign"] += int(decided.sum())
        end = decided & (data.progress[b] > 0.8)
        sums["end_ok"] += int((np.sign(v[end]) == np.sign(zz[end])).sum())
        sums["n_end"] += int(end.sum())
        which = np.clip(np.digitize(v, bins) - 1, 0, len(calib) - 1)
        for i, zi in zip(which, zz):
            calib[i][0] += float(zi)
            calib[i][1] += 1
    net.train()
    n_pol = max(1, sums["n_pol"])
    n_mpol = max(1, sums["n_mpol"])
    return {
        "policyCE": sums["ce"] / n_pol,
        "policyKL": sums["kl"] / n_pol,
        "marginalCE": sums["mce"] / n_mpol,
        "marginalKL": sums["mkl"] / n_mpol,
        "valueMSE": sums["mse"] / max(1, sums["n"]),
        "valueSignAcc": sums["sign_ok"] / max(1, sums["n_sign"]),
        "endgameSignAcc": sums["end_ok"] / max(1, sums["n_end"]),
        "policyEntropy": sums["entropy"] / max(1, sums["n_ent"]),
        "calibration": [
            {"v": f"[{bins[i]:.1f},{bins[i + 1]:.1f})", "meanZ": c[0] / c[1], "n": c[1]}
            for i, c in enumerate(calib) if c[1] > 0
        ],
    }


def split_by_game(data, holdout, rng):
    games = np.unique(data.game)
    if holdout <= 0 or len(games) < 2:
        return np.arange(len(data)), np.arange(0)
    held = rng.choice(games, size=max(1, int(round(holdout * len(games)))), replace=False)
    is_held = np.isin(data.game, held)
    return np.where(~is_held)[0], np.where(is_held)[0]


def resolve_device(name):
    if name == "auto":
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return torch.device("mps")
        if torch.cuda.is_available():
            return torch.device("cuda")
        return torch.device("cpu")
    return torch.device(name)


def train(args):
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)
    device = resolve_device(args.device)
    files, num_games = select_files(args.data, args.window)
    if not files:
        sys.exit(f"No self-play files under {args.data}")
    enc_path = args.encoding or find_encoding(files[0], args.data)
    with open(enc_path) as f:
        encoding = json.load(f)
    start = time.time()
    data = Dataset(files, encoding)
    any_pol = data.has_policy | (data.has_marginal != 0)
    print(f"Loaded {len(data)} positions from {num_games} games in {len(files)} files "
          f"({time.time() - start:.1f}s); {any_pol.mean() * 100:.0f}% with a policy target "
          f"({data.has_policy.mean() * 100:.0f}% primary, {(data.has_marginal != 0).mean() * 100:.0f}% marginal)")

    net = build_net(args, encoding).to(device)
    if args.init:
        load_exported(net, args.init)
        print(f"Initialized from {args.init}")

    if args.overfit:
        train_idx = rng.choice(len(data), size=min(args.overfit, len(data)), replace=False)
        train_idx = train_idx[any_pol[train_idx]] if any_pol[train_idx].any() else train_idx
        held_idx = train_idx
    else:
        train_idx, held_idx = split_by_game(data, args.holdout, rng)
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=args.wd)
    before = evaluate(net, data, held_idx, device) if len(held_idx) else None

    steps = 0
    stats = []
    S = data.num_msizes
    if args.overfit:
        batch = data.batch(train_idx, device, args.q_weight, args.margin_blend)
        for steps in range(1, args.steps + 1):
            total, pl, mpl, vl, ml, al, _, _, _, _ = losses(
                net, batch, args.margin_weight, args.aux_weight, S
            )
            opt.zero_grad()
            total.backward()
            opt.step()
        stats.append((pl.item(), mpl.item(), vl.item(), ml.item(), al.item()))
    else:
        for epoch in range(args.epochs):
            perm = rng.permutation(train_idx)
            for s in range(0, len(perm), args.batch):
                b = perm[s : s + args.batch]
                if len(b) < args.batch // 4 and s > 0:
                    break
                total, pl, mpl, vl, ml, al, _, _, _, _ = losses(
                    net,
                    data.batch(b, device, args.q_weight, args.margin_blend),
                    args.margin_weight,
                    args.aux_weight,
                    S,
                )
                opt.zero_grad()
                total.backward()
                opt.step()
                steps += 1
                stats.append((pl.item(), mpl.item(), vl.item(), ml.item(), al.item()))
            n = max(1, len(stats) // (epoch + 1))
            recent = np.mean(stats[-n:], axis=0)
            print(f"epoch {epoch + 1}: {steps} steps, train policy CE {recent[0]:.3f} "
                  f"marginal CE {recent[1]:.3f} value MSE {recent[2]:.3f} "
                  f"margin {recent[3]:.3f} aux {recent[4]:.3f}")

    after = evaluate(net, data, held_idx, device) if len(held_idx) else None
    metrics = {
        "positions": len(data), "games": num_games, "files": len(files),
        "trainPositions": int(len(train_idx)), "heldOutPositions": int(len(held_idx)),
        "steps": steps, "seconds": time.time() - start, "args": vars(args),
        "train": dict(zip(["policyCE", "marginalCE", "valueMSE", "marginHuber", "auxLoss"],
                          np.mean(stats[-max(1, len(stats) // 10):], axis=0).tolist()))
        if stats else None,
        "heldOutBefore": before, "heldOut": after,
    }
    if after:
        label = "fit positions" if args.overfit else "held-out"
        print(f"{label}: policy CE {before['policyCE']:.3f} -> {after['policyCE']:.3f} "
              f"(KL {after['policyKL']:.3f}), marginal CE {before['marginalCE']:.3f} -> "
              f"{after['marginalCE']:.3f} (KL {after['marginalKL']:.3f}), "
              f"value MSE {before['valueMSE']:.3f} -> {after['valueMSE']:.3f}, "
              f"sign acc {after['valueSignAcc']:.3f} (endgame {after['endgameSignAcc']:.3f}), "
              f"policy entropy {after['policyEntropy']:.3f}")
        print("calibration (predicted v -> mean z): " + ", ".join(
            f"{c['v']}: {c['meanZ']:+.2f} (n={c['n']})" for c in after["calibration"]))
    if args.overfit:
        ok = (after["policyKL"] < 0.05 and after["marginalKL"] < 0.05
              and after["valueMSE"] < 0.05)
        print("OVERFIT TEST " + ("PASSED" if ok else "FAILED"))
        if not ok:
            sys.exit(1)
        return

    sample = rng.choice(len(data), size=min(8, len(data)), replace=False)
    test_inputs = data.states[sample].astype(np.float32) * data.inv_scales
    info = {"createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "init": args.init,
            "games": num_games, "positions": len(data), "heldOut": after,
            "tag": args.tag}
    export_model(net.cpu(), encoding, args.out, info, test_inputs)
    with open(os.path.join(args.out, "metrics.json"), "w") as f:
        json.dump(metrics, f, indent=1, default=json_default)
    print(f"Exported {args.out}/model.json")


def random_init(args, encoding):
    torch.manual_seed(args.seed)
    args_no_init = argparse.Namespace(**{**vars(args), "init": None})
    net = build_net(args_no_init, encoding)
    rng = np.random.default_rng(args.seed)
    # Sparse non-negative counts like real positions, plus a dense row.
    raw = rng.integers(0, 4, size=(8, encoding["stateDim"])) * (rng.random((8, encoding["stateDim"])) < 0.1)
    raw[0] = rng.integers(0, 6, size=encoding["stateDim"])
    inputs = raw.astype(np.float32) / np.asarray(encoding["scales"], dtype=np.float32)
    export_model(net, encoding, args.out,
                 {"createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "randomInit": True,
                  "arch": args.arch, "tag": args.tag}, inputs)
    print(f"Exported an untrained network to {args.out}/model.json")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data", nargs="*", default=[], help="self-play directories or files")
    p.add_argument("--encoding", help="encoding.json (default: found next to the data)")
    p.add_argument("--window", type=int, default=3000, help="newest games to train on (0: all)")
    p.add_argument("--out", default="weights/az/model")
    p.add_argument("--init", help="model.json to start from (keeps its layer sizes)")
    p.add_argument("--arch", choices=["mlp", "resnet"], default="resnet",
                   help="network architecture when starting from scratch")
    p.add_argument("--width", type=int, default=256, help="residual trunk width")
    p.add_argument("--blocks", type=int, default=2, help="number of residual blocks")
    p.add_argument("--hidden", default="256,128")
    p.add_argument("--epochs", type=int, default=1)
    p.add_argument("--batch", type=int, default=1024)
    p.add_argument("--lr", type=float, default=1e-3)
    p.add_argument("--wd", type=float, default=1e-4)
    p.add_argument("--margin-weight", type=float, default=0.5)
    p.add_argument("--aux-weight", type=float, default=0.0,
                   help="weight of training-only KataGo auxiliary heads (VP, city, events)")
    p.add_argument("--margin-blend", type=float, default=0.0,
                   help="blend z with tanh(margin/12) before q-weight mixing")
    p.add_argument("--q-weight", type=float, default=0.0,
                   help="value target = (1-q) z_shaped + q * root search value")
    p.add_argument("--holdout", type=float, default=0.05)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--device", default="auto", help="auto (mps/cuda/cpu), mps, cuda, or cpu")
    p.add_argument("--tag", default=None, help="free-form label stored in the manifest")
    p.add_argument("--overfit", type=int, default=0)
    p.add_argument("--steps", type=int, default=200)
    p.add_argument("--random-init", action="store_true")
    p.add_argument("--export-fixture", help="write a tiny random model + test vectors here")
    args = p.parse_args()
    torch.set_num_threads(max(1, os.cpu_count() or 1))

    if args.random_init or args.export_fixture:
        if args.encoding:
            enc_path = args.encoding
        elif args.data:
            files, _ = select_files(args.data, 0)
            enc_path = find_encoding(files[0], args.data) if files else os.path.join(args.data[0], "encoding.json")
        else:
            sys.exit("--random-init / --export-fixture need --encoding or --data")
        with open(enc_path) as f:
            encoding = json.load(f)
        if args.export_fixture:
            args.out = args.export_fixture
            if args.hidden == "256,128":
                args.hidden = "16,8"
            if args.width == 256:
                args.width = 16
                args.blocks = 1
        random_init(args, encoding)
        return
    if not args.data:
        sys.exit("--data is required")
    train(args)


if __name__ == "__main__":
    main()
