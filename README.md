# toolbox-upgrade

TERA Toolbox with the Graphite interface, maintained by **CEM** and based on [tera-private-toolbox/tera-toolbox](https://github.com/tera-private-toolbox/tera-toolbox). Original component credits and licenses are retained.

![Graphite settings](docs/images/graphite-settings.png)

## Download and run

The top-left corner of the window shows **New Toolbox** and the installed version. Version 2.0.7 includes Electron 45.8.0 and Node.js 24.24.0.

**Upgrading from 2.0.6** requires one complete restart with self-updates enabled. Wait for v2.0.7 to appear before starting the game.

**Upgrading from 2.0.2 through 2.0.5 to 2.0.7** requires two complete launches with self-updates enabled. The first updates the installer and keeps the previous runtime. Once the window opens, fully exit Toolbox and open it again to install 2.0.7 and all four core modules. Wait for the final restart before starting the game. If a previously updated installation reports a missing transport manifest after staging, fully exit and reopen the Admin launcher to resume the pending update.

1. Download [toolbox-upgrade-v2.0.7-windows-x64.zip](https://github.com/Volframid/tera-toolbox/releases/download/v2.0.7/toolbox-upgrade-v2.0.7-windows-x64.zip). The portable ZIP includes its verified Electron runtime; GitHub's automatic source archives do not.
2. Extract the entire archive into a writable folder. Run **TeraToolbox.exe** and approve its Windows administrator prompt.
3. Click **Start Toolbox**, then start your game through its usual launcher. When switching Toolbox installations, close and restart the game so its client interface belongs to the intended installation.

Windows 10 or later, a 64-bit Windows installation and a compatible 64-bit game client are required. **TeraToolbox.exe is the only supported application entry point.** No separate Node.js installation is needed for the portable package. CLI and NoAdmin applications have been retired.

Protocol, server and module compatibility still depend on the game patch and installed modules. A newer JavaScript engine alone does not establish compatibility or promise lower ping, higher FPS or smoother skill transitions.

## Runtime and components

| Component | Bundled target |
| --- | --- |
| Electron | 45.8.0, Windows x64 |
| Node.js supplied by Electron | 24.24.0 |
| V8 supplied by Electron | 15.6, native module ABI 150 |
| Default modules | command, library, tera-game-state, external-interface |

Electron provides Node.js and the JavaScript engine together. Installing a newer system Node.js does not upgrade this application. Exact compatible dependency pins, source revisions and license locations are recorded in [BUNDLED_DEPENDENCIES.json](BUNDLED_DEPENDENCIES.json), [runtime.json](runtime.json) and [NOTICE.md](NOTICE.md).

Native assets are checked before Toolbox starts. The optimized cipher is selected only when the CPU and operating system support its required instructions; a verified generic implementation covers other supported x64 CPUs. Missing or corrupt native components produce a visible error.

The portable runtime is stored under `runtime/electron-45.8.0-win32-x64/`. Source checkouts need the same verified runtime before they can run; use the portable package for normal installation. Global Node.js, AutoHotkey, external tools and personal modules are not installed or upgraded by this release.

## Updates and existing installations

After a confirmed update, Toolbox checks older bundled Electron versions and removes only verified, inactive copies. Locked, altered or unrecognized directories are left alone. Toolbox retries on a later startup after a lock is released.

The 2.0.5 maintenance update hides the two internal update directories in Windows Explorer. After a confirmed update, Toolbox removes verified obsolete migration files and completed staging copies. It retains the current recovery journal and helper, skips pending or failed updates and leaves unrecognized files alone.

The existing [Volframid/tera-toolbox](https://github.com/Volframid/tera-toolbox) update channel is retained. Its repository name does not change the product's **toolbox-upgrade** name.

New portable installations use the **master** stable update channel, with Toolbox and module updates enabled. Existing installations retain their selected branch and update preferences. Users on the old stable Electron version receive the automatic transition when core updates are enabled and Toolbox is fully closed and reopened. Early modern 2.0.0/2.0.1 previews need the separate repair route described below.

The four bundled modules are required Toolbox components. Their code is supplied by a hash-verified package in each Toolbox release and is refreshed automatically even when general module updates or their individual update switches are disabled. Their existing settings and load preferences are preserved. Third-party modules keep their own update sources and update preferences.

Startup verifies and restores the required core components before module code can run. Start then checks enabled third-party module updates and installs missing dependencies before the game connection becomes ready. Independent manifest checks overlap in small batches; file verification and installation stay ordered.

The supported automatic transition starts from the existing **Admin TeraToolbox.exe** with core updates enabled. It downloads an immutable, hash-verified migration payload first. The old updater's late runtime hook then verifies that payload, obtains the pinned runtime and prepares the new core. Activation happens after the old Toolbox process exits. The first successful new native/UI startup confirms the transaction; interrupted or unconfirmed activation is recovered on a later launch.

`config.json`, personal modules, module settings, update/load preferences, imported backgrounds and logs are preserved. Browser caches use a new `profiles/electron-45/` directory; old Chromium caches are not imported into the new engine. The four core components are updated with Toolbox regardless of module-update opt-outs; those opt-outs continue to govern optional modules. Existing core-module descriptors and configuration files are retained, while their published implementation files are replaced as needed. Other installed modules remain local and are not removed by this update.

All bundled component files are verified before any component is changed. Replacement files are staged and atomically installed while module loading and module-management actions are blocked. If installation is interrupted, the next startup retries from the verified local bundle; Toolbox does not run modules with an incomplete core-component installation. This component installation rolls forward after the ordinary core startup transaction has been confirmed.

The old updater writes its final compatibility hook in place. It cannot provide a power-loss guarantee for that first legacy write. After an interrupted download, launch the same Admin application online again so the unchanged old updater can repair incomplete payload files before loading the hook. Do not manually run downloaded payload JavaScript or mix files from different releases.

Users with core updates disabled do not receive an automatic migration. If normal retry cannot recover an installation, extract the complete portable release to a separate folder, keep the previous installation, and move only the desired configuration and personal modules after checking their compatibility. Do not copy old executable files, native libraries, runtimes or browser profiles over the new package. `tools/repair-installation.cjs` is a developer recovery utility that stages verified changes for an explicit installation; it is not another supported application launcher.

Known official retired launcher files are cleaned only after a confirmed upgrade. Unrecognized modified files are preserved. Old CLI entry scripts display a retirement message rather than starting the new core on an unsupported runtime.

## Interface and modules

Graphite includes Overview, searchable Modules with list/grid views, Console and Settings. Black, Grey, White and Pink themes also apply to built-in module settings windows. Existing interface languages remain selectable.

Glass transparency, background blur and custom image/video backgrounds are configurable in Settings. Animated backgrounds pause when the window is hidden or glass is disabled. Personal background assets are stored locally and are not included in release packages.

The main renderer and built-in module windows use sandboxing and context isolation. Modules with custom renderers that depend on CommonJS, Electron remote or custom privileged preloads require individual migration; weakening those controls is not a supported compatibility fix.

## In-game diagnostics

- `/8 help` lists registered commands. Try `/8 help search buff`, `/8 help module command`, `/8 help fav ext`, `/8 help favorites` or `/8 help conflicts`.
- `/8 lib status` reports the shared DataCenter cache. Use `/8 lib item 986420`, `/8 lib buff 70258` or `/8 lib hooks` to inspect names and repeated subscriptions.
- `/8 ext status` checks the stream and control endpoints. `/8 ext clients` lists local stream connections, queued bytes and last writes. Use `/8 ext label 1 Meter` with the displayed connection ID. The protocol has no verified app name. Labels expire on disconnect.
- After a Meter interruption, check `/8 ext history` for the last six disconnects and their socket events. A remote close alone does not identify the cause.
- `/8 ext stats` reports frames, bytes processed, bytes submitted across clients, writes encountering backpressure and control handler timing. Write completion samples cover the local socket only, at most once per second per connection. They do not measure game ping or time spent inside Meter.

## Source and packaging

Public payloads use the explicit [distribution-files.json](distribution-files.json) allowlist. Only the four bundled module source trees are included. Private settings, other modules, logs, work directories, local journals and performance TODO files are excluded.

`tools/build-manifest.cjs` generates the distinct legacy transport and modern release views using `tools/render-legacy-shim.cjs`. Required modules are carried as core data under `data/core-modules/`; the public `mods/` copies used by clean installations must exactly match that bundle. `tools/build-release.py` packages the verified public tree together with the pinned official runtime. It rejects unexpected files, unsafe paths, hash mismatches and private payload paths. Native source and build requirements are provided under `native/`; generated build directories and private evidence are not distributable source.

The current update protocol accepts core updates using the same recovery helper. Changing recovery-helper code requires a reviewed cold migration with a matching portable worker and native trust pins; publishing that change as an ordinary update is unsupported.

Report reproducible problems through [GitHub Issues](https://github.com/Volframid/tera-toolbox/issues), including the Toolbox/runtime version and relevant log lines. Remove personal information and credentials before sharing logs.


## Repairing an early Electron preview update

The early 2.0.0 RC1 and 2.0.1 test builds could misread Electron's ASAR archive during a core update. An affected installation can show **Update recovery needs attention** even when the physical runtime files are valid. Keep its configuration, personal modules and entire recovery directory intact. Do not delete recovery metadata or reset its launch flags.

These early modern previews need the complete new portable package for this repair; their old automatic handoff cannot safely install the fix itself. The compatibility view leaves their normal core check unchanged rather than starting that unsafe transition. The original legacy Toolbox migration and the repaired modern update channel use the complete verified production release.

For a clean installation, extract the new portable package into a separate folder and run its Admin TeraToolbox.exe. To recover a failed existing installation, first close Toolbox and its update workers. Open **PowerShell as Administrator in the newly extracted portable folder**, then use the bundled runtime and the explicit target path:

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$env:ELECTRON_NO_ASAR = '1'
Remove-Item Env:NODE_OPTIONS,Env:NODE_PATH,Env:TOOLBOX_GUI_TEST,Env:TOOLBOX_TEST_PROFILE -ErrorAction SilentlyContinue
& '.\runtime\electron-45.8.0-win32-x64\electron.exe' '.\tools\repair-installation.cjs' --target 'C:\Your\Existing\Toolbox' --recover-and-launch
```

Replace the example target with the existing failed installation. Source and target must be different folders. The repair verifies the full portable source and runtime, validates the existing recovery helper, refuses live update owners, rolls back the owned failed transaction, and stages the new release before restarting. User settings and module preferences remain in place. The failure marker is cleared only after a normal successful GUI startup confirms the repaired update. Unrecognized files or ownership conflicts stop repair visibly.
