# Devbox relay

Pair your phone or browser with a macOS T3 Code host through a reachable Linux devbox on your private network or VPN—without opening inbound ports on your Mac or exposing your host to the public internet.

## How it works

The devbox runs a lightweight TCP relay server with two ports:

- **Public port (default `4773`)**: Receives HTTP and WebSocket traffic from your iPhone or web client (`http://<devbox-ip>:4773`).
- **Control port (default `4774`)**: Accepts a single authenticated outbound tunnel from your macOS host.

Because the relay forwards raw TCP streams rather than rewriting HTTP at layer 7, original `Host` headers, WebSocket upgrades, one-time pairing tokens, and DPoP authentication work unmodified on the iPhone app.

```text
iPhone / Client ── HTTP/WS (:4773) ──▶ Devbox Relay ◀── Outbound TCP Tunnel (:4774) ── macOS T3 Code (:3773)
```

When no macOS host is connected, requests to the public port receive `HTTP 503 Service Unavailable`.

## Quick start

### 1. Start the relay on your Devbox

```sh
t3 relay serve --public-port 4773 --control-port 4774
```

You can pin a fixed shared secret and advertised URL:

```sh
t3 relay serve \
  --public-port 4773 \
  --control-port 4774 \
  --secret "<your-shared-secret>" \
  --public-url "http://<devbox-ip>:4773"
```

The command prints the **Public URL**, **Control tunnel** address, and **Shared secret**.

### 2. Connect your macOS T3 Code host

Choose either the Desktop app or the CLI:

- **Desktop app**: Open **Settings → Sharing & access → Devbox relay → Set up**, enter the Devbox host IP, control port (`4774`), and shared secret, then select **Save & connect**. Once connected, the relay URL appears as the default endpoint in **Authorized clients** even when LAN network access is off.
- **CLI**: Run on macOS while your T3 Code server is running:
  ```sh
  t3 relay connect \
    --host <devbox-ip> \
    --control-port 4774 \
    --secret "<your-shared-secret>"
  ```
  By default this connects the tunnel and prints a one-time pairing URL and QR code. Keep the command running while connected (or use a persistent daemon below).

### 3. Pair your iPhone

Make sure your iPhone is on the same private network or VPN as the Devbox, then scan the QR code or enter the pairing link:

- From **Desktop**: Open **Settings → Sharing & access → Authorized clients**, create a pairing link, and choose **Share**.
- From **CLI** (any time the tunnel is active):
  ```sh
  t3 pair --relay-url http://<devbox-ip>:4773
  ```

`t3 pair --relay-url` verifies that the relay reaches your local T3 Code environment before printing the QR code.

## Running as auto-start daemons

For unattended, always-on pairing across reboots, run the relay server under `systemd` on Linux and keep the macOS host connected via either Desktop's built-in setting or a `launchd` LaunchAgent.

### Devbox side (`systemd`)

1. Store configuration and the shared secret in a `0600` environment file so the secret is never exposed in process arguments or journal logs:

   ```sh
   sudo install -d -m 0755 /etc/t3-devbox-relay
   SECRET=$(node -e 'import("node:crypto").then(c => console.log(c.randomBytes(24).toString("base64url")))')
   sudo tee /etc/t3-devbox-relay/relay.env >/dev/null <<EOF
   T3_RELAY_PUBLIC_HOST=0.0.0.0
   T3_RELAY_PUBLIC_PORT=4773
   T3_RELAY_CONTROL_HOST=0.0.0.0
   T3_RELAY_CONTROL_PORT=4774
   T3_RELAY_PUBLIC_URL=http://<devbox-ip>:4773
   T3_RELAY_SECRET=${SECRET}
   EOF
   sudo chown <user>:<group> /etc/t3-devbox-relay/relay.env
   sudo chmod 0600 /etc/t3-devbox-relay/relay.env
   ```

2. Create `/etc/systemd/system/t3-devbox-relay.service` (adjust `ExecStart` to your installed `t3` binary or standalone relay bundle; if your username contains a dot on older systemd versions such as systemd 241, use numeric UID/GID for `User=` and `Group=`):

   ```ini
   [Unit]
   Description=T3 Code Devbox Relay Server
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=<uid-or-user>
   Group=<gid-or-group>
   EnvironmentFile=/etc/t3-devbox-relay/relay.env
   ExecStart=/usr/bin/env t3 relay serve --public-host ${T3_RELAY_PUBLIC_HOST} --public-port ${T3_RELAY_PUBLIC_PORT} --control-host ${T3_RELAY_CONTROL_HOST} --control-port ${T3_RELAY_CONTROL_PORT} --public-url ${T3_RELAY_PUBLIC_URL} --secret ${T3_RELAY_SECRET}
   Restart=always
   RestartSec=2
   StandardOutput=journal
   StandardError=journal
   SyslogIdentifier=t3-devbox-relay
   NoNewPrivileges=true
   LimitNOFILE=65536

   [Install]
   WantedBy=multi-user.target
   ```

   > **Tip:** To avoid passing `${T3_RELAY_SECRET}` on the command line in `ps` output, invoke a wrapper script that reads `process.env.T3_RELAY_SECRET` directly from `EnvironmentFile`.

3. Enable and start the service:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now t3-devbox-relay.service
   systemctl is-enabled t3-devbox-relay.service
   systemctl status t3-devbox-relay.service
   ```

4. Common operations on Devbox:

   ```sh
   # Tail logs
   sudo journalctl -u t3-devbox-relay.service -f

   # Restart after editing /etc/t3-devbox-relay/relay.env
   sudo systemctl restart t3-devbox-relay.service
   ```

### macOS side (Desktop app or `launchd`)

- **Option A — Built-in Desktop setting (recommended)**: Enable **Settings → Sharing & access → Devbox relay** in T3 Code Desktop. The relay agent starts automatically whenever Desktop launches, reconnects with exponential backoff on network changes, and advertises the relay URL for QR pairing.
- **Option B — Standalone `launchd` LaunchAgent**: Useful when running `t3` headless or keeping an independent daemon.
  1. Store credentials in `~/.config/t3-devbox-relay/agent.env` (`chmod 0600`) containing `T3_RELAY_HOST`, `T3_RELAY_CONTROL_PORT`, `T3_RELAY_PUBLIC_URL`, and `T3_RELAY_SECRET`.
  2. Install `~/Library/LaunchAgents/local.t3.devbox-relay.plist` with `RunAtLoad` and `KeepAlive` set to `true`, launching your relay agent script (which discovers the local server port from `~/.t3/userdata/server-runtime.json`).
  3. Load and manage it with `launchctl`:

     ```sh
     # Load and enable auto-start at login
     launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.t3.devbox-relay.plist
     launchctl enable "gui/$(id -u)/local.t3.devbox-relay"

     # Inspect status and logs
     launchctl print "gui/$(id -u)/local.t3.devbox-relay" | head -n 20
     tail -f ~/Library/Logs/t3-devbox-relay.log

     # Restart after changing agent.env
     launchctl kickstart -k "gui/$(id -u)/local.t3.devbox-relay"

     # Unload and disable
     launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/local.t3.devbox-relay.plist
     ```

> **Note:** Each Devbox relay server holds one active macOS agent connection at a time (a new authenticated connection replaces the previous one). Do not run both the Desktop built-in Devbox relay toggle and a standalone macOS LaunchAgent against the same relay server simultaneously.

## Troubleshooting

- **Verify end-to-end reachability**:
  ```sh
  curl -i http://<devbox-ip>:4773/.well-known/t3/environment
  ```
  - `200 OK` with your Mac's environment JSON: the full `Client → Devbox → macOS T3 Code` path is healthy.
  - `503 Service Unavailable`: the Devbox relay is running, but no macOS agent is currently connected.
  - Connection refused / timeout: verify ports `4773` and `4774` are open on the Devbox firewall and reachable from your VPN/network.
- **Invalid secret**: When the relay rejects the shared secret, the macOS agent stops retrying and surfaces the error until you update the secret on one side and reconnect.
- **Rotating the shared secret**: Update `T3_RELAY_SECRET` in `/etc/t3-devbox-relay/relay.env` and restart `t3-devbox-relay.service`, then update the secret in macOS Desktop Settings (or `~/.config/t3-devbox-relay/agent.env` + `launchctl kickstart`).
- **Managed policies**: If your organization's [managed policy](./managed-policy.md) disables remote clients, Devbox relay connections are blocked on both Desktop and `t3 relay connect`.
