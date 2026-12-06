import { randomBytes } from "node:crypto";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { encodeOscMessage } from "../domain/oscBridge.js";
import {
  OSC_RELAY_DEFAULT_ORIGINS,
  OscRelayError,
  createOscRelayServer,
  isAllowedOscOrigin,
  isLoopbackHostHeader,
  oscRelayConfigFromEnv,
  validateOscRoute,
} from "../domain/oscRelay.js";

const ALLOWED_ORIGIN = "http://127.0.0.1:5173";
const relays = [];

afterEach(async () => {
  while (relays.length) {
    await relays.pop().close();
  }
});

function clientTextFrame(text) {
  const payload = Buffer.from(String(text));
  const mask = randomBytes(4);
  const header = payload.length > 125
    ? Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
    : Buffer.from([0x81, 0x80 | payload.length]);
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function decodeServerFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const start = offset;
    let length = buffer[offset + 1] & 0x7f;
    offset += 2;
    if (length === 126) {
      if (offset + 2 > buffer.length) return { messages, remaining: buffer.subarray(start) };
      length = buffer.readUInt16BE(offset);
      offset += 2;
    }
    if (offset + length > buffer.length) return { messages, remaining: buffer.subarray(start) };
    messages.push(JSON.parse(buffer.subarray(offset, offset + length).toString("utf8")));
    offset += length;
  }
  return { messages, remaining: buffer.subarray(offset) };
}

async function startRelay(options = {}) {
  const sent = [];
  const relay = createOscRelayServer({
    bindHost: "127.0.0.1",
    wsPort: 0,
    allowedOrigins: [ALLOWED_ORIGIN],
    sendUdp: async (packet, port, host) => {
      sent.push({ packet, port, host });
      return packet.length;
    },
    ...options,
  });
  await new Promise((resolve, reject) => {
    relay.server.once("error", reject);
    relay.server.listen(0, "127.0.0.1", () => {
      relay.server.off("error", reject);
      resolve();
    });
  });
  relays.push(relay);
  return { ...relay, sent, port: relay.server.address().port };
}

async function openWebSocket(port, { origin = ALLOWED_ORIGIN, host = `127.0.0.1:${port}` } = {}) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise(resolve => socket.once("connect", resolve));
  const lines = [
    "GET / HTTP/1.1",
    `Host: ${host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
    "Sec-WebSocket-Version: 13",
  ];
  if (origin) lines.push(`Origin: ${origin}`);
  socket.write([...lines, "", ""].join("\r\n"));

  let buffer = Buffer.alloc(0);
  const header = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for upgrade response.")), 750);
    socket.on("data", function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const marker = buffer.indexOf("\r\n\r\n");
      if (marker === -1) return;
      socket.off("data", onData);
      clearTimeout(timer);
      const text = buffer.subarray(0, marker + 4).toString("utf8");
      buffer = buffer.subarray(marker + 4);
      resolve(text);
    });
  });

  const queue = [];
  const waiters = [];
  function drain() {
    const decoded = decodeServerFrames(buffer);
    buffer = decoded.remaining;
    queue.push(...decoded.messages);
    while (queue.length && waiters.length) waiters.shift()(queue.shift());
  }
  socket.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  drain();

  return {
    socket,
    header,
    send(payload) {
      socket.write(clientTextFrame(typeof payload === "string" ? payload : JSON.stringify(payload)));
    },
    next(timeoutMs = 750) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket message.")), timeoutMs);
        waiters.push(message => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    close() {
      socket.destroy();
    },
  };
}

const ROUTE = {
  address: "/plotforge/fixture/f1/select",
  args: [{ type: "integer", value: 12 }],
  targetHost: "192.168.1.40",
  targetPort: 8000,
};

describe("OSC relay route validation", () => {
  const config = oscRelayConfigFromEnv({});

  it("accepts loopback and private network targets", () => {
    for (const targetHost of ["127.0.0.1", "localhost", "10.0.0.5", "172.20.1.2", "192.168.1.40"]) {
      expect(validateOscRoute({ ...ROUTE, targetHost }, config).host).toBe(targetHost);
    }
  });

  it("falls back to the configured default target", () => {
    const route = validateOscRoute({ address: "/eos/ping" }, config);
    expect(route).toEqual({ address: "/eos/ping", args: [], host: "127.0.0.1", port: 8000 });
  });

  it("refuses public and hostname targets", () => {
    for (const targetHost of ["8.8.8.8", "203.0.113.9", "example.com", "172.32.0.1", "999.1.1.1"]) {
      expect(() => validateOscRoute({ ...ROUTE, targetHost }, config))
        .toThrow(expect.objectContaining({ code: "public-target" }));
    }
  });

  it("allows a named target only when it is on the allow list", () => {
    const listed = { ...config, allowedTargetHosts: ["eos.example.net"] };
    expect(validateOscRoute({ ...ROUTE, targetHost: "eos.example.net" }, listed).host).toBe("eos.example.net");
    expect(() => validateOscRoute({ ...ROUTE, targetHost: "other.example.net" }, listed)).toThrow(OscRelayError);
  });

  it("allows public targets only behind the explicit opt in flag", () => {
    const open = { ...config, allowPublicTargets: true };
    expect(validateOscRoute({ ...ROUTE, targetHost: "8.8.8.8" }, open).host).toBe("8.8.8.8");
  });

  it("rejects bad ports, addresses and args", () => {
    expect(() => validateOscRoute({ ...ROUTE, targetPort: 70000 }, config))
      .toThrow(expect.objectContaining({ code: "invalid-target" }));
    expect(() => validateOscRoute({ ...ROUTE, address: "no-slash" }, config))
      .toThrow(expect.objectContaining({ code: "invalid-address" }));
    expect(() => validateOscRoute({ ...ROUTE, address: "/a b" }, config))
      .toThrow(expect.objectContaining({ code: "invalid-address" }));
    expect(() => validateOscRoute({ ...ROUTE, args: "nope" }, config))
      .toThrow(expect.objectContaining({ code: "invalid-args" }));
    expect(() => validateOscRoute({ ...ROUTE, args: Array.from({ length: 17 }, () => ({ type: "integer", value: 1 })) }, config))
      .toThrow(expect.objectContaining({ code: "too-many-args" }));
    expect(() => validateOscRoute({ ...ROUTE, args: [{ type: "blob", value: 1 }] }, config))
      .toThrow(expect.objectContaining({ code: "invalid-args" }));
  });

  it("checks the token only when one is configured", () => {
    const locked = { ...config, token: "secret" };
    expect(() => validateOscRoute(ROUTE, locked)).toThrow(expect.objectContaining({ code: "bad-token" }));
    expect(validateOscRoute({ ...ROUTE, token: "secret" }, locked).host).toBe("192.168.1.40");
  });
});

describe("OSC relay origin and host checks", () => {
  it("allows the dev server and the live PlotForge site by default", () => {
    expect(isAllowedOscOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedOscOrigin("https://plotforge-beta.vercel.app")).toBe(true);
    expect(isAllowedOscOrigin("https://evil.example")).toBe(false);
    expect(isAllowedOscOrigin("")).toBe(false);
    expect(OSC_RELAY_DEFAULT_ORIGINS).toContain("http://127.0.0.1:5173");
  });

  it("reads extra origins and targets from the environment", () => {
    const config = oscRelayConfigFromEnv({
      PLOTFORGE_OSC_ALLOWED_ORIGINS: "http://show.local:5173, https://plotforge-beta.vercel.app",
      PLOTFORGE_OSC_ALLOWED_TARGETS: "eos.local",
    });
    expect(config.allowedOrigins).toEqual(["http://show.local:5173", "https://plotforge-beta.vercel.app"]);
    expect(config.allowedTargetHosts).toEqual(["eos.local"]);
    expect(config.allowPublicTargets).toBe(false);
  });

  it("only treats loopback Host headers as local", () => {
    expect(isLoopbackHostHeader("127.0.0.1:8765")).toBe(true);
    expect(isLoopbackHostHeader("localhost:8765")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:8765")).toBe(true);
    expect(isLoopbackHostHeader("attacker.example:8765")).toBe(false);
    expect(isLoopbackHostHeader("")).toBe(false);
  });

  it("refuses to bind beyond loopback without the opt in flag", () => {
    expect(() => createOscRelayServer({ bindHost: "0.0.0.0", sendUdp: async () => 0 }))
      .toThrow(expect.objectContaining({ code: "public-bind" }));
  });
});

describe("OSC relay server", () => {
  it("sends an allowed route from an allowed page", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port);
    expect(client.header).toContain("101 Switching Protocols");

    client.send(ROUTE);
    const reply = await client.next();
    client.close();

    expect(reply).toEqual(expect.objectContaining({ ok: true, target: "192.168.1.40:8000" }));
    expect(relay.sent).toHaveLength(1);
    expect(relay.sent[0].host).toBe("192.168.1.40");
    expect(relay.sent[0].port).toBe(8000);
    expect(Buffer.compare(relay.sent[0].packet, Buffer.from(encodeOscMessage(ROUTE.address, ROUTE.args)))).toBe(0);
  });

  it("rejects a WebSocket from another website", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port, { origin: "https://evil.example" });
    expect(client.header).toContain("403 Forbidden");
    expect(relay.sent).toHaveLength(0);
    client.close();
  });

  it("rejects a WebSocket with no Origin header", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port, { origin: "" });
    expect(client.header).toContain("403 Forbidden");
    client.close();
  });

  it("rejects a rebound DNS name even with an allowed Origin", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port, { host: `rebind.example:${relay.port}` });
    expect(client.header).toContain("421");
    client.close();
  });

  it("refuses a public target and sends nothing", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port);
    client.send({ ...ROUTE, targetHost: "8.8.8.8", targetPort: 53 });
    const reply = await client.next();
    client.close();

    expect(reply).toEqual(expect.objectContaining({ ok: false, code: "public-target" }));
    expect(relay.sent).toHaveLength(0);
  });

  it("reports bad JSON without closing the connection", async () => {
    const relay = await startRelay();
    const client = await openWebSocket(relay.port);
    client.send("{not json");
    expect(await client.next()).toEqual(expect.objectContaining({ ok: false, code: "bad-json" }));
    client.send(ROUTE);
    expect(await client.next()).toEqual(expect.objectContaining({ ok: true }));
    client.close();
  });
});
