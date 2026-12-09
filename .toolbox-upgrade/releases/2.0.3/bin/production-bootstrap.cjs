'use strict';
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
let started = false;
async function startProduction() {
    if (process.type === 'browser') delete process.env.ELECTRON_NO_ASAR;
    if (started) return; started = true;
    const { app, dialog } = require('electron');
    try {
        if (!app) throw Error('Launch toolbox-upgrade with TeraToolbox.exe.');
        if (process.versions.electron !== '45.6.1' || process.versions.modules !== '150') {
            await require('./runtime-bootstrap.cjs').redirectFromLegacy(app); return;
        }
        const test = process.env.TOOLBOX_GUI_TEST === '1';
        const profile = test ? process.env.TOOLBOX_TEST_PROFILE : path.join(root, 'profiles', 'electron-45');
        if (!profile || !path.isAbsolute(profile)) throw Error('An isolated absolute GUI fixture profile is required.');
        for (const name of ['user-data', 'session-data', 'logs', 'crash-dumps']) fs.mkdirSync(path.join(profile, name), { recursive: true });
        app.setName('toolbox-upgrade'); app.setAppUserModelId('Volframid.toolbox-upgrade');
        app.setPath('userData', path.join(profile, 'user-data')); app.setPath('sessionData', path.join(profile, 'session-data'));
        app.setPath('crashDumps', path.join(profile, 'crash-dumps')); app.setAppLogsPath(path.join(profile, 'logs'));
        const marker = process.argv.indexOf('--update-startup'), id = marker < 0 ? undefined : process.argv[marker + 1];
        if (marker >= 0 && (!id || !/^[a-f0-9]{32}$/.test(id))) throw Error('Invalid update startup identifier.');
        let engine;
        if (test) {
            const configFile = path.join(profile, 'config.json');
            if (!fs.existsSync(configFile)) throw Error('GUI fixture configuration must be explicitly seeded.');
            global.ToolboxTestProfile = { root: profile, configFile };
        } else {
            engine = require('./update-transaction.cjs').getEngine(root);
            if (!engine.isElevated(root)) throw Error('Run the Admin TeraToolbox.exe entry point to start toolbox-upgrade.');
            const pending = engine.getPending(root);
            if (pending && !id) throw Error('Resume the pending update with TeraToolbox.exe before starting the GUI.');
            if (pending || id) await engine.beginStartup(root, { id });
            require('./native-gate.cjs').assertReady();
        }
        let confirmed = false, confirmation = null;
        global.ToolboxProductionStartup = { root, test, updateId: id, nativeReady: !test,
            async confirmGuiReady() {
                if (confirmed) return;
                if (!confirmation) confirmation = Promise.resolve().then(async () => {
                    if (!test && id) await engine.confirmStartup(root, { id });
                    if (!test) await require('./core-modules.cjs').ensureCoreModules({ root });
                    confirmed = true;
                }).catch(error => { confirmation = null; throw error; });
                return confirmation;
            } };
        app.on('web-contents-created', (_event, contents) => contents.on('page-title-updated', event => event.preventDefault()));
        // A direct legacy index-gui entry may still be completing its redirect.
        await Promise.resolve();
        const entry = require.resolve('./index-gui.js'); delete require.cache[entry]; require(entry);
    } catch (error) {
        console.error('toolbox-upgrade startup refused: ' + error.message);
        if (process.env.TOOLBOX_GUI_TEST !== '1' && dialog) dialog.showErrorBox('toolbox-upgrade startup error', error.message);
        if (app) app.exit(1); else throw error;
    }
}
module.exports = { startProduction };
// Electron's default app keeps require.main as "electron" when loading a CJS entry.
if (require.main === module || (process.type === 'browser' && process.argv[1] && path.resolve(process.argv[1]) === __filename)) startProduction();
