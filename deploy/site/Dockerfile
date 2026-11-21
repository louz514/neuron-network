# neuralnetwork.dev: the static site (site/) served by Caddy. Built by Railway from the repo
# root (see railway.json), so paths here are relative to the repo root.
FROM caddy:2.10-alpine
COPY deploy/site/Caddyfile /etc/caddy/Caddyfile
COPY site/ /srv/
