// oxlint-disable effecttsgo/node-builtin-import -- Raw TCP tunnel framing uses Node net/crypto primitives directly.
// oxlint-disable effecttsgo/global-timers -- Socket heartbeats and dial timeouts own their timer handles.
// oxlint-disable effecttsgo/global-date -- Raw TCP heartbeat timestamps and connection times run outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  DEVBOX_RELAY_DEFAULT_CONTROL_PORT,
  DEVBOX_RELAY_DEFAULT_PUBLIC_PORT,
  DEVBOX_RELAY_PROTOCOL_VERSION,
} from "@t3tools/contracts/devboxRelay";

const MAGIC = Buffer.from("T3RL", "ascii");
const HEADER_BYTES = 13;
const MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const LOCAL_DIAL_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_STREAMS = 512;

export const FrameType = {
  Hello: 0x01,
  HelloAck: 0x02,
  OpenStream: 0x03,
  StreamData: 0x04,
  StreamEnd: 0x05,
  StreamReset: 0x06,
  Ping: 0x07,
  Pong: 0x08,
} as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

export interface RelayFrame {
  readonly type: FrameType;
  readonly streamId: number;
  readonly payload: Buffer;
}

export interface HelloPayload {
  readonly version: number;
  readonly secret: string;
}

export interface HelloAckPayload {
  readonly ok: boolean;
  readonly publicUrl?: string;
  readonly error?: string;
}

export interface OpenStreamPayload {
  readonly remoteAddress?: string;
}

export function encodeFrame(
  type: FrameType,
  streamId: number,
  payload: Buffer = Buffer.alloc(0),
): Buffer {
  if (payload.byteLength > MAX_FRAME_PAYLOAD_BYTES) {
    throw new Error(`Relay frame payload exceeds maximum (${payload.byteLength} bytes).`);
  }
  const buf = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  MAGIC.copy(buf, 0);
  buf.writeUInt8(type, 4);
  buf.writeUInt32BE(streamId >>> 0, 5);
  buf.writeUInt32BE(payload.byteLength >>> 0, 9);
  if (payload.byteLength > 0) {
    payload.copy(buf, HEADER_BYTES);
  }
  return buf;
}

function encodeJsonFrame(type: FrameType, streamId: number, value: unknown): Buffer {
  return encodeFrame(type, streamId, Buffer.from(JSON.stringify(value), "utf8"));
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ReadonlyArray<RelayFrame> {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: RelayFrame[] = [];

    while (this.buffer.byteLength >= HEADER_BYTES) {
      if (
        this.buffer[0] !== MAGIC[0] ||
        this.buffer[1] !== MAGIC[1] ||
        this.buffer[2] !== MAGIC[2] ||
        this.buffer[3] !== MAGIC[3]
      ) {
        throw new Error("Invalid Devbox relay frame magic header.");
      }

      const type = this.buffer.readUInt8(4) as FrameType;
      const streamId = this.buffer.readUInt32BE(5);
      const length = this.buffer.readUInt32BE(9);
      if (length > MAX_FRAME_PAYLOAD_BYTES) {
        throw new Error(`Devbox relay frame exceeds max size (${length} bytes).`);
      }

      const total = HEADER_BYTES + length;
      if (this.buffer.byteLength < total) {
        break;
      }

      const payload =
        length === 0 ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(HEADER_BYTES, total));
      this.buffer = this.buffer.subarray(total);
      frames.push({ type, streamId, payload });
    }

    return frames;
  }
}

export function normalizeRelayPublicUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed) ? trimmed : `http://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Relay public URL must use http:// or https:// (got ${url.protocol}).`);
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/u, "");
}

export function timingSafeSecretEquals(expected: string, candidate: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const candidateBuf = Buffer.from(candidate, "utf8");
  if (expectedBuf.byteLength !== candidateBuf.byteLength) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(expectedBuf, candidateBuf);
}

export function generateRelaySecret(): string {
  return NodeCrypto.randomBytes(24).toString("base64url");
}

function isUsableNonLoopbackIpv4(address: string): boolean {
  if (!NodeNet.isIPv4(address)) return false;
  if (address.startsWith("127.") || address.startsWith("169.254.")) return false;
  return true;
}

export function detectRelayAdvertiseHost(): string {
  const interfaces = NodeOS.networkInterfaces();
  const candidates: Array<{ readonly name: string; readonly address: string }> = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === "IPv4" && isUsableNonLoopbackIpv4(entry.address)) {
        candidates.push({ name, address: entry.address });
      }
    }
  }
  const preferred =
    candidates.find(
      ({ name }) =>
        !/^(docker|br-|veth|virbr|cni|flannel|cali|kube|lo|utun|tun|tap|wg)/iu.test(name),
    ) ?? candidates[0];
  return preferred?.address ?? "127.0.0.1";
}

export interface DevboxRelayServerOptions {
  readonly publicHost?: string;
  readonly publicPort?: number;
  readonly controlHost?: string;
  readonly controlPort?: number;
  readonly secret: string;
  readonly publicUrl?: string;
  readonly onLog?: (message: string) => void;
}

export interface RunningDevboxRelayServer {
  readonly publicPort: number;
  readonly controlPort: number;
  readonly publicUrl: string;
  readonly secret: string;
  readonly isAgentConnected: () => boolean;
  readonly close: () => Promise<void>;
}

/** Devbox-side TCP relay: accepts one authenticated macOS agent and forwards client streams unmodified. */
export async function startDevboxRelayServer(
  options: DevboxRelayServerOptions,
): Promise<RunningDevboxRelayServer> {
  const secret = options.secret.trim();
  if (secret.length === 0) {
    throw new Error("Devbox relay server requires a non-empty --secret.");
  }

  const publicBindHost = options.publicHost?.trim() || "0.0.0.0";
  const publicRequestedPort = options.publicPort ?? DEVBOX_RELAY_DEFAULT_PUBLIC_PORT;
  const controlBindHost = options.controlHost?.trim() || "0.0.0.0";
  const controlRequestedPort = options.controlPort ?? DEVBOX_RELAY_DEFAULT_CONTROL_PORT;
  const log = options.onLog ?? (() => {});

  interface ActiveAgent {
    readonly socket: NodeNet.Socket;
    readonly streams: Map<number, NodeNet.Socket>;
    readonly heartbeatTimer: ReturnType<typeof setInterval>;
    lastActivityMs: number;
  }

  let activeAgent: ActiveAgent | null = null;
  const openControlSockets = new Set<NodeNet.Socket>();
  const openPublicSockets = new Set<NodeNet.Socket>();
  let nextStreamId = 1;
  let resolvedPublicUrl = "";

  const teardownAgent = (agent: ActiveAgent, reason: string) => {
    clearInterval(agent.heartbeatTimer);
    if (activeAgent === agent) {
      activeAgent = null;
      log(`macOS agent disconnected (${reason}).`);
    }
    for (const clientSocket of agent.streams.values()) {
      clientSocket.destroy();
    }
    agent.streams.clear();
    if (!agent.socket.destroyed) {
      agent.socket.destroy();
    }
  };

  const controlServer = NodeNet.createServer((agentSocket) => {
    openControlSockets.add(agentSocket);
    agentSocket.setNoDelay(true);
    const decoder = new FrameDecoder();
    let authedAgent: ActiveAgent | null = null;

    const handshakeTimer = setTimeout(() => {
      if (authedAgent === null && !agentSocket.destroyed) {
        log("Rejected unauthenticated control connection (handshake timeout).");
        agentSocket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);

    const rejectHandshake = (error: string) => {
      clearTimeout(handshakeTimer);
      agentSocket.end(
        encodeJsonFrame(FrameType.HelloAck, 0, {
          ok: false,
          error,
        } satisfies HelloAckPayload),
        () => {
          agentSocket.destroy();
        },
      );
    };

    agentSocket.on("data", (chunk: Buffer) => {
      let frames: ReadonlyArray<RelayFrame>;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        clearTimeout(handshakeTimer);
        const message = error instanceof Error ? error.message : String(error);
        if (authedAgent) {
          teardownAgent(authedAgent, `protocol error: ${message}`);
        } else {
          agentSocket.destroy();
        }
        return;
      }

      for (const frame of frames) {
        if (authedAgent === null) {
          if (frame.type !== FrameType.Hello) {
            rejectHandshake("Expected Hello frame first.");
            return;
          }

          let hello: Partial<HelloPayload>;
          try {
            hello = JSON.parse(frame.payload.toString("utf8")) as Partial<HelloPayload>;
          } catch {
            rejectHandshake("Malformed Hello payload.");
            return;
          }

          if (hello.version !== DEVBOX_RELAY_PROTOCOL_VERSION) {
            rejectHandshake(`Unsupported protocol version ${String(hello.version)}.`);
            return;
          }

          if (typeof hello.secret !== "string" || !timingSafeSecretEquals(secret, hello.secret)) {
            log(
              `Rejected control connection from ${agentSocket.remoteAddress ?? "unknown"}: invalid secret.`,
            );
            rejectHandshake("Invalid relay secret.");
            return;
          }

          clearTimeout(handshakeTimer);
          if (activeAgent !== null) {
            teardownAgent(activeAgent, "replaced by new agent connection");
          }

          const streams = new Map<number, NodeNet.Socket>();
          const agent: ActiveAgent = {
            socket: agentSocket,
            streams,
            lastActivityMs: Date.now(),
            heartbeatTimer: setInterval(() => {
              if (Date.now() - agent.lastActivityMs > HEARTBEAT_TIMEOUT_MS) {
                teardownAgent(agent, "heartbeat timeout");
                return;
              }
              if (!agent.socket.destroyed) {
                agent.socket.write(encodeFrame(FrameType.Ping, 0));
              }
            }, HEARTBEAT_INTERVAL_MS),
          };
          authedAgent = agent;
          activeAgent = agent;
          agentSocket.write(
            encodeJsonFrame(FrameType.HelloAck, 0, {
              ok: true,
              publicUrl: resolvedPublicUrl,
            } satisfies HelloAckPayload),
          );
          log(`macOS agent connected from ${agentSocket.remoteAddress ?? "unknown"}.`);
          continue;
        }

        authedAgent.lastActivityMs = Date.now();
        switch (frame.type) {
          case FrameType.Ping:
            authedAgent.socket.write(encodeFrame(FrameType.Pong, 0));
            break;
          case FrameType.Pong:
            break;
          case FrameType.StreamData: {
            const clientSocket = authedAgent.streams.get(frame.streamId);
            if (clientSocket && !clientSocket.destroyed) {
              clientSocket.write(frame.payload);
            }
            break;
          }
          case FrameType.StreamEnd: {
            const clientSocket = authedAgent.streams.get(frame.streamId);
            if (clientSocket && !clientSocket.destroyed) {
              clientSocket.end();
            }
            break;
          }
          case FrameType.StreamReset: {
            const clientSocket = authedAgent.streams.get(frame.streamId);
            if (clientSocket) {
              authedAgent.streams.delete(frame.streamId);
              clientSocket.destroy();
            }
            break;
          }
          default:
            break;
        }
      }
    });

    agentSocket.on("close", () => {
      openControlSockets.delete(agentSocket);
      clearTimeout(handshakeTimer);
      if (authedAgent) {
        teardownAgent(authedAgent, "socket closed");
      }
    });
    agentSocket.on("error", (error) => {
      openControlSockets.delete(agentSocket);
      clearTimeout(handshakeTimer);
      if (authedAgent) {
        teardownAgent(authedAgent, error.message);
      } else {
        agentSocket.destroy();
      }
    });
  });

  const publicServer = NodeNet.createServer((clientSocket) => {
    openPublicSockets.add(clientSocket);
    clientSocket.once("close", () => {
      openPublicSockets.delete(clientSocket);
    });
    clientSocket.setNoDelay(true);
    const agent = activeAgent;
    if (agent === null || agent.socket.destroyed) {
      // Return a clear HTTP 503 if the client speaks HTTP; drain briefly so clients don't get TCP RST before reading.
      clientSocket.once("data", () => {
        clientSocket.end(
          "HTTP/1.1 503 Service Unavailable\r\n" +
            "Content-Type: text/plain; charset=utf-8\r\n" +
            "Connection: close\r\n\r\n" +
            "T3 Code macOS host is not connected to this Devbox relay.\n",
        );
      });
      clientSocket.setTimeout(2_000, () => {
        clientSocket.destroy();
      });
      return;
    }

    if (agent.streams.size >= MAX_CONCURRENT_STREAMS) {
      clientSocket.destroy();
      return;
    }

    const streamId = nextStreamId++;
    if (nextStreamId > 0x7fffffff) {
      nextStreamId = 1;
    }
    agent.streams.set(streamId, clientSocket);
    let clientEnded = false;

    const openPayload: OpenStreamPayload = clientSocket.remoteAddress
      ? { remoteAddress: clientSocket.remoteAddress }
      : {};
    agent.socket.write(encodeJsonFrame(FrameType.OpenStream, streamId, openPayload));

    clientSocket.on("data", (chunk: Buffer) => {
      if (agent.socket.destroyed) {
        clientSocket.destroy();
        return;
      }
      // Split large chunks so every frame stays well below MAX_FRAME_PAYLOAD_BYTES.
      const maxChunk = 256 * 1024;
      for (let offset = 0; offset < chunk.byteLength; offset += maxChunk) {
        const slice =
          offset === 0 && chunk.byteLength <= maxChunk
            ? chunk
            : chunk.subarray(offset, Math.min(offset + maxChunk, chunk.byteLength));
        agent.socket.write(encodeFrame(FrameType.StreamData, streamId, slice));
      }
    });

    clientSocket.on("end", () => {
      clientEnded = true;
      if (!agent.socket.destroyed) {
        agent.socket.write(encodeFrame(FrameType.StreamEnd, streamId));
      }
    });

    clientSocket.on("close", (hadError) => {
      const removed = agent.streams.delete(streamId);
      if (removed && (hadError || !clientEnded) && !agent.socket.destroyed) {
        agent.socket.write(encodeFrame(FrameType.StreamReset, streamId));
      }
    });

    clientSocket.on("error", () => {
      const removed = agent.streams.delete(streamId);
      if (removed && !agent.socket.destroyed) {
        agent.socket.write(encodeFrame(FrameType.StreamReset, streamId));
      }
      clientSocket.destroy();
    });
  });

  const listenServer = (server: NodeNet.Server, port: number, host: string) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        if (addr === null || typeof addr === "string") {
          reject(new Error("Relay server did not bind a TCP port."));
          return;
        }
        resolve(addr.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });

  let actualControlPort: number;
  let actualPublicPort: number;
  try {
    actualControlPort = await listenServer(controlServer, controlRequestedPort, controlBindHost);
    actualPublicPort = await listenServer(publicServer, publicRequestedPort, publicBindHost);
  } catch (error) {
    controlServer.close();
    publicServer.close();
    throw error;
  }

  const advertiseHost =
    publicBindHost !== "0.0.0.0" && publicBindHost !== "::"
      ? publicBindHost
      : detectRelayAdvertiseHost();
  resolvedPublicUrl = options.publicUrl?.trim()
    ? normalizeRelayPublicUrl(options.publicUrl)
    : `http://${advertiseHost}:${actualPublicPort}`;

  const closeServer = (server: NodeNet.Server) =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return {
    publicPort: actualPublicPort,
    controlPort: actualControlPort,
    publicUrl: resolvedPublicUrl,
    secret,
    isAgentConnected: () => activeAgent !== null && !activeAgent.socket.destroyed,
    close: async () => {
      if (activeAgent !== null) {
        teardownAgent(activeAgent, "relay server shutting down");
      }
      for (const sock of openPublicSockets) {
        sock.destroy();
      }
      openPublicSockets.clear();
      for (const sock of openControlSockets) {
        sock.destroy();
      }
      openControlSockets.clear();
      await Promise.all([closeServer(publicServer), closeServer(controlServer)]);
    },
  };
}

export interface DevboxRelayAgentState {
  readonly status: "connecting" | "connected" | "error";
  readonly publicUrl: string | null;
  readonly error: string | null;
  readonly connectedAt: string | null;
}

export interface DevboxRelayAgentOptions {
  readonly relayHost: string;
  readonly controlPort: number;
  readonly secret: string;
  readonly localHost?: string;
  readonly localPort: number;
  readonly publicUrlOverride?: string | null;
  readonly onStateChange?: (state: DevboxRelayAgentState) => void;
  readonly onLog?: (message: string) => void;
}

export interface DevboxRelayAgentHandle {
  readonly getState: () => DevboxRelayAgentState;
  readonly waitUntilConnected: (timeoutMs?: number) => Promise<DevboxRelayAgentState>;
  readonly stop: () => void;
}

/** macOS-side outbound tunnel agent: dials the Devbox relay and proxies streams to the local server. */
export function startDevboxRelayAgent(options: DevboxRelayAgentOptions): DevboxRelayAgentHandle {
  const localHost = options.localHost?.trim() || "127.0.0.1";
  const localPort = options.localPort;
  const relayHost = options.relayHost.trim();
  const controlPort = options.controlPort;
  const secret = options.secret.trim();
  const overrideUrl = options.publicUrlOverride?.trim()
    ? normalizeRelayPublicUrl(options.publicUrlOverride)
    : null;
  const log = options.onLog ?? (() => {});

  let stopped = false;
  let fatalAuthMessage: string | null = null;
  let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSocket: NodeNet.Socket | null = null;
  let activeHeartbeat: ReturnType<typeof setInterval> | null = null;
  const activeStreams = new Map<number, NodeNet.Socket>();

  let state: DevboxRelayAgentState = {
    status: "connecting",
    publicUrl: overrideUrl,
    error: null,
    connectedAt: null,
  };

  const waiters = new Set<{
    readonly resolve: (value: DevboxRelayAgentState) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();

  const updateState = (next: DevboxRelayAgentState) => {
    state = next;
    options.onStateChange?.(next);
    if (next.status === "connected") {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(next);
      }
      waiters.clear();
    }
  };

  const cleanupStreams = () => {
    for (const sock of activeStreams.values()) {
      sock.destroy();
    }
    activeStreams.clear();
  };

  const scheduleReconnect = (reason: string) => {
    if (stopped) return;
    if (reconnectTimer !== null) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
    log(`Devbox relay disconnected (${reason}); reconnecting in ${delay}ms.`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (stopped) return;
    updateState({
      status: state.error ? "error" : "connecting",
      publicUrl: state.publicUrl ?? overrideUrl,
      error: state.error,
      connectedAt: null,
    });

    const socket = NodeNet.createConnection({ host: relayHost, port: controlPort });
    socket.setNoDelay(true);
    activeSocket = socket;

    const decoder = new FrameDecoder();
    let handshaked = false;
    let lastActivityMs = Date.now();
    let fatalAuthError: string | null = null;

    const handshakeTimer = setTimeout(() => {
      if (!handshaked && !socket.destroyed) {
        updateState({
          status: "error",
          publicUrl: overrideUrl,
          error: `Timed out waiting for Devbox relay handshake (${relayHost}:${controlPort}).`,
          connectedAt: null,
        });
        socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);

    socket.on("connect", () => {
      socket.write(
        encodeJsonFrame(FrameType.Hello, 0, {
          version: DEVBOX_RELAY_PROTOCOL_VERSION,
          secret,
        } satisfies HelloPayload),
      );
    });

    socket.on("data", (chunk: Buffer) => {
      let frames: ReadonlyArray<RelayFrame>;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        updateState({
          status: "error",
          publicUrl: overrideUrl,
          error: message,
          connectedAt: null,
        });
        socket.destroy();
        return;
      }

      lastActivityMs = Date.now();
      for (const frame of frames) {
        if (!handshaked) {
          if (frame.type !== FrameType.HelloAck) {
            updateState({
              status: "error",
              publicUrl: overrideUrl,
              error: "Unexpected frame before Devbox relay handshake completed.",
              connectedAt: null,
            });
            socket.destroy();
            return;
          }
          clearTimeout(handshakeTimer);

          let ack: Partial<HelloAckPayload>;
          try {
            ack = JSON.parse(frame.payload.toString("utf8")) as Partial<HelloAckPayload>;
          } catch {
            updateState({
              status: "error",
              publicUrl: overrideUrl,
              error: "Malformed handshake response from Devbox relay.",
              connectedAt: null,
            });
            socket.destroy();
            return;
          }

          if (!ack.ok) {
            fatalAuthError = ack.error || "Devbox relay rejected connection.";
            fatalAuthMessage = fatalAuthError;
            updateState({
              status: "error",
              publicUrl: overrideUrl,
              error: fatalAuthError,
              connectedAt: null,
            });
            for (const waiter of waiters) {
              clearTimeout(waiter.timer);
              waiter.reject(new Error(fatalAuthError));
            }
            waiters.clear();
            socket.destroy();
            return;
          }

          handshaked = true;
          reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
          const resolvedUrl =
            overrideUrl ??
            (typeof ack.publicUrl === "string" && ack.publicUrl.trim().length > 0
              ? normalizeRelayPublicUrl(ack.publicUrl)
              : null);
          updateState({
            status: "connected",
            publicUrl: resolvedUrl,
            error: null,
            connectedAt: new Date().toISOString(),
          });
          log(
            `Connected to Devbox relay at ${relayHost}:${controlPort} (public: ${resolvedUrl ?? "unknown"}).`,
          );

          activeHeartbeat = setInterval(() => {
            if (Date.now() - lastActivityMs > HEARTBEAT_TIMEOUT_MS) {
              socket.destroy();
              return;
            }
            if (!socket.destroyed) {
              socket.write(encodeFrame(FrameType.Ping, 0));
            }
          }, HEARTBEAT_INTERVAL_MS);
          continue;
        }

        switch (frame.type) {
          case FrameType.Ping:
            socket.write(encodeFrame(FrameType.Pong, 0));
            break;
          case FrameType.Pong:
            break;
          case FrameType.OpenStream: {
            const streamId = frame.streamId;
            const localSocket = NodeNet.createConnection({
              host: localHost,
              port: localPort,
              timeout: LOCAL_DIAL_TIMEOUT_MS,
            });
            localSocket.setNoDelay(true);
            activeStreams.set(streamId, localSocket);

            localSocket.once("connect", () => {
              localSocket.setTimeout(0);
            });

            localSocket.on("data", (data: Buffer) => {
              if (socket.destroyed) {
                localSocket.destroy();
                return;
              }
              const maxChunk = 256 * 1024;
              for (let offset = 0; offset < data.byteLength; offset += maxChunk) {
                const slice =
                  offset === 0 && data.byteLength <= maxChunk
                    ? data
                    : data.subarray(offset, Math.min(offset + maxChunk, data.byteLength));
                socket.write(encodeFrame(FrameType.StreamData, streamId, slice));
              }
            });

            let localEnded = false;
            localSocket.on("end", () => {
              localEnded = true;
              if (!socket.destroyed) {
                socket.write(encodeFrame(FrameType.StreamEnd, streamId));
              }
            });

            localSocket.on("timeout", () => {
              activeStreams.delete(streamId);
              localSocket.destroy();
              if (!socket.destroyed) {
                socket.write(encodeFrame(FrameType.StreamReset, streamId));
              }
            });

            localSocket.on("error", () => {
              activeStreams.delete(streamId);
              localSocket.destroy();
              if (!socket.destroyed) {
                socket.write(encodeFrame(FrameType.StreamReset, streamId));
              }
            });

            localSocket.on("close", (hadError) => {
              const removed = activeStreams.delete(streamId);
              if (removed && (hadError || !localEnded) && !socket.destroyed) {
                socket.write(encodeFrame(FrameType.StreamReset, streamId));
              }
            });
            break;
          }
          case FrameType.StreamData: {
            const localSocket = activeStreams.get(frame.streamId);
            if (localSocket && !localSocket.destroyed) {
              localSocket.write(frame.payload);
            }
            break;
          }
          case FrameType.StreamEnd: {
            const localSocket = activeStreams.get(frame.streamId);
            if (localSocket && !localSocket.destroyed) {
              localSocket.end();
            }
            break;
          }
          case FrameType.StreamReset: {
            const localSocket = activeStreams.get(frame.streamId);
            if (localSocket) {
              activeStreams.delete(frame.streamId);
              localSocket.destroy();
            }
            break;
          }
          default:
            break;
        }
      }
    });

    socket.on("error", (error) => {
      clearTimeout(handshakeTimer);
      if (stopped) return;
      if (fatalAuthError === null) {
        updateState({
          status: "error",
          publicUrl: overrideUrl,
          error: error.message || `Failed to connect to ${relayHost}:${controlPort}.`,
          connectedAt: null,
        });
      }
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      if (activeHeartbeat !== null) {
        clearInterval(activeHeartbeat);
        activeHeartbeat = null;
      }
      if (activeSocket === socket) {
        activeSocket = null;
      }
      cleanupStreams();
      if (stopped) return;
      if (fatalAuthError !== null) {
        // Don't hammer the relay with an invalid secret; surface the error until config changes.
        return;
      }
      scheduleReconnect(state.error ?? "connection closed");
    });
  };

  connect();

  return {
    getState: () => state,
    waitUntilConnected: (timeoutMs = HANDSHAKE_TIMEOUT_MS) => {
      if (state.status === "connected") {
        return Promise.resolve(state);
      }
      if (fatalAuthMessage !== null) {
        return Promise.reject(new Error(fatalAuthMessage));
      }
      return new Promise<DevboxRelayAgentState>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(entry);
          reject(
            new Error(
              state.error ?? `Timed out connecting to Devbox relay at ${relayHost}:${controlPort}.`,
            ),
          );
        }, timeoutMs);
        const entry = { resolve, reject, timer };
        waiters.add(entry);
      });
    },
    stop: () => {
      stopped = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeHeartbeat !== null) {
        clearInterval(activeHeartbeat);
        activeHeartbeat = null;
      }
      cleanupStreams();
      if (activeSocket !== null) {
        activeSocket.destroy();
        activeSocket = null;
      }
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Devbox relay agent stopped."));
      }
      waiters.clear();
    },
  };
}
