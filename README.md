<div align="center">

# otak-proxy

**Switch the proxy for VS Code, Git, npm, pip, and integrated terminals with one click.**
Turn the proxy On or Off from the status bar. While it is On, otak-proxy follows your system proxy automatically, and keeps every open VS Code/Cursor window in sync.

[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/odangoo.otak-proxy?label=Marketplace&color=1d4ed8)](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-proxy)
[![VS Code engine](https://img.shields.io/badge/VS%20Code-%5E1.97.0-007acc)](https://code.visualstudio.com/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-otak--proxy-24292f)](https://github.com/tsuyoshi-otake/otak-proxy)

![One-click switching](https://img.shields.io/badge/switching-one%20click-1d4ed8)
![Auto system proxy](https://img.shields.io/badge/system%20proxy-auto%20follow-0f766e)
![Multi-instance sync](https://img.shields.io/badge/multi--instance-synced-2563eb)
![No telemetry](https://img.shields.io/badge/telemetry-none-64748b)
![16 UI languages](https://img.shields.io/badge/languages-16-7c3aed)

[**Install**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-proxy) ·
[**GitHub**](https://github.com/tsuyoshi-otake/otak-proxy) ·
[**Report an issue**](https://github.com/tsuyoshi-otake/otak-proxy/issues)

</div>

---

Your office network needs a proxy. Your home Wi-Fi doesn't. **Switch the proxy off from the VS Code status bar** when you disconnect from the VPN. Click again when you're back at work to pick up the current proxy without editing `.gitconfig`, `.npmrc`, or pip's config file.

## Quick Start

1. **Install otak-proxy** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-proxy) or [Open VSX](https://open-vsx.org/extension/odangoo/otak-proxy). In VS Code, you can also press <kbd>Ctrl</kbd>+<kbd>P</kbd> (<kbd>Cmd</kbd>+<kbd>P</kbd> on macOS) and paste:

   ```text
   ext install odangoo.otak-proxy
   ```

2. Choose **Use System Proxy** on first launch to follow your computer's proxy settings.
3. Hover over **Proxy: On** on the left of the status bar to check the last update for each tool.
4. Open a **new integrated terminal** for your next `git pull`, `npm install`, or `pip install`. Existing terminals keep their old environment.

```text
  VS Code status bar
  ──────────────────────────────────────────────────────
  …  ✓ Proxy: On (http://proxy.example:8080)  │  main  …
  ──────────────────────────────────────────────────────
     ▲ Click here to turn the proxy Off. Click again to turn it On.
```

**Have a proxy URL from IT?** Choose **Manual Setup** to save it as the [fallback URL](#optional-fallback-proxy). If your URL includes a password, check [where credentials are written](#credentials) first. For PAC or WPAD, ask IT for a direct proxy URL.

**Want to try it later?** Choose **Skip** and click the status bar when you're ready. No account or API key is required.

## Capabilities

- **Switch tools together.** Update VS Code, Git, npm, pip, and new integrated terminals from one status bar item. Your VS Code and Cursor windows stay in sync by default.
- **Follow network changes.** While the proxy is On, otak-proxy checks for system proxy changes in the background. If the connection is refused, [automatic retries](#automatic-connection-tests) give Wi-Fi or your VPN time to reconnect.
- **Check a failed connection.** Run `otak: Test Proxy` to check reachability or `otak: Diagnose Proxy State` to see which settings differ. [Automatic repair](#diagnostics-and-remediation-behavior) backs off if another tool keeps changing them.
- **Keep your own settings.** Off removes only values otak-proxy wrote and can still identify as its own. It keeps values you've changed since. [See exactly what changes](#local-configuration-changes).
- **Control what others see.** Hide the proxy address before sharing your screen with `otak: Toggle Proxy URL Visibility`. Diagnostics redact credentials, and otak-proxy sends [no telemetry](#network-activity).

## How It Works

### Status Bar

Click the proxy indicator to switch between the two states.

```text
         click              click
  ┌─────┐ ────▶ ┌────┐ ────▶ ┌─────┐
  │ Off │        │ On │        │ Off │  …
  └─────┘        └────┘        └─────┘
```

**Off** cancels a pending check, including the system query when monitoring starts. If a settings update is already in progress, otak-proxy finishes it and clears the values it manages. An Off request stays Off even if another window switches Off first.

### What On Does

Turning the proxy **On** checks the current network before applying a saved system proxy. While On, otak-proxy follows the [configured detection sources](#system-proxy-detection-scope) and can use a fallback URL. Up to version 3.2.27 this state was called Auto; it works the same way. Settings from the older Manual mode also become On, with that URL as the fallback.

### Optional Fallback Proxy

Open the Command Palette and run `otak: Configure Manual Proxy`. Enter a URL such as `http://proxy.example.com:8080`. otak-proxy uses it when it finds no system proxy, including when the system proxy disappears while VS Code is running.

If your organization uses PAC or WPAD, ask IT for a direct proxy URL. otak-proxy detects [automatic configuration](#system-proxy-detection-scope) but cannot evaluate PAC scripts.

- **First launch.** Manual Setup applies the URL you enter without a connection test.
- **Turning the proxy On or losing the system proxy.** otak-proxy tests the fallback first. Outside the waiting state, it uses the fallback unless the proxy refuses the connection.
- **While you see `Proxy: On (waiting)`.** The fallback must answer before otak-proxy writes it to your tools. A DNS failure or a timeout before reaching the proxy keeps it waiting. This also applies at startup, when the system proxy disappears, and when otak-proxy detects unsupported PAC or WPAD.
- **When you return to the window.** otak-proxy retests a waiting fallback immediately. It also checks every `otakProxy.testInterval` seconds, or four times that interval while the window is unfocused.

When you edit a saved URL, the prompt hides any credentials. Submitting the unchanged URL keeps them. Entering new credentials replaces them, and entering a different URL without credentials clears them. See [Security & Privacy](#security--privacy) before allowing plaintext writes.

otak-proxy rejects an invalid `otakProxy.proxyUrl` with an error and does not save or sync it. If an invalid value is already in `settings.json`, otak-proxy ignores it, logs a warning once per activation, and keeps it out of the fallback and SecretStorage.

### Automatic Connection Tests

While the proxy is On, otak-proxy periodically tests the detected system proxy. If the connection is refused or there is no route to the proxy, it retries after about 2, 4, and 8 seconds. If all three retries agree, otak-proxy clears its managed settings and shows `Proxy: On (waiting)`. This gives Wi-Fi or a VPN time to reconnect after a network change or waking from sleep.

A response such as `407` or `403` shows that the proxy is reachable, even if the request was denied. A connection that times out after the proxy accepts it also counts, provided an HTTPS proxy completed its TLS handshake. A DNS failure, an earlier timeout, or a TLS failure changes nothing. otak-proxy tests a newly detected system proxy separately and starts using it unless it cannot be reached.

### Status Indicators

```text
  ┌──────────────────────────────────────────┐
  │ ⊘ Proxy: Off                             │  monitoring stopped, managed settings clear
  ├──────────────────────────────────────────┤
  │ ⟳ Checking proxy…                        │  click to cancel while turning the proxy On
  ├──────────────────────────────────────────┤
  │ ⟳ Retrying 2/3                           │  second of three retries
  ├──────────────────────────────────────────┤
  │ ⟳ Applying proxy…                        │  updating managed settings
  ├──────────────────────────────────────────┤
  │ ⟳ Turning off…                           │  clearing managed settings
  ├──────────────────────────────────────────┤
  │ ⚠ Proxy: Off                             │  switched off, but a value was kept because
  │                                          │  otak-proxy could not verify that it wrote
  │                                          │  it (see Troubleshooting)
  ├──────────────────────────────────────────┤
  │ ⟳ Proxy: On (http://proxy.example:8080)  │  following the detected system proxy
  ├──────────────────────────────────────────┤
  │ ✓ Proxy: On (http://proxy.example:8080)  │  connection test passed for this proxy
  ├──────────────────────────────────────────┤
  │ ⌁ Proxy: On (http://192.168.1.2:88)      │  using your configured fallback URL; hover
  │                                          │  to see an auto-config that is being ignored
  ├──────────────────────────────────────────┤
  │ ⚠ Proxy: On (PAC unsupported)            │  PAC / GNOME auto / similar auto-config
  │                                          │  was detected; otak-proxy cannot resolve it
  ├──────────────────────────────────────────┤
  │ ⟳ Proxy: On (no system proxy)            │  no system proxy and no usable fallback
  ├──────────────────────────────────────────┤
  │ ◷ Proxy: On (waiting)                    │  still monitoring for a proxy; click to
  │                                          │  stop monitoring and stay Off
  ├──────────────────────────────────────────┤
  │ ⚠ Proxy: On (http://proxy.example:8080)  │  last apply failed on some target —
  │                                          │  hover for details
  ├──────────────────────────────────────────┤
  │ ⚠ Proxy: On (blocked)                    │  apply was refused (for example an
  │                                          │  untrusted workspace, or proxy credentials
  │                                          │  still waiting for your consent); the
  │                                          │  proxy is not treated as applied
  └──────────────────────────────────────────┘
```

The glyphs represent the VS Code codicons `$(circle-slash)` (⊘), `$(sync)` (⟳), `$(clock)` (◷), `$(check)` (✓), `$(plug)` (⌁), and `$(warning)` (⚠). The sync icon spins during a check, retry or settings change. A check mark can also appear for a tested fallback. When the last apply failed or was blocked, ⚠ replaces the usual icon of the current state. In Off, ⚠ can also mean the last switch-off kept a value it could not verify as its own.

When `otakProxy.showProxyUrl` is `false`, the status bar shows only `Proxy: On` and the tooltip shows `Configured` in place of the URL. Set it back to `true`, or use the **Show URL** link in the tooltip, to display the address.

Hover over the indicator to see the last connection test, the estimated next test when scheduled, and the last settings update for each tool. During a check, the tooltip shows whether clicking will cancel the check or turn off monitoring. The tooltip is enabled by default. The otak-proxy status bar items sit on the left side so their tooltips do not cover VS Code notifications on the right. Set `otakProxy.statusBarTooltip` to `false` to hide the tooltip.

### System Proxy Detection Scope

Detection tries the sources in `otakProxy.detectionSourcePriority`: environment variables, VS Code settings, and platform proxy settings. Behavior can differ between local Windows, macOS, Linux, WSL, containers, and remote extension hosts. Windows checks run on the Windows machine hosting the extension, including a Windows Remote-SSH host.

PAC, WPAD, and GNOME `mode=auto` are reported as **detected but unsupported** (`kind: pac|wpad`, capability `unsupported`). otak-proxy does not include a PAC/WPAD engine. While waiting, otak-proxy still retests the configured fallback on schedule and when the window regains focus. When the fallback takes over, the notification and the status bar tooltip name the auto-configuration being ignored.

A platform query that **fails** (a registry query error or timeout, `gsettings` or `networksetup` failing, a GNOME manual-mode host/port that cannot be read) is reported as **unknown**, not as "no proxy". While the proxy is On, the last known proxy stays applied to Git, npm, VS Code, and the terminal, no fallback is engaged, and no "system proxy removed" notice is shown; the background check retries with backoff (`otakProxy.maxRetries`) and warns once all retries failed. `otak: Import System Proxy` says that detection failed instead of "no system proxy", turning the proxy On keeps it Off, writes nothing, and shows "System proxy detection failed" instead of engaging the fallback or asking to configure a proxy, and choosing **Use System Proxy** on first launch offers **Configure Manual** or **Redetect**; if neither is chosen, or the URL prompt of **Configure Manual** is cancelled, the setup is offered again on the next start. On Linux, missing `gsettings`, a missing GNOME proxy schema, or no compiled schemas (`No schemas installed`) still mean "no proxy". `gsettings` is run with `LANGUAGE=C` and `LC_MESSAGES=C` so that the missing-schema message is recognized on a non-English desktop. When the platform query fails but a later source in `otakProxy.detectionSourcePriority` finds a proxy, that proxy is used.

On **Windows**, the platform check follows this order.

1. Use the active WinINet proxy from the current user’s Internet Settings.
2. If no fixed proxy is active, report `AutoConfigURL` (PAC) or `AutoDetect=1` (WPAD) as unsupported. The registry flag alone does not establish that WPAD is in use. Neither case falls through to WinHTTP.
3. Otherwise, check the machine’s static **WinHTTP** settings. Read `WinHttpSettings` first and fall back to `netsh winhttp show proxy` if needed. Detection keeps separate HTTP and HTTPS endpoints and the bypass list. A direct result allows the usual manual fallback. A failed or unrecognized WinHTTP read returns **unknown**.

For both WinINet and WinHTTP, a bare address such as `proxy.example:8080` applies to both protocols. If Windows specifies only `http=` or only `https=`, detection reports **unknown** and keeps the previous settings.

A missing WinINet key also allows step 3 when the English `reg` error identifies the missing key. An access error, timeout, or unrecognized error leaves the result unknown.

macOS: network services are listed with `networksetup -listallnetworkservices`, skipping disabled services (marked `*`). A usable web or secure web proxy on any listed service is used; an enabled auto-proxy URL is reported as unsupported PAC. If the list succeeds but every service is disabled, there is no proxy. If listing fails, the three well-known services `Wi-Fi`, `Ethernet`, and `Thunderbolt Ethernet` are checked instead. If a query on a listed service fails and no service has a manual proxy, the result is unknown, even when another service answered "no proxy" or has a PAC URL; when the listing itself failed and the well-known names are used, unknown is reported only if every query fails (a name that does not exist on the Mac is expected to fail). **Which service is the effective default route has not been verified on a macOS test machine.**

Windows `ProxyServer` may be one endpoint (`host:8080`, a trailing `;` is accepted) or `scheme=endpoint` parts separated by `;` or spaces (`http=a:80 https=b:80`). `ProxyEnable` and `AutoDetect` are on when the REG_DWORD value is a non-zero number (`0x1`, `0x11`, `1`), in detection and in diagnostics alike.

### Integrated Terminal Environment

When the proxy is enabled, otak-proxy sets these variables for **newly created** VS Code integrated terminals:

- `HTTP_PROXY` / `HTTPS_PROXY`
- `http_proxy` / `https_proxy` on non-Windows hosts

Existing terminals keep their current environment; open a new terminal to pick up the updated values.

When proxy mode is Off and `otakProxy.terminalOffMaskingEnabled` is enabled, otak-proxy masks `HTTP_PROXY` / `HTTPS_PROXY` (and the lowercase variants on non-Windows hosts) in new terminals by setting them to empty values. This stops tools launched from VS Code from using a proxy inherited from the editor process. `NO_PROXY` / `no_proxy` / `ALL_PROXY` / `all_proxy` are left unchanged unless otak-proxy wrote them earlier.

### Windows Environment Variable Check

On Windows, diagnostics distinguish a failed WinHTTP read from unrecognized output. They flag differences in endpoints or bypass lists when both WinINet and WinHTTP have active fixed proxies. A WinHTTP proxy that remains configured while proxying is off is advisory. It may be intentional. On and Off leave Windows settings untouched. Only `otak: Reset WinHTTP Proxy` can reset WinHTTP, and it requires `otakProxy.windowsActionsEnabled` and your confirmation.

On local Windows, otak-proxy compares the saved user and system values of `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` with the environment of the running VS Code process. When they differ, it shows a warning that lists only the variable **names**. Values and credentials are never shown.

- If a variable is saved for both the user and the system, the user value is compared.
- The check runs at startup and about every 60 seconds while the VS Code window is focused. The same mismatch is reported only once, and at most one warning is shown every 5 minutes. If the saved values cannot be read, the check waits longer between attempts (up to about 15 minutes).
- A variable is compared only after a saved value has been seen for it. A value that exists only in the VS Code process from startup cannot be told apart from an intentional temporary setting, so it is not reported. Removing a saved value after it has been seen is reported.
- The saved values are read with two `reg query` calls on the user and system `Environment` registry keys; no PowerShell is started. A saved value that contains non-ASCII characters is not compared, because `reg query` prints it in the console code page.
- The check is read-only. It does not change environment variables and does not affect system proxy detection or proxy application.
- Set `otakProxy.notificationLevel` to `"off"` to turn the warning off. The check then does not run at all, so no process is started.

If you see the warning, save your work, quit every VS Code window, start VS Code again, and open new terminals. Reloading the window may not refresh the environment. If the launcher or shell that starts VS Code still has the old environment, you may also need to restart it or sign out and back in.

## Settings

### Common Settings

```json
{
  "otakProxy.proxyUrl": "http://proxy.example.com:8080",
  "otakProxy.pollingInterval": 30,
  "otakProxy.enableFallback": true,
  "otakProxy.showProxyUrl": true,
  "otakProxy.statusBarTooltip": true,
  "otakProxy.autoTestEnabled": true,
  "otakProxy.testInterval": 60,
  "otakProxy.credentialTargetPolicy": "ask"
}
```

For stricter corporate environments, use:

```json
{
  "otakProxy.credentialTargetPolicy": "blockPlaintextTargets"
}
```

### Advanced Settings

```json
{
  "otakProxy.syncEnabled": true,
  "otakProxy.syncInterval": 1000,
  "otakProxy.detectionSourcePriority": ["environment", "vscode", "platform"],
  "otakProxy.ignoreSelfWrittenVSCodeProxy": true,
  "otakProxy.maxRetries": 3,
  "otakProxy.diagnosticsEnabled": true,
  "otakProxy.automaticRemediationEnabled": true,
  "otakProxy.hostUserLockEnabled": true,
  "otakProxy.automaticRetryEnabled": true,
  "otakProxy.remediationDelayedRetryMs": 2000,
  "otakProxy.remediationFlapWindowMs": 600000,
  "otakProxy.remediationFlapMaxAttempts": 2,
  "otakProxy.remediationFlapCooldownMs": 600000,
  "otakProxy.notificationCooldownMs": 600000,
  "otakProxy.slowDiagnosticsTtlMs": 300000,
  "otakProxy.terminalOffMaskingEnabled": true,
  "otakProxy.notificationLevel": "warnings",
  "otakProxy.windowsActionsEnabled": false
}
```

| Setting | Default | Description |
| --- | --- | --- |
| `otakProxy.proxyUrl` | unset | Optional fallback proxy URL, used when no system proxy is detected; an invalid value is rejected with an error and is not saved (an invalid value already saved is ignored on every read and logged once per activation) |
| `otakProxy.pollingInterval` | `30` | System proxy check interval in seconds (range `10`–`300`) |
| `otakProxy.enableFallback` | `true` | Use the fallback proxy URL when no system proxy is detected |
| `otakProxy.showProxyUrl` | `true` | Show the proxy URL in the status bar; when `false`, only `Proxy: On` is shown |
| `otakProxy.statusBarTooltip` | `true` | Show the detailed hover tooltip on the status bar item |
| `otakProxy.autoTestEnabled` | `true` | Periodically test proxy connectivity while the proxy is On |
| `otakProxy.testInterval` | `60` | Automatic connection test interval in seconds, used while the proxy is On (range `30`–`600`) |
| `otakProxy.syncEnabled` | `true` | Synchronize proxy settings across VS Code/Cursor windows |
| `otakProxy.syncInterval` | `1000` | Sync check interval in milliseconds (range `100`–`5000`) |
| `otakProxy.detectionSourcePriority` | `["environment", "vscode", "platform"]` | Order in which proxy detection sources are tried |
| `otakProxy.ignoreSelfWrittenVSCodeProxy` | `true` | Ignore VS Code's `http.proxy` when it holds the value otak-proxy wrote, so that value is not detected again as a system proxy. A value for the same proxy with different or added credentials is not ignored |
| `otakProxy.maxRetries` | `3` | Maximum retries when proxy detection fails (range `0`–`10`) |
| `otakProxy.diagnosticsEnabled` | `true` | Run read-only, sanitized diagnostics automatically after each proxy apply; `otak: Diagnose Proxy State` works regardless of this setting |
| `otakProxy.automaticRemediationEnabled` | `true` | Enable safe automatic remediation, such as one delayed retry and loop suppression |
| `otakProxy.hostUserLockEnabled` | `true` | Take cross-window locks before writing Git, npm, VS Code, or terminal proxy settings |
| `otakProxy.automaticRetryEnabled` | `true` | Retry one eligible failed apply after `otakProxy.remediationDelayedRetryMs` |
| `otakProxy.remediationDelayedRetryMs` | `2000` | Delay before the automatic retry, in milliseconds (range `250`–`30000`) |
| `otakProxy.remediationFlapWindowMs` | `600000` | Time window for detecting repeated repairs that do not fix the same issue |
| `otakProxy.remediationFlapMaxAttempts` | `2` | Maximum automatic attempts per issue within the flap window |
| `otakProxy.remediationFlapCooldownMs` | `600000` | Cooldown after repeated remediation failures |
| `otakProxy.notificationCooldownMs` | `600000` | Minimum interval before the same diagnostic issue is notified again |
| `otakProxy.slowDiagnosticsTtlMs` | `300000` | How long results of slow diagnostics that run Git, npm, or Windows commands are cached |
| `otakProxy.terminalOffMaskingEnabled` | `true` | When Off, set `HTTP_PROXY`/`HTTPS_PROXY` to empty values in new terminals; `NO_PROXY` is changed only if otak-proxy wrote it |
| `otakProxy.notificationLevel` | `"warnings"` | Notification level for diagnostics and the Codex and Claude Code notices: `off`, `important`, `warnings`, or `all` |
| `otakProxy.windowsActionsEnabled` | `false` | Allow Windows proxy actions that you confirm, such as WinHTTP reset |
| `otakProxy.credentialTargetPolicy` | `"ask"` | How to handle a proxy URL with credentials, which may be written to plaintext config files: `ask`, `allowPlaintextTargets`, or `blockPlaintextTargets` (see [Credentials](#credentials)) |
| `otakProxy.legacyEnvFirstAutoDetection` | `true` | Kept for compatibility with v2 settings. It currently has no effect; the detection order comes from `otakProxy.detectionSourcePriority`, which checks environment variables first by default |

## Commands

Open the Command Palette (`Cmd/Ctrl+Shift+P`) and run:

- `otak: Toggle Proxy`
- `otak: Test Proxy`
- `otak: Import System Proxy`
- `otak: Configure Manual Proxy`
- `otak: Toggle Proxy URL Visibility`
- `otak: Diagnose Proxy State`
- `otak: Reset WinHTTP Proxy`

## Security & Privacy

### Local Configuration Changes

- VS Code: writes the global `http.proxy` setting through the VS Code configuration API. In a remote window (SSH, WSL, dev container, Codespaces) otak-proxy neither writes nor removes it; see [Troubleshooting](#troubleshooting).
- Git: writes the global `http.proxy` with `git config --global`. Git uses this single key for both HTTP and HTTPS remotes (HTTPS goes through CONNECT). `https.proxy` does not route traffic, so otak-proxy does not write it; Off still removes a leftover `https.proxy` that otak-proxy owns.
- npm: writes the user-level `proxy` and `https-proxy` with `npm config set`. Off looks at the npm user config file (`.npmrc`) only, the layer `npm config set` and `npm config delete` act on, and removes a value from it only when it is the one otak-proxy wrote. This is also how it reads a proxy URL with a password, which `npm config get` refuses to print (npm 10.8 and later). A value npm loads from a project or global `.npmrc` or from the environment (`npm_config_proxy` and the like), or a value in a form otak-proxy never writes, is not otak-proxy's: Off never removes it, and the npm target is reported as an external override (advisory) instead of a failure. A missing user config file counts as an empty layer. If npm will not say where its user config file is, Off falls back to the value `npm config get` reports.
- pip: writes the user-level `global.proxy` with `python -m pip config --user` (trying `py`, `python`, then `python3` on Windows, and `python3`, then `python` elsewhere). pip stores one URL for both HTTP and HTTPS. This target is skipped when Python or pip is not installed.
- Integrated terminals: sets `HTTP_PROXY` and `HTTPS_PROXY` for new terminals, plus the lowercase variants on non-Windows hosts.
- Off removes only the values that otak-proxy wrote and that have not changed since. Values that you or other tools set or changed are kept.
- Deactivating or uninstalling the extension does not clean up these settings by itself. Switch Off before uninstalling, or follow [Troubleshooting](#troubleshooting).

### Credentials

- No account or API key is required.
- Use a proxy URL with credentials only when your proxy requires them. otak-proxy stores the credential part in VS Code SecretStorage where available and keeps global state and sync data free of credentials.
- VS Code, Git, npm, and pip read their own configuration files, so applying a proxy URL with credentials writes those credentials in plaintext to files such as `settings.json`, `.gitconfig`, `.npmrc`, and the pip user config file.
- `otakProxy.credentialTargetPolicy` controls this:
  - `ask` (default): asks once per proxy address on each machine before writing its credentials; a remote host counts as its own machine. One prompt covers every credential-bearing URL an apply writes, including the HTTPS URL of a per-scheme proxy. The apply that needs your answer stops at once and the status bar shows `Proxy: On (blocked)`; the prompt is shown on its own and nothing waits for it, so other toggles and applies are not held up. **Allow Plaintext Write** records your consent and applies the current proxy once. Deny or closing the prompt records nothing and the status bar stays `Proxy: On (blocked)` until the next apply or toggle. Switching Off while the prompt is open clears the blocked state, and answering Allow afterwards applies nothing. Reloading the window drops an open prompt; the blocked state stays until the next apply. Background applies are skipped without a prompt until you allow it.
  - `allowPlaintextTargets`: writes without asking.
  - `blockPlaintextTargets`: never applies a proxy URL with credentials. Use it when your organization forbids credentials in tool config files.
- VS Code Settings Sync copies the `http.proxy` value in `settings.json`, credentials included, to your other machines. If you apply a proxy URL with credentials, add `http.proxy` to the ignored settings first, so the credentials do not leave this machine:

  ```json
  "settingsSync.ignoredSettings": ["http.proxy"]
  ```

- If a proxy URL's credentials cannot be restored on this machine — for example storing them in SecretStorage failed — otak-proxy skips the apply instead of writing the URL without its credentials. This covers every apply: the system-proxy monitor, the toggle, sync, and startup, not only the startup check. For a per-scheme proxy this applies per address: the apply is skipped when any address that needed credentials cannot restore them.
- Passwords, authorization headers, npm tokens, Git extra headers, command output, copied diagnostics, control characters, and sync data are redacted before they are logged or displayed.

### Network Activity

- otak-proxy sends no telemetry and does not transmit usage data.
- Connection tests check reachability by sending HTTP `CONNECT` requests through the configured proxy to the default test hosts `www.github.com`, `www.microsoft.com`, and `www.google.com`. The test opens its own TCP (or TLS) connection to the proxy under test, so it never goes through the proxy in `http.proxy` or VS Code's `http.proxySupport` handling. For an `https://` proxy, the test checks the proxy's certificate against Node's built-in CA list and `NODE_EXTRA_CA_CERTS`. It also trusts the operating system's certificate store only when VS Code's `http.experimental.systemCertificatesV2` is on (with `http.systemCertificates` on, the default).
- If the proxy URL contains credentials, the test sends a `Proxy-Authorization` header to the configured proxy. Test results, logs, and diagnostics redact credentials and authorization headers.
- When the proxy for new terminals changes, otak-proxy runs `codex app-server daemon version` if the Codex CLI is installed, to see whether its background server is running. The last proxy address checked is kept without credentials in otak-proxy's VS Code storage folder. Set `otakProxy.notificationLevel` to `"off"` to turn the check and its notices off.
- When the proxy for new terminals changes while the Claude Code extension is active, otak-proxy reads the `env` values in Claude Code's user `settings.json`, the `claudeCode.environmentVariables` setting, and the environment of VS Code, to compare Claude Code's proxy with the current one. It never writes that file and logs nothing from it. The last two proxy addresses are kept without credentials in otak-proxy's VS Code storage folder.
- For diagnostics and system proxy detection, the extension reads local environment variables, VS Code settings, the Git config, the npm config (including the npm user config file when npm will not print a proxy URL with a password), and supported platform proxy settings.

## Diagnostics and Remediation Behavior

Run `otak: Diagnose Proxy State` to inspect the current proxy state. Diagnostics are read-only: they collect sanitized observations from VS Code, the terminal environment, the Git config, the npm config, the execution context, and supported Windows proxy sources. The command always reads fresh values. Diagnostics also run automatically after each proxy apply. They read fresh values after a successful apply, after a retry, and when the apply was skipped because another window holds the apply lock. They reuse cached results of slow command-based checks (up to `otakProxy.slowDiagnosticsTtlMs` old) in two cases: when an apply failed and is not retried, and when the credential policy stopped the apply. This keeps Git, npm, and Windows commands from launching again right after the failure.

Diagnostics also check whether the actual tool settings match the selected state:

- When the proxy is On and applied, diagnostics report a mismatch when VS Code, Git `http.proxy`, or npm no longer holds the expected proxy URL. This check covers only the targets that otak-proxy has recorded as configured. A leftover Git `https.proxy` is reported for information only, because Git does not route traffic through it.
- When the proxy is Off, or the status bar shows `Proxy: On (waiting)`, diagnostics report a residual when VS Code, Git, or npm still has a proxy configured. A value that otak-proxy left in place when it cleared proxy settings, because otak-proxy did not write it, is reported as an advisory, not as a failure. An unsupported auto-config setting (PAC, WPAD, or GNOME `mode=auto`) is reported for information only in these states, because otak-proxy neither uses nor changes it.
- When Git or npm cannot be read (for example, the command is not on `PATH` or times out), diagnostics report that for information and skip the mismatch and residual checks for that tool, instead of treating it as having no proxy.
- In remote, WSL, container, or web extension hosts, local Windows checks that cannot run there are reported as capability limits instead of being forced.

When otak-proxy starts in Off or `Proxy: On (waiting)`, it runs the same disable path as switching Off, so leftover VS Code, Git, or npm proxy entries that otak-proxy manages are detected and cleared.

When `otakProxy.automaticRemediationEnabled` is enabled, remediation after an apply is limited and safe:

- Each apply has at most one automatic retry after `otakProxy.remediationDelayedRetryMs`, followed by fresh diagnostics. If a retry fixes a timeout but leaves a mismatch, diagnostics report the mismatch and the apply stops.
- If repairs keep failing for the same issue, further attempts are suppressed for the flap window and cooldown.
- Locks shared by all windows prevent two windows from writing at the same time.
- Disruptive Windows actions, such as WinHTTP reset, still require you to run the command and enable `otakProxy.windowsActionsEnabled`.

The diagnostics report keeps the recorded result and the fresh observation apart:

- `recordedRuntimeState` is what the last apply recorded. `runtimeState` also counts convergence-blocking issues found in this run, so a recorded success with a fresh residual is reported as `partial`, not `applied`.
- `desired` is the selected state (its `mode` is `auto` for On and `off` for Off), and `converged` says whether the tool settings actually match it. Selecting Off does not by itself mean the settings were cleared. `converged` is `true` only when `runtimeState` is `applied`, so a failed or blocked apply is never reported as converged.
- `lastRemediation` is the outcome of the most recent proxy apply in this VS Code window: per-target results, whether the retry ran, the stop reason (`converged`, `unverified`, `retryExhausted`, `retryDisabled`, `notRetryable`, `flapSuppressed`, `lockSkipped`, `lockIoError`, `superseded`, or `consentRequired`), and the IDs of the remaining blockers. It never contains proxy URLs, credentials, or command output, and it is `null` until the first apply in the window finishes.

## Language Support

The interface follows your VS Code display language. 16 languages are available, covering the main languages of every G20 country:

English · Japanese (日本語) · Simplified Chinese (简体中文) · Traditional Chinese (繁體中文) · Korean (한국어) · Vietnamese (Tiếng Việt) · Spanish (Español) · Brazilian Portuguese (Português) · French (Français) · German (Deutsch) · Hindi (हिन्दी) · Indonesian (Bahasa Indonesia) · Italian (Italiano) · Russian (Русский) · Arabic (العربية) · Turkish (Türkçe)

## Requirements

- VS Code **1.97.0** or newer
- Cursor, when it supports the required VS Code extension API version
- Git on `PATH` (`git --version`)
- Optional: Python with pip, if you want otak-proxy to manage the pip proxy

## Installation

Install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-proxy) or [Open VSX](https://open-vsx.org/extension/odangoo/otak-proxy). If you use the VS Code command line, run:

```bash
code --install-extension odangoo.otak-proxy
```

<details>
<summary><strong>Build from source (VSIX)</strong></summary>

Use Node.js 22.13+ on the 22.x line or Node.js 24+ to build the VSIX. Use npm 11.16 or later to apply the repository's three-day dependency cooldown locally.

```bash
npm ci
npm run package:vsix
code --install-extension otak-proxy-<version>.vsix
```

Replace `<version>` with the `version` in `package.json`, then reload VS Code.

</details>

## Troubleshooting

- **The proxy does not work**: make sure the URL starts with `http://` or `https://`, then run `otak: Test Proxy`.
- **"System proxy detection failed after multiple retries. Check your system/browser proxy settings."** (also the wording of the `otak: Import System Proxy` warning "System proxy detection failed"): the operating system's proxy settings could not be read, which is different from "no system proxy". The proxy that was applied before stays in place and Git, npm, VS Code, and the terminal are not changed. The warning is shown as a 10 second status bar message (`UserNotifier.showWarning`, `src/errors/UserNotifier.ts:93-96`, triggered from `src/core/ExtensionInitializer.ts:122-128`), and it repeats after each failed round of retries for as long as the query keeps failing. Check the tool for your platform: Windows `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"`, macOS `networksetup -listallnetworkservices` and `networksetup -getwebproxy Wi-Fi`, Linux `gsettings list-recursively org.gnome.system.proxy`. Run `otak: Diagnose Proxy State`; if it keeps happening, set the proxy with `otak: Configure Manual Proxy`.
- **Settings look correct, but tools still use the old proxy**: run `otak: Diagnose Proxy State`. Existing terminals and some VS Code process-level proxy settings need a new terminal, a window reload, or a full VS Code restart.
- **Codex keeps showing "Reconnecting" on a network that needs the proxy**: a Codex process that is already running keeps the proxy settings it started with, and otak-proxy cannot change them. When otak-proxy changes the proxy and finds the Codex extension or the shared Codex background server running, it shows a notice with a **Reload Window** or **Restart Codex** button. Nothing is restarted until you click. If you missed the notice, or use a Codex that it does not cover (for example one that is open in an old terminal), make sure otak-proxy has applied the proxy, then refresh the Codex you use:
  - **Codex CLI**: open a new terminal and run `codex --no-daemon`. If that connects, the shared Codex background server still has the old settings. Restart it from the same terminal with the command below; this may interrupt running Codex work. If your Codex version has neither command, quit every Codex process and start Codex again from a new terminal.

    ```bash
    codex app-server daemon restart
    ```

    The restart does not replace Codex's background updater, so the old settings can come back when Codex next updates the server by itself. If that happens, run the command again. Restarting the computer clears both processes.

  - **Codex extension for VS Code**: run `Developer: Reload Window`.

  If it still reconnects, run `codex doctor --network-only` in the new terminal. If it lists no proxy environment variables, the terminal did not receive them: run `otak: Diagnose Proxy State`. If the variables are listed but the WebSocket check fails, the proxy or the network may be blocking WebSocket connections, or the proxy may be rejecting your credentials; ask its administrator. These commands were checked with Codex CLI 0.179.0.
- **The Claude Code extension does not follow the proxy**: it reads neither `http.proxy` nor the terminal variables that otak-proxy sets, so reloading the window does not help. When otak-proxy changes the proxy and the extension still has no proxy, or still has the previous one, it shows a notice with a **Copy and Open Settings** button. A different proxy that you chose for Claude Code yourself is left alone. To set the proxy, with or without the notice:
  1. Click **Copy and Open Settings**, or open `~/.claude/settings.json`.
  2. Put the values in `env`, right after its opening brace, and delete old lines with the same names. When you turn the proxy off, set the addresses to `""` instead of deleting them: a running session keeps its old proxy when the lines are missing.

     ```json
     {
       "env": {
         "HTTP_PROXY": "http://proxy.example.com:8080",
         "HTTPS_PROXY": "http://proxy.example.com:8080",
         "NO_PROXY": "localhost,127.0.0.1,::1"
       }
     }
     ```

  3. Save the file. Running sessions use the new proxy from the next message.

  `NO_PROXY` keeps MCP servers on your own computer reachable. If your proxy needs a sign-in, the copied address contains `USER:PASSWORD`; replace it yourself, and note that the file is plain text and that commands Claude Code runs can read the values. The notice looks only at your user settings, not at project or managed settings. This was checked with Claude Code 2.1.351 on Windows. In a terminal, `claude` gets the proxy from the terminal: start it again in a new one.
- **"Failed to toggle proxy mode"**: the saved proxy state kept changing while the toggle was saving it — for example another VS Code window or the background check saved at the same time — so the toggle changed nothing. Click the status bar again. If it keeps failing, reload the window and check the otak-proxy output log.
- **"The initial proxy setup could not be saved..."**: the saved proxy state kept changing while your first-run answer was being saved, so the answer was not stored. The setup prompt is offered again the next time the window starts; answer it then. If it keeps failing, check the otak-proxy output log.
- **A warning says saved Windows proxy environment settings differ from this VS Code process**: quit every VS Code window, start VS Code again, and open new terminals (see [Windows Environment Variable Check](#windows-environment-variable-check)).
- **"Proxy turned off, but some values were kept because otak-proxy could not verify that it wrote them: ..."** (the status bar shows ⚠ Proxy: Off): the named setting holds a proxy URL with credentials, and the record that proves otak-proxy wrote it, or the key that checks the password, is missing on this machine (for example after clearing VS Code's stored secrets). Off keeps such a value instead of guessing. Either turn the proxy on again and then off, which writes a fresh record and lets Off remove the value, or delete the listed value by hand as shown in the next entry. A value you set yourself is not part of this warning: Off keeps it silently.
- **Proxy settings remain after switching Off or uninstalling**: switch otak-proxy Off first, then run `otak: Diagnose Proxy State`. If settings still remain, check them and remove only the entries you no longer want:

  ```bash
  git config --global --get http.proxy
  git config --global --get https.proxy
  git config --global --unset http.proxy
  git config --global --unset https.proxy
  npm config list
  npm config delete proxy
  npm config delete https-proxy
  python -m pip config --user get global.proxy
  python -m pip config --user unset global.proxy
  ```

  `npm config list` shows `proxy` and `https-proxy` with any password masked; npm refuses `npm config get` for a proxy URL that contains one. On Windows, use `py -m pip` if `python` is not on `PATH`. Also check `http.proxy` in your VS Code User Settings and clear it if it should no longer be set.

- **Git is not detected**: make sure Git is installed and on `PATH` (`git --version`).
- **otak-proxy does not pick up system proxy changes**: check your system proxy settings and adjust `otakProxy.pollingInterval`.
- **Remote, WSL, or container windows**: Windows checks and the optional WinHTTP reset target the Windows extension host. In a Remote-SSH window connected to Windows, this is the remote machine. Linux extension hosts, including WSL and Linux containers, cannot read or reset the Windows client’s WinHTTP proxy.
- **In a remote window (SSH, WSL, dev container, Codespaces), Diagnose says otak-proxy does not write or remove VS Code's `http.proxy`**: VS Code decides whether a write from a remote window goes to the local or the remote settings (it depends on `http.useLocalProxyConfiguration`), and otak-proxy cannot tell where it would land, so it writes and removes nothing there. Git, npm, pip, and terminal variables on the remote host are handled as usual. To route VS Code itself through the proxy, run `Preferences: Open Remote Settings` and set `http.proxy` there, or turn on `http.useLocalProxyConfiguration`. A value that an older version wrote to `http.proxy` from a remote window is no longer removed: remove it by hand from the settings file that holds it. After the update, Off in a remote window removes only values that otak-proxy applied there after the update; remove older values by hand, or apply once before turning the proxy off.
- **Linux/BSD: proxy settings do not apply and `lastRemediation.stopReason` is `lockIoError`**: otak-proxy cannot use its lock directory, `<temp>/otak-proxy-<uid>`, where `<temp>` is `$TMPDIR` or `/tmp`. The directory must be a real directory that your user owns, with no group/other permissions. Correct its owner and mode, or remove it. If another account owns it, set `TMPDIR` to a private directory before starting VS Code, or ask an administrator to remove it. Git writes report a permission error in the same case.

## Related Extensions

More VS Code extensions by [odangoo](https://marketplace.visualstudio.com/publishers/odangoo):

| Extension | Description |
| --- | --- |
| [**otak-paste**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-paste) | Paste optimized screenshots into Markdown and keep your repository lighter |
| [**otak-monitor**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-monitor) | Real-time CPU, memory, and disk usage in the status bar |
| [**otak-committer**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-committer) | AI-assisted commit messages, pull requests, and issues |
| [**otak-clipboard**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-clipboard) | Copy a folder or the current tab to your clipboard in two clicks |
| [**otak-clock**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-clock) | Dual time-zone clock for the status bar |
| [**otak-pomodoro**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-pomodoro) | A Pomodoro focus timer built into VS Code |
| [**otak-restart**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-restart) | Quick Extension Host and window restart from the status bar |
| [**otak-zen**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-zen) | A calm, distraction-free Zen mode for VS Code |
| [**otak-lsp**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-lsp) | Japanese morphological analysis with grammar checks, semantic highlights, and hovers |
| [**otak-usage**](https://marketplace.visualstudio.com/items?itemName=odangoo.otak-usage) | At-a-glance usage statistics for VS Code |

## License

Released under the [MIT License](LICENSE).

<div align="center">
<br>
<sub>Built by <a href="https://github.com/tsuyoshi-otake">tsuyoshi-otake</a> · <a href="https://marketplace.visualstudio.com/items?itemName=odangoo.otak-proxy">Marketplace</a> · <a href="https://github.com/tsuyoshi-otake/otak-proxy">GitHub</a> · <a href="https://github.com/tsuyoshi-otake/otak-proxy/issues">Issues</a></sub>
</div>
