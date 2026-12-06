#!/usr/bin/env bun
import { app } from "spacemonkey";
import { def } from "./app.ts";

// The whole program. `saywhat serve` is the core, the audio stream and the models it starts; `saywhat models
// list` and `saywhat listen <file>` the command line; `saywhat mcp` the tools for an agent.
await app(def);
