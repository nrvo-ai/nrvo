# services/fetch

The guarded document fetcher, extractor and feed reader behind Study's documents on Workers.
See `CLAUDE.md` for what it does and its rules.

## Run locally

```bash
# The shared secret lives in ~/.config/nrvo-study/secrets.json (FETCH_SECRET), also handed to
# Study's Worker at deploy. Never print it.
docker build -f services/fetch/Dockerfile -t nrvo-fetch .
docker run -d --name nrvo-fetch --restart unless-stopped -p 8790:8790 \
  -e FETCH_SECRET="$(jq -r .FETCH_SECRET ~/.config/nrvo-study/secrets.json)" nrvo-fetch
curl -s localhost:8790/healthz   # {"ok":true}
```

Without Docker: `FETCH_SECRET=... node services/fetch/src/main.ts`.

Study's Worker finds it at `FETCH_URL` (default `http://127.0.0.1:8790`).
