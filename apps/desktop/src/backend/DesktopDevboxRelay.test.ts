// oxlint-disable effecttsgo/node-builtin-import -- Integration test binds a local loopback HTTP backend.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { startDevboxRelayServer } from "@t3tools/shared/devboxRelay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopDevboxRelay from "./DesktopDevboxRelay.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

function layerEnvironmentFor(baseDir: string) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
      ),
    ),
  );
}

function makeTestLayer(input: {
  readonly baseDir: string;
  readonly managedPolicyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
}) {
  const layerEnv = layerEnvironmentFor(input.baseDir);
  const layerFoundation = Layer.mergeAll(
    DesktopAppSettings.layer,
    input.managedPolicyLayer ?? DesktopManagedPolicy.layerTest(),
    Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
      read: Effect.succeed({}),
    }),
    NodeHttpClient.layerUndici,
    DesktopConfig.layerTest({ T3CODE_HOME: input.baseDir }),
  ).pipe(
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(NodeFileSystem.layer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
  const layerRelay = DesktopDevboxRelay.layer.pipe(Layer.provideMerge(layerFoundation));
  return DesktopServerExposure.layer.pipe(Layer.provideMerge(layerRelay));
}

describe("DesktopDevboxRelay", () => {
  it.live(
    "connects to a Devbox relay, forwards HTTP traffic, and advertises the endpoint in local-only mode",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-devbox-relay-" });

          const localBackend = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                  (resolve) => {
                    const server = NodeHttp.createServer((req, res) => {
                      res.writeHead(200, { "content-type": "application/json" });
                      res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
                    });
                    server.listen(0, "127.0.0.1", () => {
                      const address = server.address();
                      if (!address || typeof address === "string")
                        throw new Error("Expected TCP port");
                      resolve({ server, port: address.port });
                    });
                  },
                ),
            ),
            ({ server }) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    server.close(() => resolve());
                    server.closeAllConnections();
                  }),
              ),
          );

          const relayServer = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startDevboxRelayServer({
                publicHost: "127.0.0.1",
                publicPort: 0,
                controlHost: "127.0.0.1",
                controlPort: 0,
                secret: "desktop-relay-secret",
              }),
            ),
            (running) => Effect.promise(() => running.close()),
          );

          yield* Effect.gen(function* () {
            const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
            const devboxRelay = yield* DesktopDevboxRelay.DesktopDevboxRelay;

            yield* serverExposure.configureFromSettings({ port: localBackend.port });
            yield* devboxRelay.configureLocalTarget({ localPort: localBackend.port });

            const connectedWaiter = devboxRelay.statusChanges.pipe(
              Stream.filter((status) => status.status === "connected"),
              Stream.runHead,
            );

            yield* devboxRelay.setConfig({
              enabled: true,
              relayHost: "127.0.0.1",
              controlPort: relayServer.controlPort,
              secret: "desktop-relay-secret",
              publicUrl: null,
            });

            const connected = yield* connectedWaiter;
            if (!Option.isSome(connected)) {
              return assert.fail("Expected Devbox relay to reach connected status.");
            }
            expect(connected.value.publicUrl).toBe(relayServer.publicUrl);

            const endpoints = yield* serverExposure.getAdvertisedEndpoints;
            const relayEndpoint = endpoints.find((endpoint) =>
              endpoint.id.startsWith("devbox-relay:"),
            );
            assert.isDefined(relayEndpoint);
            expect(relayEndpoint.httpBaseUrl).toBe(`${relayServer.publicUrl}/`);
            expect(relayEndpoint.status).toBe("available");
            expect(relayEndpoint.isDefault).toBe(true);

            const response = yield* HttpClient.get(`${relayServer.publicUrl}/ping`);
            expect(response.status).toBe(200);
            const json = (yield* response.json) as {
              readonly ok: boolean;
              readonly path: string;
              readonly host: string;
            };
            expect(json.ok).toBe(true);
            expect(json.path).toBe("/ping");
            expect(json.host).toBe(`127.0.0.1:${relayServer.publicPort}`);

            const disabled = yield* devboxRelay.setConfig({
              enabled: false,
              relayHost: "127.0.0.1",
              controlPort: relayServer.controlPort,
              secret: "desktop-relay-secret",
              publicUrl: null,
            });
            expect(disabled.status).toBe("disabled");
            const afterEndpoints = yield* serverExposure.getAdvertisedEndpoints;
            expect(afterEndpoints.some((endpoint) => endpoint.id.startsWith("devbox-relay:"))).toBe(
              false,
            );
          }).pipe(Effect.provide(makeTestLayer({ baseDir })));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("rejects invalid Devbox relay configuration", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-devbox-invalid-" });

        yield* Effect.gen(function* () {
          const devboxRelay = yield* DesktopDevboxRelay.DesktopDevboxRelay;
          const missingHost = yield* devboxRelay
            .setConfig({
              enabled: true,
              relayHost: "",
              controlPort: 4774,
              secret: "secret",
              publicUrl: null,
            })
            .pipe(Effect.flip);
          expect(missingHost._tag).toBe("DesktopDevboxRelayValidationError");

          const badPublicUrl = yield* devboxRelay
            .setConfig({
              enabled: true,
              relayHost: "10.0.0.2",
              controlPort: 4774,
              secret: "secret",
              publicUrl: "ftp://10.0.0.2:4773",
            })
            .pipe(Effect.flip);
          expect(badPublicUrl._tag).toBe("DesktopDevboxRelayValidationError");
        }).pipe(Effect.provide(makeTestLayer({ baseDir })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
