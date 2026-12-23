import {
  DEVBOX_RELAY_DEFAULT_CONTROL_PORT,
  type DevboxRelayConfig,
  type DevboxRelayStatus,
  type SetDevboxRelayConfigInput,
} from "@t3tools/contracts/devboxRelay";
import type {
  AdvertisedEndpoint,
  AdvertisedEndpointProvider,
} from "@t3tools/contracts/remoteAccess";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import {
  normalizeRelayPublicUrl,
  startDevboxRelayAgent,
  type DevboxRelayAgentHandle,
} from "@t3tools/shared/devboxRelay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const { logInfo: logRelayInfo, logWarning: logRelayWarning } =
  DesktopObservability.makeComponentLogger("desktop-devbox-relay");

const DEVBOX_RELAY_ENDPOINT_PROVIDER: AdvertisedEndpointProvider = {
  id: "devbox-relay",
  label: "Devbox relay",
  kind: "tunnel",
  isAddon: true,
};

export class DesktopDevboxRelayValidationError extends Schema.TaggedError<DesktopDevboxRelayValidationError>()(
  "DesktopDevboxRelayValidationError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class DesktopDevboxRelayPersistenceError extends Schema.TaggedError<DesktopDevboxRelayPersistenceError>()(
  "DesktopDevboxRelayPersistenceError",
  { cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError) },
) {
  override get message(): string {
    return "Failed to save Devbox relay settings.";
  }
}

export const DesktopDevboxRelayConfigError = Schema.Union([
  DesktopDevboxRelayValidationError,
  DesktopDevboxRelayPersistenceError,
]);
export type DesktopDevboxRelayConfigError = typeof DesktopDevboxRelayConfigError.Type;

export class DesktopDevboxRelay extends Context.Service<
  DesktopDevboxRelay,
  {
    readonly getStatus: Effect.Effect<DevboxRelayStatus>;
    readonly statusChanges: Stream.Stream<DevboxRelayStatus>;
    readonly configureLocalTarget: (input: { readonly localPort: number }) => Effect.Effect<void>;
    readonly setConfig: (
      input: SetDevboxRelayConfigInput,
    ) => Effect.Effect<DevboxRelayStatus, DesktopDevboxRelayConfigError>;
    readonly getAdvertisedEndpoint: Effect.Effect<Option.Option<AdvertisedEndpoint>>;
    readonly stop: Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopDevboxRelay") {}

const makeDisabledStatus = (config: DevboxRelayConfig): DevboxRelayStatus => ({
  status: "disabled",
  config,
  publicUrl: config.publicUrl ?? null,
  error: null,
  connectedAt: null,
});

function validateAndNormalizeInput(
  input: SetDevboxRelayConfigInput,
): Effect.Effect<DevboxRelayConfig, DesktopDevboxRelayValidationError> {
  const relayHost = input.relayHost.trim();
  const controlPort = input.controlPort ?? DEVBOX_RELAY_DEFAULT_CONTROL_PORT;
  const secret = input.secret.trim();
  const rawPublicUrl = input.publicUrl?.trim() ?? "";

  if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65_535) {
    return Effect.fail(
      new DesktopDevboxRelayValidationError({
        reason: "Control port must be an integer between 1 and 65535.",
      }),
    );
  }

  let normalizedPublicUrl: string | undefined;
  if (rawPublicUrl.length > 0) {
    try {
      normalizedPublicUrl = normalizeRelayPublicUrl(rawPublicUrl);
    } catch {
      return Effect.fail(
        new DesktopDevboxRelayValidationError({
          reason: "Public URL must be a valid http:// or https:// address.",
        }),
      );
    }
  }

  if (input.enabled) {
    if (relayHost.length === 0) {
      return Effect.fail(
        new DesktopDevboxRelayValidationError({
          reason: "Enter the Devbox relay host IP or hostname.",
        }),
      );
    }
    if (secret.length === 0) {
      return Effect.fail(
        new DesktopDevboxRelayValidationError({
          reason: "Enter the shared secret from `t3 relay serve`.",
        }),
      );
    }
  }

  return Effect.succeed({
    enabled: input.enabled,
    relayHost,
    controlPort,
    secret,
    ...(normalizedPublicUrl ? { publicUrl: normalizedPublicUrl } : {}),
  });
}

const make = Effect.gen(function* () {
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const remoteAllowed = yield* managedPolicy.read.pipe(
    Effect.map((found) => found?.document.limits?.clients?.includes("remote") ?? true),
    Effect.orElseSucceed(() => false),
  );

  const initialSettings = yield* desktopSettings.get;
  const statusRef = yield* SubscriptionRef.make<DevboxRelayStatus>(
    makeDisabledStatus(initialSettings.devboxRelay),
  );
  const localPortRef = yield* Ref.make<number | null>(null);
  const agentRef = yield* Ref.make<DevboxRelayAgentHandle | null>(null);
  const permit = yield* Semaphore.make(1);

  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const stopAgentLocked = Effect.gen(function* () {
    const existing = yield* Ref.getAndSet(agentRef, null);
    if (existing !== null) {
      existing.stop();
    }
  });

  const applyRuntimeLocked = Effect.fn("desktop.devboxRelay.applyRuntime")(function* (
    config: DevboxRelayConfig,
  ) {
    yield* stopAgentLocked;
    const localPort = yield* Ref.get(localPortRef);

    if (!config.enabled || !remoteAllowed) {
      const next = makeDisabledStatus(config);
      yield* SubscriptionRef.set(statusRef, next);
      return next;
    }

    if (config.relayHost.length === 0 || config.secret.length === 0) {
      const next: DevboxRelayStatus = {
        status: "error",
        config,
        publicUrl: config.publicUrl ?? null,
        error: "Devbox relay host and secret are required.",
        connectedAt: null,
      };
      yield* SubscriptionRef.set(statusRef, next);
      return next;
    }

    if (localPort === null) {
      const next: DevboxRelayStatus = {
        status: "connecting",
        config,
        publicUrl: config.publicUrl ?? null,
        error: null,
        connectedAt: null,
      };
      yield* SubscriptionRef.set(statusRef, next);
      return next;
    }

    const handle = startDevboxRelayAgent({
      relayHost: config.relayHost,
      controlPort: config.controlPort,
      secret: config.secret,
      localHost: "127.0.0.1",
      localPort,
      ...(config.publicUrl ? { publicUrlOverride: config.publicUrl } : {}),
      onStateChange: (agentState) => {
        runFork(
          Ref.get(agentRef).pipe(
            Effect.flatMap((current) =>
              current === handle
                ? SubscriptionRef.set(statusRef, {
                    status: agentState.status,
                    config,
                    publicUrl: agentState.publicUrl,
                    error: agentState.error,
                    connectedAt: agentState.connectedAt,
                  })
                : Effect.void,
            ),
          ),
        );
      },
      onLog: (message) => {
        runFork(
          logRelayInfo(message, { relayHost: config.relayHost, controlPort: config.controlPort }),
        );
      },
    });

    yield* Ref.set(agentRef, handle);
    const initialState = handle.getState();
    const initialStatus: DevboxRelayStatus = {
      status: initialState.status,
      config,
      publicUrl: initialState.publicUrl,
      error: initialState.error,
      connectedAt: initialState.connectedAt,
    };
    yield* SubscriptionRef.set(statusRef, initialStatus);
    return initialStatus;
  });

  yield* Effect.addFinalizer(() =>
    permit
      .withPermit(stopAgentLocked)
      .pipe(
        Effect.catchCause((cause) =>
          logRelayWarning("failed to stop devbox relay on shutdown", { cause }),
        ),
      ),
  );

  const configureLocalTarget = Effect.fn("desktop.devboxRelay.configureLocalTarget")(function* ({
    localPort,
  }: {
    readonly localPort: number;
  }) {
    yield* Ref.set(localPortRef, localPort);
    const settings = yield* desktopSettings.get;
    yield* applyRuntimeLocked(settings.devboxRelay);
  }, permit.withPermit);

  const setConfig = Effect.fn("desktop.devboxRelay.setConfig")(function* (
    input: SetDevboxRelayConfigInput,
  ) {
    if (input.enabled && !remoteAllowed) {
      return yield* new DesktopDevboxRelayValidationError({
        reason: "Remote clients are disabled by this machine's managed policy.",
      });
    }
    const normalized = yield* validateAndNormalizeInput(input);
    yield* desktopSettings
      .setDevboxRelay(normalized)
      .pipe(Effect.mapError((cause) => new DesktopDevboxRelayPersistenceError({ cause })));
    return yield* applyRuntimeLocked(normalized);
  }, permit.withPermit);

  const getAdvertisedEndpoint = SubscriptionRef.get(statusRef).pipe(
    Effect.map((status): Option.Option<AdvertisedEndpoint> => {
      if (!status.config.enabled || status.publicUrl === null) {
        return Option.none();
      }
      const isConnected = status.status === "connected";
      return Option.some(
        createAdvertisedEndpoint({
          id: `devbox-relay:${status.publicUrl}`,
          label: "Devbox relay",
          provider: DEVBOX_RELAY_ENDPOINT_PROVIDER,
          httpBaseUrl: status.publicUrl,
          reachability: "private-network",
          source: "desktop-addon",
          status: isConnected ? "available" : "unavailable",
          ...(isConnected ? { isDefault: true } : {}),
          description: isConnected
            ? "Reachable from your iPhone via the Devbox relay."
            : (status.error ?? "Connecting to Devbox relay…"),
        }),
      );
    }),
  );

  return DesktopDevboxRelay.of({
    getStatus: SubscriptionRef.get(statusRef),
    statusChanges: SubscriptionRef.changes(statusRef),
    configureLocalTarget,
    setConfig,
    getAdvertisedEndpoint,
    stop: permit.withPermit(stopAgentLocked),
  });
});

export const layer = Layer.effect(DesktopDevboxRelay, make);

export const layerDisabled = Layer.succeed(DesktopDevboxRelay, {
  getStatus: Effect.succeed(makeDisabledStatus(DesktopAppSettings.DEFAULT_DEVBOX_RELAY_CONFIG)),
  statusChanges: Stream.empty,
  configureLocalTarget: Effect.fn("DesktopDevboxRelay.configureLocalTarget")(() => Effect.void),
  setConfig: Effect.fn("DesktopDevboxRelay.setConfig")(() =>
    Effect.succeed(makeDisabledStatus(DesktopAppSettings.DEFAULT_DEVBOX_RELAY_CONFIG)),
  ),
  getAdvertisedEndpoint: Effect.succeedNone,
  stop: Effect.void,
});
