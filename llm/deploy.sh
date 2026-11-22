#!/bin/sh
# Deploys the plain-bytecode build of neuron_llm (the one that runs on Solana) with
# keys kept outside the repo in ~/.config/neuron:
#   <cluster>-deployer.json   pays for the deploy and is the upgrade authority
#   neuron_llm-program.json   the program's address (same on every cluster)
#
#   sh llm/deploy.sh devnet
#   sh llm/deploy.sh mainnet-beta      # real SOL: check the balance and the plan first
# RPC_URL overrides the cluster's public endpoint (e.g. a local solana-test-validator).
# Writes go straight to the leaders over QUIC; USE_RPC=1 sends them through the RPC node
# instead (public RPCs rate-limit and drop them, so only for private endpoints).
set -eu
cluster="${1:?usage: sh llm/deploy.sh devnet|mainnet-beta}"
url="${RPC_URL:-$cluster}"
keys="$HOME/.config/neuron"
payer="$keys/${cluster}-deployer.json"
program="$keys/neuron_llm-program.json"
so="$(cd "$(dirname "$0")/.." && pwd)/rollup/target/deploy/neuron_llm.so"
[ -f "$payer" ] || { echo "missing $payer" >&2; exit 1; }
[ -f "$program" ] || { echo "missing $program" >&2; exit 1; }
[ -f "$so" ] || { echo "missing $so: npm run llm:build-programs" >&2; exit 1; }
echo "program  $(solana-keygen pubkey "$program")"
echo "deployer $(solana-keygen pubkey "$payer") ($(solana balance "$(solana-keygen pubkey "$payer")" --url "$url"))"
echo "binary   $so ($(wc -c < "$so" | tr -d ' ') bytes, sha256 $(shasum -a 256 "$so" | cut -c1-16)…)"
# Upgrading to a bigger binary needs the program's data account extended first. The loader
# refuses extensions under 10,240 bytes, and the CLI's own auto-extend asks for the exact gap,
# so extend here, in its own transaction (an upgrade can't share a slot with an extend).
pid="$(solana-keygen pubkey "$program")"
have="$(solana program show "$pid" --url "$url" 2>/dev/null | sed -n 's/^Data Length: \([0-9]*\).*/\1/p')"
need="$(wc -c < "$so" | tr -d ' ')"
if [ -n "$have" ] && [ "$need" -gt "$have" ]; then
  add=$((need - have))
  if [ "$add" -lt 10240 ]; then add=10240; fi
  echo "extend   $have -> $((have + add)) bytes"
  solana program extend "$pid" "$add" --url "$url" --keypair "$payer"
fi
solana program deploy "$so" \
  --url "$url" \
  --keypair "$payer" \
  --program-id "$program" \
  --with-compute-unit-price "${PRIORITY_MICROLAMPORTS:-1000}" \
  --max-sign-attempts 60 \
  ${USE_RPC:+--use-rpc}
solana program show "$(solana-keygen pubkey "$program")" --url "$url"
