#!/bin/sh
# Downloads the models (karpathy/tinyllamas stories260K and stories15M, MIT license), their
# tokenizers, and the scorecard's held-out stories, and checks each SHA-256 so everyone
# converts and scores the exact same files.
#
# stories15M's 32,000-token vocabulary (tokenizer.bin, from karpathy/llama2.c) is the
# Llama 2 tokenizer, which Meta licenses separately from the MIT model weights.
# TinyStories-valid.txt is the official validation split of roneneldan/TinyStories
# (CDLA-Sharing-1.0), stories the models weren't trained on.
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/weights"
base="https://huggingface.co/karpathy/tinyllamas/resolve/main/stories260K"
mkdir -p "$dir"
fetch() {
  name="$1"; want="$2"; url="${3:-$base/$name}"
  if [ ! -f "$dir/$name" ]; then
    echo "downloading $name"
    curl -fsSL --max-time 600 -o "$dir/$name.part" "$url"
    mv "$dir/$name.part" "$dir/$name"
  fi
  got="$(shasum -a 256 "$dir/$name" | cut -d' ' -f1)"
  if [ "$got" != "$want" ]; then
    echo "$name: sha256 $got, expected $want" >&2
    exit 1
  fi
  echo "$name ok"
}
fetch stories260K.bin b0a507e7ad0f626624f17112325e66691f9076d622e1d3274d103d00299f2696
fetch tok512.bin 037cb335abb25d1fa9e8ecae30ed2a3a8ace9302862ebcdc05d51a6bbb10c312
fetch stories15M.bin cd590644d963867a2b6e5a1107f51fad663c41d79c149fbecbbb1f95fa81f49a https://huggingface.co/karpathy/tinyllamas/resolve/main/stories15M.bin
fetch tokenizer.bin 50a52ef822ee9e83de5ce9d0be0a025a773d019437f58b5ff9dcafb063ece361 https://raw.githubusercontent.com/karpathy/llama2.c/master/tokenizer.bin
# Only the scorecard (neuron-llm eval) reads these; NEURON_FETCH_SCORECARD=0 skips them.
if [ "${NEURON_FETCH_SCORECARD:-1}" != "0" ]; then
  fetch TinyStories-valid.txt 94e431816c4cce81ff71e4408ff8d3bda9a42e8d2663986697c3954288cb38b4 https://huggingface.co/datasets/roneneldan/TinyStories/resolve/main/TinyStories-valid.txt
fi
