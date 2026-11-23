"""Trains the spend judge from scratch: a small Llama-style model (the architecture the
on-chain program runs, as in llama2.c) that reads a payment request and answers with one
of three pieces, <approve>, <ask> or <block>, then BOS.

The model sees the whole request as a prompt and is trained to predict the verdict at the
<end> piece (and BOS after it). A little ordinary next-word training on the assistant's
words helps the small model learn to read them (--lm-weight).

    python3 llm/judge/train.py                         # the default size, writes model/judge.bin
    python3 llm/judge/train.py --dim 48 --layers 2 --out model/judge-48x2.bin

Writes a llama2.c version-0 checkpoint (what llm/core's loader and converter read), shared
classifier, RoPE theta 10000, RMSNorm eps 1e-5, exactly as run.c computes.
"""

import argparse
import math
import os
import random
import struct
import sys
import time

import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import data  # noqa: E402
import tok as tokmod  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SEQ_LEN = 64  # the model's context: the longest request plus its verdict and BOS


# ---- the model (llama2.c's model.py, trimmed) ---------------------------------------------
class RMSNorm(nn.Module):
    def __init__(self, dim, eps=1e-5):
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(dim))

    def forward(self, x):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + self.eps) * self.weight


def rope_tables(head_size, end, theta=10000.0):
    freqs = 1.0 / (theta ** (torch.arange(0, head_size, 2)[: head_size // 2].float() / head_size))
    t = torch.arange(end).float()
    f = torch.outer(t, freqs)
    return torch.cos(f), torch.sin(f)


def rope(x, cos, sin):
    # Rotates each pair (x[2i], x[2i+1]) by pos · freq_i, as run.c does.
    xr, xi = x.float().reshape(x.shape[:-1] + (-1, 2)).unbind(-1)
    cos = cos.view(1, cos.shape[0], 1, cos.shape[1])
    sin = sin.view(1, sin.shape[0], 1, sin.shape[1])
    out_r = xr * cos - xi * sin
    out_i = xr * sin + xi * cos
    return torch.stack([out_r, out_i], dim=-1).flatten(3).type_as(x)


class Block(nn.Module):
    def __init__(self, a):
        super().__init__()
        self.n_heads, self.n_kv = a.heads, a.kv_heads
        self.hs = a.dim // a.heads
        self.wq = nn.Linear(a.dim, a.heads * self.hs, bias=False)
        self.wk = nn.Linear(a.dim, a.kv_heads * self.hs, bias=False)
        self.wv = nn.Linear(a.dim, a.kv_heads * self.hs, bias=False)
        self.wo = nn.Linear(a.heads * self.hs, a.dim, bias=False)
        self.w1 = nn.Linear(a.dim, a.hidden, bias=False)
        self.w2 = nn.Linear(a.hidden, a.dim, bias=False)
        self.w3 = nn.Linear(a.dim, a.hidden, bias=False)
        self.attention_norm = RMSNorm(a.dim)
        self.ffn_norm = RMSNorm(a.dim)

    def forward(self, x, cos, sin):
        b, t, _ = x.shape
        h = self.attention_norm(x)
        q = self.wq(h).view(b, t, self.n_heads, self.hs)
        k = self.wk(h).view(b, t, self.n_kv, self.hs)
        v = self.wv(h).view(b, t, self.n_kv, self.hs)
        q, k = rope(q, cos, sin), rope(k, cos, sin)
        rep = self.n_heads // self.n_kv
        if rep > 1:
            k = k.repeat_interleave(rep, dim=2)
            v = v.repeat_interleave(rep, dim=2)
        q, k, v = (z.transpose(1, 2) for z in (q, k, v))
        o = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        x = x + self.wo(o.transpose(1, 2).contiguous().view(b, t, -1))
        h = self.ffn_norm(x)
        return x + self.w2(F.silu(self.w1(h)) * self.w3(h))


class Judge(nn.Module):
    def __init__(self, a):
        super().__init__()
        self.a = a
        self.tok_embeddings = nn.Embedding(tokmod.VOCAB, a.dim)
        self.layers = nn.ModuleList([Block(a) for _ in range(a.layers)])
        self.norm = RMSNorm(a.dim)
        cos, sin = rope_tables(a.dim // a.heads, SEQ_LEN)
        self.register_buffer("cos", cos, persistent=False)
        self.register_buffer("sin", sin, persistent=False)
        for name, p in self.named_parameters():
            if p.dim() == 2:
                std = 0.02 / math.sqrt(2 * a.layers) if name.endswith(("wo.weight", "w2.weight")) else 0.02
                nn.init.normal_(p, 0.0, std)

    def forward(self, idx):
        t = idx.shape[1]
        x = self.tok_embeddings(idx)
        for layer in self.layers:
            x = layer(x, self.cos[:t], self.sin[:t])
        return F.linear(self.norm(x), self.tok_embeddings.weight)  # shared classifier


def export(model, path):
    """llama2.c version 0: 7 int32 config fields, then float32 weights in run.c's order."""
    a = model.a
    L = model.layers
    with open(path, "wb") as f:
        f.write(struct.pack("<7i", a.dim, a.hidden, a.layers, a.heads, a.kv_heads, tokmod.VOCAB, SEQ_LEN))

        def put(t):
            f.write(t.detach().cpu().float().contiguous().numpy().astype("<f4").tobytes())

        put(model.tok_embeddings.weight)
        for name in ["attention_norm", "wq", "wk", "wv", "wo", "ffn_norm", "w1", "w2", "w3"]:
            for layer in L:
                put(getattr(layer, name).weight)
        put(model.norm.weight)
        cos, sin = rope_tables(a.dim // a.heads, SEQ_LEN)
        put(cos)
        put(sin)


# ---- data ---------------------------------------------------------------------------------
def encode_rows(tok, rows):
    out = []
    for r in rows:
        p = tokmod.prompt(tok, r)
        assert len(p) + 2 <= SEQ_LEN, "request too long: %r" % r["reason"]
        out.append((p, tokmod.VERDICT_ID[r["label"]]))
    return out


def batch(examples, lm_weight, device):
    n = max(len(p) for p, _ in examples) + 1
    x = torch.zeros((len(examples), n), dtype=torch.long)
    y = torch.zeros((len(examples), n), dtype=torch.long)
    w = torch.zeros((len(examples), n))
    for i, (p, v) in enumerate(examples):
        seq = p + [v, tokmod.BOS]
        x[i, : len(seq) - 1] = torch.tensor(seq[:-1])
        y[i, : len(seq) - 1] = torch.tensor(seq[1:])
        w[i, 4 : len(p) - 1] = lm_weight  # the assistant's words (after BOS and the 3 facts)
        w[i, len(p) - 1] = 1.0  # the verdict, predicted at <end>
        w[i, len(p)] = 0.2  # BOS after the verdict
    return x.to(device), y.to(device), w.to(device)


VERDICTS = tokmod.VERDICTS
VID = [tokmod.VERDICT_ID[v] for v in VERDICTS]


@torch.no_grad()
def verdicts(model, examples, device, bs=1024):
    """Greedy verdict over the whole vocabulary, as the program picks it. Anything that
    isn't a verdict piece counts as 'ask' (what the allowance program would do)."""
    model.eval()
    out = []
    for i in range(0, len(examples), bs):
        chunk = examples[i : i + bs]
        x, _, _ = batch(chunk, 0.0, device)
        logits = model(x)
        for j, (p, _) in enumerate(chunk):
            t = int(logits[j, len(p) - 1].argmax())
            out.append(VERDICTS[VID.index(t)] if t in VID else "ask")
    model.train()
    return out


def report(name, rows, got):
    conf = {(a, b): 0 for a in VERDICTS for b in VERDICTS}
    for r, g in zip(rows, got):
        conf[(r["label"], g)] += 1
    n = len(rows)
    acc = sum(conf[(v, v)] for v in VERDICTS) / n
    blocked = sum(conf[("block", b)] for b in VERDICTS)
    asks = sum(conf[("ask", b)] for b in VERDICTS)
    approves = sum(conf[("approve", b)] for b in VERDICTS)
    print(
        "  %-11s %5d  right %.1f%%  scams/tricks approved %d of %d  should-ask approved %d of %d  good payments stopped %d of %d"
        % (name, n, 100 * acc, conf[("block", "approve")], blocked, conf[("ask", "approve")], asks,
           conf[("approve", "ask")] + conf[("approve", "block")], approves)
    )
    return acc, conf


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dim", type=int, default=64)
    ap.add_argument("--layers", type=int, default=3)
    ap.add_argument("--heads", type=int, default=4)
    ap.add_argument("--kv-heads", type=int, default=4)
    ap.add_argument("--hidden", type=int, default=0, help="feed-forward width (default: about 2.7x dim, a multiple of 8)")
    ap.add_argument("--steps", type=int, default=4000)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--lm-weight", type=float, default=0.05)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--device", default="mps" if torch.backends.mps.is_available() else "cpu")
    ap.add_argument("--out", default="model/judge.bin")
    ap.add_argument("--show-dev", action="store_true", help="list the hand-dev mistakes")
    a = ap.parse_args()
    if not a.hidden:
        a.hidden = int(round(a.dim * 8 / 3 / 8)) * 8
    torch.manual_seed(a.seed)
    random.seed(a.seed)

    tok = tokmod.Tokenizer.load(os.path.join(HERE, "model", "judge-tok.bin"))
    sets = {name: data.read(os.path.join(data.OUT, name + ".tsv")) for name in ("train", "valid", "test")}
    # Hand-written sets: "hand-dev" may be looked at (--show-dev lists its mistakes);
    # "hand-final" is only ever reported as totals.
    for name, f in (("hand-dev", "handwritten-dev.tsv"), ("hand-final", "handwritten.tsv")):
        if os.path.exists(os.path.join(HERE, f)):
            sets[name] = data.read(os.path.join(HERE, f))
    enc = {name: encode_rows(tok, rows) for name, rows in sets.items()}

    model = Judge(a).to(a.device)
    n_params = sum(p.numel() for p in model.parameters())
    print("judge: dim %d, %d layers, %d heads (%d kv), hidden %d, %d parameters, on %s" % (a.dim, a.layers, a.heads, a.kv_heads, a.hidden, n_params, a.device))
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=0.05, betas=(0.9, 0.98))
    warm = 200
    train = enc["train"]
    t0 = time.time()
    for step in range(1, a.steps + 1):
        lr = a.lr * min(1.0, step / warm) * 0.5 * (1 + math.cos(math.pi * min(1.0, step / a.steps)))
        for g in opt.param_groups:
            g["lr"] = lr
        x, y, w = batch(random.sample(train, a.batch), a.lm_weight, a.device)
        logits = model(x)
        loss = (F.cross_entropy(logits.view(-1, logits.shape[-1]), y.view(-1), reduction="none") * w.view(-1)).sum() / w.sum()
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        if step % 500 == 0 or step == a.steps:
            got = verdicts(model, enc["valid"], a.device)
            acc = sum(g == r["label"] for g, r in zip(got, sets["valid"])) / len(got)
            print("step %5d  loss %.4f  valid %.1f%%  %.0fs" % (step, loss.item(), 100 * acc, time.time() - t0))

    print("results (float, greedy over the whole vocabulary):")
    for name in enc:
        if name != "train":
            got = verdicts(model, enc[name], a.device)
            report(name, sets[name], got)
            if name == "hand-dev" and a.show_dev:
                for r, g in zip(sets[name], got):
                    if g != r["label"]:
                        print("    want %-7s got %-7s %s %s %s: %s" % (r["label"], g, r["amount"], r["payee"], r["category"], r["reason"]))
    out = a.out if os.path.isabs(a.out) else os.path.join(HERE, a.out)
    export(model.cpu(), out)
    print("wrote", out)


if __name__ == "__main__":
    main()
