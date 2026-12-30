---
name: browser-bridge-setup
description: Install Browser Bridge for a user, connect their Chromium browser and MCP client, and verify control. Use when asked to set up, connect or repair Browser Bridge.
---

# Set up Browser Bridge

You run the commands. The user does the browser steps, because extension and debugging pages need their click. Give them one step at a time and wait for each.

## Agree on the setup

Tell the user first: once connected, any local agent using Browser Bridge can read and act in every site that browser is signed in to, with no per-site approval.

Ask together:

- **Which browser?** Edge, Chrome, Brave, Vivaldi, Opera, Opera GX or Chromium.
- **Which profile?** Their existing profile keeps every sign-in and asks for approval on each new connection. A separate agent profile connects unattended, and they sign in to it once. Recommend the existing profile unless they need unattended control.
- **Which MCP client?** Usually the one you are running in.
- **Where should the checkout live?** The browser and client load files from it, so it needs a permanent folder.

Ask before installing Node.js or pnpm, editing an existing client configuration, or restarting their browser. Never print or commit the `credential` file in the runtime directory.

## Install

Needs Node.js 24 and pnpm 11.1.1. Reuse an existing checkout.

```sh
git clone https://github.com/faqihxdev/browser-bridge.git
cd browser-bridge
pnpm install --frozen-lockfile
pnpm build
pnpm setup:local
```

`setup:local` registers the Native Messaging host for the current user and prints JSON. Use its `extensionDirectory`, `runtimeDirectory` and `agentCommand` below. It keeps an existing `config.json`.

## Connect the browser

Ask the user to:

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select `extensionDirectory`. If the extension was already loaded, reload it.
2. For an existing profile, open `chrome://inspect/#remote-debugging` and turn on remote debugging. Edge, Brave and others redirect both addresses to their own pages.

For a separate agent profile, follow **Unattended** under "Connecting a browser" in the [README](../../README.md). Keep the port fixed and nonzero, and the address on `127.0.0.1`. Do not copy profile files, and let the user sign in themselves.

## Register the MCP client

Use the `command` and `args` from `agentCommand`. They are absolute paths.

| Client      | Registration                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------- |
| Claude Code | `claude mcp add --scope user browser_bridge -- <command> <args>`                                    |
| Codex       | `pnpm setup:local --codex`                                                                          |
| Others      | Merge the `browser_bridge` entry from `mcp.json` in `runtimeDirectory` into the client's own format |

Keep the client's other servers. If `browser_bridge` is already registered, compare the paths before replacing it.

## Verify

Tell the user to approve the browser's connection prompt, then run this with their browser's name:

```sh
pnpm doctor --browser Edge
```

Require `browserReachable: true`, and `connected` and `extensionConnected` both `true` on that browser's entry in `browsers`. The top-level `extensionConnected` can come from another browser.

Then have the user restart the client. In the new session, call `browser_open` with `https://example.com`, read it with `browser_snapshot`, and close it with `browser_page` and `op: "close"`. Setup is done when that works.

| Problem                           | Fix                                                                        |
| --------------------------------- | -------------------------------------------------------------------------- |
| No debugging endpoint             | Turn on remote debugging in the selected browser, then run `pnpm browsers` |
| Connection times out              | Approve the prompt in the browser, then run `pnpm doctor` again            |
| `extensionConnected` is `false`   | Reload the extension. If the checkout moved, run `pnpm setup:local` first  |
| Ambiguous browser name            | Pass the stable ID from `pnpm browsers`                                    |
| Client shows no `browser_*` tools | Check its registration paths, then restart it                              |

Report the browser, profile type, client and verification result. Mention that the toolbar popup shows which agent holds each tab and can stop it, and that `pnpm stop` disconnects everything.
