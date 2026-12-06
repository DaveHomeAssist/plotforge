#!/usr/bin/env node

import { oscRelayConfigFromEnv, startOscRelay } from "../src/domain/oscRelay.js";

const config = oscRelayConfigFromEnv(process.env);
const relay = await startOscRelay(config);

process.stdout.write(`PlotForge OSC relay listening on ws://${relay.config.bindHost}:${relay.config.wsPort}\n`);
process.stdout.write(`Default target: ${relay.config.defaultTargetHost}:${relay.config.defaultTargetPort}\n`);
process.stdout.write(`Allowed pages: ${relay.config.allowedOrigins.join(", ")}\n`);
if (!relay.config.allowPublicTargets) {
  process.stdout.write("Targets limited to local and private-network addresses.\n");
}

async function shutdown() {
  await relay.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
