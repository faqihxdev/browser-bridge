# <img src="extension/icons/cursor.svg" width="24" height="24" alt="" /> Browser Bridge

Control your signed-in Chromium browsers from any local MCP agent, with visible activity and shared tab ownership.

Unlike the [ChatGPT extension](https://learn.chatgpt.com/docs/chrome-extension), Browser Bridge exposes raw page and browser CDP plus extension APIs with no website allowlists or per-site approval gates. Agent policies and browser and OS protections still apply.  
[Demo](#demo) · [Architecture](#architecture) · [Highlights](#engineering-highlights) · [Quick start](#quick-start) · [Set up with an agent](#set-up-with-an-agent) · [Checks](https://github.com/faqihxdev/browser-bridge/actions/workflows/checks.yml)

<a id="demo"></a>

<img alt="Browser Bridge in 19 seconds: asked to fix a double charge, an agent takes over the Orders tab, its white cursor finds order 4821 and refunds one $84.00 charge, then it replies to the customer in the inbox tab. The toolbar popup lists the tabs Claude Code and Codex hold, and Stop takes one back. When the agent finishes, the cursor disappears and the original favicons return." src="docs/images/demo.webp" />

<sub>Staged with sample data in a mock browser, using the extension's real cursor, favicon overlay and popup.</sub>

## Architecture

A shared Node.js manager routes MCP agents to one persistent Playwright controller and lazy CDP relay per browser over an authenticated local pipe or Unix socket. Browser-launched Native Messaging hosts connect the MV3 extension, and the manager verifies its connection UUID inside the selected browser before calling its APIs, while a persistent helper handles Windows UI Automation.

<img alt="Browser Bridge architecture: MCP agents connect via stdio adapters and an authenticated local pipe to a shared Node.js manager, which routes browser-qualified tab IDs to per-browser Playwright controllers with a lazy loopback CDP relay, verified MV3 extensions over Native Messaging, and a Windows UI Automation helper." src="docs/images/architecture.svg" />

## Engineering highlights

| Area                                        | Implementation                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Verified local trust**                    | Named pipes and Unix sockets authenticate with a 256-bit local credential checked via `timingSafeEqual`. `browser_api` runs only after the manager verifies the extension's Native Messaging UUID inside the selected browser context and confirms no second profile shares it.                                           |
| **Lazy CDP relay and routing**              | Discovery resolves Chromium browsers by name, alias, or stable ID with independent selections per agent, and `<browserId>/<tabId>` IDs pin calls to their browser. The local CDP relay in `src/cdp-relay.ts` lists tabs without attaching page targets until an action needs them.                                        |
| **Tab ownership and cancellation**          | One agent owns each tab on a per-tab queue. Idle claims release after 5 minutes via `releaseIdleMs` and reclaim on the next action. Stopping a tab from the popup cancels its queued work and active batches.                                                                                                             |
| **Low-latency page execution**              | Unobstructed clicks, hovers, and fills take one page call plus input events, and batched actions cut round trips. Headless Chromium medians reach 1.4 ms per click, 1.2 ms per fill, and 8.5 ms for a 1,000-element snapshot, while background tabs act without pacing and keep foreground focus.                         |
| **Visible activity and real-browser tests** | Controlled tabs show a top-layer rounded cursor and favicon overlay. Watched tabs animate tip-led curved paths with rest drift when reduced motion is off, and release restores both. Real-browser suites cover input, ownership, cancellation, navigation, indicators, multi-client MCP, and dual extension connections. |

## Quick start

Needs **Node.js 24** and **pnpm 11.1.1**.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm setup:local --codex
```

Load `dist/extension` unpacked at `chrome://extensions` with Developer mode on, enable debugging at `chrome://inspect/#remote-debugging`, restart your agent, and ask it to control Edge or Brave. The shared manager starts on first connection and exits 10 minutes after the last agent or extension connection closes.

## Set up with an agent

The bundled [setup skill](skills/browser-bridge-setup/SKILL.md) covers installation, browser connection, MCP registration and verification. Paste this into Claude Code, Codex, Cursor, OpenCode or another local agent:

```text
Set up Browser Bridge for me from https://github.com/faqihxdev/browser-bridge.
Read skills/browser-bridge-setup/SKILL.md in that repository and follow it.
Ask which browser, profile and MCP client I want, run the commands yourself, and walk me through the browser steps one at a time.
Finish by opening example.com through Browser Bridge to prove it works.
```

<details>
<summary><strong>Connection modes, configuration, and CLI</strong>: existing profiles, unattended endpoints, MCP clients, and runtime settings</summary>

### Connecting a browser

In each browser, turn on Developer mode at `chrome://extensions` and load unpacked `dist/extension`. Other Chromium browsers redirect these addresses to their own pages. Loading unpacked persists in that profile, while `--load-extension` lasts only for launches with the flag.

Connect each browser in one of two ways:

- **Existing profile.** Enable remote debugging at `chrome://inspect/#remote-debugging` and approve each new connection.
- **Unattended.** Launch with a custom `--user-data-dir`, a fixed nonzero `--remote-debugging-port`, and `--remote-debugging-address=127.0.0.1` in every shortcut, then add the endpoint to `%LOCALAPPDATA%\BrowserBridge\config.json`:

  ```json
  {
    "browser": "edge-agent",
    "browsers": [{ "id": "edge-agent", "browser": "edge", "endpoint": "http://127.0.0.1:19224" }]
  }
  ```

  This skips the approval prompt. Start from a fresh profile and sign in manually, because copied encrypted profile data is unreliable. Port `0` sets the automation flag and can break sign-in; Google sign-in works with a fixed port in Edge.

`--codex` registers the MCP server with Codex; restart the agent connection to load it. Other MCP clients can copy the `mcpServers` entry from `%LOCALAPPDATA%\BrowserBridge\mcp.json`. Duplicate browser names require the browser ID from `pnpm browsers`.

### Operation and configuration

| Setting or command           | Behavior                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROWSER_BRIDGE_HOME`        | Overrides the runtime directory (`%LOCALAPPDATA%\BrowserBridge` on Windows, `~/.local/share/BrowserBridge` on Linux and macOS) that stores settings and credentials.                                                                                                                                                                         |
| `BROWSER_BRIDGE_BROWSER`     | Overrides the default `browser` target from `config.json`.                                                                                                                                                                                                                                                                                   |
| `releaseIdleMs`              | Idle tab release timeout in `config.json` (`300000` ms default; `0` keeps claims until release).                                                                                                                                                                                                                                             |
| `idleMs`                     | Shared manager idle exit timeout in `config.json` (`600000` ms default).                                                                                                                                                                                                                                                                     |
| `browsers`                   | Discovery covers Edge, Chrome, Brave, Vivaldi, Opera, Opera GX, and Chromium, including Scoop installs. Custom entries accept `name`, `aliases`, `userDataDir`, and `endpoint`.                                                                                                                                                              |
| `browsers[].windowsJumpList` | On Windows, takes `appId`, `cacheFile`, `executable`, `arguments`, and optional `shortcuts` (`.lnk` paths) to restore taskbar normal/private tasks (including Edge InPrivate) and replace stripped shortcut arguments with `arguments` (preserving `--source-shortcut-location`). Use the pinned shortcut's profile-specific AppUserModelID. |
| `pnpm browsers`              | Lists discovered and configured browsers with their stable IDs and debugging state.                                                                                                                                                                                                                                                          |
| `pnpm doctor --browser Edge` | Checks attachment and tab reachability for a browser.                                                                                                                                                                                                                                                                                        |
| `pnpm status`                | Reports controller, extension, and tab ownership status.                                                                                                                                                                                                                                                                                     |
| `pnpm stop`                  | Disconnects the controller and restores cursor and favicon indicators.                                                                                                                                                                                                                                                                       |

</details>

<details>
<summary><strong>Performance benchmarks</strong>: median controller latency before and after optimization</summary>

<img alt="Median controller latency before and after optimization" src="docs/images/performance.svg" />

Median controller latency in headless Chromium on Windows 11, compared with the code [before optimization](https://github.com/faqihxdev/browser-bridge/commit/6a66edd). Run `pnpm benchmark:latency` to reproduce it. Background tabs act without pacing. What remains is mostly browser time: a pointer move waits for the next frame, a screenshot waits for one or two frames, and a new tab waits for its renderer process.

</details>

<details>
<summary><strong>Development and checks</strong>: typecheck, formatting, real-browser suites, and CI</summary>

```powershell
pnpm format:check
pnpm check
pnpm test
pnpm test:integration
pnpm test:extension
pnpm benchmark:latency
```

Browser tests and the latency benchmark use isolated Playwright Chromium from `pnpm exec playwright-core install chromium`. Extension tests also require local Native Messaging registration from `pnpm setup:local`. CI runs formatting, types, build, and browser tests on Windows and Linux, plus extension tests on Windows. Use Conventional Commits and `<name>/<type>-<description>` branches, and keep credentials, screenshots, and browser content out of Git.

</details>

<details>
<summary><strong>Scope and practical limits</strong>: supported browsers, capabilities, native UIA, and trust boundaries</summary>

- **Supported browsers.** Browser Bridge supports Chromium browsers; Firefox and Safari need separate backends. Independently named profiles require separate user-data directories, and connection prompts and debugging banners depend on the browser and connection mode.
- **Capabilities.** Browser Bridge exposes page actions, JavaScript evaluation, raw CDP, cookies, network inspection, screenshots, PDFs, file uploads, extension APIs, and Windows UI Automation for inspection, invocation, values, menus, input, and window screenshots.
- **Trust and isolation limits.** Control runs locally, but requested results reach your chosen agent. Tab ownership coordinates agents without isolating shared cookies or storage, and raw CDP and extension APIs are privileged. Favicons depend on site and browser behavior, native input uses the foreground desktop, and protected browser pages and OS security boundaries still apply.

</details>

## Security

Browser Bridge gives local agents privileged browser access. Keep debugging endpoints on loopback and protect the runtime directory. Report vulnerabilities through private reporting as described in [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
