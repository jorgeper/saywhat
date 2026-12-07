// Serves the demo on this computer: its page, and saywhat's worklet as a file of its own, as any app serves it.
// Nothing else: the page talks to saywhat's stream itself.
//
//   bun demo/serve.ts [port]        # 8094 if not given; then open http://localhost:8094

import { WORKLET_FILE } from "../web/index.js";
import page from "./index.html";

const port = Number(process.argv[2] ?? 8094);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  routes: {
    "/": page,
    "/pcm16-worklet.js": () => new Response(Bun.file(WORKLET_FILE), { headers: { "content-type": "text/javascript" } }),
  },
});
console.log(`The demo is at http://localhost:${server.port}`);
