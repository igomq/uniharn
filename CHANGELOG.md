# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2026-11-28

### Added

- Project profiles save a folder with its harness, model, subagent model, standing instructions, default branch, Git workflow notes, common commands and an environment variable allowlist, and can be bound to a workspace. Start a session from a profile next to **New session** or from the Profiles screen.
- Teams are sets of roles that work on one task at the same time, each with its own name, harness, model, reasoning effort, mode and instruction. Starting a team with a task, a folder and an optional profile runs every role as a delegated session, shown as subagents of a parent session or as ordinary sessions without one. A role left on the **Default** model uses the profile's subagent model, and picking **None** when starting a team leaves out the team's saved profile.
- Scheduled tasks send one or more prompts right away, after a delay, at a set time or when released from hold. A task runs in an existing session or in a new session started from a profile, a team or a workspace, can wait for other tasks, can pause a step for confirmation, retries with a delay and can delegate a step to every role of a team. A scheduled team task's model applies to its parent session, and each role keeps its own model.
- The Tasks screen filters by **Active**, **Needs you** and **Finished**, shows each task's steps, dependencies and log, and offers edit until the first step runs. The chat toolbar's **Tasks** button and scheduled task notifications open the tasks for that session. Saving an edit without changing **Start** keeps a released task released.
- The Usage screen shows each harness's official quota and reset time where reported, its account, plan and credit, and the session and delegation totals the gateway counted. Values the harness does not report can be entered by hand, and a token count left empty stays unset, so clearing the last one returns to the session totals.

### Changed

- Subagent controls stay above the chat composer.

### Fixed

- Retrying a failed delegated subagent replays the delegation the gateway saved, so a team role keeps its instruction, mode, effort and model.

## [0.4.6] - 2026-11-25

### Added

- Grok CLI (`grok agent stdio`) is now a built-in ACP harness, so it appears in the harness list and can be delegated to once installed; sign in with `grok login --device-auth` or `XAI_API_KEY`.
- Delegation is easier to inspect and steer: `list_delegations` returns compact filtered summaries, `get_delegation` returns one task with its last activity and can page child events with `sinceSeq`/`limit`, and `delegate_task` reports the task id, base commit and applied model/mode/effort while accepting a validated `effort`.
- Delegated and handed-off prompts now start with a short uniharn contract naming the task id, harness, applied settings, work path, base SHA and branch, and handoffs preserve the session's opening request.

### Changed

- The chat composer is more compact and Codex-like: Subagents moved to the header, reasoning effort and Fast mode live behind a gauge button, the permission shield opens session settings, and sheets render above glass surfaces instead of being squashed.

### Fixed

- Delegation progress no longer loses events that arrive while a child finishes, does not include later unrelated chat turns, and stops serving events after the child session is deleted.
- Model-specific reasoning/speed options are applied in the right order, fixing Devin `Invalid params` failures and Mistral Vibe `max` effort selection.

## [0.4.5] - 2026-11-24

### Added

- The parent chat now has one Subagents view for native harness subagents and uniharn-delegated subagents, with live status, harness/model, worktree and an inline transcript. Users cannot message subagents normally; an urgent-message action uses `_session/steering` for delegated sessions when the harness advertises it and otherwise falls back to a prompt, while native ACP children get a parent-session forwarding instruction.
- Settings > Subagents can set each harness's delegation model, permission mode, effort/fast-like config options and whether delegation is allowed. Delegation applies the safest autonomous mode the harness exposes, never bypass/full-access by default, and refuses harnesses that only offer impractical per-action approval.

### Changed

- Reasoning-effort and fast-mode controls now sit inside the composer bar next to the mode and model chips instead of a separate row, as a compact slider pill and an icon-only switch that wrap to a second line on narrow screens.

## [0.4.2] - 2026-11-24

### Added

- Mistral Vibe CLI is now a built-in ACP harness (`vibe-acp`), with `vibe --setup` as its sign-in command.

### Changed

- Harness accounts no longer only copy an install command. Missing harnesses get an **Install & setup** action that opens a terminal on the gateway and runs the installer plus sign-in command; install links still copy when a harness only publishes a URL.

### Fixed

- Claude Code's install/setup now installs both the Claude Code CLI and the ACP adapter when they are missing.
- Strict-roots gateways can open a no-project terminal in the scratch folder instead of rejecting the home directory, project paths with trailing spaces stay exact, and a custom ACP harness keeps its ID if a built-in later uses the same ID.

## [0.4.1] - 2026-11-23

### Added

- Delegated subagents no longer appear as separate sessions. The parent chat shows a Subagents panel with each child's harness, task, live status, elapsed time and branch, and expands an inline read-only transcript, including nested subagents.
- The home harness picker is a themed glass menu instead of a native select, and session rows show the harness badge for Devin too.
- The composer shows quick reasoning-effort and fast-mode controls when the harness exposes them, plus an always-visible context-window meter.

## [0.4.0] - 2026-11-23

### Added

- The gateway lets go of a session nobody has open in uniharn after 2 minutes without activity (`UNIHARN_IDLE_RELEASE_MS`, `0` turns it off), so the harness's own app can open it. It does this by stopping the agent once all its sessions are idle (Codex keeps the conversation locked even after `session/close`), and the next open starts it again. Codex refused with "This conversation is open in another app" while uniharn held it.
- Images an agent links by a path on the gateway machine (`![shot](/tmp/shot.png)`) now load through the gateway (`fs.image`) instead of showing as broken. Tapping an image in an agent reply opens it full screen.
- Tap an image in the chat to open it full screen. Text files (`.md`, `.txt`, logs, CSV, JSON, YAML) can be attached like images: the app detects their encoding (BOM, UTF-8, EUC-KR, Windows-1252), sends them to the agent as embedded resources, and shows them as chips that open the decoded text. Markdown is rendered.
- Type `/` or `$` in the chat box to pick a skill, plugin or command of the session's harness. Each is inserted with the prefix its harness expects (Codex skills as `$name`, others as `/name`). `$` also finds Codex skills mid-message, and the list scrolls instead of stopping at 6.

### Fixed

- A session whose folder was deleted could not be opened (Claude Code: "`cwd` does not exist on the machine running the agent"). The gateway now recreates the folder empty before loading, so the conversation opens, and the chat says the folder had been deleted. With strict roots only folders inside the allowed roots are recreated.

## [0.3.5] - 2026-11-23

### Added

- Settings › Subagents: a default model per harness for subagent runs, kept apart from chat session models; the subagent form in session controls can pick a model per run.
- Agents can delegate from their own chat: `delegate_task` takes `model` and `background`, `list_harnesses` lists models, and runs an agent starts are linked to its session.
- Work without a project: "No project" in the project picker starts a session in a fresh, empty folder under `<data dir>/scratch` that the gateway creates (`session.create` with `noProject: true`, or with no `cwd`). Scratch folders pass the strict-roots checks, get no workspace, and are listed together on the home screen as "No project". `hello` returns the folder as `scratchDir`.
- Project groups on the home screen collapse and expand from their header; a collapsed group shows its session count. The choice is remembered on the device, and a search shows every group expanded.
- Bulk delete on the home screen: "Select" in the top bar or a session's actions sheet turns rows into checkboxes, each group (and "Waiting for you") gets "Select all", and the dock offers Cancel and "Delete (N)" with a confirmation. Only listed sessions are deleted (hidden empty sessions are not), four at a time; Escape leaves select mode.

### Changed

- Status and connection dots no longer blink.
- The new-session empty state names the session's harness ("What should Codex work on?") and the home screen copy no longer assumes Devin.

## [0.3.1] - 2026-11-23

### Fixed

- The app and `uniharn doctor` could disagree on harness logins after an update: the gateway process kept running the code it started with (the app showed `Unknown request: harnesses.accounts` and Codex/Claude Code as not installed) while `doctor` checked with the new code. The gateway now reports its build and start time in `/healthz` and an `outdated` flag in `hello`; `doctor` prints the running gateway's version and tells you to restart it when it is outdated, and the app shows the same warning in Settings and Harness accounts.

### Added

- Harness login state checked with each CLI's own status command (`devin auth status`, `codex login status`, `claude auth status`, `opencode auth list`, `kiro-cli whoami`) and kept apart from the ACP process state. States are `authenticated`, `unauthenticated`, `expired`, `not_installed`, `error` and `unknown`; a running agent or an unverified API key is never reported as logged in, and an agent's "Authentication required" error marks the harness logged out until the next check. `uniharn doctor` prints the process and login state of each harness, with the reason when it is not logged in.
- Harness accounts screen (Settings › Harness accounts, RPC `harnesses.accounts`) with each harness's login, account, plan and agent process, replacing the Devin CLI and Devin account cards in Settings.
- Devin plan quota (weekly and, where the plan shows it, daily remaining share and reset time) in Harness accounts and in a Devin session's controls, read from the same user-status call the Devin CLI makes with its stored login.

- uniharn logo as the app icon on iOS, Android, desktop, the PWA manifest, favicon, Apple touch icon and Web Push notifications, generated from `app/app-icon.png` with `npx tauri icon`.
- Rebranded the platform to **uniharn** (`me.gomq.uniharn`, `uniharn-gateway`, `uniharn-app`, `UNIHARN_*` env vars) with automatic migration from legacy `DEVIN_MOBILE_*` env vars, `~/.local/share/devin-mobile/token`, and `devin-mobile.*` browser storage keys.
- Harness-agnostic ACP client (`AcpConnection`), `HarnessAdapter` / `HarnessRegistry` foundation, `DevinHarnessAdapter`, and `WorkspaceStore` persistence in the gateway.
- Additive WebSocket RPCs (`harnesses.list`, `harnesses.probe`, `harnesses.configure`, `harnesses.registerCustom`, `harnesses.removeCustom`, `workspaces.list`, `workspaces.create`, `workspaces.get`).
- Generic ACP harness adapter with built-in Codex (`codex-acp`), Claude Code (`claude-code-acp`), OpenCode (`opencode acp`) and Kiro (`kiro-cli acp`) harnesses; Command Code and Antigravity are listed but disabled until pointed at an ACP command. Custom ACP definitions now start real adapters. Per-harness env allowlists.
- Harness picker for new sessions and a harness badge on non-Devin session rows.
- Cross-harness handoff (`session.handoff`) and subagent delegation (`orchestration.delegate`, `orchestration.list`) with optional git worktree isolation, persisted links and `orchestration_link` events. Session controls in the app to hand off a session or run a subagent and open its result.
- Claude Code harness now starts `claude-agent-acp` (falls back to `claude-code-acp`); its model list is shown and switched with `session/set_model`. Authentication errors name the sign-in command and API key variables. Tested harness versions are in docs/HARNESSES.md.
- `uniharn` MCP server (`list_harnesses`, `delegate_task`, `list_delegations`) offered to every ACP session so one harness can delegate to another.
- Notifications: in-app banners and a notification center, plus Web Push for browsers and Home Screen PWAs, for approval requests, finished and failed runs, subagent results, Git conflicts, gateway disconnects and long waits. Per-event settings, duplicate suppression, catch-up after reconnects, and lock-screen-safe text by default. Native FCM/APNs push is not included; see `docs/NOTIFICATIONS.md`.
- Automated `node:test` test suite for gateway config migration, ACP JSON-RPC, harness registry, workspace persistence, and Devin adapter regression, wired into CI.
- Simpler gateway connection: `uniharn pair` shows a one-time, expiring pairing code and QR; the app pairs by scanning it (camera with `BarcodeDetector`/`jsqr`), opening its link, or typing the code, and each device gets its own token. Settings shows gateway details and security warnings, lists paired devices, and can rename, revoke, rotate tokens and pair another device. Revoked devices are disconnected immediately and rejected afterwards. New CLI commands `uniharn doctor`, `status`, `devices list|revoke|revoke-all`, `service install|uninstall|status`, plus `scripts/install-gateway.sh`. Pairing and failed sign-ins are rate limited, secrets are redacted from logs, `--strict-roots` limits paths to the configured roots, and the gateway warns when it runs as root or binds a public address. The master token keeps working.
- Theme engine built on design tokens, with 21 variants across uniharn, Absolutely, Ayu, Catppuccin, Dracula, Everforest, GitHub, Gruvbox and Linear. Themes cover surfaces, Liquid Glass, chat, code blocks, diffs, approvals, the terminal's ANSI colors and syntax highlighting. Settings → Appearance adds theme search, light and dark themes that follow the system, and custom accent colors. Existing Light/Dark/Dim and accent settings migrate automatically. App tests cover theme registration, contrast, migration and persistence. See [docs/themes.md](docs/themes.md).
- Git and worktree management: the Changes screen now stages and unstages files, shows staged and unstaged diffs, commits (with amend), fetches, pulls and pushes (force push behind a typed confirmation), lists history with commit details, switches, creates and deletes branches, resolves merge, rebase and cherry-pick conflicts (ours, theirs or edit), and creates, compares, merges and removes worktrees. A PRs tab lists, views, diffs and creates GitHub pull requests through the host's `gh` login and links one to the session. Destructive actions need explicit confirmation on both the app and the gateway.

### Fixed

- Updated the built-in Codex harness install hint to recommend `@agentclientprotocol/codex-acp` instead of the deprecated `@zed-industries/codex-acp`.
- Chat composer placeholder now shows the active session's harness name instead of always saying "Message Devin".
- Notification Center popover now closes automatically on route navigation and `Escape`.

### Security

- The gateway removes `UNIHARN_TOKEN` from its environment at startup, so harnesses, terminals and tasks no longer inherit the master token. SECURITY.md describes the uniharn threat model (pairing, harnesses, MCP server, worktrees, Web Push).

## [0.2.0] - 2026-11-22

### Added

- Layouts for iPhone, Android phones and iPad or Android tablets. On wide screens the session list stays in a collapsible sidebar next to the open session.
- A translucent Liquid Glass-style interface with light, dark and dim themes and accent colors. It respects the system Reduce Transparency and Reduce Motion settings.
- Session search. Sessions waiting for approval are listed first.
- The composer keeps an unsent draft for each session.
- Copy a reply.
- Live elapsed time while Devin works.
- A +/− diff summary in the chat header that opens the Changes screen.
- Paste or drop images into the composer.
- Hardware keyboard shortcuts on tablets: Cmd/Ctrl+N for a new session, Cmd/Ctrl+K to search sessions, Cmd/Ctrl+, for settings, Cmd/Ctrl+\ to toggle the sidebar, and Esc to stop a running turn.
- The MIT license, a contributing guide, a code of conduct, a security policy, and issue and pull request templates.
- GitHub Releases for version tags, with the Android APK and the iOS IPA attached. Optional repository secrets give the APK a stable signature so updates install over the previous version.

### Changed

- Redesigned interface.
- The app identifier is now `me.gomq.devinmobile`. The app installs as a new app, so remove the old one.

### Fixed

- Session titles no longer take the accent color.

## [0.1.0] - 2026-11-21

First release.

### Added

- A Node gateway that runs one long-lived `devin acp` process and exposes it over an authenticated WebSocket, with Git status and diff, a test runner and PTY terminals that survive client disconnects.
- Sequence-numbered session events, so clients that reconnect receive only what they missed.
- A SvelteKit mobile UI with sessions and projects, streamed chat with Markdown and code, collapsible thinking and tool calls, image attachments, approvals that show the command or diff, mode, model, thinking level and speed controls, a Changes screen with per-file diffs and test runs, and a terminal for a shell or the `devin` TUI.
- A Fusion pair picker and a model chip in the composer, dark and dim themes, accent colors and subtle motion.
- The Devin plan, session token and context usage, and a link to the quota and credits page.
- Pretendard for UI text and JetBrains Mono for code and the terminal.
- A Tauri v2 shell, with CI builds of an arm64 Android APK and an unsigned iOS IPA on request or for version tags.
- Notifications while the app is in the background, where the webview supports them.

### Fixed

- The Android composer stays above the keyboard, and status bar icons are readable.
- iOS no longer zooms into text inputs, and long permission options scroll.
- The gateway pages through the whole session list, loads a session once when several clients open it at the same time, and resolves pending approvals on clients when the agent exits.
- Deleting a session on a Devin CLI version that cannot delete sessions reports an error instead of claiming success.
- A Content-Security-Policy for the native webview that still allows inline styles.

[Unreleased]: https://github.com/igomq/uniharn/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/igomq/uniharn/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/igomq/uniharn/releases/tag/v0.1.0
