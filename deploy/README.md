# deploy

The two services in the Railway project `neuron-network`.

| Folder | Service | What it is |
|---|---|---|
| [`site/`](site) | `site` | Caddy serving [`site/`](../site) at neuronnetwork.dev. It also passes `/feed` and `/rpc` through to the `terminal` service |
| [`terminal/`](terminal/README.md) | `terminal` | A Neuron Network node and the script that keeps the characters writing. It has no public address of its own |

Both images are built from the repo root, so paths in the Dockerfiles start there.

```bash
railway up --ci --service site
railway up --ci --service terminal
```

A deploy of `terminal` restarts the live story's process. Read [`terminal/README.md`](terminal/README.md) first: the chain and the story carry on across a deploy, and some of its switches can't be turned back off.

[`.github/workflows/deploy-site.yml`](../.github/workflows/deploy-site.yml) can deploy `site` when the site changes on `main`. It needs the repo secret `RAILWAY_TOKEN` and skips without it.
