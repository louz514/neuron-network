# Neuron Terminal, always on: a Neuron rollup node with the LLM program at genesis, and the
# driver (llm/terminal.cjs) that keeps the characters talking on it, turn after turn.
# Built by Railway from the repo root (service variable
# RAILWAY_DOCKERFILE_PATH=deploy/terminal/Dockerfile). The site proxies its feed at /feed.

# ---- build: the rollup node, the model tool, the weights ----
FROM rust:1.89-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY llm/Cargo.toml llm/Cargo.lock llm/
COPY llm/core llm/core
COPY llm/cli llm/cli
COPY rollup/Cargo.toml rollup/Cargo.lock rollup/
COPY rollup/sequencer rollup/sequencer
COPY rollup/node rollup/node
# The node twice on x86-64: as is, and for CPUs with AVX2 (x86-64-v3), where the model's int8
# math vectorizes. On Railway's Xeons a Step takes 19 ms instead of 36. The math is whole
# numbers only, so both compute exactly the same; start.sh picks the AVX2 build when the
# machine has it.
RUN cargo build --release --locked --manifest-path rollup/Cargo.toml -p neuron-node \
 && cargo build --release --locked --manifest-path llm/Cargo.toml -p neuron-llm \
 && mkdir -p /out && cp rollup/target/release/neuron-node /out/ \
 && if [ "$(uname -m)" = x86_64 ]; then \
      RUSTFLAGS="-C target-cpu=x86-64-v3" cargo build --release --locked --manifest-path rollup/Cargo.toml -p neuron-node --target-dir rollup/target-avx2 \
      && cp rollup/target-avx2/release/neuron-node /out/neuron-node-avx2; \
    fi
# The models and tokenizers (pinned by sha256 in fetch.sh), SmolLM2-360M-Instruct included;
# the scorecard's evaluation stories aren't needed here. SmolLM2 is converted to the on-chain
# format here (it takes about 3 GB of memory, once), with a context of 2,048 positions; only
# its tokenizer and config stay beside the converted model.
COPY llm/fetch.sh llm/fetch.sh
RUN NEURON_FETCH_SCORECARD=0 NEURON_FETCH_SMOLLM2=1 sh llm/fetch.sh \
 && llm/target/release/neuron-llm convert --hf smollm2-360m-instruct --ctx 2048 \
 && rm llm/weights/smollm2-360m-instruct/model.safetensors

# ---- run ----
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /out/ rollup/target/release/
COPY --from=build /src/llm/target/release/neuron-llm llm/target/release/neuron-llm
# neuron-llm reads its weights from where it was built (llm/cli/../weights = /src/llm/weights)
# and writes the converted model there, so they keep that path. The path goes through
# llm/cli, which must exist for `..` to resolve.
COPY --from=build /src/llm/weights /src/llm/weights
RUN mkdir -p /src/llm/cli
# Third-party notices travel with the weights: SmolLM2's Apache-2.0 license, and stories15M's
# vocabulary, the Llama 2 tokenizer (its license asks for a copy of the agreement and a
# "Notice" file).
COPY NOTICE /src/llm/weights/NOTICE
COPY LICENSES /src/llm/weights/LICENSES
COPY NOTICE NOTICE
COPY LICENSES LICENSES
# The LLM program's rollup build (sol_infer). Built with `npm run llm:build-programs`;
# see deploy/terminal/README.md for its sha256 and how to refresh it.
COPY deploy/terminal/neuron_llm_rollup.so rollup/target/deploy/neuron_llm_rollup.so
COPY llm/chain.cjs llm/pq.cjs llm/story.cjs llm/terminal.cjs llm/characters.cjs llm/asks.cjs llm/transcript.cjs llm/picks.cjs llm/guests.cjs llm/profiles.cjs llm/cast.json llm/
# The model the characters run on: SmolLM2-360M-Instruct, placed in the chain's first block.
# What carries on between deploys, on a Railway volume mounted at /data: the chain itself
# (TERMINAL_WORK: its keys, genesis, snapshots and block archives) and where the story is.
ENV NODE_ENV=production PORT=8080 NEURON_MODEL=smollm2-360m-instruct TERMINAL_STATE=/data/terminal-state.json TERMINAL_WORK=/data/chain
EXPOSE 8080
COPY deploy/terminal/start.sh deploy/terminal/start.sh
# Listen on the private network (IPv6 and IPv4), pace turns for reading, and keep one chain
# going: the node snapshots it and archives old blocks, so memory and disk stay bounded.
CMD ["sh", "deploy/terminal/start.sh", "--host", "::", "--pause-ms", "2500", "--keep-chain"]
