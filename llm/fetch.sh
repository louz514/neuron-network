#!/bin/sh
# Downloads the v0 model (karpathy/tinyllamas stories260K, MIT license) and checks its
# SHA-256 so everyone converts the exact same weights.
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/weights"
base="https://huggingface.co/karpathy/tinyllamas/resolve/main/stories260K"
mkdir -p "$dir"
fetch() {
  name="$1"; want="$2"
  if [ ! -f "$dir/$name" ]; then
    echo "downloading $name"
    curl -fsSL --max-time 120 -o "$dir/$name.part" "$base/$name"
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
