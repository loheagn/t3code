import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { PortSchema } from "@t3tools/contracts/baseSchemas";
import {
  DEVBOX_RELAY_DEFAULT_CONTROL_PORT,
  DEVBOX_RELAY_DEFAULT_PUBLIC_PORT,
} from "@t3tools/contracts/devboxRelay";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  detectRelayAdvertiseHost,
  generateRelaySecret,
  normalizeRelayPublicUrl,
  startDevboxRelayAgent,
  startDevboxRelayServer,
} from "@t3tools/shared/devboxRelay";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { buildPairingUrl } from "../startupAccess.ts";
import { authScopesFlag } from "./authScopes.ts";
import { baseDirFlag, DurationFromString } from "./config.ts";
import { hostShellWord } from "./invocation.ts";
import {
  IncompatibleServerProtocolError,
  InvalidRelayUrlError,
  discoverPairTarget,
  formatPairOutput,
  makePairServerConfig,
  mintPairingLink,
} from "./pair.ts";

export class DevboxRelayServerStartError extends Schema.TaggedError<DevboxRelayServerStartError>()(
  "DevboxRelayServerStartError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Failed to start Devbox relay server: ${detail}`;
  }
}

export class DevboxRelayConnectError extends Schema.TaggedError<DevboxRelayConnectError>()(
  "DevboxRelayConnectError",
  { relayHost: Schema.String, controlPort: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Failed to connect to Devbox relay at ${this.relayHost}:${this.controlPort}: ${detail}`;
  }
}

export class DevboxRelayPublicUrlMissingError extends Schema.TaggedError<DevboxRelayPublicUrlMissingError>()(
  "DevboxRelayPublicUrlMissingError",
  {},
) {
  override get message(): string {
    return "Devbox relay did not advertise a public URL. Pass --public-url explicitly.";
  }
}

const publicHostFlag = Flag.String("public-host").pipe(
  Flag.withDescription("Bind address for incoming client HTTP/WebSocket traffic."),
  Flag.withDefault("0.0.0.0"),
);

const publicPortFlag = Flag.Int("public-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("TCP port for incoming client HTTP/WebSocket traffic (iPhone / Web)."),
  Flag.withDefault(DEVBOX_RELAY_DEFAULT_PUBLIC_PORT),
);

const controlHostFlag = Flag.String("control-host").pipe(
  Flag.withDescription("Bind address for the macOS T3 Code control tunnel."),
  Flag.withDefault("0.0.0.0"),
);

const controlPortFlag = Flag.Int("control-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("TCP port for the outbound control tunnel from macOS T3 Code."),
  Flag.withDefault(DEVBOX_RELAY_DEFAULT_CONTROL_PORT),
);

const optionalSecretFlag = Flag.String("secret").pipe(
  Flag.withDescription(
    "Shared secret authenticating the macOS T3 Code agent. Generated randomly when omitted.",
  ),
  Flag.optional,
);

const optionalPublicUrlFlag = Flag.String("public-url").pipe(
  Flag.withDescription(
    "Public URL advertised to clients (for example `http://10.0.0.5:4773`). Defaults to the detected host IP and public port.",
  ),
  Flag.optional,
);

const runRelayServe = Effect.fn("cli.relay.serve")(function* (flags: {
  readonly publicHost: string;
  readonly publicPort: number;
  readonly controlHost: string;
  readonly controlPort: number;
  readonly secret: Option.Option<string>;
  readonly publicUrl: Option.Option<string>;
}) {
  const secret = Option.getOrElse(flags.secret, () => generateRelaySecret());
  const publicUrl = Option.getOrUndefined(flags.publicUrl);
  if (publicUrl !== undefined) {
    yield* Effect.try({
      try: () => normalizeRelayPublicUrl(publicUrl),
      catch: (cause) => new InvalidRelayUrlError({ url: publicUrl, cause }),
    });
  }

  const server = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        startDevboxRelayServer({
          publicHost: flags.publicHost,
          publicPort: flags.publicPort,
          controlHost: flags.controlHost,
          controlPort: flags.controlPort,
          secret,
          ...(publicUrl ? { publicUrl } : {}),
          onLog: (line) => {
            process.stderr.write(`[t3-relay] ${line}\n`);
          },
        }),
      catch: (cause) => new DevboxRelayServerStartError({ cause }),
    }),
    (running) => Effect.promise(() => running.close()),
  );

  const advertiseHost =
    flags.controlHost !== "0.0.0.0" && flags.controlHost !== "::"
      ? flags.controlHost
      : detectRelayAdvertiseHost();

  yield* Console.log(
    [
      "T3 Code Devbox relay is running.",
      "",
      `  Public URL (iPhone / clients): ${server.publicUrl}`,
      `  Control tunnel (macOS host):   ${advertiseHost}:${server.controlPort}`,
      `  Shared secret:                 ${server.secret}`,
      "",
      "Connect your macOS T3 Code in Desktop Settings -> Sharing & access -> Devbox relay,",
      "or run on macOS:",
      `  t3 relay connect --host ${advertiseHost} --control-port ${server.controlPort} --secret ${server.secret}`,
      "",
      "Press Ctrl+C to stop.",
    ].join("\n"),
  );

  return yield* Effect.never;
});

const relayServeCommand = Command.make("serve", {
  publicHost: publicHostFlag,
  publicPort: publicPortFlag,
  controlHost: controlHostFlag,
  controlPort: controlPortFlag,
  secret: optionalSecretFlag,
  publicUrl: optionalPublicUrlFlag,
}).pipe(
  Command.withDescription("Run the standalone Devbox relay server for iPhone <-> macOS pairing."),
  Command.withHandler(runRelayServe),
);

const relayConnectHostFlag = Flag.String("host").pipe(
  Flag.withDescription("Devbox relay host IP or hostname."),
);

const relayConnectSecretFlag = Flag.String("secret").pipe(
  Flag.withDescription("Shared secret printed by `t3 relay serve` on the Devbox."),
);

const relayConnectPairFlag = Flag.Boolean("pair").pipe(
  Flag.withDescription("Mint a pairing token and print a QR code after connecting."),
  Flag.withDefault(true),
);

const relayConnectTtlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(DurationFromString),
  Flag.withDescription("Pairing token TTL when --pair is enabled. Defaults to 5 minutes."),
  Flag.optional,
);

const relayConnectLabelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional label for the minted pairing link."),
  Flag.optional,
);

const relayConnectCommand = Command.make("connect", {
  host: relayConnectHostFlag,
  controlPort: controlPortFlag,
  secret: relayConnectSecretFlag,
  publicUrl: optionalPublicUrlFlag,
  baseDir: baseDirFlag,
  pair: relayConnectPairFlag,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: relayConnectTtlFlag,
  label: relayConnectLabelFlag,
}).pipe(
  Command.withDescription(
    "Connect this running macOS T3 Code server to a Devbox relay and print an iPhone pairing QR code.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
      if (!ManagedLimits.allowsRemoteClients(policy)) {
        return yield* ManagedLimits.refuseRemoteClients(
          policy,
          "so Devbox relay connections cannot be opened",
        );
      }

      const cliLogLevel = yield* GlobalFlag.LogLevel;
      const logLevel = Option.getOrElse(cliLogLevel, () => "Warn" as const);
      const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
      const target = yield* discoverPairTarget(explicitBaseDir);

      const serverProtocolVersion = target.descriptor.orchestrationProtocolVersion ?? 1;
      if (serverProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION) {
        const platform = yield* HostProcess.Platform;
        const baseDirArgs =
          explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0
            ? ` --base-dir ${hostShellWord(platform, explicitBaseDir)}`
            : "";
        return yield* new IncompatibleServerProtocolError({
          serverVersion: target.descriptor.serverVersion,
          serverProtocolVersion,
          pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`,
        });
      }

      const publicUrlOverride = Option.getOrUndefined(flags.publicUrl);
      if (publicUrlOverride !== undefined) {
        yield* Effect.try({
          try: () => normalizeRelayPublicUrl(publicUrlOverride),
          catch: (cause) => new InvalidRelayUrlError({ url: publicUrlOverride, cause }),
        });
      }

      // When running a Vite dev server, forward to the web dev origin (which proxies /ws and /api);
      // otherwise forward straight to the local T3 Code server port.
      const localOriginUrl = new URL(target.state.devUrl ?? target.state.origin);
      const localHost = localOriginUrl.hostname.replace(/^\[|\]$/gu, "");
      const localPort =
        localOriginUrl.port.length > 0
          ? Number.parseInt(localOriginUrl.port, 10)
          : localOriginUrl.protocol === "https:"
            ? 443
            : 80;

      const agent = yield* Effect.acquireRelease(
        Effect.sync(() =>
          startDevboxRelayAgent({
            relayHost: flags.host,
            controlPort: flags.controlPort,
            secret: flags.secret,
            localHost,
            localPort,
            ...(publicUrlOverride ? { publicUrlOverride } : {}),
            onLog: (line) => {
              process.stderr.write(`[t3-relay] ${line}\n`);
            },
          }),
        ),
        (handle) => Effect.sync(() => handle.stop()),
      );

      const connected = yield* Effect.tryPromise({
        try: () => agent.waitUntilConnected(10_000),
        catch: (cause) =>
          new DevboxRelayConnectError({
            relayHost: flags.host,
            controlPort: flags.controlPort,
            cause,
          }),
      });

      const resolvedPublicUrl = connected.publicUrl;
      if (!resolvedPublicUrl) {
        return yield* new DevboxRelayPublicUrlMissingError();
      }

      if (flags.pair) {
        const config = yield* makePairServerConfig({ target, logLevel });
        const issued = yield* mintPairingLink({
          config,
          scopes: flags.scopes,
          ttl: flags.ttl,
          label: Option.orElse(flags.label, () => Option.some("t3 relay")),
        });
        const pairingUrl = buildPairingUrl(resolvedPublicUrl, issued.credential);
        yield* Console.log(
          formatPairOutput({
            serverLabel: target.descriptor.label,
            origin: resolvedPublicUrl,
            pairingUrl,
            token: issued.credential,
            expiresAt: issued.expiresAt,
            notes: [
              `Devbox relay tunnel is active (${flags.host}:${flags.controlPort} -> ${localHost}:${localPort}).`,
              "Keep this command running while your iPhone is connected, or configure Devbox relay in Desktop Settings to keep it running automatically.",
            ],
          }),
        );
      } else {
        yield* Console.log(
          [
            `Connected to Devbox relay at ${flags.host}:${flags.controlPort}.`,
            `Public URL: ${resolvedPublicUrl} -> ${localHost}:${localPort}`,
            `Mint a pairing QR code anytime with: t3 pair --relay-url ${resolvedPublicUrl}`,
            "Press Ctrl+C to disconnect.",
          ].join("\n"),
        );
      }

      return yield* Effect.never;
    }),
  ),
);

export const relayCommand = Command.make("relay", {
  publicHost: publicHostFlag,
  publicPort: publicPortFlag,
  controlHost: controlHostFlag,
  controlPort: controlPortFlag,
  secret: optionalSecretFlag,
  publicUrl: optionalPublicUrlFlag,
}).pipe(
  Command.withShortDescription("Run or connect to a standalone Devbox relay."),
  Command.withDescription(
    "Run a standalone Devbox relay (`t3 relay serve`) or connect a running macOS server to it (`t3 relay connect`) so iPhone clients can pair and interact through Devbox.",
  ),
  Command.withHandler(runRelayServe),
  Command.withSubcommands([relayServeCommand, relayConnectCommand]),
);
