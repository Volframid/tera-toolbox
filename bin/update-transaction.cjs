'use strict';
// The recovery helper is copied byte-for-byte before activation. Builtins only:
// it must also run under the verified legacy Electron Node-mode bootstrap.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const STATE = '.toolbox-update';
const LOCK_SHA256 = '01F17F6EB94811A30059CE38896CBAA61D68611C6C7BC7F723C08432E0C2B66A';
const QUEUE_KEY = Symbol.for('toolbox-upgrade.updateTransactionQueues.v2');
if (!Object.prototype.hasOwnProperty.call(process, QUEUE_KEY)) Object.defineProperty(process, QUEUE_KEY, { value: new Map() });
const queues = process[QUEUE_KEY];
const LOCK_KEY = Symbol.for('toolbox-upgrade.updateMutexImage.v2');
if (!Object.prototype.hasOwnProperty.call(process, LOCK_KEY)) Object.defineProperty(process, LOCK_KEY, { value: { path: null, hash: null, exports: null } });
const lockImage = process[LOCK_KEY];
const OBSOLETE_OFFICIAL = Object.freeze({
    "TeraToolboxCLI.exe": "56BC7B15CF1434FB5987A718EFE599CB998D512719367429DD10355059439D18",
    "TeraToolboxCLI_NoAdmin.exe": "A466631189645864510984EEF523D525F6DA80F1C9F7A89BECE8F9F573488223",
    "TeraToolbox_NoAdmin.exe": "45F75A40597BDC4BFEE90B335DAF57AFD93C42FB77604C13A29F96F45C3701B1"
});
const PUBLIC_MODULES = new Set(['command', 'library', 'tera-game-state', 'external-interface']);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
const fail = (code, message) => { const error = new Error(message); error.code = code; throw error; };
const exists = file => { try { fs.lstatSync(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
function identity(file) { const s = fs.statSync(file, { bigint: true }); return [s.dev, s.ino, s.birthtimeNs].map(String).join(':'); }
function rootPath(root) { const r = fs.realpathSync(root); if (!fs.statSync(r).isDirectory()) fail('ERR_UPDATE_PATH', 'Installation root is not a directory.'); return r; }
function validPath(name) {
    if (typeof name !== 'string' || !name || /[\\:*?"<>|\x00-\x1f\x7f]/.test(name) || path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) fail('ERR_UPDATE_PATH', 'Unsafe update path: ' + name);
    if (name.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) fail('ERR_UPDATE_PATH', 'Unsafe update path: ' + name);
    return name;
}
function safePath(root, name) {
    validPath(name);
    let cursor = root;
    for (const part of name.split('/')) {
        cursor = path.join(cursor, part);
        if (exists(cursor) && fs.lstatSync(cursor).isSymbolicLink()) fail('ERR_UPDATE_LINK', 'Symbolic links or junctions are not update destinations: ' + name);
    }
    return cursor;
}
function mkdir(root, name) { const p = safePath(root, name); fs.mkdirSync(p, { recursive: true }); return p; }
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function atomicJSON(root, name, value) { return atomicBytes(root, name, Buffer.from(JSON.stringify(value, null, 2) + '\n')); }
function ownedRename(root, temp, name, owned, expectedHash, before, checkDestination) {
    let wait;
    function check() {
        const source = safePath(root, temp);
        if (!exists(source) || identity(source) !== owned || fs.statSync(source, { bigint: true }).nlink !== 1n || sha(fs.readFileSync(source)) !== expectedHash)
            fail('ERR_UPDATE_OWNERSHIP', 'Temporary file ownership or contents changed: ' + temp);
        const current = fileState(root, name);
        if (JSON.stringify(current) !== JSON.stringify(before)) fail('ERR_UPDATE_CONFLICT', 'Destination changed before rename: ' + name);
        if (checkDestination) checkDestination();
    }
    for (let attempt = 0; ; attempt++) {
        check();
        try { fs.renameSync(safePath(root, temp), safePath(root, name)); return; }
        catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
            // Installer-only error path; retain the lease and recheck both files.
            check();
            if (!wait) wait = new Int32Array(new SharedArrayBuffer(4));
            Atomics.wait(wait, 0, 0, 20);
        }
    }
}
function atomicBytes(root, name, bytes, opened) {
    const dest = safePath(root, name), parent = path.posix.dirname(name);
    const before = fileState(root, name);
    if (parent !== '.') mkdir(root, parent);
    const temp = name + '.tmp-' + crypto.randomBytes(12).toString('hex');
    const tempPath = safePath(root, temp);
    let fd, owned, primary, expectedHash;
    try {
        fd = fs.openSync(tempPath, 'wx'); owned = identity(tempPath);
        if (typeof bytes === 'function') bytes = bytes(owned);
        expectedHash = sha(bytes);
        if (opened) opened(temp, owned, expectedHash);
        fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
        if (identity(tempPath) !== owned || sha(fs.readFileSync(tempPath)) !== sha(bytes)) fail('ERR_UPDATE_OWNERSHIP', 'Temporary file ownership changed: ' + name);
        ownedRename(root, temp, name, owned, expectedHash, before);
        return identity(dest);
    } catch (error) { primary = error; throw error; }
    finally {
        try { if (fd !== undefined && fd !== null) fs.closeSync(fd); }
        catch (error) { if (!primary) throw error; primary.cleanupError = error.message; }
        try { if (owned && expectedHash && exists(tempPath) && identity(tempPath) === owned && fs.statSync(tempPath, { bigint: true }).nlink === 1n && sha(fs.readFileSync(tempPath)) === expectedHash) fs.unlinkSync(tempPath); }
        catch (error) { if (!primary) throw error; primary.cleanupError = error.message; }
    }
}
function readStage(root, rel) {
    const dir = safePath(root, rel), file = safePath(root, rel + '/owner.json');
    if (!exists(file)) return null;
    let data; try { data = readJSON(file); } catch (_) { return null; }
    if (!data || data.schema !== 1 || data.root !== root || data.directory !== rel || data.directoryIdentity !== identity(dir) || data.ledgerIdentity !== identity(file) || !Array.isArray(data.files) || !Array.isArray(data.directories)) return null;
    if (data.files.some(row => !row || typeof row.name !== 'string' || typeof row.identity !== 'string') || data.directories.some(row => !row || typeof row.name !== 'string' || typeof row.identity !== 'string')) return null;
    for (const row of data.files) for (const name of [row.name, row.finalName].filter(Boolean)) if (!name.startsWith(rel + '/') || name === rel + '/owner.json') return null;
    for (const row of data.directories) if (row.name !== rel && !row.name.startsWith(rel + '/')) return null;
    return data;
}
function saveStage(root, data) {
    atomicBytes(root, data.directory + '/owner.json', id => Buffer.from(JSON.stringify(Object.assign({}, data, { ledgerIdentity: id })) + '\n'));
}
function recordStageFile(root, id, name, fileIdentity) {
    const rel = STATE + '/' + id, data = readStage(root, rel); if (!data) return;
    data.files = data.files.filter(row => row.name !== name && row.finalName !== name);
    data.files.push({ name, identity: fileIdentity, hash: sha(fs.readFileSync(safePath(root, name))) }); saveStage(root, data);
}
function cleanupStage(root, rel, self) {
    const data = readStage(root, rel), warnings = [];
    if (!data || !Number.isInteger(data.ownerPid) || data.ownerPid <= 0 || processAlive(data.ownerPid) && !(self && data.ownerPid === process.pid)) return { removed: false, warnings };
    for (const row of data.files) for (const name of [row.name, row.finalName].filter(Boolean)) {
        const file = safePath(root, name); if (!exists(file)) continue;
        if (identity(file) !== row.identity || fs.statSync(file, { bigint: true }).nlink > 1n || !row.hash || sha(fs.readFileSync(file)) !== row.hash) { warnings.push('Preserved unrecognized staging file: ' + name); continue; }
        try { fs.unlinkSync(file); } catch (error) { warnings.push('Staging cleanup deferred: ' + name + ' (' + error.code + ')'); }
    }
    const dirs = data.directories.slice().sort((a, b) => b.name.length - a.name.length);
    for (const row of dirs) {
        if (row.name === rel) continue;
        const dir = safePath(root, row.name); if (!exists(dir)) continue;
        if (identity(dir) !== row.identity) { warnings.push('Preserved unrecognized staging directory: ' + row.name); continue; }
        try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch (error) { warnings.push('Staging directory cleanup deferred: ' + row.name); }
    }
    const dir = safePath(root, rel), remaining = fs.readdirSync(dir);
    if (remaining.length === 1 && remaining[0] === 'owner.json' && identity(dir) === data.directoryIdentity) {
        const ledger = safePath(root, rel + '/owner.json'); if (identity(ledger) === data.ledgerIdentity) { fs.unlinkSync(ledger); fs.rmdirSync(dir); return { removed: true, warnings }; }
    }
    return { removed: false, warnings: warnings.concat(remaining.some(n => n !== 'owner.json') ? ['Unrecognized staging content was retained: ' + rel] : []) };
}
function cleanupOrphanStages(root) {
    const dir = safePath(root, STATE);
    if (!exists(dir)) return { warnings: [] };
    const pending = getPending(root), keep = new Set(pending ? [pending.id] : []), receiptFile = statePath(root, 'last-result.json');
    if (exists(receiptFile)) { let receipt; try { receipt = readJSON(receiptFile); } catch (_) { return { warnings: ['Unknown update receipt retained; orphan cleanup skipped.'] }; } if (receipt && /^[a-f\d]{32}$/.test(receipt.id)) keep.add(receipt.id); }
    const warnings = []; let inspected = 0;
    for (const name of fs.readdirSync(dir)) {
        if (!/^(?:download-)?[a-f\d]{32}$/.test(name) || keep.has(name)) continue;
        if (++inspected > 64) break;
        const result = cleanupStage(root, STATE + '/' + name, false); warnings.push.apply(warnings, result.warnings);
    }
    return { warnings };
}
function createStage(root, name) {
    root = rootPath(root); mkdir(root, STATE);
    const rel = STATE + '/' + name, dir = safePath(root, rel); fs.mkdirSync(dir);
    let data = { schema: 1, root, directory: rel, directoryIdentity: identity(dir), ownerPid: process.pid, files: [], directories: [{ name: rel, identity: identity(dir) }] };
    saveStage(root, data);
    function ensure(relative) {
        const parts = relative.split('/').slice(0, -1); let current = rel;
        for (const part of parts) { current += '/' + part; const absolute = safePath(root, current); if (!exists(absolute)) { fs.mkdirSync(absolute); data = readStage(root, rel); data.directories.push({ name: current, identity: identity(absolute) }); saveStage(root, data); } }
    }
    return { directory: dir, relative: rel,
        write(name, bytes) {
            validPath(name); ensure(name); const finalName = rel + '/' + name;
            const finalIdentity = atomicBytes(root, finalName, bytes, (temp, tempIdentity, hash) => { data = readStage(root, rel); data.files.push({ name: temp, finalName, identity: tempIdentity, hash }); saveStage(root, data); });
            data = readStage(root, rel); data.files = data.files.filter(row => row.finalName !== finalName && row.name !== finalName); data.files.push({ name: finalName, identity: finalIdentity, hash: sha(bytes) }); saveStage(root, data);
            return finalIdentity;
        }, cleanup() { return cleanupStage(root, rel, true); }
    };
}
function createStagingContext(root) { return createStage(root, 'download-' + crypto.randomBytes(16).toString('hex')); }

function publicPath(name) {
    validPath(name);
    if (/^(?:\.toolbox-update|\.toolbox-upgrade|work|\.git)(?:\/|$)/i.test(name) || /(?:LOCAL_UPDATES|PERFORMANCE_TODO|\.jsonl$|\.log$|(?:^|\/)(?:logs|profiles|user-assets|ui-backups)(?:\/|$))/i.test(name)) fail('ERR_UPDATE_PRIVATE', 'Private path is not an update payload: ' + name);
    if (/^(?:config\.json|error\.log)$/i.test(name) || /(?:^|\/)(?:module\.config\.json|hotkeys(?:\.json)?|settings\.json)$/i.test(name)) fail('ERR_UPDATE_PRIVATE', 'User configuration is not an update payload: ' + name);
    if (name.startsWith('mods/')) {
        const parts = name.split('/');
        if (!PUBLIC_MODULES.has(parts[1]) || /(?:^|\/)(?:config|settings|profiles|data\/learned)(?:\/|$)/i.test(name)) fail('ERR_UPDATE_PRIVATE', 'Module user data is not an update payload: ' + name);
    } else if (!/^(?:bin|tools|native|node_modules|data|doc|docs)\//.test(name) && !/^(?:TeraToolbox\.exe|README\.md|NOTICE\.md|LICENSE(?:\.md)?|package\.json|package-lock\.json|BUNDLED_DEPENDENCIES\.json|runtime\.json|distribution-files\.json|config\.example\.json|manifest\.json|\.gitignore)$/.test(name)) fail('ERR_UPDATE_PATH', 'Unrecognized public update path: ' + name);
    return name;
}
function validateRelease(release) {
    if (!release || release.schema !== 2 || typeof release.version !== 'string' || !/^[A-Za-z0-9._-]+$/.test(release.version) || !release.files || typeof release.files !== 'object' || Array.isArray(release.files)) fail('ERR_UPDATE_MANIFEST', 'Unsupported or malformed production update manifest.');
    if (release.requiredModules !== undefined && (!Array.isArray(release.requiredModules) || release.requiredModules.some(name => !PUBLIC_MODULES.has(name)))) fail('ERR_UPDATE_MANIFEST', 'Unknown required module group.');
    const names = new Set(), files = [];
    for (const name of Object.keys(release.files)) {
        publicPath(name);
        const key = name.toLowerCase(); if (names.has(key)) fail('ERR_UPDATE_MANIFEST', 'Case-colliding update paths: ' + name); names.add(key);
        const raw = release.files[name], item = typeof raw === 'string' ? { hash: raw } : raw;
        if (!item || typeof item.hash !== 'string' || !/^[a-f\d]{64}$/i.test(item.hash) || (item.overwrite !== undefined && item.overwrite !== true && item.overwrite !== false && item.overwrite !== 'only')) fail('ERR_UPDATE_MANIFEST', 'Invalid update metadata: ' + name);
        if (item.type !== undefined && !['code', 'documentation', 'descriptor'].includes(item.type)) fail('ERR_UPDATE_MANIFEST', 'Unknown module file type: ' + name);
        const type = item.type || (/\.(?:md|txt)$/i.test(name) || /(?:^|\/)(?:LICENSE|NOTICE)$/i.test(name) ? 'documentation' : /^mods\/[^/]+\/module\.json$/.test(name) ? 'descriptor' : 'code');
        files.push({ name, hash: item.hash.toUpperCase(), overwrite: item.overwrite, type });
    }
    if (!files.length) fail('ERR_UPDATE_MANIFEST', 'Empty production update manifest.');
    return { version: release.version, files, digest: sha(Buffer.from(JSON.stringify(files))) };
}
function statePath(root, name) { return safePath(root, STATE + '/' + name); }
function getPending(root) {
    root = rootPath(root); const file = statePath(root, 'pending.json');
    if (!exists(file)) return null;
    const p = readJSON(file);
    if (!p || p.schema !== 2 || !/^[a-f\d]{32}$/.test(p.id) || typeof p.helperHash !== 'string' || !/^[a-f\d]{64}$/i.test(p.helperHash) || !['prepared', 'activating', 'installed', 'rolling-back', 'rolled-back', 'confirmed'].includes(p.phase) || typeof p.startupAttempted !== 'boolean') fail('ERR_UPDATE_STATE', 'Update recovery state is malformed. Use the verified portable repair package.');
    return p;
}
function journal(root, pending) {
    const j = readJSON(statePath(root, pending.id + '/journal.json'));
    if (j.schema !== 2 || j.id !== pending.id || j.root !== root || !Array.isArray(j.files)) fail('ERR_UPDATE_STATE', 'Update journal does not match this installation.');
    for (const e of j.files) {
        publicPath(e.name);
        if (!/^[A-F\d]{64}$/.test(e.hash) || !e.before || typeof e.before.existed !== 'boolean' || e.before.existed && (!/^[A-F\d]{64}$/.test(e.before.hash) || typeof e.before.identity !== 'string') || typeof e.touched !== 'boolean' || e.temp !== null && e.temp !== e.name + '.update-' + pending.id) fail('ERR_UPDATE_STATE', 'Malformed update journal entry.');
    }
    if (!Array.isArray(j.inventory)) fail('ERR_UPDATE_STATE', 'Complete release inventory is missing.');
    for (const e of j.inventory) { publicPath(e.name); if (typeof e.existed !== 'boolean' || e.existed && !/^[A-F\d]{64}$/.test(e.hash)) fail('ERR_UPDATE_STATE', 'Malformed release inventory.'); }
    return j;
}
function persist(root, p, j) { const name = STATE + '/' + p.id + '/journal.json', fileIdentity = atomicJSON(root, name, j); recordStageFile(root, p.id, name, fileIdentity); atomicJSON(root, STATE + '/pending.json', p); }
function fileState(root, name) { const file = safePath(root, name); if (!exists(file)) return { existed: false }; if (!fs.statSync(file).isFile()) fail('ERR_UPDATE_PATH', 'Update destination is not a file: ' + name); if (fs.statSync(file, { bigint: true }).nlink > 1n) fail('ERR_UPDATE_LINK', 'Hard-linked files are not update destinations: ' + name); return { existed: true, hash: sha(fs.readFileSync(file)), identity: identity(file) }; }
function assertBefore(root, e) { const s = fileState(root, e.name); if (s.existed !== e.before.existed || s.existed && (s.hash !== e.before.hash || s.identity !== e.before.identity)) fail('ERR_UPDATE_CONFLICT', 'File changed after update preparation: ' + e.name); }
function moduleDisabled(root, name) {
    if (!name.startsWith('mods/')) return false;
    const folder = name.split('/')[1];
    const preferences = safePath(root, 'config.json');
    if (exists(preferences)) { let data; try { data = readJSON(preferences); } catch (_) { fail('ERR_UPDATE_CONFIG', 'User update preferences could not be read. No preferences were changed.'); } if (data.noupdate === true) return true; }
    for (const rel of ['mods/' + folder + '/module.json', 'mods/' + folder + '/module.config.json']) {
        const file = safePath(root, rel); if (!exists(file)) continue;
        let data; try { data = readJSON(file); } catch (_) { fail('ERR_UPDATE_CONFIG', 'Module update preferences could not be read: ' + folder); } if (data.disableAutoUpdate === true) return true;
    }
    return false;
}
let guardedRoot = null;
function requireGuard(root) { if (guardedRoot !== root) fail('ERR_UPDATE_GUARD', 'Activation and recovery require the owned installation mutex.'); }
function planRelease(root, release) {
    root = rootPath(root); const validated = validateRelease(release), inventory = [], operations = [];
    for (const f of validated.files) {
        const before = fileState(root, f.name), installOnly = f.overwrite === false || f.type === 'descriptor';
        let preserve = installOnly && before.existed || f.overwrite === 'only' && !before.existed || before.existed && before.hash === f.hash;
        if (!preserve && moduleDisabled(root, f.name)) {
            if (f.type === 'documentation') preserve = true;
            else fail('ERR_UPDATE_MODULE_PINNED', 'The update requires compatible core-managed module ' + f.name.split('/')[1] + ', but its automatic updates are disabled. No preference was changed.');
        }
        inventory.push({ name: f.name, existed: preserve ? before.existed : true, hash: preserve ? before.hash || null : f.hash });
        if (!preserve) operations.push(Object.assign({}, f, { before }));
    }
    return { version: validated.version, digest: validated.digest, operations, inventory };
}
function prepareInternal(args) {
    const root = rootPath(args.root); requireGuard(root);
    const release = validateRelease(args.release), oldPending = getPending(root);
    if (oldPending) { const old = journal(root, oldPending); if (old.digest === release.digest && oldPending.phase === 'prepared') return { id: old.id, restartRequired: true, alreadyPrepared: true }; fail('ERR_UPDATE_PENDING', 'Another update is awaiting restart or recovery.'); }
    const sourceRoot = rootPath(args.sourceRoot), id = crypto.randomBytes(16).toString('hex');
    if (release.files.some(f => f.name === 'runtime.json') && args.runtimeVerified !== true) fail('ERR_UPDATE_RUNTIME', 'The release runtime must be verified before update preparation.');
    const planned = planRelease(root, args.release);
    const orphanCleanup = cleanupOrphanStages(root);
    if (!planned.operations.length) return { operations: 0, restartRequired: false, cleanupWarnings: orphanCleanup.warnings };
    const context = createStage(root, id), entries = [], inventory = planned.inventory;
    try {
    for (const f of planned.operations) {
        const before = f.before;
        const source = safePath(sourceRoot, f.name), bytes = fs.readFileSync(source);
        if (sha(bytes) !== f.hash) fail('ERR_UPDATE_HASH', 'Prepared source checksum mismatch: ' + f.name);
        const n = entries.length, entry = { name: f.name, hash: f.hash, before, touched: false, newIdentity: null, temp: null };
        context.write('new/' + n, bytes);
        if (before.existed) { const oldBytes = fs.readFileSync(safePath(root, f.name)); if (sha(oldBytes) !== before.hash || identity(safePath(root, f.name)) !== before.identity) fail('ERR_UPDATE_CONFLICT', 'File changed while preparing rollback: ' + f.name); context.write('old/' + n, oldBytes); }
        entries.push(entry);
    }
    if (!entries.length) return { operations: 0, restartRequired: false };
    const helper = fs.readFileSync(__filename), helperHash = sha(helper), helperFile = statePath(root, 'recovery-bootstrap.cjs');
    if (exists(helperFile) && sha(fs.readFileSync(helperFile)) !== helperHash) fail('ERR_UPDATE_HELPER', 'A different recovery helper already exists. Use the verified portable repair package.');
    if (!exists(helperFile)) atomicBytes(root, STATE + '/recovery-bootstrap.cjs', helper);
    const lockBytes = fs.readFileSync(path.join(__dirname, 'runtime-lock.node'));
    if (sha(lockBytes) !== LOCK_SHA256) fail('ERR_UPDATE_HELPER', 'Installer mutex binary checksum mismatch.');
    const durableLock = statePath(root, 'runtime-lock.node');
    if (exists(durableLock) && sha(fs.readFileSync(durableLock)) !== LOCK_SHA256) fail('ERR_UPDATE_HELPER', 'A foreign or corrupt recovery mutex file was preserved. Use verified portable repair.');
    if (!exists(durableLock)) atomicBytes(root, STATE + '/runtime-lock.node', lockBytes);
    const p = { schema: 2, id, phase: 'prepared', helperHash, lockHash: LOCK_SHA256, ownerPid: process.pid, version: release.version, startupAttempted: false };
    const j = { schema: 2, id, root, digest: release.digest, version: release.version, files: entries, inventory, completed: 0, createdAt: new Date().toISOString() };
    persist(root, p, j);
    return { id, restartRequired: entries.length > 0, operations: entries.length, cleanupWarnings: orphanCleanup.warnings };
    } catch (error) {
        let pending; try { pending = getPending(root); } catch (_) {}
        if (!pending || pending.id !== id) { const cleanup = context.cleanup(); if (cleanup.warnings.length) error.cleanupWarnings = cleanup.warnings; }
        throw error;
    }
}
function verifyInstalled(root, j) { for (const e of j.inventory || []) { const state = fileState(root, e.name); if (state.existed !== e.existed || state.existed && state.hash !== e.hash) fail('ERR_UPDATE_CONFLICT', 'Complete release verification failed: ' + e.name); } for (const e of j.files) { const s = fileState(root, e.name); if (!s.existed || s.hash !== e.hash || e.newIdentity && s.identity !== e.newIdentity) fail('ERR_UPDATE_CONFLICT', 'Installed update changed before confirmation: ' + e.name); } }
function rollback(root, p, j) {
    const warnings = [];
    // Verify every owned mutation before restoring any file. A foreign edit
    // blocks recovery visibly; it is never overwritten to make rollback pass.
    for (const e of j.files) {
        if (e.temp) { const file = safePath(root, e.temp); if (exists(file) && identity(file) !== e.newIdentity) fail('ERR_UPDATE_OWNERSHIP', 'Recovery preserved a foreign temporary file: ' + e.temp); }
        if (!e.touched) continue;
        const state = fileState(root, e.name);
        if (e.before.existed && state.existed && state.hash === e.before.hash || !e.before.existed && !state.existed) continue;
        if (!state.existed || state.hash !== e.hash || state.identity !== e.newIdentity) fail('ERR_UPDATE_CONFLICT', 'Recovery refused to overwrite a foreign or modified file: ' + e.name);
    }
    p.phase = 'rolling-back'; persist(root, p, j);
    for (let n = j.files.length - 1; n >= 0; n--) {
        const e = j.files[n];
        if (e.temp) {
            const temp = safePath(root, e.temp);
            if (exists(temp)) {
                if (identity(temp) !== e.newIdentity) fail('ERR_UPDATE_OWNERSHIP', 'Recovery preserved a foreign temporary file: ' + e.temp);
                if (fs.statSync(temp, { bigint: true }).nlink === 1n && sha(fs.readFileSync(temp)) === e.hash) fs.unlinkSync(temp);
                else warnings.push('Recovery preserved incomplete or modified temporary bytes: ' + e.temp);
            }
            e.temp = null; persist(root, p, j);
        }
        if (!e.touched) continue;
        const dest = safePath(root, e.name), current = fileState(root, e.name);
        if (!e.before.existed && !current.existed) { e.touched = false; persist(root, p, j); continue; }
        if (current.existed && current.hash === e.before.hash && e.before.existed) { e.touched = false; persist(root, p, j); continue; }
        if (!current.existed || current.hash !== e.hash || !e.newIdentity || current.identity !== e.newIdentity) fail('ERR_UPDATE_CONFLICT', 'Recovery refused to overwrite a foreign or modified file: ' + e.name);
        if (e.before.existed) { const bytes = fs.readFileSync(statePath(root, p.id + '/old/' + n)); if (sha(bytes) !== e.before.hash) fail('ERR_UPDATE_HASH', 'Rollback payload is corrupt: ' + e.name); atomicBytes(root, e.name, bytes); }
        else fs.unlinkSync(dest);
        e.touched = false; persist(root, p, j);
    }
    p.phase = 'rolled-back'; persist(root, p, j); atomicJSON(root, STATE + '/last-result.json', { id: p.id, rolledBack: true, warnings, at: new Date().toISOString() });
    fs.unlinkSync(statePath(root, 'pending.json'));
    return { rolledBack: true, restartRequired: true, id: p.id, warnings };
}
function processAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; } }
function activateInternal(args) {
    const root = rootPath(args.root); requireGuard(root); if (args.preloadGate !== true) fail('ERR_UPDATE_GUARD', 'Update activation is permitted only before application startup.');
    const p = getPending(root); if (!p) return { activated: false, restartRequired: false };
    if (!Number.isInteger(p.ownerPid) || p.ownerPid <= 0) fail('ERR_UPDATE_STATE', 'Prepared application ownership is missing.');
    if (processAlive(p.ownerPid)) fail('ERR_UPDATE_BUSY', 'The previous Toolbox process is still running. Close it and retry.');
    const j = journal(root, p); if (args.id && args.id !== p.id) fail('ERR_UPDATE_STATE', 'Prepared update ID changed.');
    if (p.phase !== 'prepared') fail('ERR_UPDATE_PENDING', 'Incomplete activation requires recovery before retry.');
    p.phase = 'activating'; persist(root, p, j);
    try {
        for (let n = 0; n < j.files.length; n++) {
            const e = j.files[n]; assertBefore(root, e);
            const bytes = fs.readFileSync(statePath(root, p.id + '/new/' + n)); if (sha(bytes) !== e.hash) fail('ERR_UPDATE_HASH', 'Staged payload checksum mismatch: ' + e.name);
            const parent = path.posix.dirname(e.name); if (parent !== '.') mkdir(root, parent);
            const temp = e.name + '.update-' + p.id, tempPath = safePath(root, temp);
            const fd = fs.openSync(tempPath, 'wx');
            try { e.newIdentity = identity(tempPath); e.temp = temp; persist(root, p, j); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            if (sha(fs.readFileSync(tempPath)) !== e.hash) fail('ERR_UPDATE_HASH', 'Activation temporary file checksum mismatch: ' + e.name);
            e.temp = temp; e.touched = true; persist(root, p, j);
            assertBefore(root, e); ownedRename(root, e.temp, e.name, e.newIdentity, e.hash, fileState(root, e.name), () => assertBefore(root, e));
            e.temp = null; j.completed = n + 1; persist(root, p, j);
        }
        verifyInstalled(root, j); p.phase = 'installed'; persist(root, p, j);
        return { activated: true, restartRequired: true, id: p.id, requiresConfirmation: true };
    } catch (error) { try { rollback(root, p, j); } catch (rollbackError) { error.recoveryError = rollbackError.message; } throw error; }
}
function recoverInternal(args) {
    const root = rootPath(args.root); requireGuard(root); const p = getPending(root); if (!p) return { recovered: false };
    const helper = statePath(root, 'recovery-bootstrap.cjs'); if (sha(fs.readFileSync(helper)) !== p.helperHash) fail('ERR_UPDATE_HELPER', 'Recovery helper checksum mismatch.');
    const j = journal(root, p);
    if (p.startupPid && processAlive(p.startupPid)) fail('ERR_UPDATE_BUSY', 'The updated Toolbox startup process is still running. Recovery will not alter its loaded files.');
    if (p.phase === 'prepared') return { prepared: true, id: p.id, restartRequired: true };
    if (p.phase === 'confirmed') { verifyInstalled(root, j); atomicJSON(root, STATE + '/last-result.json', { id: p.id, confirmed: true, version: p.version, helperHash: p.helperHash, lockHash: p.lockHash, startupPid: p.startupPid }); fs.unlinkSync(statePath(root, 'pending.json')); return { confirmed: true, recovered: true, id: p.id }; }
    if (p.phase === 'installed' && !p.startupAttempted && !p.launchAttempted) { verifyInstalled(root, j); return { installed: true, requiresConfirmation: true, id: p.id }; }
    return rollback(root, p, j);
}
function beginInternal(args) {
    const root = rootPath(args.root); requireGuard(root); const p = getPending(root); if (!p) return { requiresConfirmation: false };
    const j = journal(root, p); if (args.id !== p.id) fail('ERR_UPDATE_STATE', 'Startup transaction ID does not match.'); if (p.startupPid && p.startupPid !== process.pid && processAlive(p.startupPid)) fail('ERR_UPDATE_BUSY', 'Another verified startup owns this update.'); if (p.phase !== 'installed' || p.startupAttempted) fail('ERR_UPDATE_PENDING', 'Startup must wait for update recovery.');
    verifyInstalled(root, j); p.startupAttempted = true; p.startupPid = process.pid; persist(root, p, j); return { requiresConfirmation: true, id: p.id };
}
function confirmInternal(args) {
    const root = rootPath(args.root); requireGuard(root); const p = getPending(root); if (!p) return { confirmed: false };
    const j = journal(root, p); if (p.phase !== 'installed' || !p.startupAttempted) fail('ERR_UPDATE_PENDING', 'This update has not reached a confirmable startup.');
    verifyInstalled(root, j); p.phase = 'confirmed'; persist(root, p, j);
    atomicJSON(root, STATE + '/last-result.json', { id: p.id, confirmed: true, version: p.version, helperHash: p.helperHash, lockHash: p.lockHash, startupPid: p.startupPid, at: new Date().toISOString() });
    fs.unlinkSync(statePath(root, 'pending.json')); const failure = statePath(root, 'failure.json');
    if (exists(failure)) { let record; try { record = readJSON(failure); } catch (_) {} if (record && record.schema === 2 && record.kind === 'toolbox-update-failure' && record.helperHash === sha(fs.readFileSync(__filename))) fs.unlinkSync(failure); }
    return { confirmed: true, id: p.id, cleanup: cleanupInternal({ root }) };
}
function cleanupInternal(args) {
    const root = rootPath(args.root); requireGuard(root);
    const file = statePath(root, 'last-result.json'); if (!exists(file)) return { retired: [], warnings: [] };
    const receipt = readJSON(file); if (!receipt.confirmed || !/^[a-f\d]{32}$/.test(receipt.id)) return { retired: [], warnings: [] };
    const j = journal(root, { id: receipt.id }); verifyInstalled(root, j);
    const retired = [], warnings = [];
    for (const name of Object.keys(OBSOLETE_OFFICIAL)) {
        const source = safePath(root, name); if (!exists(source)) continue;
        const state = fileState(root, name);
        if (!state.existed || state.hash !== OBSOLETE_OFFICIAL[name]) { warnings.push('Preserved unrecognized legacy launcher: ' + name); continue; }
        const destination = STATE + '/' + receipt.id + '/obsolete/' + crypto.randomBytes(8).toString('hex') + '-' + name;
        mkdir(root, path.posix.dirname(destination));
        try { if (identity(source) !== state.identity || sha(fs.readFileSync(source)) !== state.hash) fail('ERR_UPDATE_OWNERSHIP', 'Legacy launcher changed during cleanup.'); fs.renameSync(source, safePath(root, destination)); retired.push({ name, recoveryPath: destination, hash: state.hash }); }
        catch (error) { warnings.push('Legacy launcher cleanup deferred: ' + name + ' (' + error.code + ')'); }
    }
    receipt.obsoleteRetired = (receipt.obsoleteRetired || []).concat(retired); receipt.cleanupWarnings = warnings;
    atomicJSON(root, STATE + '/last-result.json', receipt); return { retired, warnings };
}
function launchInternal(args) {
    const root = rootPath(args.root), result = args.result; requireGuard(root);

            let exe, launchArgs = [];
            if (result.activated || result.installed) {
                const pending = getPending(root), j = journal(root, pending); verifyInstalled(root, j);
                if (pending.phase !== 'installed' || pending.startupAttempted || pending.launchAttempted) fail('ERR_UPDATE_PENDING', 'This update requires recovery before another startup attempt.');
                pending.launchAttempted = true; pending.startupPid = process.pid; persist(root, pending, j);
                const spec = readJSON(safePath(root, 'runtime.json'));
                if (!/^\d+\.\d+\.\d+$/.test(spec.version) || spec.platform !== 'win32-x64' || spec.installPath !== 'runtime/electron-' + spec.version + '-win32-x64' || spec.filesManifest !== 'bin/runtime-files.json') fail('ERR_UPDATE_RUNTIME', 'Runtime launch metadata is invalid.');
                const runtime = readJSON(safePath(root, spec.filesManifest));
                if (runtime.version !== spec.version || runtime.platform !== spec.platform || !runtime.files || !runtime.files['electron.exe']) fail('ERR_UPDATE_RUNTIME', 'Runtime inventory does not match the installed release.');
                for (const name of Object.keys(runtime.files)) {
                    validPath(name); const item = runtime.files[name], file = safePath(root, spec.installPath + '/' + name);
                    if (!item || !/^[a-f\d]{64}$/i.test(item.sha256) || !exists(file) || fs.statSync(file).size !== item.bytes || sha(fs.readFileSync(file)) !== item.sha256.toUpperCase()) fail('ERR_UPDATE_RUNTIME', 'Runtime checksum mismatch: ' + name);
                }
                exe = safePath(root, spec.installPath + '/electron.exe');
                if (sha(fs.readFileSync(exe)) !== String(spec.executableSHA256).toUpperCase()) fail('ERR_UPDATE_RUNTIME', 'Runtime executable checksum mismatch.');
                const bootstrap = safePath(root, 'bin/production-bootstrap.cjs'); if (!exists(bootstrap)) fail('ERR_UPDATE_LAUNCH', 'The verified production bootstrap is missing.');
                launchArgs = [bootstrap, '--update-startup', pending.id];
            } else exe = safePath(root, 'TeraToolbox.exe');
            if (!exists(exe)) fail('ERR_UPDATE_LAUNCH', 'The resulting Toolbox launcher is missing.');
            const env = Object.assign({}, process.env); delete env.ELECTRON_RUN_AS_NODE;
            const child = cp.spawn(exe, launchArgs, { cwd: root, detached: true, windowsHide: false, stdio: 'ignore', env });
            child.once('error', error => { console.error(error.message); process.exitCode = 1; });
            if (!child.pid) fail('ERR_UPDATE_LAUNCH', 'The resulting Toolbox process could not be started.');
            if (result.activated || result.installed) { const pending = getPending(root), j = journal(root, pending); pending.startupPid = child.pid; persist(root, pending, j); }
            child.unref(); return { launched: true, startupPid: child.pid };
        
}
const operations = { prepare: prepareInternal, activate: activateInternal, recover: recoverInternal, begin: beginInternal, confirm: confirmInternal, cleanup: cleanupInternal, launch: launchInternal };
function loadLock() {
    const file = path.join(__dirname, 'runtime-lock.node');
    if (!LOCK_SHA256 || sha(fs.readFileSync(file)) !== LOCK_SHA256) fail('ERR_UPDATE_HELPER', 'Verified installer mutex binary is unavailable.');
    const resolved = fs.realpathSync(file).toLowerCase();
    if (lockImage.exports && lockImage.hash !== LOCK_SHA256) fail('ERR_UPDATE_LOCK_IMAGE', 'A different installer mutex version is already loaded. Restart through the Admin recovery launcher.');
    if (!lockImage.exports) { lockImage.path = resolved; lockImage.hash = LOCK_SHA256; lockImage.exports = require(file); }
    return lockImage.exports;
}
function guarded(operation, args) {
    const root = rootPath(args.root), key = root.toLowerCase(), previous = queues.get(key) || Promise.resolve();
    if ((operation === 'activate' || operation === 'recover' || operation === 'launch') && path.resolve(__dirname).toLowerCase() !== path.join(root, STATE).toLowerCase()) return Promise.reject(Object.assign(new Error('Activation and recovery require a fresh durable helper worker after the previous application exits.'), { code: 'ERR_UPDATE_GUARD' }));
    const work = previous.catch(() => {}).then(() => {
        const lock = loadLock(), lease = lock.tryAcquire('Global\\toolbox-upgrade-' + sha(Buffer.from(key)).toLowerCase());
        if (!lease) fail('ERR_UPDATE_BUSY', 'Another Toolbox installation operation is running.');
        try { if (operation !== 'prepare' && !lock.isElevated()) fail('ERR_UPDATE_ADMIN', 'Run the existing Admin TeraToolbox.exe entry once to activate or recover this update. No elevation was requested automatically.'); guardedRoot = root; return operations[operation](args); }
        finally { guardedRoot = null; lease.release(); }
    });
    queues.set(key, work);
    work.then(() => { if (queues.get(key) === work) queues.delete(key); }, () => { if (queues.get(key) === work) queues.delete(key); });
    return work;
}
function prepareTransaction(args) { return guarded('prepare', args); }
function activatePrepared(root, options) { return guarded('activate', Object.assign({ root }, options)); }
function recoverInstallation(root) { return getPending(root) ? guarded('recover', { root }) : Promise.resolve({ recovered: false }); }
function beginStartup(root, options) { return getPending(root) ? guarded('begin', Object.assign({ root }, options)) : Promise.resolve({ requiresConfirmation: false }); }
function confirmStartup(root) { return getPending(root) ? guarded('confirm', { root }) : guarded('cleanup', { root }).then(cleanup => ({ confirmed: false, cleanup })); }
function createStagingDirectory(root) { root = rootPath(root); mkdir(root, STATE); const name = STATE + '/download-' + crypto.randomBytes(16).toString('hex'); const dir = safePath(root, name); fs.mkdirSync(dir); return dir; }
function selectInstaller(root) {
    root = rootPath(root); const helper = statePath(root, 'recovery-bootstrap.cjs');
    if (!exists(helper)) return module.exports;
    if (sha(fs.readFileSync(helper)) !== sha(fs.readFileSync(__filename))) fail('ERR_UPDATE_HELPER', 'This update requires a matching recovery helper in a fresh portable repair worker after Toolbox closes; automatic helper replacement is not supported by this recovery protocol.');
    return require(helper);
}
function isElevated(root) { const engine = selectInstaller(root); return engine !== module.exports ? engine.isElevated(root) : loadLock().isElevated(); }
function getRecoveryInfo(root) {
    root = rootPath(root); const pending = getPending(root); if (!pending) return null;
    const helper = statePath(root, 'recovery-bootstrap.cjs'), lock = statePath(root, 'runtime-lock.node');
    if (sha(fs.readFileSync(helper)) !== pending.helperHash || pending.lockHash !== LOCK_SHA256 || sha(fs.readFileSync(lock)) !== LOCK_SHA256) fail('ERR_UPDATE_HELPER', 'Durable recovery files do not match the prepared update.');
    return { id: pending.id, helper, helperHash: pending.helperHash, lock, lockHash: LOCK_SHA256, phase: pending.phase };
}
function resolvePublicPath(root, name) { publicPath(name); return safePath(rootPath(root), name); }
module.exports = { prepareTransaction, activatePrepared, recoverInstallation, beginStartup, confirmStartup, getPending, validateRelease, publicPath, createStagingDirectory, resolvePublicPath, selectInstaller, getEngine: selectInstaller, isElevated, planRelease, getRecoveryInfo, createStagingContext };
async function cli() {
    const args = process.argv.slice(2);
    const pos = args.indexOf('--root'); if (pos < 0 || !args[pos + 1]) fail('ERR_UPDATE_ARGUMENT', 'Recovery requires an explicit installation root.');
    const root = rootPath(args[pos + 1]);
    let result;
    if (args.includes('--resume')) {
        const waiting = [];
        for (let i = 0; i < args.length; i++) if (args[i] === '--wait-pid') {
            const pid = Number(args[++i]); if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) fail('ERR_UPDATE_ARGUMENT', 'Invalid parent process ID.');
            waiting.push(pid);
        }
        if (waiting.length > 8) fail('ERR_UPDATE_ARGUMENT', 'Too many parent process IDs.');
        const prepared = getPending(root); if (prepared && prepared.phase === 'prepared' && Number.isInteger(prepared.ownerPid) && !waiting.includes(prepared.ownerPid)) waiting.push(prepared.ownerPid);
        const deadline = Date.now() + 60000;
        for (const pid of waiting) while (true) {
            let alive = true; try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; else throw e; }
            if (!alive) break;
            if (Date.now() >= deadline) fail('ERR_UPDATE_BUSY', 'The previous Toolbox process is still running. Close it and retry.');
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        const pending = getPending(root); result = pending && pending.phase === 'prepared' ? await activatePrepared(root, { preloadGate: true }) : await recoverInstallation(root);
        if (args.includes('--launch')) Object.assign(result, await guarded('launch', { root, result }));
    } else if (args.includes('--activate')) result = await activatePrepared(root, { preloadGate: true });
    else if (args.includes('--recover')) result = await recoverInstallation(root);
    else if (args.includes('--begin')) result = await beginStartup(root, { id: getPending(root).id });
    else if (args.includes('--confirm')) result = await confirmStartup(root);
    else fail('ERR_UPDATE_ARGUMENT', 'Use --resume, --activate or --recover.');
    console.log(JSON.stringify(result));
}
if (require.main === module) cli().catch(error => {
    try { const args = process.argv.slice(2), n = args.indexOf('--root'); if (error.code !== 'ERR_UPDATE_BUSY' && n >= 0 && args[n + 1]) { const root = rootPath(args[n + 1]); atomicJSON(root, STATE + '/failure.json', { schema: 2, kind: 'toolbox-update-failure', helperHash: sha(fs.readFileSync(__filename)), code: error.code || 'ERR_UPDATE_FAILED', message: error.message, at: new Date().toISOString() }); } } catch (_) {}
    console.error(error.message); process.exitCode = 1;
});
