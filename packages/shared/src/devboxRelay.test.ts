// oxlint-disable effecttsgo/node-builtin-import -- Exercises raw TCP, HTTP, and WebSocket upgrade over Node sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";

import {
  FrameDecoder,
  FrameType,
  encodeFrame,
  normalizeRelayPublicUrl,
  startDevboxRelayAgent,
  startDevboxRelayServer,
  timingSafeSecretEquals,
} from "./devboxRelay.ts";

function listenHttpServer(handler: NodeHttp.RequestListener) {
  return new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>((resolve) => {
    const server = NodeHttp.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeHttpServer(server: NodeHttp.Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function httpGet(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
    const req = NodeHttp.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
  });
}

describe("devboxRelay", () => {
  it("encodes and decodes fragmented and coalesced frames", () => {
    const decoder = new FrameDecoder();
    const frameA = encodeFrame(FrameType.StreamData, 7, Buffer.from("hello"));
    const frameB = encodeFrame(FrameType.StreamEnd, 7);
    const combined = Buffer.concat([frameA, frameB]);

    const part1 = decoder.push(combined.subarray(0, 5));
    expect(part1).toHaveLength(0);

    const part2 = decoder.push(combined.subarray(5, 16));
    expect(part2).toHaveLength(0);

    const part3 = decoder.push(combined.subarray(16));
    expect(part3).toHaveLength(2);
    expect(part3[0]?.type).toBe(FrameType.StreamData);
    expect(part3[0]?.streamId).toBe(7);
    expect(part3[0]?.payload.toString("utf8")).toBe("hello");
    expect(part3[1]?.type).toBe(FrameType.StreamEnd);
    expect(part3[1]?.streamId).toBe(7);
    expect(part3[1]?.payload.byteLength).toBe(0);
  });

  it("normalizes public URLs and compares secrets in constant time", () => {
    expect(normalizeRelayPublicUrl("10.0.0.5:4773")).toBe("http://10.0.0.5:4773");
    expect(normalizeRelayPublicUrl("http://10.0.0.5:4773/pair?x=1#tok")).toBe(
      "http://10.0.0.5:4773",
    );
    expect(timingSafeSecretEquals("secret-abc", "secret-abc")).toBe(true);
    expect(timingSafeSecretEquals("secret-abc", "secret-abd")).toBe(false);
    expect(timingSafeSecretEquals("short", "longer-secret")).toBe(false);
  });

  it("forwards HTTP requests and preserves Host headers across the Devbox relay", async () => {
    const { server: localServer, port: localPort } = await listenHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          url: req.url,
          host: req.headers.host,
          dpop: req.headers.dpop ?? null,
        }),
      );
    });

    const relay = await startDevboxRelayServer({
      publicHost: "127.0.0.1",
      publicPort: 0,
      controlHost: "127.0.0.1",
      controlPort: 0,
      secret: "test-relay-secret",
    });

    const agent = startDevboxRelayAgent({
      relayHost: "127.0.0.1",
      controlPort: relay.controlPort,
      secret: "test-relay-secret",
      localPort,
    });

    try {
      const connected = await agent.waitUntilConnected(5_000);
      expect(connected.status).toBe("connected");
      expect(connected.publicUrl).toBe(`http://127.0.0.1:${relay.publicPort}`);

      const response = await httpGet(`${relay.publicUrl}/.well-known/t3/environment`, {
        dpop: "proof-token-123",
      });
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body) as {
        readonly url: string;
        readonly host: string;
        readonly dpop: string | null;
      };
      expect(body.url).toBe("/.well-known/t3/environment");
      expect(body.host).toBe(`127.0.0.1:${relay.publicPort}`);
      expect(body.dpop).toBe("proof-token-123");
    } finally {
      agent.stop();
      await relay.close();
      await closeHttpServer(localServer);
    }
  });

  it("supports bidirectional raw TCP/WebSocket upgrades through the relay", async () => {
    const { server: localServer, port: localPort } = await listenHttpServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    localServer.on("upgrade", (_req, socket) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n\r\n",
      );
      socket.on("data", (chunk) => {
        socket.write(Buffer.concat([Buffer.from("echo:"), chunk]));
      });
      socket.on("end", () => {
        socket.end();
      });
    });

    const relay = await startDevboxRelayServer({
      publicHost: "127.0.0.1",
      publicPort: 0,
      controlHost: "127.0.0.1",
      controlPort: 0,
      secret: "ws-secret",
    });

    const agent = startDevboxRelayAgent({
      relayHost: "127.0.0.1",
      controlPort: relay.controlPort,
      secret: "ws-secret",
      localPort,
    });

    try {
      await agent.waitUntilConnected(5_000);
      const echoed = await new Promise<string>((resolve, reject) => {
        const client = NodeNet.createConnection({ host: "127.0.0.1", port: relay.publicPort });
        let received = "";
        let upgraded = false;
        client.on("connect", () => {
          client.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${relay.publicPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
          );
        });
        client.on("data", (chunk) => {
          received += chunk.toString("utf8");
          if (!upgraded && received.includes("\r\n\r\n")) {
            upgraded = true;
            client.write("ping-over-relay");
            return;
          }
          if (received.includes("echo:ping-over-relay")) {
            client.destroy();
            resolve(received);
          }
        });
        client.on("error", reject);
      });

      expect(echoed).toContain("101 Switching Protocols");
      expect(echoed).toContain("echo:ping-over-relay");
    } finally {
      agent.stop();
      await relay.close();
      await closeHttpServer(localServer);
    }
  });

  it("rejects wrong secret and returns 503 when no agent is connected", async () => {
    const relay = await startDevboxRelayServer({
      publicHost: "127.0.0.1",
      publicPort: 0,
      controlHost: "127.0.0.1",
      controlPort: 0,
      secret: "correct-secret",
    });

    const badAgent = startDevboxRelayAgent({
      relayHost: "127.0.0.1",
      controlPort: relay.controlPort,
      secret: "wrong-secret",
      localPort: 1,
    });

    try {
      await expect(badAgent.waitUntilConnected(3_000)).rejects.toThrow(/Invalid relay secret/);
      expect(relay.isAgentConnected()).toBe(false);

      const response = await httpGet(`${relay.publicUrl}/.well-known/t3/environment`);
      expect(response.status).toBe(503);
    } finally {
      badAgent.stop();
      await relay.close();
    }
  });
});
