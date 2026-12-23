import { DevboxRelayStatus, SetDevboxRelayConfigInput } from "@t3tools/contracts/devboxRelay";
import {
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
} from "@t3tools/contracts/ipc";
import { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopDevboxRelay from "../../backend/DesktopDevboxRelay.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const SetTailscaleServeEnabledInput = Schema.Struct({
  enabled: Schema.Boolean,
  port: Schema.optionalKey(Schema.Number),
});

export const getServerExposureState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.getState")(function* () {
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    return yield* serverExposure.getState;
  }),
});

export const setServerExposureMode = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL,
  payload: DesktopServerExposureModeSchema,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setMode")(function* (mode) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setMode(mode);
    if (change.requiresRelaunch) {
      yield* lifecycle.relaunch(`serverExposureMode=${mode}`);
    }
    return change.state;
  }),
});

export const setTailscaleServeEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL,
  payload: SetTailscaleServeEnabledInput,
  result: DesktopServerExposureStateSchema,
  handler: Effect.fn("desktop.ipc.serverExposure.setTailscaleServeEnabled")(function* (input) {
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    const change = yield* serverExposure.setTailscaleServeEnabled(input);
    if (change.requiresRelaunch) {
      yield* lifecycle.relaunch(
        change.state.tailscaleServeEnabled ? "tailscale-serve-enabled" : "tailscale-serve-disabled",
      );
    }
    return change.state;
  }),
});

export const getAdvertisedEndpoints = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(AdvertisedEndpoint),
  handler: Effect.fn("desktop.ipc.serverExposure.getAdvertisedEndpoints")(function* () {
    const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
    return yield* serverExposure.getAdvertisedEndpoints;
  }),
});

export const getDevboxRelayStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DEVBOX_RELAY_STATUS_CHANNEL,
  payload: Schema.Void,
  result: DevboxRelayStatus,
  handler: Effect.fn("desktop.ipc.serverExposure.getDevboxRelayStatus")(function* () {
    const devboxRelay = yield* DesktopDevboxRelay.DesktopDevboxRelay;
    return yield* devboxRelay.getStatus;
  }),
});

export const setDevboxRelayConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_DEVBOX_RELAY_CONFIG_CHANNEL,
  payload: SetDevboxRelayConfigInput,
  result: DevboxRelayStatus,
  handler: Effect.fn("desktop.ipc.serverExposure.setDevboxRelayConfig")(function* (input) {
    const devboxRelay = yield* DesktopDevboxRelay.DesktopDevboxRelay;
    return yield* devboxRelay.setConfig(input);
  }),
});

export const installDevboxRelayStatusForwarding = Effect.fn(
  "desktop.ipc.serverExposure.installDevboxRelayStatusForwarding",
)(function* () {
  const devboxRelay = yield* DesktopDevboxRelay.DesktopDevboxRelay;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* devboxRelay.statusChanges.pipe(
    Stream.drop(1),
    Stream.runForEach((status) =>
      electronWindow.sendAll(IpcChannels.DEVBOX_RELAY_STATUS_CHANGE_CHANNEL, status),
    ),
    Effect.forkScoped,
  );
});
