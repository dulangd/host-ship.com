# Host-Ship multi-node runtime

Public allocation: `45.131.65.244:30376`.

## Runtime layout

```text
45.131.65.244:30376
├─ VLESS + REALITY + TCP
├─ VLESS + pinned TLS + WS (self-signed diagnostic fallback)
└─ HTTP health + subscription + local VLESS/WS origin

Cloudflare fallback (enabled only after edge health verification)
host-ship-01.pp1.de5.net:443
└─ Cloudflare Edge TLS
   -> remotely-managed Tunnel
   -> http://127.0.0.1:18080
   -> local VLESS/WS origin
```

The Cloudflare node is standard VLESS + WebSocket + TLS on port 443. It does not carry raw REALITY TCP.

## Cloudflare configuration

Hostname: `host-ship-01.pp1.de5.net`

Published application route in the Cloudflare Zero Trust dashboard:

```text
Public hostname: host-ship-01.pp1.de5.net
Service type:   HTTP
Service URL:    http://127.0.0.1:18080
Path:            (empty)
```

The Host-Ship egg does not expose custom startup variables. The runtime reads the token from:

`/home/container/.hostship-node/cloudflare.json`

That file is written automatically by the private `dulangd/hostship-renew` installer workflow through the already verified Host-Ship Client API. Do not create it manually and never commit the real token to this repository.

In the private `dulangd/hostship-renew` repository, add a repository secret:

- Name: `CF_TUNNEL_TOKEN`
- Value: the token portion from the Cloudflare connector command (not the `sudo cloudflared service install` text).

Existing secrets `HS_API_KEY` and `HS_SERVER_ID` are reused to write the private file and restart the server. The token is never printed in workflow logs.

After the secret is added, the installer workflow is triggered by a one-time commit to `.github/cf-install-trigger.txt` (or manually through Actions). It performs:

1. Write `cloudflare.json` through the Host-Ship Client API.
2. Read the file back and compare the token without printing it.
3. Restart Host-Ship.
4. Start cloudflared inside the Node.js process (no systemd and no sudo).
5. Wait for `https://host-ship-01.pp1.de5.net/health` to return the Host-Ship origin health response.
6. Only then restart the backend with the third CF node enabled. In that CF-specific backend, `PUBLIC_HOST`, `PUBLIC_PORT=443`, `PUBLIC_TLS=1`, and `PUBLIC_WS_HOST` are aligned to the CF hostname so its health endpoint, advertised VLESS URI, and Railway's canonical `HOSTSHIP_PUBLIC_ENDPOINT` agree.
7. Verify the three-node subscription and tokenless Public-Proof registration.
8. Run an end-to-end Xray client test against the third VLESS TLS/WS node and fetch `https://www.cloudflare.com/cdn-cgi/trace` through its SOCKS inbound. The workflow verifies the official Xray release SHA-256 and reports success only after an HTTP 200 response through the proxy.

Railway's registry service is configured with `HOSTSHIP_NODE_ID=hostship-01-native` and `HOSTSHIP_PUBLIC_ENDPOINT=https://host-ship-01.pp1.de5.net`. These are server-side enrollment values, not Host-Ship startup variables.

If the Cloudflare Edge route is not healthy, the runtime rolls back to the two direct nodes. It does not publish a non-working CF node.

## Cloudflared version and transport policy

The cloudflared binary is updated automatically at every Host-Ship container start:

1. Query the official Cloudflare GitHub `releases/latest` API.
2. Accept only a stable release (not draft or prerelease) and the exact `cloudflared-linux-amd64` asset.
3. Read the SHA-256 digest from the official release asset metadata (or the release checksum text if the asset digest field is unavailable).
4. Download into a version-specific directory, verify SHA-256, then atomically install it. Existing version directories are retained, so a failed download never overwrites the last working binary.
5. If the release API is unavailable, use the verified `2026.12.0` fallback; if that download also fails, try the previously verified `2026.11.2` release. Every candidate is still SHA-256 checked before execution.

The verified current fallback is `2026.12.0` with SHA-256:

`55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef`

The previous verified fallback is `2026.11.2` with SHA-256:

`56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf`

The tunnel now defaults to `--protocol http2` to avoid the repeated QUIC stream warnings seen on this Host-Ship runtime. Set `CF_TUNNEL_PROTOCOL` to `auto` or `quic` only when intentionally testing those transports. HTTP/2 uses TCP port 7844; QUIC uses UDP port 7844.

The process keeps `--no-autoupdate` because cloudflared is launched as a foreground child process, not installed as a system service. Cloudflare's built-in updater is not available in that execution mode. Host-Ship instead performs a checksum-verified update before starting the tunnel on each container restart. This is separate from `AUTO_UPDATE=1`, which controls Git source updates; it does not update the cloudflared binary by itself. The binary is not hot-swapped while a tunnel process is running.

The process uses the remotely managed tunnel token through the `TUNNEL_TOKEN` environment variable. The token is not passed on the command line.

## Registry

The node runtime does not use Railway Registry Token or `HOSTSHIP_REGISTER_TOKEN`.

- Before Cloudflare Edge health is confirmed: registry is disabled; no unverified URI is submitted.
- After Cloudflare Edge health is confirmed: Public-Proof registers the CF TLS/WS route as `hostship-01-native`.
- The same proof also registers the independently verified direct REALITY/TCP route as `hostship-01-reality`, using the direct HTTP health endpoint `http://45.131.65.244:30376`.
- The self-signed direct TLS/WS fallback remains a diagnostic route and is not placed in the public subscription.
- Both public-proof registrations refresh on the runtime's lease-based schedule; the 900-second lease is refreshed at two-thirds of its lifetime.
- A permanent `403 uri rejected` is logged once and not retried continuously.
- Transient network failures retry with capped backoff.

## Stable state

Persistent state is under `/home/container/.hostship-node/`.

Both `index.js` and `index.ts` enter the same bootstrap. With `AUTO_UPDATE=1`, use **Restart**, not Reinstall.
