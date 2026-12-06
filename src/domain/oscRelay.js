import { createHash, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import {
  decodeWebSocketFrames,
  isPrivateTargetHost,
  webSocketTextFrame,
} from "./dmxRelay.js";
import { encodeOscMessage } from "./oscBridge.js";

export const OSC_RELAY_VERSION = "0.2.0";

// Pages allowed to drive the relay from a browser. Browsers always send the
// page's real Origin on a WebSocket upgrade and a page cannot fake it, so this
// list is what stops an unrelated website from reaching the relay.
export const OSC_RELAY_DEFAULT_ORIGINS = Object.freeze([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "https://plotforge-beta.vercel.app",
]);

export const OSC_RELAY_MAX_ARGS = 16;
export const OSC_RELAY_MAX_ADDRESS_LENGTH = 256;
export const OSC_RELAY_MAX_STRING_LENGTH = 256;

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_HOST_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ARG_TYPES = new Set(["integer", "float", "string", "boolean"]);

export class OscRelayError extends Error {
  constructor(message, code, detail = "") {
    super(message);
    this.name = "OscRelayError";
    this.code = code;
    this.detail = detail;
  }
}

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBooleanFlag(value, fallback = false) {
  if (value == null || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

function parseCsv(value, fallback) {
  if (!value) return fallback;
  const parsed = String(value).split(",").map(item => item.trim()).filter(Boolean);
  return parsed.length ? parsed : fallback;
}

function normalizeHost(host, fallback) {
  const value = String(host ?? "").trim();
  return value || fallback;
}

export function oscRelayConfigFromEnv(env = process.env) {
  return {
    bindHost: normalizeHost(env.PLOTFORGE_OSC_BIND_HOST, "127.0.0.1"),
    wsPort: parseInteger(env.PLOTFORGE_OSC_WS_PORT, 8765),
    defaultTargetHost: normalizeHost(env.PLOTFORGE_OSC_HOST, "127.0.0.1"),
    defaultTargetPort: parseInteger(env.PLOTFORGE_OSC_PORT, 8000),
    allowPublicBind: parseBooleanFlag(env.PLOTFORGE_OSC_ALLOW_PUBLIC_BIND, false),
    allowPublicTargets: parseBooleanFlag(env.PLOTFORGE_OSC_ALLOW_PUBLIC_TARGETS, false),
    allowedTargetHosts: parseCsv(env.PLOTFORGE_OSC_ALLOWED_TARGETS, []),
    allowedOrigins: parseCsv(env.PLOTFORGE_OSC_ALLOWED_ORIGINS, OSC_RELAY_DEFAULT_ORIGINS),
    token: env.PLOTFORGE_OSC_TOKEN || "",
  };
}

export function isAllowedOscOrigin(origin, allowedOrigins = OSC_RELAY_DEFAULT_ORIGINS) {
  if (!origin) return false;
  return allowedOrigins.includes(origin);
}

// Guards against DNS rebinding: a loopback relay only answers requests that
// were addressed to a loopback name.
export function isLoopbackHostHeader(hostHeader) {
  const value = String(hostHeader || "").trim().toLowerCase();
  if (!value) return false;
  const name = value.startsWith("[")
    ? value.slice(0, value.indexOf("]") + 1)
    : value.split(":")[0];
  return LOOPBACK_HOST_NAMES.has(name);
}

function assertBindAllowed(config) {
  if (config.allowPublicBind) return;
  if (LOOPBACK_BIND_HOSTS.has(config.bindHost)) return;
  throw new OscRelayError(
    "OSC relay refuses non-loopback binding unless PLOTFORGE_OSC_ALLOW_PUBLIC_BIND=1.",
    "public-bind",
  );
}

function tokenMatches(actual, expected) {
  if (!expected) return true;
  const actualBuffer = Buffer.from(String(actual ?? ""));
  const expectedBuffer = Buffer.from(String(expected));
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

export function isAllowedOscTarget(host, config) {
  const value = String(host || "").trim().toLowerCase();
  if (!value) return false;
  if (config.allowPublicTargets) return true;
  if (config.allowedTargetHosts.some(allowed => allowed.toLowerCase() === value)) return true;
  return isPrivateTargetHost(value);
}

function validateArgs(args) {
  if (args == null) return [];
  if (!Array.isArray(args)) {
    throw new OscRelayError("OSC args must be an array.", "invalid-args");
  }
  if (args.length > OSC_RELAY_MAX_ARGS) {
    throw new OscRelayError(`OSC routes take at most ${OSC_RELAY_MAX_ARGS} args.`, "too-many-args");
  }
  return args.map(arg => {
    if (!arg || !ARG_TYPES.has(arg.type)) {
      throw new OscRelayError("Unsupported OSC argument type.", "invalid-args");
    }
    if (arg.type === "string") {
      const value = String(arg.value ?? "");
      if (value.length > OSC_RELAY_MAX_STRING_LENGTH) {
        throw new OscRelayError("OSC string argument is too long.", "invalid-args");
      }
      return { type: "string", value };
    }
    if (arg.type === "boolean") return { type: "boolean", value: Boolean(arg.value) };
    const value = Number(arg.value);
    if (!Number.isFinite(value)) {
      throw new OscRelayError("OSC numeric argument must be a finite number.", "invalid-args");
    }
    return { type: arg.type, value };
  });
}

export function validateOscRoute(route, config = oscRelayConfigFromEnv({})) {
  if (!route || typeof route !== "object") {
    throw new OscRelayError("OSC route must be a JSON object.", "invalid-route");
  }
  if (!tokenMatches(route.token, config.token)) {
    throw new OscRelayError("Bad relay token.", "bad-token");
  }
  const address = String(route.address ?? "");
  if (!address.startsWith("/") || address.length > OSC_RELAY_MAX_ADDRESS_LENGTH || /[\s\0#,]/.test(address)) {
    throw new OscRelayError("OSC address must start with / and contain no spaces.", "invalid-address");
  }
  const host = normalizeHost(route.targetHost, config.defaultTargetHost);
  const port = route.targetPort == null || route.targetPort === ""
    ? config.defaultTargetPort
    : Number(route.targetPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new OscRelayError("OSC target port must be from 1 to 65535.", "invalid-target");
  }
  if (!isAllowedOscTarget(host, config)) {
    throw new OscRelayError(
      "OSC target must be a local or private-network IP address.",
      "public-target",
      host,
    );
  }
  return { address, args: validateArgs(route.args), host, port };
}

function defaultUdpSend(udp) {
  return (packet, port, host) => new Promise((resolve, reject) => {
    udp.send(packet, port, host, error => error ? reject(error) : resolve(packet.length));
  });
}

function rejectUpgrade(socket, status) {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function acceptWebSocket(request, socket) {
  const key = request.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return false;
  }
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n"));
  return true;
}

function sendJson(socket, payload) {
  if (socket.destroyed) return;
  socket.write(webSocketTextFrame(JSON.stringify(payload)));
}

export function createOscRelayServer(options = {}) {
  const config = {
    ...oscRelayConfigFromEnv({}),
    ...options,
  };
  delete config.sendUdp;
  assertBindAllowed(config);
  const loopbackBind = LOOPBACK_BIND_HOSTS.has(config.bindHost);
  const udp = options.sendUdp ? null : dgram.createSocket("udp4");
  const sendUdp = options.sendUdp || defaultUdpSend(udp);
  const sockets = new Set();

  const server = http.createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ok: true,
        service: "plotforge-osc-relay",
        relayVersion: OSC_RELAY_VERSION,
        boundHost: config.bindHost,
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.on("upgrade", (request, socket) => {
    if (loopbackBind && !isLoopbackHostHeader(request.headers.host)) {
      rejectUpgrade(socket, "421 Misdirected Request");
      return;
    }
    if (!isAllowedOscOrigin(request.headers.origin || "", config.allowedOrigins)) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }
    if (!acceptWebSocket(request, socket)) return;

    sockets.add(socket);
    let pending = Buffer.alloc(0);
    let queue = Promise.resolve();

    async function handlePayload(payload) {
      try {
        const route = validateOscRoute(JSON.parse(payload), config);
        const packet = Buffer.from(encodeOscMessage(route.address, route.args));
        await sendUdp(packet, route.port, route.host);
        sendJson(socket, {
          ok: true,
          address: route.address,
          bytes: packet.length,
          target: `${route.host}:${route.port}`,
        });
      } catch (error) {
        sendJson(socket, {
          ok: false,
          code: error instanceof OscRelayError ? error.code : error instanceof SyntaxError ? "bad-json" : "send-failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    socket.on("data", buffer => {
      try {
        const decoded = decodeWebSocketFrames(Buffer.concat([pending, buffer]));
        pending = decoded.remaining;
        for (const payload of decoded.messages) {
          queue = queue.then(() => handlePayload(payload));
        }
      } catch (error) {
        sendJson(socket, {
          ok: false,
          code: error?.code || "bad-frame",
          error: error instanceof Error ? error.message : String(error),
        });
        socket.destroy();
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  async function close() {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise(resolve => server.close(resolve));
    if (udp) udp.close();
  }

  return { server, close, config };
}

export function startOscRelay(options = {}) {
  const relay = createOscRelayServer(options);
  return new Promise((resolve, reject) => {
    relay.server.once("error", reject);
    relay.server.listen(relay.config.wsPort, relay.config.bindHost, () => {
      relay.server.off("error", reject);
      resolve(relay);
    });
  });
}
