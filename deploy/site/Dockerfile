# neuronnetwork.dev: the static site (site/) served by Caddy. Built by Railway from the repo
# root (the service variable RAILWAY_DOCKERFILE_PATH=deploy/site/Dockerfile points here), so
# paths are relative to the repo root.
FROM caddy:2.10-alpine
COPY deploy/site/Caddyfile /etc/caddy/Caddyfile
# A config Caddy can't load fails the build here, so the running site stays up.
RUN caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
COPY site/ /srv/
