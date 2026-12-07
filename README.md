# saywhat

saywhat turns speech into text as it is spoken. It runs a streaming speech-to-text model on this computer's GPU and
offers it to apps on the tailnet over one WebSocket. Audio goes in as 16 kHz PCM16, and partial and final
transcripts come back with word timings and the language spoken.

It is a [spacemonkey](https://github.com/jorgeper/spacemonkey) service: one Bun program that is a core
(methods, tokens, log), a command line, an MCP server and a page. The audio stream is one more port beside the two
that spacemonkey opens.

The default model is NVIDIA's [Nemotron 3.5 ASR Streaming 0.6B](https://huggingface.co/nvidia), which handles
English and Spanish and can tell them apart. saywhat runs it through
[NeMo-Speech.cpp](https://github.com/NVIDIA/NeMo-Speech.cpp) (`nemo-speech serve`), which it starts and watches
itself. The models are named in `config.toml`, and clients pick one by name. The protocol does not depend on the
model, so a model can be swapped without changing a client.

## Ports

All of them listen on 127.0.0.1 only.

| Port | What | Who |
|---|---|---|
| 8091 | the core: `/rpc`, `/events`, `/mcp` | the owner and agents, with a token |
| 8092 | the page (a test page: talk and see the text) | people, through Tailscale Serve |
| 8093 | the audio stream: `/v1/realtime` (WebSocket) and `/health` | anyone with a ticket or an access token |
| 8090 | nemo-speech, started by saywhat | saywhat only (a key made at each start) |

## Setup

What you need on Windows (Linux works the same way, with nemo-speech built for it):

1. [Bun](https://bun.sh) 1.4 or newer.
2. NeMo-Speech.cpp v0.3.1 or newer, CUDA build, installed for your user. Check the downloaded archive against
   its `.sha256` file. Its installer puts `nemo-speech` on the PATH; saywhat also looks in
   `%LOCALAPPDATA%\Programs\NeMoSpeech\bin`.
3. The model: `nemo-speech pull nemotron-3.5`. It downloads the q8_0 GGUF (about 700 MB) and checks its SHA-256.

Then, in this folder:

```powershell
bun install
bun src/main.ts setup     # makes ~/.saywhat: .env with the owner's token, state/, logs/
bun src/main.ts serve     # the core, the stream, and nemo-speech; Ctrl+C stops all three
```

`serve` prints its addresses at once, then `Model nemotron is ready.` once nemo-speech has loaded the model.
That takes a few seconds, or a minute on the first run. Until then the stream answers `model_unavailable`.

Try it:

```powershell
bun src/main.ts models list
bun src/main.ts listen talk.wav --partials      # a WAV of 16-bit, 16 kHz, mono, or raw PCM16
bun src/main.ts listen talk.wav --language es --fast
```

To try the page on this computer: `bun src/main.ts serve --as you@example.com`, then open
http://127.0.0.1:8092. The browser only lets the page use the microphone on localhost or over HTTPS.

`bun link` makes `saywhat` a command, so these become `saywhat setup`, `saywhat serve`, and so on. It puts the
command in `~/.bun/bin`, which must be on the PATH: a Bun installed with winget does not put it there.

### Keeping it running

`serve` runs in its terminal and stops when the terminal closes. To run saywhat with no terminal:

```powershell
bun src/main.ts start              # in the background; its output goes to ~/.saywhat/logs/serve.out
bun src/main.ts stop               # stops it, and the nemo-speech it started
bun src/main.ts restart            # after pulling a change, say
```

On Windows, to have it start each time you log in, with no window:

```powershell
bun src/main.ts service install    # a Task Scheduler task named saywhat; it also starts saywhat now
bun src/main.ts service status     # whether the task is installed and saywhat is running
bun src/main.ts service uninstall  # no more start at log-in; saywhat keeps running until `stop`
```

The task runs `bun src/main.ts serve` from this folder, with the bun on your PATH, under `conhost --headless`.
It holds no token. After moving this folder, run `service install --force`. The task uses `~/.saywhat`, so it
cannot be installed while `SAYWHAT_HOME` is set. If saywhat stops by itself, it is started again at the next
log-in, or with `start`.

If saywhat was killed and left its nemo-speech holding the model's port, the next `serve` stops that process
and starts its own. It only does this for a process it recorded starting, and only when that process is
nemo-speech.

### On the tailnet

saywhat changes nothing in Tailscale. To publish the page and the stream on this machine's tailnet name over HTTPS,
use Tailscale Serve on a port of its own, so that whatever already serves `/` is left alone:

```powershell
tailscale serve --bg --https=8443 --set-path=/ http://127.0.0.1:8092
tailscale serve --bg --https=8443 --set-path=/v1/realtime http://127.0.0.1:8093
```

The page then connects to `wss://<machine>.<tailnet>.ts.net:8443/v1/realtime`. saywhat accepts the stream at
`/v1/realtime` or at `/`, so it works whether Serve keeps the path or strips it. Never use Funnel: every port
refuses a request that comes through it. Never publish 8091 (the core) or 8090 (nemo-speech). The stream port needs
a ticket or a token on every connection, so publishing it through Serve, as above, is fine.

## Config

`~/.saywhat/config.toml` (or `$SAYWHAT_HOME/config.toml`). Everything is optional. With no file, saywhat behaves as
below.

```toml
[core]
port = 8091              # SAYWHAT_PORT overrides it

[page]
port = 8092              # SAYWHAT_PAGE_PORT overrides it

[stream]
port = 8093              # SAYWHAT_STREAM_PORT overrides it
max_sessions = 8         # streams open at once
max_session_minutes = 30 # a longer stream is closed
idle_seconds = 60        # a stream that sends nothing for this long is closed
endpointing_ms = 800     # silence that ends an utterance, unless the client asks for another

[models]
default = "nemotron"     # the model a client gets when it names none

[models.nemotron]
engine = "nemo-speech"
url = "http://127.0.0.1:8090"
launch = true            # saywhat starts nemo-speech itself, on that port
asr_model = "nemotron-3.5"
# command = "nemo-speech"       # the program, if not on the PATH
# args = ["--asr.streaming.rnnt_right_context", "13"]   # more options for `nemo-speech serve`
# detect_language = true        # ask nemo-speech which language each final was in
# start_timeout_seconds = 180
```

Each `[models.<name>]` table is one model a client can ask for by `<name>`. Its `engine` says what runs it, and the
rest is that engine's own settings. Engines:

- **`nemo-speech`**: NeMo-Speech.cpp's realtime WebSocket. With `launch = true`, saywhat runs
  `nemo-speech serve --host 127.0.0.1 --port <url's port> --asr-model <asr_model>` with endpointing on. It gives
  the server a random API key in its environment, writes its output to `~/.saywhat/logs/<name>.log`, and starts it
  again if it dies (after 1 s, then 2, 4, … up to 30). If something already answers on that port, the model does
  not start. Stop that program, or point `url` at it with `launch = false`. For a server saywhat does not start
  (`launch = false`), `api_key_env` names an environment variable that holds its key.

Two models on nemo-speech need two ports, one per `url`. Adding an engine (for example Voxtral Realtime through
vLLM) means adding a file in `src/engines/` that implements `Model` from `src/engine.ts`, and naming it in
`ENGINES` in `src/app.ts`.

## The stream protocol

One WebSocket per conversation: `ws://127.0.0.1:8093/v1/realtime`, or `wss://…:8443/v1/realtime` through
Tailscale Serve. Event names follow OpenAI's Realtime API where they mean the same thing.

### Getting in

Use either:

- **An access token**, for a program: `Authorization: Bearer <token>` on the upgrade request. Make one with
  `saywhat token create <name>` (it is shown once). The owner's token from `~/.saywhat/.env` also works.
- **An access token as a subprotocol**, for a browser page that has no server of its own: a browser cannot set
  headers on a WebSocket, so it offers the subprotocols `saywhat` and `saywhat.token.<token>`:
  `new WebSocket(url, ["saywhat", "saywhat.token." + token])`. saywhat answers with `saywhat` alone, never the
  token. A token offered without `saywhat` is refused with 400. The page keeps a token, so give it one of its own
  that you can revoke.
- **A ticket**, for a browser, which cannot set headers on a WebSocket: call the method `stream.ticket` (from the
  page, `call("stream.ticket")`; with a token, `POST /rpc` on the core). Then open
  `…/v1/realtime?ticket=<ticket>` within 30 seconds. A ticket works once.

Without either the upgrade is refused with 401. When `max_sessions` streams are already open, it is refused with
503. The address may also carry `&model=<name>&language=<code>`, which does the same as a first `session.update`.

`GET /health` on the stream port needs no sign-in. It answers `{"ok": true, "models": {"nemotron": "ready"},
"sessions": 0}`, or 503 while the default model is not ready.

### Client → saywhat

| Message | Meaning |
|---|---|
| binary frame | audio: PCM16 little-endian, 16 kHz, mono, any length (100 ms = 3200 bytes is a good size) |
| `{"type":"input_audio_buffer.append","audio":"<base64>"}` | the same audio, as text |
| `{"type":"session.update","session":{…}}` | before the first audio only: `model` (a name), `language` (`"auto"`, the default, or a code such as `"en"`, `"es"`, `"es-ES"`), `endpointing_ms` (100–5000), `sample_rate` (must be 16000) |
| `{"type":"input_audio_buffer.commit"}` | end the current utterance now (push-to-talk released) |
| `{"type":"input_audio_buffer.clear"}` | drop the audio of the current utterance |
| `{"type":"session.close"}` | finish: the last utterance is committed, its final is sent, then the socket closes |

### saywhat → client

Times are milliseconds of audio since the stream began. They follow the audio sent, not the wall clock.

| Event | Fields |
|---|---|
| `session.created` | `session`: `id`, `model`, `models` (all names), `language`, `sample_rate`, `format`, `endpointing_ms` |
| `session.updated` | `session`, after a `session.update` |
| `input_audio_buffer.speech_started` | `audio_start_ms`, `item_id` |
| `input_audio_buffer.speech_stopped` | `audio_end_ms`, `item_id` |
| `conversation.item.input_audio_transcription.delta` | `item_id`, `text` (the utterance so far, in full: show this), `delta` (what was added, or `null` when the text was revised) |
| `conversation.item.input_audio_transcription.completed` | `item_id`, `transcript`, `language` (such as `"en-US"`, `"es-ES"`, or `null`), `start_ms`, `end_ms`, `words`: `[{word, start_ms, end_ms, confidence?}]` |
| `input_audio_buffer.committed` | a commit is done: every final for the audio before it has been sent |
| `input_audio_buffer.cleared` | a clear is done |
| `error` | `error`: `code`, `message` |

An utterance is one `item_id` (`item_1`, `item_2`, …). Its deltas come first and its one `completed` comes last.
Where an utterance ends is the model's call: by default, after `endpointing_ms` of silence. An utterance in which
nothing was heard gets no `completed`. Events are sent in order, so a `completed` is never overtaken by the next
utterance's deltas.

`speech_started` and `speech_stopped` come from saywhat's own loudness-based detector. They are meant for a
display (a "listening" light) and do not decide anything.

`language` is a best guess. When the client says the language, that is what comes back. Otherwise saywhat asks
nemo-speech which language the utterance's audio was in. The model often cannot tell from a few words or half a
sentence, so saywhat then asks about the utterance with silence after it, then about the last 15 seconds, and
then keeps the session's last answer. In a stream that switches language, the first utterance or two after the
switch may carry the old language.

Error codes: `invalid_json`, `invalid_request`, `unknown_model`, `session_started` (an update after audio),
`model_error` (the model's server failed; the stream closes with 1011), `model_unavailable` (the model is not up
yet; the stream closes), `idle`, and `session_too_long` (these two close the stream).

A minimal client in TypeScript:

```ts
const ws = new WebSocket("ws://127.0.0.1:8093/v1/realtime", { headers: { authorization: `Bearer ${token}` } });
ws.onopen = () => ws.send(JSON.stringify({ type: "session.update", session: { language: "auto" } }));
ws.onmessage = (m) => {
  const e = JSON.parse(m.data);
  if (e.type.endsWith(".delta")) showPartial(e.text);
  if (e.type.endsWith(".completed")) addLine(e.transcript, e.language);
};
// for each 100 ms of microphone audio: ws.send(pcm16Chunk)
// when done: ws.send(JSON.stringify({ type: "session.close" }))
```

### From a browser app

`saywhat/web` takes the microphone, streams it to saywhat and hands back what is said. It is plain JavaScript
with types and no dependencies. Its source fits [tofu](https://github.com/jorgeper/tofu)'s `<tofu-dictate>` by
shape, without importing tofu. Add `"saywhat": "github:jorgeper/saywhat#v0.2.0"` to the app's dependencies.

```ts
import { saywhatSource, tokenProtocol, WORKLET_FILE } from "saywhat/web";

const source = saywhatSource({
  connect: async () => ({ url: `wss://${location.host}/api/dictate` }), // called for each dictation
  worklet: "/dictate-worklet.js",                                       // where the page serves the worklet
  model: "nemotron",                                                    // optional
});
document.querySelector("tofu-dictate").source = source;
```

`connect` says how to reach a stream, as `{ url, protocols? }`. The source always offers the subprotocol
`saywhat`, and anything in `protocols` beside it. Use one of these:

- **A relay on the app's own server**, with no token on the page: `{ url: "wss://<app>/api/dictate" }`. The
  server holds an access token, opens `ws://127.0.0.1:8093/v1/realtime` with `Authorization: Bearer`, and passes
  frames both ways unchanged. It answers the browser's upgrade with the subprotocol `saywhat`.
- **A ticket from the app's server** (`stream.ticket`), in the url: `{ url: "wss://…/v1/realtime?ticket=" +
  ticket }`. `connect` is called for each dictation, so each gets a fresh ticket.
- **An access token**, as the demo does: `{ url, protocols: [tokenProtocol(token)] }`.

The microphone's audio goes through an AudioWorklet, `web/pcm16-worklet.js`. It loads from a file of its own,
never a `blob:` or `data:` URL, as a page with `script-src 'self'` blocks those. `WORKLET_FILE` is its path on
disk, so the app's server can serve it at an address of its own, such as `new Response(Bun.file(WORKLET_FILE))`
for `/dictate-worklet.js`. That address is the `worklet` option.

`source.start({ language }, { partial, final, speech, error, end })` resolves to `{ stop() }` once the
microphone is on:

- `partial(text)` is the utterance so far, `final(text, info)` the utterance done, with its whole `completed`
  event as `info`. `speech(true | false)` follows saywhat's speech detector.
- `error({ code, message })` gives the stream's own codes (`model_unavailable`, `unknown_model`, …), and
  `unreachable` when the socket did not open (the browser does not say why).
- `end()` is called once, whoever ended the stream.
- `stop()` sends `session.close`, so the last words still arrive, and then `end()`. Audio said before the socket
  opened is kept and sent when it does.

`start` rejects with `{ code, message }` when the microphone cannot be had: `mic_denied`, `no_mic` (also when the
page is not on localhost or HTTPS, or the worklet cannot be loaded), or `unreachable` when `connect` fails.

### The demo

`demo/` is a page that any app could be: a box and a Record button that uses `saywhat/web` to stream the
microphone straight to the stream, signed in with an access token as a subprotocol. It has no server of its own:
`demo/serve.ts` only serves its files, with the worklet beside the page. It looks like the other apps, with tofu.
On this computer:

```powershell
saywhat token create demo                 # paste it into the page once; it stays in that browser
bun demo/serve.ts 8094                    # then open http://localhost:8094
```

The microphone needs localhost or HTTPS, so on this computer open it as `localhost`. From another device it needs
HTTPS: build it as plain files, put the worklet beside them, and publish the folder through Tailscale Serve on a
port of its own, beside the stream on 8443 as above. The page then finds the stream at
`wss://<machine>.<tailnet>.ts.net:8443/v1/realtime`.

```powershell
bun build demo/index.html --outdir "$env:LOCALAPPDATA\saywhat-demo" --minify
Copy-Item web/pcm16-worklet.js "$env:LOCALAPPDATA\saywhat-demo"
tailscale serve --bg --https=8444 "$env:LOCALAPPDATA\saywhat-demo"
```

### For daemon

daemon's chat page should reach saywhat through daemon's own server, not directly. The server holds an access
token (`saywhat token create daemon`) and relays the browser's audio frames to `ws://127.0.0.1:8093/v1/realtime`
with `Authorization: Bearer`. It passes the events back unchanged. Nothing in daemon has been changed for this yet.

## Methods

Each is a call from the page, a command (`saywhat models list`) and a tool for agents (`saywhat mcp`).

- `models.list`: the models, which one is the default, and whether each is ready.
- `stream.ticket`: a ticket for one stream, plus the stream's port and path.
- The kit's own: `me`, `status`, `token create|list|revoke`.

And commands of its own: `saywhat listen <file> [--model <name>] [--language <code>] [--fast] [--partials]`,
`saywhat start | stop | restart`, and `saywhat service install | uninstall | status` (see "Keeping it running").

## Working on it

```powershell
bun run typecheck
bun test
```

The tests run the stream over real sockets against a fake engine (`tests/stream.test.ts`). They do not need a
GPU or nemo-speech. To try a change against the real model without touching a running saywhat:
`$env:SAYWHAT_HOME="$env:TEMP\sw"; $env:SAYWHAT_PORT=9091; $env:SAYWHAT_PAGE_PORT=9092; $env:SAYWHAT_STREAM_PORT=9093`,
plus a `config.toml` there that gives the model another `url` port. Then `bun src/main.ts setup`, then `serve`.

## Not yet

- A second engine: Mistral Voxtral Realtime 4B (vLLM in WSL2 or Docker).
- Silero VAD or semantic end-of-turn detection. Endpointing is nemo-speech's silence timer.
- Starting at log-in on macOS or Linux. There, use `start` after logging in, or run `serve` under launchd or
  systemd.
- daemon's `/stt` relay.
