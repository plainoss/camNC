# camNC desktop app

The camNC web app packaged with [Tauri 3](https://v3.tauri.app) (alpha) and its [CEF runtime](https://v3.tauri.app/develop/cef/),
for macOS, Windows and Linux. The app ships its own Chromium, so it behaves like camNC in Chrome on every platform (WebRTC, WebGPU,
cross-origin isolation for OpenCV's threads). It bundles the built web app (`apps/camNC/dist`), so it works offline, and
adds what a browser cannot do:

- **IP cameras without a gateway.** _Network camera_ in the camera setup lists the cameras on the local network
  (`src-tauri/src/discovery.rs`): ONVIF cameras answer a WS-Discovery probe and, after the login, report their own
  stream URLs; other cameras are found by a bounded scan of local IPv4 LAN subnets (clamped to `/24` per subnet) for the
  RTSP port and offered vendor path presets. An `rtsp://` URL can also be entered by hand. A
  [go2rtc](https://github.com/AlexxIT/go2rtc) sidecar on `127.0.0.1` then serves the stream to the page over WebRTC, so
  users need no Raspberry Pi or separate go2rtc setup.
- **Machine control without browser restrictions.** The FluidNC socket and file upload go through Rust
  (`tauri-plugin-websocket`, `tauri-plugin-http`), so no mixed-content blocking or local network permission applies.

Users install it from the [latest release](https://github.com/plainoss/camNC/releases/latest); the root
[README](../../README.md#desktop-app-recommended) has the user-facing install notes. This file is for building and
releasing it.

The web code detects the app with `isDesktopApp()` (`apps/camNC/src/lib/desktop`). In the app there is no sign-in:
settings stay on this computer and are not synced.

## Develop

Needs Rust ([rustup](https://rustup.rs), `1.95+`), the [Tauri prerequisites](https://v3.tauri.app/start/prerequisites/), and CMake
and Ninja on macOS and Windows (`brew install cmake ninja`). The first build downloads the CEF binary distribution
(~1 GB) into the user cache (`~/Library/Caches/tauri-cef` on macOS).

```sh
pnpm install
pnpm --filter @wbcnc/camnc-desktop desktop:dev    # vite dev server in the app window (enables Cargo `devtools` feature)
pnpm --filter @wbcnc/camnc-desktop desktop:build  # release installers in src-tauri/target/release/bundle
```

Both first download and SHA-256 verify the pinned go2rtc release for this machine into `src-tauri/binaries/`
(`scripts/fetch-go2rtc.mjs`). On macOS, CEF only runs from an `.app` bundle, so `desktop:dev` bundles before launching
and starts slower than a web dev server.

### Debugging

Release builds do not compile `devtools`; `desktop:dev` enables the `devtools` Cargo feature (`--features devtools`).
In debug builds (`cfg!(debug_assertions)`), right-click → Inspect or F12 opens Chrome DevTools, and the Chrome DevTools
Protocol listens on `127.0.0.1:9222` so Playwright can drive the running app like a browser:

```ts
const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = browser.contexts()[0].pages()[0];
```

## Security

- go2rtc's API listens on `127.0.0.1` only, on a random port, and only allows `/api/ws`. Streams come from its config
  file (`go2rtc.yaml`), written with `0600` permissions on Unix and removed on shutdown or failed startup, so no other
  program or web page can add sources (e.g. `exec:`) through the API.
- Only `rtsp://`, `rtsps://`, and `rtmp://` camera URLs are accepted. Adding a camera restarts go2rtc with the new config.
- ONVIF HTTP discovery disables HTTP redirects to prevent SSRF pivots and restricts targets to loopback, RFC1918/link-local
  IPv4, ULA/link-local IPv6, local DNS suffixes, and single-label ONVIF hosts.
- The HTTP plugin capability (`src-tauri/capabilities/default.json`) is scoped strictly to loopback, RFC1918 (`10.0.0.0/8`,
  `172.16.0.0/12`, `192.168.0.0/16`), link-local (`169.254.0.0/16`), private/link-local IPv6 (`[::1]`, `fc00::/7`,
  `fe80::/10`), and LAN suffixes (`.local`, `.lan`, `.home`, `.home.arpa`, `.internal`, `.localdomain`, `.fritz.box`).
- WebSocket access uses explicit `websocket:allow-connect` and `websocket:allow-send` permissions (`tauri-plugin-websocket`
  has no URL scope mechanism in Tauri ACL; webview WebSockets are additionally constrained by `tauri.conf.json` CSP).
- `src-tauri/tauri.conf.json` configures an explicit Content Security Policy (`csp`) for the bundled webview.

## Releases and updates

`.github/workflows/desktop.yml` builds macOS (Apple silicon, `.dmg`), Windows (NSIS installer) and Linux (`.deb`):

- Pull requests that touch the app get the bundles as build artifacts.
- Every push to `main` that touches the app or the web app is released as `desktop-v0.1.<run number>`, marked as the
  latest release. The rolling `desktop-latest` release holds the `latest.json` that installed apps check.
- Release builds check for an update 10 seconds after start and then every 4 hours. A newer version is downloaded in
  the background and the app offers a restart; it never restarts on its own, so a running job is not interrupted. On Windows
  the installer runs at that restart and retains the downloaded payload if installation is cancelled or fails so the user can retry.
- Linux does not update itself yet: the updater only replaces AppImages, and the AppImage step of the Tauri 3 alpha hung
  in CI. Install a newer `.deb` from the releases instead.

Updates are signed with a minisign key pair (`pnpm tauri signer generate`). The public key is in `tauri.conf.json`
(`plugins.updater.pubkey`), and the private key goes into the `TAURI_SIGNING_PRIVATE_KEY` repository secret. Without the
secret, main builds but nothing is released. Development builds never update.

Not set up yet: macOS signing with a Developer ID and notarization, and Windows code signing. macOS builds are signed ad
hoc, so the first start of a downloaded app needs System Settings → Privacy & Security → _Open Anyway_ (or
`xattr -dr com.apple.quarantine /Applications/camNC.app`);
updates afterwards install without that. Windows shows a SmartScreen warning on first install.

## Linux & Windows CEF bundling

Builds with GTK 4 (`libgtk-4-dev`) on Ubuntu 24.04 or newer.

CEF 154 no longer ships `libEGL` and `libGLESv2`, which the Linux and Windows bundlers of the Tauri alpha still copy.
`tauri.conf.json` configures `build.beforeBundleCommand` to run `node scripts/cef-bundle-files.mjs` automatically on both
local builds and CI, placing the system GL dispatch libraries on Linux (`libegl1` / `libgles2`) and empty placeholders on
Windows.
