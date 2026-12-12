'use strict';
// Mandatory core components are reconciled before optional module code runs.
// Recovery is roll-forward from the verified parent bundle, not a rollback journal.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const crypto = require('crypto');
const LOCK_SHA256 = '01F17F6EB94811A30059CE38896CBAA61D68611C6C7BC7F723C08432E0C2B66A';
const HELPER_SHA256 = '4F4F30DB8531014604455525D40940574E5BAAEEDB2A1FABA310F15AB2102543';
const LOCK_KEY = Symbol.for('toolbox-upgrade.updateMutexImage.v2');
const MANIFEST = 'data/core-modules/manifest.json';
const GRAPH = Object.freeze({
    command: ['LICENSE', 'README.md', 'index.js', 'manifest.json', 'module.json', 'settings_migrator.js'],
    library: ['README.md', 'class/effect.js', 'class/entity.js', 'class/library.js', 'class/packet.js', 'class/player.js', 'index.js', 'manifest.json', 'module.json'],
    'tera-game-state': ['README.md', 'doc/contract.md', 'doc/data.md', 'doc/glyphs.md', 'doc/inventory.md', 'doc/me.md', 'doc/party.md', 'doc/talents.md', 'index.js', 'lib/contract.js', 'lib/glyphs.js', 'lib/inventory.js', 'lib/me.js', 'lib/party.js', 'lib/talents.js', 'manifest.json', 'module.json'],
    'external-interface': ['index.js', 'lib/control-interface.js', 'lib/data-interface.js', 'lib/external-interface.js', 'lib/helpers.js', 'lib/rpc-handler.js', 'lib/rpc-server.js', 'manifest.json', 'module.json']
});
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
function fail(code, message) { const error = new Error(message); error.code = code; throw error; }
function realRoot(root) {
    const value = fs.realpathSync(root);
    if (!fs.statSync(value).isDirectory()) fail('ERR_CORE_MODULES_PATH', 'The installation root is not a directory.');
    return value;
}
function present(file) { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function checkedPath(root, name) {
    if (typeof name !== 'string' || !name || /[\\:*?"<>|\x00-\x1f\x7f]/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part))) fail('ERR_CORE_MODULES_PATH', 'Unsafe core component path.');
    let cursor = root;
    for (const part of name.split('/')) {
        cursor = path.join(cursor, part);
        if (present(cursor) && (fs.lstatSync(cursor).isSymbolicLink() || fs.realpathSync(cursor).toLowerCase() !== path.resolve(cursor).toLowerCase())) fail('ERR_CORE_MODULES_PATH', 'Core component paths must not contain links: ' + name);
    }
    return cursor;
}
function identity(file) { const stat = fs.statSync(file, { bigint: true }); return [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':'); }
function readRegular(root, name) {
    const file = checkedPath(root, name), stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) fail('ERR_CORE_MODULES_PATH', 'Core component files must be regular single-link files: ' + name);
    return fs.readFileSync(file);
}
function fileState(root, name) {
    const file = checkedPath(root, name);
    if (!present(file)) return { existed: false };
    const bytes = readRegular(root, name);
    return { existed: true, identity: identity(file), hash: hash(bytes) };
}
function sameState(a, b) { return a.existed === b.existed && (!a.existed || a.identity === b.identity && a.hash === b.hash); }
function mkdirFor(root, name) {
    const parts = name.split('/').slice(0, -1); let relative = '';
    for (const part of parts) {
        relative += (relative ? '/' : '') + part;
        const dir = checkedPath(root, relative);
        if (!present(dir)) fs.mkdirSync(dir);
        if (!fs.statSync(dir).isDirectory()) fail('ERR_CORE_MODULES_PATH', 'A core component directory is not a directory: ' + relative);
    }
}
function exactKeys(object, expected) {
    return object && typeof object === 'object' && !Array.isArray(object) && Object.keys(object).sort().join('\0') === expected.slice().sort().join('\0');
}
function snapshotBundle(root, sourceRoot) {
    const pkg = JSON.parse(readRegular(root, 'package.json').toString('utf8'));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) fail('ERR_CORE_MODULES_BUNDLE', 'The installed package metadata is invalid.');
    const spec = pkg.coreModules;
    if (!exactKeys(spec, ['version', 'manifest', 'sha256']) || !/^\d+\.\d+\.\d+$/.test(pkg.version) || spec.version !== pkg.version || spec.manifest !== MANIFEST || !/^[a-f0-9]{64}$/i.test(spec.sha256)) fail('ERR_CORE_MODULES_BUNDLE', 'The mandatory core component binding is invalid.');
    const bytes = readRegular(sourceRoot, MANIFEST);
    if (hash(bytes) !== spec.sha256.toUpperCase()) fail('ERR_CORE_MODULES_BUNDLE', 'The mandatory core component manifest checksum does not match the installed release.');
    const bundle = JSON.parse(bytes.toString('utf8'));
    if (!exactKeys(bundle, ['schema', 'version', 'modules']) || bundle.schema !== 1 || bundle.version !== spec.version || !exactKeys(bundle.modules, Object.keys(GRAPH))) fail('ERR_CORE_MODULES_BUNDLE', 'The mandatory core component graph is invalid.');
    const result = [];
    for (const module of Object.keys(GRAPH)) {
        const entry = bundle.modules[module];
        if (!exactKeys(entry, ['files']) || !exactKeys(entry.files, GRAPH[module])) fail('ERR_CORE_MODULES_BUNDLE', 'Unexpected mandatory core component files: ' + module);
        for (const relative of GRAPH[module]) {
            const item = entry.files[relative], descriptor = relative === 'module.json', type = descriptor ? 'descriptor' : relative === 'LICENSE' || relative.endsWith('.md') ? 'documentation' : 'code';
            if (!exactKeys(item, descriptor ? ['hash', 'type', 'overwrite'] : ['hash', 'type']) || typeof item.hash !== 'string' || !/^[a-f0-9]{64}$/i.test(item.hash) || item.type !== type || descriptor && item.overwrite !== false) fail('ERR_CORE_MODULES_BUNDLE', 'Invalid mandatory core component file metadata: ' + module + '/' + relative);
            const data = readRegular(sourceRoot, 'data/core-modules/' + module + '/' + relative);
            if (hash(data) !== item.hash.toUpperCase()) fail('ERR_CORE_MODULES_BUNDLE', 'Mandatory core component source checksum mismatch: ' + module + '/' + relative);
            result.push({ name: 'mods/' + module + '/' + relative, hash: item.hash.toUpperCase(), bytes: data, descriptor });
        }
    }
    return { version: bundle.version, files: result };
}
function loadLock(root) {
    const file = checkedPath(root, 'bin/runtime-lock.node');
    if (hash(readRegular(root, 'bin/runtime-lock.node')) !== LOCK_SHA256) fail('ERR_CORE_MODULES_LOCK', 'The verified installation mutex is unavailable.');
    if (!Object.prototype.hasOwnProperty.call(process, LOCK_KEY)) Object.defineProperty(process, LOCK_KEY, { value: { path: null, hash: null, exports: null } });
    const record = process[LOCK_KEY];
    if (record.exports && record.hash !== LOCK_SHA256) fail('ERR_CORE_MODULES_LOCK', 'A different installation mutex is already loaded. Restart Toolbox.');
    if (!record.exports) { record.path = fs.realpathSync(file).toLowerCase(); record.hash = LOCK_SHA256; record.exports = require(file); }
    if (typeof record.exports.tryAcquire !== 'function' || typeof record.exports.isElevated !== 'function') fail('ERR_CORE_MODULES_LOCK', 'The installation mutex interface is invalid.');
    return record.exports;
}
function replaceOwned(root, stage, entry) {
    let wait;
    function check() {
        const source = readRegular(root, stage.name);
        if (identity(checkedPath(root, stage.name)) !== stage.identity || hash(source) !== entry.hash) fail('ERR_CORE_MODULES_CONFLICT', 'Staged core component ownership changed: ' + entry.name);
        if (!sameState(fileState(root, entry.name), entry.before)) fail('ERR_CORE_MODULES_CONFLICT', 'A core component changed during installation: ' + entry.name);
    }
    for (let attempt = 0; ; attempt++) {
        check();
        try { fs.renameSync(checkedPath(root, stage.name), checkedPath(root, entry.name)); return; }
        catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
            check(); if (!wait) wait = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(wait, 0, 0, 20);
        }
    }
}
let maintained = false;
async function ensureCoreModules({ root = path.resolve(__dirname, '..'), sourceRoot = root } = {}) {
    root = realRoot(root); sourceRoot = realRoot(sourceRoot);
    const lock = loadLock(root), lease = lock.tryAcquire('Global\\toolbox-upgrade-' + hash(Buffer.from(root.toLowerCase())).toLowerCase());
    if (!lease) fail('ERR_CORE_MODULES_BUSY', 'Another installation operation is running. Retry mandatory core component repair after it finishes.');
    let context, result, primary;
    try {
        if (!lock.isElevated()) fail('ERR_CORE_MODULES_ADMIN', 'Run TeraToolbox.exe as Administrator to install mandatory core components.');
        if (present(checkedPath(root, '.toolbox-update/pending.json'))) fail('ERR_CORE_MODULES_PENDING', 'The parent update must reach normal GUI confirmation before core components can be installed.');
        const snapshot = snapshotBundle(root, sourceRoot);
        if (hash(readRegular(root, 'bin/update-transaction.cjs')) !== HELPER_SHA256) fail('ERR_CORE_MODULES_HELPER', 'The verified core staging helper is unavailable.');
        const plan = [], preserved = [];
        for (const entry of snapshot.files) {
            const before = fileState(root, entry.name);
            if (entry.descriptor && before.existed) preserved.push({ name: entry.name, before });
            else if (!before.existed || before.hash !== entry.hash) plan.push(Object.assign({}, entry, { before }));
        }
        result = { version: snapshot.version, mode: 'roll-forward', changed: plan.length, installedDescriptors: plan.filter(entry => entry.descriptor).length, preservedDescriptors: preserved.length, unchanged: snapshot.files.length - plan.length };
        function verifyTargets() {
            for (const entry of snapshot.files) {
                const old = preserved.find(item => item.name === entry.name);
                if (old ? !sameState(fileState(root, entry.name), old.before) : hash(readRegular(root, entry.name)) !== entry.hash) fail('ERR_CORE_MODULES_CONFLICT', 'Mandatory core component verification failed: ' + entry.name);
            }
            const startup = global.ToolboxProductionStartup;
            if (!maintained && startup && !startup.test && root === sourceRoot && root === realRoot(startup.root)) {
                maintained = true;
                try {
                    result.maintenance = require('./update-maintenance.cjs')(root, {
                        checkedPath, present, identity, readRegular, hash, version: snapshot.version,
                        helper: HELPER_SHA256, lock: LOCK_SHA256
                    });
                    for (const message of result.maintenance.warnings) console.warn('[maintenance] ' + message);
                } catch (error) { console.warn('[maintenance] Deferred: ' + error.message); }
            }
        }
        if (!plan.length) { verifyTargets(); return result; }
        const engine = require(checkedPath(root, 'bin/update-transaction.cjs')), stages = new Map();
        context = engine.createStagingContext(root);
        for (const entry of plan) {
            const owned = context.write(entry.name, entry.bytes), name = context.relative + '/' + entry.name;
            stages.set(entry.name, { name, identity: owned });
        }
        for (const entry of plan) {
            mkdirFor(root, entry.name);
            replaceOwned(root, stages.get(entry.name), entry);
            if (hash(readRegular(root, entry.name)) !== entry.hash) fail('ERR_CORE_MODULES_CONFLICT', 'An installed core component changed before verification: ' + entry.name);
        }
        verifyTargets();
        return result;
    } catch (error) { primary = error; throw error; }
    finally {
        try {
            if (context) {
                try {
                    const cleanup = context.cleanup();
                    if (cleanup.warnings.length) (primary || result).cleanupWarnings = cleanup.warnings;
                } catch (error) { if (primary) primary.cleanupError = error.message; else throw error; }
            }
        } finally { lease.release(); }
    }
}
module.exports = { ensureCoreModules };
