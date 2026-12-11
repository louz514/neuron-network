#!/bin/sh
# Downloads the models (karpathy/tinyllamas stories260K and stories15M, MIT license; with
# NEURON_FETCH_SMOLLM2=1 also SmolLM2-360M-Instruct and with NEURON_FETCH_SMOLLM2_1_7B=1
# SmolLM2-1.7B-Instruct, both Apache-2.0), their tokenizers, and the scorecard's held-out
# stories, and checks each SHA-256 so everyone converts and scores the exact same files.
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
    curl -fsSL --max-time "${4:-600}" -o "$dir/$name.part" "$url"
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
# SmolLM2-360M-Instruct (Hugging Face, Apache-2.0), the chat model the live characters run on,
# at a pinned revision. It's 724 MB, so only with NEURON_FETCH_SMOLLM2=1 (the terminal's image
# sets it). Convert it with `neuron-llm convert --hf smollm2-360m-instruct --ctx 2048`.
if [ "${NEURON_FETCH_SMOLLM2:-0}" = "1" ]; then
  hf="https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct/resolve/a10cc1512eabd3dde888204e902eca88bddb4951"
  mkdir -p "$dir/smollm2-360m-instruct"
  fetch smollm2-360m-instruct/config.json 224f72354f10d617a359cc82ad15a3c96e866b9b2ffadb81997eeea9e88e22ee "$hf/config.json"
  fetch smollm2-360m-instruct/tokenizer.json 9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c "$hf/tokenizer.json"
  fetch smollm2-360m-instruct/model.safetensors e6bffe7435d7ddc10fd3b9a9efd429dafbacb1cb17015fb5562664e7532bf86e "$hf/model.safetensors"
fi
# SmolLM2-1.7B-Instruct (Hugging Face, Apache-2.0) at a pinned revision. It's 3.4 GB, so only
# with NEURON_FETCH_SMOLLM2_1_7B=1 (an hour is allowed for it). Its layers are 67 MB each, so it
# needs a chain with room for big models (rollup/README.md). Convert it with
# `neuron-llm convert --hf smollm2-1.7b-instruct --ctx 2048`.
if [ "${NEURON_FETCH_SMOLLM2_1_7B:-0}" = "1" ]; then
  hf="https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct/resolve/31b70e2e869a7173562077fd711b654946d38674"
  mkdir -p "$dir/smollm2-1.7b-instruct"
  fetch smollm2-1.7b-instruct/config.json 994f50b16abb4ae00880baefe03c10260b5bd608d2bf586f7056ca05a534feea "$hf/config.json"
  fetch smollm2-1.7b-instruct/tokenizer.json 9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c "$hf/tokenizer.json"
  fetch smollm2-1.7b-instruct/model.safetensors f55217be716b6a997b97b9d8d7eb6fad02e00858f5010ec24f64603c3a98a0e8 "$hf/model.safetensors" 3600
fi
# Only the scorecard (neuron-llm eval) reads these; NEURON_FETCH_SCORECARD=0 skips them.
if [ "${NEURON_FETCH_SCORECARD:-1}" != "0" ]; then
  fetch TinyStories-valid.txt 94e431816c4cce81ff71e4408ff8d3bda9a42e8d2663986697c3954288cb38b4 https://huggingface.co/datasets/roneneldan/TinyStories/resolve/main/TinyStories-valid.txt
fi
