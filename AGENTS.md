# Working on saywhat

saywhat is a streaming speech-to-text service for the tailnet: a spacemonkey app, plus one WebSocket port for
audio, in front of a model server it starts itself (NeMo-Speech.cpp running Nemotron). What it does, how to run it,
its config and its protocol are in `README.md`.

- The client-facing protocol (`src/stream.ts`, described in the README) must not depend on the model. Anything
  model-specific belongs in an engine under `src/engines/`, behind `Model` in `src/engine.ts`.
- Every port listens on 127.0.0.1. Never run `tailscale serve` or `tailscale funnel`; give the person the commands
  in the README instead.
- Never print or log the owner's token, an access token, a ticket, or the key saywhat gives nemo-speech.
- The running saywhat uses 8090–8093. To try a change, use other ports and another home (see "Working on it" in
  the README).

## How work is done here

This project follows the `spacemonkey-*` skills (spacemonkey-start, spacemonkey-review, spacemonkey-address, spacemonkey-done, spacemonkey-issues, spacemonkey-release, spacemonkey-deploy).
They read this table. Change a row by hand when it is wrong.

| | |
|---|---|
| Kind | server app |
| Worktrees | `../saywhat-work/<slug>` (beside the main checkout), on the branch `work/<slug>` |
| After making a worktree | `bun install --frozen-lockfile` |
| Check before landing | `bun run typecheck`, then `bun test` |
| Try a change | `SAYWHAT_HOME=<scratch>/home SAYWHAT_PORT=9091 SAYWHAT_PAGE_PORT=9092 SAYWHAT_STREAM_PORT=9093 bun src/main.ts setup`, then `serve`, with a `config.toml` in that home giving the model a `url` on another port (such as 9090). Never use 8090–8093: they are the running saywhat's |
| Channels | release |
| Version is kept in | the tag, `package.json` and `version` in `src/app.ts` |
| Release | push the tag; nothing builds the release's files |
| Deploy | none yet: saywhat runs from this checkout with `bun src/main.ts serve` |
