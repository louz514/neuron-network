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
RUN cargo build --release --locked --manifest-path rollup/Cargo.toml -p neuron-node \
 && cargo build --release --locked --manifest-path llm/Cargo.toml -p neuron-llm
# stories260K (MIT), pinned by sha256 in fetch.sh.
COPY llm/fetch.sh llm/fetch.sh
RUN sh llm/fetch.sh

# ---- run ----
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /src/rollup/target/release/neuron-node rollup/target/release/neuron-node
COPY --from=build /src/llm/target/release/neuron-llm llm/target/release/neuron-llm
# neuron-llm reads its weights from where it was built (llm/cli/../weights = /src/llm/weights)
# and writes the converted model there, so they keep that path. The path goes through
# llm/cli, which must exist for `..` to resolve.
COPY --from=build /src/llm/weights /src/llm/weights
RUN mkdir -p /src/llm/cli
# The LLM program's rollup build (sol_infer). Built with `npm run llm:build-programs`;
# see deploy/terminal/README.md for its sha256 and how to refresh it.
COPY deploy/terminal/neuron_llm_rollup.so rollup/target/deploy/neuron_llm_rollup.so
COPY llm/chain.cjs llm/terminal.cjs llm/
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
# Listen on the private network (IPv6 and IPv4), pace turns for reading, and start a fresh
# rollup chain every 2,000 turns so memory and disk stay bounded. The story carries on.
CMD ["node", "llm/terminal.cjs", "--host", "::", "--pause-ms", "2500", "--season-turns", "2000"]
