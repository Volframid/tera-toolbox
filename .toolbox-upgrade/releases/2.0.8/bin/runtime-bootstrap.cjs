'use strict';
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path'), crypto = require('crypto'), { spawn } = require('child_process');
const manager = require('./runtime-manager.cjs');
const localRoot = path.resolve(__dirname, '..');
function configuration(root) {
    const file = path.join(root, 'config.json'), fallback = path.join(root, 'config.example.json');
    const config = JSON.parse(fs.readFileSync(fs.existsSync(file) ? file : fallback, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('The installed configuration is invalid. It was preserved unchanged.');
    return config;
}
function requireAdmin(engine, root) {
    if (!engine.isElevated(root)) throw Error('This upgrade requires the Admin entry point. Close this window and run the existing TeraToolbox.exe from this installation. No elevation was requested automatically.');
}
function startDetached(executable, args, root, node) {
    return new Promise((resolve, reject) => {
        const env = { ...process.env }; delete env.TOOLBOX_GUI_TEST; delete env.TOOLBOX_TEST_PROFILE;
        if (node) { env.ELECTRON_RUN_AS_NODE = '1'; env.ELECTRON_NO_ASAR = '1'; }
        else { delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_NO_ASAR; }
        const child = spawn(executable, args, { cwd: root, env, windowsHide: true, detached: true, stdio: 'ignore' });
        child.once('error', reject);
        // Node 12 does not provide ChildProcess's newer 'spawn' event.
        if (child.pid) { child.unref(); resolve(); }
    });
}
async function handoff(engine, root) {
    const info = engine.getRecoveryInfo(root);
    if (!info) throw Error('The verified update recovery handoff is missing. Retry the Admin entry point.');
    const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
    if (sha(info.helper) !== info.helperHash.toUpperCase() || sha(info.lock) !== info.lockHash.toUpperCase()) throw Error('Durable update recovery changed before handoff. Use verified portable repair.');
    const electron = process.type === 'browser' ? require('electron') : {};
    if (electron.app && typeof electron.app.releaseSingleInstanceLock === 'function') electron.app.releaseSingleInstanceLock();
    await startDetached(process.execPath, [info.helper, '--root', root, '--resume', '--wait-pid', String(process.pid), '--launch'], root, true);
    return { restartRequired: true, id: info.id };
}
async function beginMajorUpgrade({ root, sourceRoot, transportManifest, transportHash }) {
    if (!process.versions.electron || !['11.0.5', '45.6.1', '45.7.0', '45.8.0', '45.8.1', '45.8.2'].includes(process.versions.electron)) throw Error('Use the existing Admin TeraToolbox.exe entry point; no system Node installation is needed.');
    const transaction = require(path.join(sourceRoot, 'bin/update-transaction.cjs')), engine = transaction.getEngine(root);
    requireAdmin(engine, root);
    const config = configuration(root);
    if (config.noselfupdate) throw Error('Automatic updates are disabled in the installed configuration. No upgrade was activated.');
    await manager.ensureRuntime({ root, sourceRoot, allowDownload: true });
    if (!engine.getPending(root)) {
        const branch = String(config.branch || 'master').toLowerCase();
        if (!/^[a-z0-9._/-]+$/.test(branch) || branch.split('/').some(p => !p || p === '.' || p === '..')) throw Error('The configured update branch is invalid.');
        const Updater = require(path.join(sourceRoot, 'bin/update-self.js')), updater = new Updater(branch, { root });
        const outer = await updater.downloadJSON(0, 'manifest.json'), release = outer && outer.bundleRelease;
        if (!release || release.version !== transportManifest.version || String(release.transportManifestHash).toLowerCase() !== transportHash.toLowerCase()) throw Error('The published release no longer matches this verified transport. Retry the existing Admin TeraToolbox.exe.');
        engine.validateRelease(release);
        const descriptor = value => ({ hash: String(typeof value === 'string' ? value : value && value.hash).toUpperCase(),
            type: typeof value === 'object' && value ? value.type : undefined,
            overwrite: typeof value === 'object' && value ? value.overwrite : undefined });
        for (const [name, value] of Object.entries(release.files || {})) {
            if (name === 'bin/update-electron.js') continue;
            if (!Object.prototype.hasOwnProperty.call(transportManifest.files, name) || JSON.stringify(descriptor(transportManifest.files[name])) !== JSON.stringify(descriptor(value))) throw Error('Release and transport payloads disagree: ' + name);
        }
        for (const name of Object.keys(transportManifest.files)) if (!Object.prototype.hasOwnProperty.call(release.files, name)) throw Error('The release omitted a verified transport payload: ' + name);
        await engine.prepareTransaction({ root, sourceRoot, release, runtimeVerified: true });
    }
    return handoff(engine, root);
}
async function redirectFromLegacy(app) {
    const engine = require('./update-transaction.cjs').getEngine(localRoot); requireAdmin(engine, localRoot);
    const config = configuration(localRoot);
    await manager.ensureRuntime({ root: localRoot, sourceRoot: localRoot, allowDownload: !config.noselfupdate });
    if (engine.getPending(localRoot)) await handoff(engine, localRoot);
    else { if (app && app.releaseSingleInstanceLock) app.releaseSingleInstanceLock(); await startDetached(path.join(localRoot, 'TeraToolbox.exe'), [], localRoot, false); }
    if (app) app.exit(0);
}
module.exports = { beginMajorUpgrade, redirectFromLegacy };
if (require.main === module) redirectFromLegacy(null).catch(error => { console.error('toolbox-upgrade runtime preparation failed: ' + error.message); process.exitCode = 1; });
