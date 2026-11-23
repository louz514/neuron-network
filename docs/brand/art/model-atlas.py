#!/usr/bin/env python3
"""FIG. 01 on the landing page: the model's real numbers as an image.

Reads the int8 weights from a Neuron LLM model blob (NLM1, the file stored on Solana) and lays
them out one pixel per number, brightness |w|*2: the word table (embedding) as four chunks of
128 entries, then each layer as its attention block (q, k, v, output) over its feed-forward
block (w1, w3, w2 turned on its side). Prints the block rectangles that site/home.js uses.

    python3 docs/brand/art/model-atlas.py llm/weights/stories260K.nllm site/brand/model-260k.png
"""
import json, struct, sys
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
b = open(src, "rb").read()
assert b[:4] == b"NLM1", "not a Neuron LLM model blob"
dim, hidden, nl, nh, nkv, vocab, seq = struct.unpack_from("<7I", b, 4)
kv = nkv * (dim // nh)
a8 = lambda x: (x + 7) & ~7

class Cursor:  # the same layout as llm/core/src/layout.rs
    def __init__(s, o): s.o = o
    def take(s, n): o = s.o; s.o = a8(o + n); return o
    def mat(s, k, n): return dict(w=s.take(k * n), m=s.take(n * 4), s=s.take(n * 4), k=k, n=n)

c = Cursor(0)
LAY = dict(rms_att=c.take(dim * 4), wq=c.mat(dim, dim), wk=c.mat(dim, kv), wv=c.mat(dim, kv), wo=c.mat(dim, dim),
           rms_ffn=c.take(dim * 4), w1=c.mat(dim, hidden), w3=c.mat(dim, hidden), w2=c.mat(hidden, dim))
stride = c.o
g = Cursor(64)
layers_at = g.take(stride * nl); g.take(dim * 4); emb = g.mat(dim, vocab)

def mat(base, m, transpose=False):
    k, n = m["k"], m["n"]
    v = [abs(x - 256 if x > 127 else x) for x in b[base + m["w"]: base + m["w"] + k * n]]
    if transpose:
        return k, n, [v[r * n + col] for col in range(n) for r in range(k)]
    return n, k, v

GAP, LG = 4, 14
tiles, blocks = [], []
_, _, ev = mat(0, emb)
chunk = vocab // 4
for ci in range(4):
    tiles.append((0, ci * (dim + GAP), chunk, dim, [ev[r * vocab + col] for r in range(dim) for col in range(ci * chunk, (ci + 1) * chunk)]))
blocks.append(dict(name="emb", x=0, y=0, w=chunk, h=4 * dim + 3 * GAP))
x = chunk + LG
for li in range(nl):
    base = layers_at + li * stride
    cx = x
    for nm in ("wq", "wk", "wv", "wo"):
        w, h, px = mat(base, LAY[nm]); tiles.append((cx, 0, w, h, px)); blocks.append(dict(name=f"l{li}_{nm}", x=cx, y=0, w=w, h=h)); cx += w + GAP
    cy = dim + 2 * GAP
    for nm, tr in (("w1", False), ("w3", False), ("w2", True)):
        w, h, px = mat(base, LAY[nm], tr); tiles.append((x, cy, w, h, px)); blocks.append(dict(name=f"l{li}_{nm}", x=x, y=cy, w=w, h=h)); cy += h + GAP
    x += max(cx - GAP - x, hidden) + LG
W, H = x - LG, max(4 * dim + 3 * GAP, dim + 2 * GAP + 3 * dim + 2 * GAP)
img = Image.new("L", (W, H), 0)
for tx, ty, tw, th, px in tiles:
    t = Image.new("L", (tw, th)); t.putdata([min(255, int(v * 2)) for v in px]); img.paste(t, (tx, ty))
img.save(out, optimize=True)
print(json.dumps(dict(w=W, h=H, numbers=sum(t[2] * t[3] for t in tiles), blocks=blocks)))
