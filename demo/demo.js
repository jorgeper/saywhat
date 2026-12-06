// The demo page: a box, a Record button, and where saywhat is. Everything that talks to saywhat is in
// saywhat-client.js; this file only wires it to the page.
import { toast } from "tofu";
import { startDictation } from "./saywhat-client.js";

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
  before = box.value.trimEnd();
  finals = [];
  partial = "";
  show("starting");
  try {
    dictation = await startDictation({
      url: fields.url.value.trim(),
      token,
      language: fields.language.value,
      onPartial(text) {
        partial = text;
        write();
      },
      onFinal(text) {
        finals.push(text);
        partial = "";
        write();
      },
      onSpeech(speaking) {
        if (state === "recording") show("recording", speaking);
      },
      onError(error) {
        toast(error.message);
      },
      onClose() {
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
    toast(e?.name === "NotAllowedError" ? "The browser did not let this page use the microphone." : e?.name === "NotFoundError" ? "There is no microphone." : (e?.message ?? "Recording could not start."));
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
