import {
  DEVBOX_RELAY_DEFAULT_CONTROL_PORT,
  type DevboxRelayStatus,
} from "@t3tools/contracts/devboxRelay";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { refreshDesktopNetworkAccessState } from "~/state/desktopNetworkAccess";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

interface DevboxRelayRowProps {
  readonly managed?: string | undefined;
}

export function DevboxRelayRow({ managed }: DevboxRelayRowProps) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const desktopBridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const getDevboxRelayStatus = desktopBridge?.getDevboxRelayStatus;
  const setDevboxRelayConfig = desktopBridge?.setDevboxRelayConfig;
  const onDevboxRelayStatusChange = desktopBridge?.onDevboxRelayStatusChange;

  const [status, setStatus] = useState<DevboxRelayStatus | null>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [relayHostInput, setRelayHostInput] = useState("");
  const [controlPortInput, setControlPortInput] = useState(
    String(DEVBOX_RELAY_DEFAULT_CONTROL_PORT),
  );
  const [secretInput, setSecretInput] = useState("");
  const [publicUrlInput, setPublicUrlInput] = useState("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron main-process Devbox relay status changes
  useEffect(() => {
    if (!getDevboxRelayStatus) return;
    let active = true;
    void getDevboxRelayStatus()
      .then((initial) => {
        if (!active) return;
        setStatus(initial);
      })
      .catch(() => {});

    if (!onDevboxRelayStatusChange) {
      return () => {
        active = false;
      };
    }

    const unsubscribe = onDevboxRelayStatusChange((next) => {
      if (!active) return;
      setStatus(next);
      refreshDesktopNetworkAccessState();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [getDevboxRelayStatus, onDevboxRelayStatusChange]);

  if (!getDevboxRelayStatus || !setDevboxRelayConfig) {
    return null;
  }

  const openConfigDialog = () => {
    const config = status?.config;
    setRelayHostInput(config?.relayHost ?? "");
    setControlPortInput(String(config?.controlPort ?? DEVBOX_RELAY_DEFAULT_CONTROL_PORT));
    setSecretInput(config?.secret ?? "");
    setPublicUrlInput(config?.publicUrl ?? "");
    setFormError(null);
    setIsDialogOpen(true);
  };

  const applyConfig = async (input: {
    readonly enabled: boolean;
    readonly relayHost: string;
    readonly controlPort: number;
    readonly secret: string;
    readonly publicUrl: string | null;
  }) => {
    setIsSaving(true);
    setFormError(null);
    try {
      const next = await setDevboxRelayConfig(input);
      setStatus(next);
      refreshDesktopNetworkAccessState();
      setIsDialogOpen(false);
      setIsSaving(false);
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to update Devbox relay settings.`;
      setFormError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Devbox relay`,
          description: message,
        }),
      );
      setIsSaving(false);
    }
  };

  const handleToggle = (checked: boolean) => {
    const config = status?.config;
    if (checked && (!config?.relayHost || !config?.secret)) {
      openConfigDialog();
      return;
    }
    if (!config) return;
    void applyConfig({
      enabled: checked,
      relayHost: config.relayHost,
      controlPort: config.controlPort,
      secret: config.secret,
      publicUrl: config.publicUrl ?? null,
    });
  };

  const handleSave = () => {
    const trimmedPort = controlPortInput.trim();
    const parsedPort = Number(trimmedPort);
    if (
      !/^\d+$/u.test(trimmedPort) ||
      !Number.isInteger(parsedPort) ||
      parsedPort < 1 ||
      parsedPort > 65_535
    ) {
      setFormError(gt`Control port must be between 1 and 65535.`);
      return;
    }
    const trimmedHost = relayHostInput.trim();
    const trimmedSecret = secretInput.trim();
    if (trimmedHost.length === 0) {
      setFormError(gt`Enter the Devbox relay host IP or hostname.`);
      return;
    }
    if (trimmedSecret.length === 0) {
      setFormError(gt`Enter the shared secret from t3 relay serve.`);
      return;
    }
    const trimmedPublicUrl = publicUrlInput.trim();
    void applyConfig({
      enabled: true,
      relayHost: trimmedHost,
      controlPort: parsedPort,
      secret: trimmedSecret,
      publicUrl: trimmedPublicUrl.length > 0 ? trimmedPublicUrl : null,
    });
  };

  const enabled = status?.config.enabled === true;
  const description = (() => {
    if (!status) {
      return gt`Loading…`;
    }
    if (!enabled) {
      return gt`Relay this Mac through a Devbox so your iPhone can pair and connect over your internal network.`;
    }
    if (status.status === "connected" && status.publicUrl) {
      return (
        <span className="inline-flex items-center gap-1.5">
          <ConnectionStatusDot
            tooltipText={gt`Connected to Devbox relay`}
            dotClassName="bg-success"
          />
          <span className="font-mono text-xs">{status.publicUrl}</span>
        </span>
      );
    }
    if (status.status === "connecting") {
      return (
        <span className="inline-flex items-center gap-1.5">
          <ConnectionStatusDot
            tooltipText={gt`Connecting to Devbox relay`}
            dotClassName="bg-warning"
          />
          <span>
            {gt`Connecting to ${{ target: `${status.config.relayHost}:${status.config.controlPort}` }}…`}
          </span>
        </span>
      );
    }
    return gt`Not connected`;
  })();

  return (
    <>
      <SettingsRow
        title={searchableSetting("devbox-relay").title}
        description={description}
        status={
          status?.status === "error" && status.error ? (
            <span className="block text-destructive">{status.error}</span>
          ) : null
        }
        control={
          <div className="flex items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={isSaving || (!enabled && managed !== undefined)}
              onClick={openConfigDialog}
            >
              {status?.config.relayHost ? gt`Configure` : gt`Set up`}
            </Button>
            <Switch
              checked={enabled}
              disabled={isSaving || status === null}
              onCheckedChange={handleToggle}
              aria-label={gt`Enable Devbox relay`}
            />
          </div>
        }
        managed={enabled ? undefined : managed}
      />

      <Dialog
        open={isDialogOpen}
        onOpenChange={(open) => {
          if (isSaving) return;
          setIsDialogOpen(open);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Configure Devbox relay</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Run <code className="font-mono">t3 relay serve</code> on your Devbox, then enter its
                control address and shared secret here. Your iPhone can scan pairing QR codes using
                the Devbox URL.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <label className="block">
                <span className="text-sm font-medium text-foreground">
                  <T>Devbox host</T>
                </span>
                <Input
                  className="mt-1.5"
                  placeholder="10.x.x.x"
                  value={relayHostInput}
                  onChange={(event) => {
                    setRelayHostInput(event.target.value);
                    setFormError(null);
                  }}
                />
              </label>

              <label className="block">
                <span className="text-sm font-medium text-foreground">
                  <T>Control port</T>
                </span>
                <Input
                  className="mt-1.5"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={65_535}
                  step={1}
                  value={controlPortInput}
                  onChange={(event) => {
                    setControlPortInput(event.target.value);
                    setFormError(null);
                  }}
                />
              </label>

              <label className="block">
                <span className="text-sm font-medium text-foreground">
                  <T>Shared secret</T>
                </span>
                <Input
                  className="mt-1.5"
                  type="password"
                  placeholder={gt`Secret printed by t3 relay serve`}
                  value={secretInput}
                  onChange={(event) => {
                    setSecretInput(event.target.value);
                    setFormError(null);
                  }}
                />
              </label>

              <label className="block">
                <span className="text-sm font-medium text-foreground">
                  <T>Public URL (optional)</T>
                </span>
                <Input
                  className="mt-1.5"
                  placeholder="http://10.x.x.x:4773"
                  value={publicUrlInput}
                  onChange={(event) => {
                    setPublicUrlInput(event.target.value);
                    setFormError(null);
                  }}
                />
                <span className="mt-1 block text-xs text-muted-foreground">
                  <T>Leave empty to use the URL advertised by the Devbox relay automatically.</T>
                </span>
              </label>

              {formError ? <p className="text-xs text-destructive">{formError}</p> : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" disabled={isSaving} onClick={() => setIsDialogOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button variant="default" disabled={isSaving} onClick={handleSave}>
              {isSaving ? <Spinner size="sm" /> : null}
              <span>{isSaving ? gt`Connecting…` : gt`Save & connect`}</span>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
