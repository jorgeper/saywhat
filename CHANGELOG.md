# Changelog

## Unreleased

## 0.2.0 - 2026-12-07

### Added

- Browser apps can dictate with `saywhat/web`: a source for tofu's `<tofu-dictate>` that takes the microphone and
  streams it to saywhat. An app reaches the stream through its own relay, a ticket or an access token, and serves
  the audio worklet as a file of its own, so pages with a strict content security policy can use it. The demo
  uses it.

## 0.1.0 - 2026-12-06

- First version. A spacemonkey app with an audio WebSocket on its own port (8093). Clients stream PCM16 16 kHz
  and get partial and final transcripts, with word timings and the language. Access is by access token or
  single-use ticket.
- Models are named in `config.toml`, and clients pick one by name. One engine so far, `nemo-speech`. It runs
  NeMo-Speech.cpp with Nemotron 3.5 ASR Streaming, and saywhat starts the server, gives it a key and restarts it
  if it dies.
- `saywhat listen <file>` streams an audio file. The page is a test page: talk and see the text.
- A browser page may give its access token as a WebSocket subprotocol (`saywhat.token.<token>`, beside
  `saywhat`). `demo/` is a static page with tofu's look that dictates into a box this way.
- saywhat can run without a terminal: `saywhat start`, `stop` and `restart`. On Windows, `saywhat service
  install` starts it at each log-in with no window. If a saywhat that was killed left its model server
  running, the next start stops that server instead of failing to load the model.
