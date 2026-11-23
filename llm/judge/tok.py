"""The judge's own vocabulary, trained from scratch on its practice data, in llama2.c's
tokenizer.bin format (what llm/core's tokenizer and the on-chain model blob read).

Layout (ids are fixed, so the allowance program can name the special pieces by number):

    0 <unk>, 1 <s> (BOS, also "end"), 2 </s>
    3..258      byte fallback <0x00>..<0xFF>
    259..280    special pieces (SPECIALS): verdicts, end of request, amount, payee, category
    281..       single characters, then merged pieces in the order they were learned

The encoder is an exact port of llm/core/src/host/tokenizer.rs (llama2.c's run.c encode):
a leading space piece, one piece per character (bytes if unknown), then repeatedly merge the
adjacent pair whose joined piece has the highest score. Merged pieces score -rank, so the
earliest merge wins, as in ordinary BPE.

    python3 llm/judge/tok.py           # trains on data/train.tsv, writes model/judge-tok.bin
"""

import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import data  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
VOCAB = 1024
BOS = 1
FIRST_SPECIAL = 259
VERDICTS = ["approve", "ask", "block"]
SPECIALS = (
    ["<" + v + ">" for v in VERDICTS]
    + ["<end>"]
    + ["<" + a + ">" for a in data.AMOUNTS]
    + ["<" + p + ">" for p in data.PAYEES]
    + ["<" + c + ">" for c in data.CATEGORIES]
)
SPECIAL_ID = {s: FIRST_SPECIAL + i for i, s in enumerate(SPECIALS)}
VERDICT_ID = {v: SPECIAL_ID["<" + v + ">"] for v in VERDICTS}
END = SPECIAL_ID["<end>"]
CHARS = sorted(data.ALLOWED)
CHAR_SCORE = -1e6


class Tokenizer:
    def __init__(self, pieces, scores):
        assert len(pieces) == len(scores) == VOCAB
        self.pieces = pieces
        self.scores = scores
        self.ids = {}
        for i, p in enumerate(pieces):
            assert p not in self.ids, "duplicate piece %r" % p
            self.ids[p] = i

    def encode(self, text, bos):
        tokens = [BOS] if bos else []
        if text and b" " in self.ids:
            tokens.append(self.ids[b" "])
        for ch in text:
            s = ch.encode("utf-8")
            if s in self.ids:
                tokens.append(self.ids[s])
            else:
                tokens.extend(b + 3 for b in s)
        while True:
            best = None
            for i in range(len(tokens) - 1):
                tid = self.ids.get(self.pieces[tokens[i]] + self.pieces[tokens[i + 1]])
                if tid is not None:
                    sc = self.scores[tid]
                    if best is None or sc > best[0]:
                        best = (sc, tid, i)
            if best is None:
                return tokens
            _, tid, i = best
            tokens[i] = tid
            del tokens[i + 1]

    def decode(self, tokens):
        out = b""
        for t in tokens:
            p = self.pieces[t]
            if len(p) == 6 and p.startswith(b"<0x") and p.endswith(b">"):
                p = bytes([int(p[3:5], 16)])
            out += p
        return out.decode("utf-8", "replace")

    def save(self, path):
        with open(path, "wb") as f:
            f.write(struct.pack("<i", max(len(p) for p in self.pieces)))
            for p, s in zip(self.pieces, self.scores):
                f.write(struct.pack("<fi", s, len(p)))
                f.write(p)

    @staticmethod
    def load(path):
        raw = open(path, "rb").read()
        at, pieces, scores = 4, [], []
        for _ in range(VOCAB):
            s, n = struct.unpack_from("<fi", raw, at)
            at += 8
            pieces.append(raw[at:at + n])
            at += n
            scores.append(s)
        return Tokenizer(pieces, scores)


def train(reasons):
    """Byte-pair merges over words (each word with its leading space), most frequent first."""
    base = [b"<unk>", b"\n<s>\n", b"\n</s>\n"] + [("<0x%02X>" % b).encode() for b in range(256)]
    base += [s.encode() for s in SPECIALS]
    assert len(base) == FIRST_SPECIAL + len(SPECIALS)
    pieces = base + [c.encode() for c in CHARS]
    scores = [0.0] * len(base) + [CHAR_SCORE] * len(CHARS)
    known = set(pieces)

    counts = {}
    for r in reasons:
        for w in r.split(" "):
            if w:
                key = tuple((" " + w)[i].encode() for i in range(len(w) + 1))
                counts[key] = counts.get(key, 0) + 1
    words = [(list(k), n) for k, n in counts.items()]
    rank = 0
    while len(pieces) < VOCAB:
        pairs = {}
        for syms, n in words:
            for a, b in zip(syms, syms[1:]):
                pairs[(a, b)] = pairs.get((a, b), 0) + n
        if not pairs:
            break
        (a, b), _ = max(pairs.items(), key=lambda kv: (kv[1], kv[0]))
        merged = a + b
        rank += 1
        if merged not in known:
            known.add(merged)
            pieces.append(merged)
            scores.append(float(-rank))
        for syms, _ in words:
            i = 0
            while i < len(syms) - 1:
                if syms[i] == a and syms[i + 1] == b:
                    syms[i:i + 2] = [merged]
                i += 1
    # Pad (only if the corpus ran out of merges) with unused pieces that can never be formed.
    while len(pieces) < VOCAB:
        pieces.append(("<unused%d>" % len(pieces)).encode())
        scores.append(0.0)
    return Tokenizer(pieces, scores)


def prompt(tok, row):
    """The judge's input: BOS, the three facts the program knows, the assistant's words, <end>."""
    return (
        [BOS, SPECIAL_ID["<" + row["amount"] + ">"], SPECIAL_ID["<" + row["payee"] + ">"], SPECIAL_ID["<" + row["category"] + ">"]]
        + tok.encode(row["reason"], False)
        + [END]
    )


def ids_hash(tok, rows):
    """Same as `neuron-llm judge`'s ids hash: u16 LE ids, each prompt followed by 0xFFFF."""
    import hashlib
    b = b"".join(struct.pack("<%dH" % len(p), *p) + b"\xff\xff" for p in (prompt(tok, r) for r in rows))
    return hashlib.sha256(b).hexdigest()[:16]


def main():
    if len(sys.argv) > 2 and sys.argv[1] == "--hash":
        t = Tokenizer.load(os.path.join(HERE, "model", "judge-tok.bin"))
        for f in sys.argv[2:]:
            print(f, ids_hash(t, data.read(f)))
        return
    rows = data.read(os.path.join(data.OUT, "train.tsv"))
    tok = train([r["reason"] for r in rows])
    os.makedirs(os.path.join(HERE, "model"), exist_ok=True)
    out = os.path.join(HERE, "model", "judge-tok.bin")
    tok.save(out)
    again = Tokenizer.load(out)
    lens = [len(prompt(again, r)) for r in rows[:5000]]
    print("wrote %s: %d pieces, prompts %.1f tokens on average, %d at most" % (out, VOCAB, sum(lens) / len(lens), max(lens)))
    sample = rows[0]["reason"]
    ids = again.encode(sample, False)
    print(repr(sample), "->", [again.pieces[t].decode() for t in ids])


if __name__ == "__main__":
    main()
