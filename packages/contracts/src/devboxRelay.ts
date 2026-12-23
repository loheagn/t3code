import * as Schema from "effect/Schema";

import { PortSchema, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DEVBOX_RELAY_DEFAULT_CONTROL_PORT = 4774;
export const DEVBOX_RELAY_DEFAULT_PUBLIC_PORT = 4773;
export const DEVBOX_RELAY_PROTOCOL_VERSION = 1;

export const DevboxRelayStatusKind = Schema.Literals([
  "disabled",
  "connecting",
  "connected",
  "error",
]);
export type DevboxRelayStatusKind = typeof DevboxRelayStatusKind.Type;

export const DevboxRelayConfig = Schema.Struct({
  enabled: Schema.Boolean,
  /** Relay control host (e.g. Devbox IP or hostname reachable from macOS). */
  relayHost: Schema.String,
  /** TCP control port the Devbox relay listens on for macOS agents. */
  controlPort: PortSchema,
  /** Shared secret authenticating the macOS agent to the Devbox relay. */
  secret: Schema.String,
  /**
   * Optional explicit public URL for clients (e.g. `http://10.x.x.x:4773`).
   * When empty, the relay's advertised `publicUrl` is used.
   */
  publicUrl: Schema.optional(Schema.String),
});
export type DevboxRelayConfig = typeof DevboxRelayConfig.Type;

export const DevboxRelayStatus = Schema.Struct({
  status: DevboxRelayStatusKind,
  config: DevboxRelayConfig,
  /** Resolved HTTP base URL that iPhone / remote clients dial to reach this machine via the relay. */
  publicUrl: Schema.NullOr(TrimmedNonEmptyString),
  /** Last error message when status is "error", or null otherwise. */
  error: Schema.NullOr(Schema.String),
  /** Timestamp when the control tunnel last completed handshake. */
  connectedAt: Schema.NullOr(Schema.String),
});
export type DevboxRelayStatus = typeof DevboxRelayStatus.Type;

export const SetDevboxRelayConfigInput = Schema.Struct({
  enabled: Schema.Boolean,
  relayHost: Schema.String,
  controlPort: Schema.optionalKey(PortSchema),
  secret: Schema.String,
  publicUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type SetDevboxRelayConfigInput = typeof SetDevboxRelayConfigInput.Type;
