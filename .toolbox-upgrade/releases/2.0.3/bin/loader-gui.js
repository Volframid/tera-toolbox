const path = require("path");
const { spawn } = require('child_process');
const GUIBridge = require('./gui-bridge');
const { app, BrowserWindow, powerMonitor, Tray, Menu, ipcMain, shell } = require("electron");
const DataFolder = path.join(__dirname, "..", "data");
const ModuleFolder = path.join(__dirname, "..", "mods");

// MUI
const mui = require("tera-toolbox-mui").DefaultInstance;

function InitializeMUI(language) {
	const { InitializeDefaultInstance } = require("tera-toolbox-mui");
	InitializeDefaultInstance(language);
}

// Configuration
function LoadConfiguration() {
	try {
		return require("./config").loadConfig();
	} catch (_) {
		const { dialog } = require("electron");

		dialog.showMessageBoxSync({
			"type": "error",
			"title": mui.get("loader-gui/error-config-file-corrupt/title"),
			"message": mui.get("loader-gui/error-config-file-corrupt/message", { "supportUrl": global.TeraProxy.SupportUrl })
		});

		app.exit();
	}
}

function SaveConfiguration(newConfig) {
	global.TeraProxy.DevMode = !!newConfig.devmode;
	global.TeraProxy.GUITheme = newConfig.gui.theme;

	InitializeMUI(newConfig.uilanguage);

	require("./config").saveConfig(newConfig);
}

// Migration
function Migration() {
	try {
		const { ToolboxMigration } = require("./migration");
		ToolboxMigration();
	} catch (e) {
		const { dialog } = require("electron");

		dialog.showMessageBoxSync({
			"type": "error",
			"title": mui.get("loader-gui/error-migration-failed/title"),
			"message": mui.get("loader-gui/error-migration-failed/message", { "supportUrl": global.TeraProxy.SupportUrl })
		});

		app.exit();
	}
}

// Installed mod management
const AvailableModuleListUrl = "https://raw.githubusercontent.com/tera-private-toolbox/tera-mods/master/modulelist.json";
const { listModuleInfos, installModule, uninstallModule, toggleAutoUpdate, toggleLoad } = require("tera-mod-management");

let CachedAvailableModuleList = null;
async function getInstallableMods(forceRefresh = false) {
	// (Re)download list of all available modules if required
	if (!CachedAvailableModuleList || forceRefresh) {
		const fetch = require("node-fetch");
		try {
			CachedAvailableModuleList = await (await fetch(AvailableModuleListUrl)).json();
		} catch (e) {
			showError(e.toString());
			return [];
		}
	}

	// Filter out already installed mods
	const installedModInfos = listModuleInfos(ModuleFolder);
	return CachedAvailableModuleList.filter(modInfo => !installedModInfos.some(installedModInfo => installedModInfo.name === modInfo.name.toLowerCase()));
}

// Proxy Main
let proxy = null;
let proxyRunning = false;
let proxyStarting = false;
let mainWindowReady = false, mainRenderer = null, startupConfirming = false;
let startupComplete = false;
let finishStartup;
const startupReady = new Promise(resolve => { finishStartup = resolve; });
function confirmProductionGui() {
	if (!mainWindowReady || !gui || !gui.window || mainRenderer !== gui.window.webContents || startupConfirming) return;
	startupConfirming = true;
	Promise.resolve().then(() => global.ToolboxProductionStartup.confirmGuiReady()).then(() => { startupComplete = true; finishStartup({ ok: true }); }).catch(error => {
		finishStartup({ ok: false, error });
		console.error('toolbox-upgrade startup confirmation failed: ' + error.message);
		if (process.env.TOOLBOX_GUI_TEST !== '1') require('electron').dialog.showErrorBox('toolbox-upgrade startup error', error.message);
		app.exit(1);
	});
}
function requireStartupComplete() {
	if (!startupComplete || proxyStarting) throw Error('Toolbox is still preparing its core components. Try again after startup completes.');
}
function _StartProxy(ModuleFolder, ProxyConfig) {
	if (proxy || proxyRunning)
		return false;

	const TeraProxy = require("./proxy");
	proxy = new TeraProxy(ModuleFolder, DataFolder, ProxyConfig);
	try {
		// Switch to highest process priority so we don't starve because of game client using all CPU
		const { setHighestProcessPriority } = require("./utils");
		setHighestProcessPriority();

		// Start proxy
		proxy.run();
		proxyRunning = true;
		return true;
	} catch (_) {
		console.error(mui.get("loader-gui/error-cannot-start-proxy"));
		proxy = null;
		proxyRunning = false;
		return false;
	}
}

async function StartProxy(ModuleFolder, ProxyConfig) {
	if (proxy || proxyRunning || proxyStarting)
		return false;

	proxyStarting = true;
	try {
	if (process.env.TOOLBOX_GUI_TEST === '1') throw Error('Proxy start is disabled during GUI validation.');
	const startup = await startupReady;
	if (!startup.ok) throw startup.error;
	require('./native-gate.cjs').assertReady();
	await require('./core-modules.cjs').ensureCoreModules({ root: path.join(__dirname, '..') });

	if (ProxyConfig.noupdate) {
		console.warn(mui.get("loader-gui/warning-noupdate-1"));
		console.warn(mui.get("loader-gui/warning-noupdate-2"));
		console.warn(mui.get("loader-gui/warning-noupdate-3"));
		console.warn(mui.get("loader-gui/warning-noupdate-4"));
		console.warn(mui.get("loader-gui/warning-noupdate-5"));
	} else {
		const autoUpdate = require("./update");

		try {
			const updateResult = await autoUpdate(ModuleFolder, ProxyConfig.updatelog, true, ProxyConfig.branch || 'master', true);
			updateResult.legacy.forEach(mod => console.warn(mui.get("loader-gui/warning-update-mod-not-supported", { "name": mod.name })));
			updateResult.failed.forEach(mod => console.error(mui.get("loader-gui/error-update-mod-failed", { "name": mod.name })));
		} catch (e) {
			console.error(mui.get("loader-gui/error-update-failed"));
			console.error(e);
		}
	}

	await require('./core-modules.cjs').ensureCoreModules({ root: path.join(__dirname, '..') });
	return _StartProxy(ModuleFolder, ProxyConfig);
	} finally { proxyStarting = false; }
}

async function StopProxy() {
	if (!proxy || !proxyRunning)
		return false;

	// Stop proxy
	proxy.destructor();
	proxy = null;
	proxyRunning = false;

	// Switch back to normal process priority
	const { setNormalProcessPriority } = require("./utils");
	setNormalProcessPriority();

	return true;
}

// Periodic update check
let UpdateCheckInterval = null;
let UpdateChecker = null;
function startUpdateCheck(branch, onUpdateAvailable, interval = 30 * 60 * 1000) {
	if (UpdateCheckInterval || UpdateChecker)
		return;

	UpdateChecker = require('./update-channel').createUpdater(branch);

	UpdateCheckInterval = setInterval(async () => {
		try {
			const CheckResult = await UpdateChecker.check();
			if (CheckResult && CheckResult.operations && CheckResult.operations.length > 0)
				onUpdateAvailable();
		} catch (_) {
			// Ignore
		}
	}, interval);
}

function stopUpdateCheck() {
	clearInterval(UpdateCheckInterval);
	UpdateCheckInterval = null;
	UpdateChecker = null;
}

// Clean exit
const isWindows = process.platform === "win32";

function cleanExit() {
	console.log(mui.get("loader-gui/terminating"));

	StopProxy().then(() => {
		if (isWindows)
			process.stdin.pause();
	});
}

if (isWindows) {
	require("readline").createInterface({
		"input": process.stdin,
		"output": process.stdout
	}).on("SIGINT", () => process.emit("SIGINT"));
}

process.on("SIGHUP", cleanExit);
process.on("SIGINT", cleanExit);
process.on("SIGTERM", cleanExit);

// IPC
GUIBridge.on("init", (event, _) => {
	if (gui && gui.window && event.sender === gui.window.webContents) { mainRenderer = event.sender; confirmProductionGui(); }
	event.sender.send("set config", config);
	event.sender.send("proxy running", false);
	event.sender.send("is admin", global.TeraProxy.IsAdmin);

	if (config.noselfupdate) {
		console.warn(mui.get("loader-gui/warning-noselfupdate-1"));
		console.warn(mui.get("loader-gui/warning-noselfupdate-2"));
		console.warn(mui.get("loader-gui/warning-noselfupdate-3"));
		console.warn(mui.get("loader-gui/warning-noselfupdate-4"));
		console.warn(mui.get("loader-gui/warning-noselfupdate-5"));
	}

	if (config.gui.autostart) {
		event.sender.send("proxy starting");
		console.log(mui.get("loader-gui/proxy-starting"));
		StartProxy(ModuleFolder, config).then((result) => {
			event.sender.send("proxy running", result);
		}).catch(error => { event.sender.send("proxy running", false); showError(String(error.message || error)); });
	}
});

GUIBridge.on("start proxy", (event, _) => {
	if (proxy || proxyRunning)
		return;

	event.sender.send("proxy starting");
	console.log(mui.get("loader-gui/proxy-starting"));
	StartProxy(ModuleFolder, config).then((result) => {
		event.sender.send("proxy running", result);
	}).catch(error => { event.sender.send("proxy running", false); showError(String(error.message || error)); });
});

GUIBridge.on("stop proxy", (event, _) => {
	if (!proxy || !proxyRunning)
		return;

	console.log(mui.get("loader-gui/proxy-stopping"));
	StopProxy().then(() => {
		event.sender.send("proxy running", false);
		console.log(mui.get("loader-gui/proxy-stopped"));
	});
});

GUIBridge.on("get config", (event, _) => {
	event.sender.send("set config", config);
});

GUIBridge.on("set config", (event, newConfig) => {
	config = GUIBridge.checkedConfig(newConfig, config);
	SaveConfiguration(config);
	event.sender.send("set config", config);
});

GUIBridge.on("get mods", (event, _) => {
	event.sender.send("set mods", listModuleInfos(ModuleFolder));
});

GUIBridge.on("get installable mods", (event, _) => {
	if (process.env.TOOLBOX_GUI_TEST === '1') { event.sender.send("error", "Module downloads are disabled during GUI validation."); return; }
	getInstallableMods(true).then(mods => event.sender.send("set installable mods", mods));
});

GUIBridge.on("install mod", (event, modInfo) => {
	if (process.env.TOOLBOX_GUI_TEST === '1') throw Error("Module installation is disabled during GUI validation.");
	requireStartupComplete();
	if (!modInfo || typeof modInfo.name !== "string") throw Error("Invalid module installation request.");
	installModule(ModuleFolder, modInfo);
	console.log(mui.get("loader-gui/mod-installed", { "name": modInfo.name }));
	getInstallableMods().then(mods => event.sender.send("set installable mods", mods));
});

GUIBridge.on("toggle mod load", (event, modInfo) => {
	requireStartupComplete();
	modInfo = GUIBridge.installedModule(modInfo, ModuleFolder);
	toggleLoad(modInfo);
	console.log(mui.get("loader-gui/mod-load-toggled", { "enabled": modInfo.disabled, "name": modInfo.rawName }));
	event.sender.send("set mods", listModuleInfos(ModuleFolder));
});

GUIBridge.on("toggle mod autoupdate", (event, modInfo) => {
	requireStartupComplete();
	modInfo = GUIBridge.installedModule(modInfo, ModuleFolder);
	toggleAutoUpdate(modInfo);
	console.log(mui.get("loader-gui/mod-updates-toggled", { "updatesEnabled": modInfo.disableAutoUpdate, "name": modInfo.rawName }));
	event.sender.send("set mods", listModuleInfos(ModuleFolder));
});

GUIBridge.on("uninstall mod", (event, modInfo) => {
	requireStartupComplete();
	modInfo = GUIBridge.installedModule(modInfo, ModuleFolder);
	uninstallModule(modInfo);
	console.log(mui.get("loader-gui/mod-uninstalled", { "name": modInfo.rawName }));
	event.sender.send("set mods", listModuleInfos(ModuleFolder));
});

GUIBridge.on("show mods folder", () => {
	shell.openPath(ModuleFolder);
});

GUIBridge.on("open in notepad", (event, str) => {
    if (typeof str !== 'string') throw Error('Invalid module document.');
    const info = listModuleInfos(ModuleFolder).find(info => info.readmePath === str);
    if (!info || !require('fs').statSync(str).isFile()) throw Error('Unknown module document.');
    const child = spawn('notepad.exe', [str], { windowsHide: true, shell: false });
    child.on('error', error => showError(error.message));
});

// GUI
class TeraProxyGUI {
	constructor() {
		this.window = null;
		this.tray = null;
	}

	show() {
		if (this.window !== null) {
			if (process.env.TOOLBOX_GUI_TEST === '1') return;
			this.window.show();
			if (this.window.isMinimized())
				this.window.restore();
			this.window.focus();
			return;
		}

		// Migration
		// Production updates migrate the public graph transactionally; preserve existing user modules.

		// Load configuration
		config = LoadConfiguration();
		InitializeMUI(config.uilanguage);

		global.TeraProxy.GUIMode = true;
		global.TeraProxy.DevMode = !!config.devmode;

		if (!config.gui) {
			config.gui = {
				enabled: true,
				theme: "black",
				autostart: false,
				logtimes: true,
				width: 880,
				height: 500,
				maximized: false
			};

			SaveConfiguration(config);
		} else {
			if (config.gui.logtimes === undefined) {
				config.gui.logtimes = true;
				SaveConfiguration(config);
			}

			global.TeraProxy.GUITheme = config.gui.theme || "black";
		}

		// Initialize main window
		const guiRoot = (() => { try { return require('../data/ui-customizations/resolve-ui.js')(__dirname); } catch (_) { return path.join(__dirname, 'gui'); } })();
		const guiIcon = path.join(__dirname, 'gui', 'assets', 'icon.ico')
		mainWindowReady = false; mainRenderer = null;
		this.window = new BrowserWindow({
			title: "toolbox-upgrade",
			width: config?.gui?.width || 743,
			height: config?.gui?.height || 514,
			minWidth: 743,
			minHeight: 514,
			icon: guiIcon,
			frame: false,
			backgroundColor: "#292F33",
			resizable: true,
			centered: true,
			show: false,
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
				preload: path.join(__dirname, "gui-preload.js"),
				devTools: false,
				spellcheck: false
			}
		});
		GUIBridge.register(this.window, path.join(guiRoot, "main.html"), () => config);
		this.window.loadFile(path.join(guiRoot, "main.html"));
		//this.window.webContents.openDevTools();

		this.window.once("ready-to-show", () => {
			mainWindowReady = true; confirmProductionGui();
			if (process.env.TOOLBOX_GUI_TEST !== "1") this.window.show();
			if (config?.gui?.maximized) this.window.maximize();
		});

		this.window.on("close", () => {
			config.gui.maximized = this.window.isMaximized();
			if (!config.gui.maximized)
			{
				const size = this.window.getSize();
				config.gui.width = size[0];
				config.gui.height = size[1];
			}

			SaveConfiguration(config);
		});
		
		//this.window.on('minimize', () => { this.window.hide(); });
		this.window.on("closed", () => { StopProxy(); this.window = null; });
		
		// Initialize tray icon
		this.tray = new Tray(guiIcon);
		this.tray.setToolTip("TERA Toolbox");
		this.tray.setContextMenu(Menu.buildFromTemplate([
			{
				"label": mui.get("loader-gui/tray/quit"),
				"click": () => { app.exit(); }
			}
		]));

		this.tray.on("click", () => {
			if (this.window)
				this.window.isVisible() ? this.window.hide() : this.window.show();
		});

		// Redirect console to built-in one
		const nodeConsole = require("console");
		console = new nodeConsole.Console(process.stdout, process.stderr);

		const old_stdout = process.stdout.write.bind(process.stdout);
		process.stdout.write = function (msg, ...args) {
			const result = old_stdout(msg, ...args);
			log(typeof msg === "string" ? msg : Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString(), "log");
			return result;
		};
		const old_stderr = process.stderr.write.bind(process.stderr);
		process.stderr.write = function (msg, ...args) {
			const result = old_stderr(msg, ...args);
			const text = typeof msg === "string" ? msg : Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString();
			if(text.startsWith("warn:"))
				log(text.replace("warn:", ""), "warn");
			else 
				log(text, "error");
			return result;
		};

		// Start periodic update check
		if (!config.noselfupdate) {
			startUpdateCheck((config.branch || "master").toLowerCase(), () => {
				if (this.window)
					this.window.webContents.send("update available");
			});
		}

		powerMonitor.on('suspend', () => {
			if (this.window) {
				if (!proxy || !proxyRunning)
					return;

				console.log(mui.get("loader-gui/proxy-stopping"));
				
				StopProxy().then(() => {
					this.window.webContents.send("proxy running", false);
					console.log(mui.get("loader-gui/proxy-stopped"));
				});

			}
		});
	}

	hide() {
		if (this.window !== null)
			this.window.hide();
	}

	close() {
		if (this.window !== null) {
			stopUpdateCheck();
			StopProxy();

			this.window.close();
			this.window = null;
		}
	}

	showError(error) {
		if (this.window)
			this.window.webContents.send("error", error);
	}

	log(msg, type = "log") {
		if (this.window)
			this.window.webContents.send("log", msg, type);
	}
}

// Main
let gui;
let config;

function showError(error) {
	console.error(error);
	if (gui)
		gui.showError(error);
}

function log(msg, type = "log") {
	if (msg.length === 0)
		return;

	if (gui)
		gui.log(msg, type);
}

process.on("warning", (warning) => {
	console.warn(warning.name);
	console.warn(warning.message);
	console.warn(warning.stack);
});

module.exports = function StartGUI() {
	// An older startup script may have downloaded this loader in the current process.
	if (!app.commandLine.hasSwitch("disable-accelerated-video-decode")) {
		app.relaunch({ args: process.argv.slice(1).concat("--disable-accelerated-video-decode") });
		app.exit(0);
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const { initGlobalSettings } = require("./utils");
		initGlobalSettings(false).then(() => {
			// Boot GUI
			gui = new TeraProxyGUI;

			if (app.isReady()) {
				gui.show();
				resolve();
			} else {
				app.on("ready", () => {
					gui.show();
					resolve();
				});
			}

			app.on("second-instance", () => {
				if (gui)
					gui.show();
			});

			app.on("window-all-closed", () => {
				if (process.platform !== "darwin")
					app.quit();
			});

			app.on("activate", () => {
				gui.show();
			});
		});
	});
};
