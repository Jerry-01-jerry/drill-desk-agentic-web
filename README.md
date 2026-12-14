# Drill Desk + Hint Desk

Two open agentic websites for the Open Agentic Web Challenge.

- **Drill Desk**: calculus and linear-algebra practice. Problems are generated and graded by exact arithmetic in the page's own code, so the AI coach never sees the answer.
- **Hint Desk**: a peer site whose `hint_desk` agent network any study site can load. Drill Desk loads it only after the user approves a consent card, and sends only the topic and problem statement — never the answer, the user's notes or their API key.

Runs entirely in the browser: bring your own model key (sent only to your chosen provider), or try the clearly labelled offline demo. No server, no dependencies, MIT licensed.

## Layout and commands

Two static open agentic websites. No dependencies, no server code, no keys in the repo.

```
drill-desk/   problem site (origin A): page, problems.js, site-actions.js, runtime/, published artifacts
hint-desk/    peer site (origin B): page, published artifacts (runtime copied by build)
build/        networks.mjs (single source of both networks) + build.mjs (writes .network.json, .hocon, manifest, links, _headers)
tools/        serve.mjs (local static server, CORS on public artifacts only)
tests/        run.mjs (Node conformance + E2E, real HTTP origins), browser.mjs (headless Chromium)
```

## Commands
```
node build/build.mjs dev          # origins localhost:8081 / localhost:8082
node tests/run.mjs                # 28 passed, 0 failed  (2026-12-13)
node tests/browser.mjs            # 10 passed, 0 failed   (needs `npm i playwright` or PLAYWRIGHT_PATH)
node tools/serve.mjs drill-desk 8081 & node tools/serve.mjs hint-desk 8082   # try it at http://localhost:8081
DRILL_ORIGIN=https://… HINT_ORIGIN=https://… node build/build.mjs prod      # before deploying
```

The runtime is written from the public spec text only; no code from the reference repo is copied.
