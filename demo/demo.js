// The demo page: a box, a Record button, and where saywhat is. Everything that talks to saywhat is saywhat/web's
// source; this file only wires it to the page. An app with tofu's <tofu-dictate> gives it the source instead.
import { toast } from "tofu";
import { saywhatSource, tokenProtocol } from "../web/index.js";

const $ = (id) => document.getElementById(id);
const box = $("text");
const record = $("record");

// The connection's fields are kept in this browser.
const fields = { url: $("url"), token: $("token"), language: $("language") };
const defaults = {
  url: location.protocol === "https:" ? `wss://${location.hostname}:8443/v1/realtime` : "ws://127.0.0.1:8093/v1/realtime",
  token: "",
  language: "auto",
};
for (const [name, field] of Object.entries(fields)) {
  const key = `saywhat-demo.${name}`;
  field.value = localStorage.getItem(key) ?? defaults[name];
  field.addEventListener("change", () => {
    const value = field.value.trim();
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  });
}

let dictation = null;
let state = "idle"; // idle, starting, recording, stopping
let before = ""; // what the box held when recording began
let finals = []; // what was said since
let partial = ""; // the utterance being said

function write() {
  box.value = [before, ...finals, partial].filter((s) => s !== "").join(" ");
  box.scrollTop = box.scrollHeight;
}

function show(next, heard = false) {
  state = next;
  const on = next === "recording";
  record.disabled = next === "starting" || next === "stopping";
  record.classList.toggle("on", on);
  record.classList.toggle("primary", !on);
  record.classList.toggle("danger", on);
  $("record-label").textContent = { idle: "Record", starting: "Starting…", recording: "Stop", stopping: "Finishing…" }[next];
  box.readOnly = next !== "idle";
  $("dot").className = on ? (heard ? "t-dot ok live" : "t-dot ok") : "t-dot";
  $("status-text").textContent = on ? (heard ? "Hearing you…" : "Listening…") : next === "idle" ? "Not recording" : "";
}

async function start() {
  if (!window.isSecureContext) return toast("The browser lets a page use the microphone only on localhost or over HTTPS.");
  if (!fields.url.checkValidity()) return toast("Give the stream's address, such as ws://127.0.0.1:8093/v1/realtime.");
  const token = fields.token.value.trim();
  if (token === "") return toast("Paste an access token first: saywhat token create demo.");
  let protocols;
  try {
    protocols = [tokenProtocol(token)];
  } catch (e) {
    return toast(e.message);
  }
  const url = fields.url.value.trim();
  // The worklet is served beside the page: by demo/serve.ts, or copied in when the page is built.
  const source = saywhatSource({ connect: () => ({ url, protocols }), worklet: "./pcm16-worklet.js" });
  before = box.value.trimEnd();
  finals = [];
  partial = "";
  show("starting");
  try {
    dictation = await source.start({ language: fields.language.value }, {
      partial(text) {
        partial = text;
        write();
      },
      final(text) {
        finals.push(text);
        partial = "";
        write();
      },
      speech(speaking) {
        if (state === "recording") show("recording", speaking);
      },
      error(error) {
        toast(error.message);
      },
      end() {
        // Words that never got their final are kept as they were heard.
        if (partial !== "") finals.push(partial);
        partial = "";
        write();
        dictation = null;
        show("idle");
      },
    });
    if (state === "starting") show("recording");
  } catch (e) {
    dictation = null;
    show("idle");
    toast(e?.message ?? "Recording could not start.");
  }
}

record.addEventListener("click", () => {
  if (state === "idle") void start();
  else if (state === "recording") {
    show("stopping");
    dictation?.stop();
  }
});

$("clear").addEventListener("click", () => {
  before = "";
  finals = [];
  if (state === "idle") box.value = "";
  else write();
});
