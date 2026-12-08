'use strict';
// Repair must inspect physical archive bytes, including the runtime's .asar file.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const cp = require('child_process');
const transaction = require('../bin/update-transaction.cjs');
const HELPER_SHA256 = '4F4F30DB8531014604455525D40940574E5BAAEEDB2A1FABA310F15AB2102543';
const LOCK_SHA256 = '01F17F6EB94811A30059CE38896CBAA61D68611C6C7BC7F723C08432E0C2B66A';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
function failure(code, message) { const error = new Error(message); error.code = code; throw error; }
function regular(root, name) {
    let cursor = root;
    for (const part of name.split('/')) {
        cursor = path.join(cursor, part);
        if (fs.lstatSync(cursor).isSymbolicLink()) failure('ERR_REPAIR_SOURCE', 'Repair files must not contain links: ' + name);
    }
    const stat = fs.statSync(cursor, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) failure('ERR_REPAIR_SOURCE', 'Repair files must be regular single-link files: ' + name);
    return fs.readFileSync(cursor);
}
function verifySource(source, manifest) {
    const release = transaction.validateRelease(manifest.productionRelease);
    for (const file of release.files)
        if (hash(regular(source, file.name)) !== file.hash) failure('ERR_REPAIR_SOURCE', 'Repair source checksum mismatch: ' + file.name);
    return release;
}
function verifyDurable(target) {
    if (hash(regular(target, '.toolbox-update/recovery-bootstrap.cjs')) !== HELPER_SHA256 || hash(regular(target, '.toolbox-update/runtime-lock.node')) !== LOCK_SHA256)
        failure('ERR_REPAIR_HELPER', 'The installed durable recovery helper does not match this verified repair tool.');
}
function assertRollbackContinuation(target) {
    try {
        const marker = JSON.parse(regular(target, '.toolbox-update/failure.json').toString('utf8'));
        const receipt = JSON.parse(regular(target, '.toolbox-update/last-result.json').toString('utf8'));
        if (!marker || marker.schema !== 2 || marker.kind !== 'toolbox-update-failure' || marker.helperHash !== HELPER_SHA256 ||
            typeof marker.code !== 'string' || typeof marker.message !== 'string' || typeof marker.at !== 'string' || !Number.isFinite(Date.parse(marker.at)) ||
            !receipt || typeof receipt.id !== 'string' || !/^[a-f0-9]{32}$/.test(receipt.id) || receipt.rolledBack !== true || receipt.confirmed ||
            !Array.isArray(receipt.warnings) || receipt.warnings.some(value => typeof value !== 'string') || typeof receipt.at !== 'string' || !Number.isFinite(Date.parse(receipt.at)))
            throw new Error('Unrecognized repair continuation markers.');
        const journal = JSON.parse(regular(target, '.toolbox-update/' + receipt.id + '/journal.json').toString('utf8'));
        if (journal.schema !== 2 || journal.id !== receipt.id || journal.root !== target || !/^[A-F0-9]{64}$/.test(journal.digest) || !Array.isArray(journal.files))
            throw new Error('The rollback journal does not match this installation.');
        for (const entry of journal.files) {
            transaction.publicPath(entry.name);
            if (entry.touched || entry.temp || !entry.before || typeof entry.before.existed !== 'boolean') throw new Error('Rollback is incomplete.');
            if (entry.before.existed) {
                if (!/^[A-F0-9]{64}$/.test(entry.before.hash) || hash(regular(target, entry.name)) !== entry.before.hash) throw new Error('Rolled-back files changed.');
            } else {
                try { fs.lstatSync(path.join(target, entry.name)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
                throw new Error('A previously absent rollback destination now exists.');
            }
        }
    } catch (_) {
        failure('ERR_REPAIR_STATE', 'No pending update or recognized failed rollback is available. Explicit repair will not alter an unknown or healthy installation.');
    }
}
function assertClosed(target, engine) {
    const pending = engine.getPending(target);
    if (!pending) { assertRollbackContinuation(target); return; }
    for (const pid of [pending.ownerPid, pending.startupPid].filter(value => value !== undefined)) {
        if (!Number.isInteger(pid) || pid <= 0) failure('ERR_REPAIR_STATE', 'The pending update process ownership is invalid.');
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === 'ESRCH') continue; if (error.code !== 'EPERM') throw error; }
        failure('ERR_UPDATE_BUSY', 'Close Toolbox and its update workers before repairing this installation. No process was stopped.');
    }
}
function handoff(target, runtime, result) {
    verifyDurable(target);
    const env = {};
    for (const key of Object.keys(process.env))
        if (!['NODE_OPTIONS', 'NODE_PATH', 'TOOLBOX_GUI_TEST', 'TOOLBOX_TEST_PROFILE', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR'].includes(key.toUpperCase())) env[key] = process.env[key];
    env.ELECTRON_RUN_AS_NODE = '1'; env.ELECTRON_NO_ASAR = '1';
    return new Promise((resolve, reject) => {
        const child = cp.spawn(runtime.executable, [path.join(target, '.toolbox-update/recovery-bootstrap.cjs'), '--root', target, '--resume', '--wait-pid', String(process.pid), '--launch'], { cwd: target, env, detached: true, windowsHide: true, stdio: 'ignore' });
        child.once('error', reject);
        if (child.pid) { child.unref(); resolve(Object.assign({}, result, { handedOff: true, workerPid: child.pid })); }
    });
}
async function repairInstallation({ source = path.resolve(__dirname, '..'), target, backup, allowDownload = false, activate = false, recoverAndLaunch = false }) {
    if (typeof recoverAndLaunch !== 'boolean') failure('ERR_REPAIR_ARGUMENT', 'recoverAndLaunch must be an explicit boolean.');
    source = fs.realpathSync(source); target = fs.realpathSync(target);
    if (source.toLowerCase() === target.toLowerCase()) throw new Error('Use separate verified source and installation directories.');
    const manifest = JSON.parse(regular(source, 'manifest.json').toString('utf8'));
    const release = verifySource(source, manifest);
    const manager = require('../bin/runtime-manager.cjs');
    let engine = transaction, runtimeVerified = false;
    if (recoverAndLaunch) {
        const major = Number(os.release().split('.')[0]);
        if (process.platform !== 'win32' || process.arch !== 'x64' || !Number.isInteger(major) || major < 10) failure('ERR_RUNTIME_PLATFORM', 'Repair requires Windows 10 or newer on x64.');
        if (hash(regular(source, 'bin/update-transaction.cjs')) !== HELPER_SHA256 || hash(regular(source, 'bin/runtime-lock.node')) !== LOCK_SHA256) failure('ERR_REPAIR_SOURCE', 'The repair source recovery helper is not trusted.');
        if (!manager.verifyRuntime({ root: source, sourceRoot: source })) failure('ERR_REPAIR_SOURCE', 'Repair requires the complete verified source runtime.');
        verifyDurable(target);
        engine = transaction.getEngine(target);
        if (!engine.isElevated(target)) failure('ERR_UPDATE_ADMIN', 'Run the verified repair tool as Administrator. No elevation was requested automatically.');
        assertClosed(target, engine);
    }
    if (release.files.some(file => file.name === 'runtime.json')) {
        await manager.ensureRuntime({ root: target, sourceRoot: source, allowDownload });
        runtimeVerified = true;
    }
    if (recoverAndLaunch) {
        // Recheck immediately before the engine's own exclusive recovery guard.
        verifySource(source, manifest);
        verifyDurable(target);
        assertClosed(target, engine);
        await engine.recoverInstallation(target);
    }
    const result = await engine.prepareTransaction({ root: target, sourceRoot: source, release: manifest.productionRelease, runtimeVerified });
    if (activate && result.restartRequired && !recoverAndLaunch) throw new Error('Update is verified and staged. Close Toolbox and use its Admin launcher to activate; repair does not modify a running installation.');
    const prepared = Object.assign({}, result, { recovery: path.join(target, '.toolbox-update'), legacyBackupArgument: backup || null });
    if (recoverAndLaunch && result.restartRequired) {
        const runtime = manager.verifyRuntime({ root: target, sourceRoot: source });
        if (!runtime) failure('ERR_UPDATE_RUNTIME', 'The prepared runtime is unavailable. No worker was launched.');
        return handoff(target, runtime, prepared);
    }
    return prepared;
}
module.exports = { repairInstallation };
if (require.main === module) {
    const args = process.argv.slice(2), n = args.indexOf('--target');
    if (n < 0 || !args[n + 1]) { console.error('Use the verified Admin Toolbox repair route with an explicit installation target.'); process.exitCode = 1; }
    else repairInstallation({ target: args[n + 1], allowDownload: args.includes('--allow-runtime-download'), recoverAndLaunch: args.includes('--recover-and-launch') }).then(result => console.log(JSON.stringify(result)), error => { console.error(error.message); process.exitCode = 1; });
}
