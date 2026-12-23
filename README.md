# agy-chrome-use

**English** | [简体中文](README.zh-CN.md)

Stateful Chrome browser REPL plugin (`agy-chrome-use` / `agy_chrome_use`, `cua_exec`) for **Google Antigravity (AGY)**.

## Features

- **Foolproof Pre-Flight Check & One-Click Install**: Verifies Node.js (`>= 20`), `npm`, and Google Chrome before installing; refuses installation with clear diagnostics if missing, or installs missing prerequisites automatically on user confirmation / `-AutoInstall` / `--auto-install`, then installs dependencies, builds, registers the plugin, and verifies the MCP server handshake.
- **Automatic URL & Browser Routing**: Bundled `rules/AGENTS.md` and `skills/cua-repl/SKILL.md` instruct AGY to automatically invoke `agy-chrome-use` whenever you share a URL, domain, or ask to interact with a web page / active Chrome tab.
- **One-Time First-Use Authorization**: Prompts once for explicit approval on the first `cua_exec` call and saves it in `PLUGIN_DATA/auth.json` for all future sessions.
- **Open-Chrome-First Connection**:
  1. Attaches to an already-open Chrome window via CDP (`AGY_CHROME_CDP_URL`, default `http://127.0.0.1:9222`, or Chrome's built-in `chrome://inspect/#remote-debugging` channel — kept alive across turns within a session to avoid repeated permission prompts).
  2. Falls back automatically to a visible persistent managed Chrome window (`PLUGIN_DATA/chrome-profile`) when remote debugging is not enabled.
- **Safe Human Handoff**: Automatically stops and hands control back to you (via `cua_reset({ scope: "control" })` without closing managed windows) whenever encountering login passwords, 2FA/MFA, CAPTCHAs, or sensitive payment/destructive confirmations.
- **Hardened Sandbox + Semantic Tree + Visual HUD**: Runs scripts in an isolated `worker_threads` + `node:vm` sandbox, masks `input[type="password"]` as `***`, checks Shadow DOM occlusion, blocks SSRF/unsafe redirects, keeps the virtual cursor visible throughout active browser operations, and automatically hides all HUD overlays when control is released or the turn ends.

---

## Quick Install

### Option A: Antigravity CLI (Zero Config)

Requires **Node.js `>= 20`**, `npm`, and **Google Chrome**:

```bash
agy plugin install https://github.com/Nexro920/agy-chrome-use
```

On first launch, `mcp-launcher.mjs` automatically bootstraps runtime dependencies into `PLUGIN_DATA` without modifying the read-only plugin directory.

### Option B: Zero-Clone Foolproof Installer (Auto-Checks & Installs Node.js / Chrome)

### Windows (PowerShell)

Interactive (checks environment first; asks before auto-installing missing Node.js / Chrome):

```powershell
irm https://raw.githubusercontent.com/Nexro920/agy-chrome-use/main/scripts/bootstrap.ps1 | iex
```

Unattended one-click auto-install (automatically installs missing Node.js LTS / Chrome via `winget` + builds + verifies):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Nexro920/agy-chrome-use/main/scripts/bootstrap.ps1))) -AutoInstall
```

### macOS / Linux (Bash)

Interactive:

```bash
curl -fsSL https://raw.githubusercontent.com/Nexro920/agy-chrome-use/main/scripts/bootstrap.sh | bash
```

Unattended one-click auto-install:

```bash
curl -fsSL https://raw.githubusercontent.com/Nexro920/agy-chrome-use/main/scripts/bootstrap.sh | bash -s -- --auto-install
```

---

## Install from Local Clone

```bash
git clone https://github.com/Nexro920/agy-chrome-use.git
cd agy-chrome-use
```

**Windows (PowerShell):**

```powershell
# Check environment only (no changes)
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1 -CheckOnly

# Install (checks environment first; prompts or refuses if prerequisites missing)
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1

# Install + auto-install missing Node.js / Chrome via winget
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1 -AutoInstall

# Uninstall (preserves auth & chrome-profile; add -PurgeData to delete all data)
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1 -Uninstall
```

**macOS / Linux (Bash):**

```bash
# Check environment only
bash ./scripts/install-local.sh --check-only

# Install (checks environment first; prompts or refuses if prerequisites missing)
bash ./scripts/install-local.sh

# Install + auto-install missing prerequisites (Homebrew / apt / dnf)
bash ./scripts/install-local.sh --auto-install

# Uninstall (add --purge-data to also delete auth & chrome-profile)
bash ./scripts/install-local.sh --uninstall
```

---

## How First Use Works

1. Send any browser prompt in AGY (e.g. `Open https://github.com and check trending`).
2. On the very first run, AGY will pause and ask you to approve one-time authorization. Confirm once, and it is persisted for future sessions.
3. By default, if Chrome remote debugging isn't enabled, AGY opens a visible **managed Chrome window** whose cookies/logins persist across sessions.
4. **Optional — Reuse your existing logged-in Chrome window**:
   - **Recommended (no permission re-prompts or top banner)**: Launch a dedicated CDP-enabled Chrome window with an isolated profile:
     - Windows: `powershell -ExecutionPolicy Bypass -File .\scripts\launch-chrome-debug.ps1`
     - macOS / Linux: `bash ./scripts/launch-chrome-debug.sh`
   - **Or via Chrome 136+ `chrome://inspect/#remote-debugging`**: Turn on remote debugging in Chrome and click **Allow** once (kept alive within the MCP session so Chrome doesn't re-prompt across turns; note that Chrome's native *"Automation is controlling Chrome / Turn off in Settings"* top infobar is controlled by Chrome itself as long as remote debugging is active until dismissed or turned off in Chrome Settings; call `cua_reset({ scope: "browser" })` to force-disconnect).
5. When a page requires passwords, 2FA, CAPTCHAs, or payments, AGY pauses and releases control so you can complete the step safely in Chrome, then continue by replying to AGY.

## Development & Tests

```bash
npm install
npm test
```

## License

This repository is licensed under the **MIT + NO CLAUDE License (MITNC-1.0)** (`LicenseRef-MITNC-1.0`). See [LICENSE](LICENSE) for full terms.
