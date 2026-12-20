'use strict';
// Called after startup confirmation and core verification, under the installation mutex.
// Only release-pinned trees and completed transaction files with matching identities qualify.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const retired = {
    '2.0.7': '2445F68C7A05340B87266A735C657D2EA92380D8E98CFDC209C9D42F4F4123DC',
    '2.0.6': 'C9EBFC2F0E97E7F632B7EC57FA618954D7D2D057D7DA2C90ECCB39DB19A9B719',
    '2.0.5-r2': '6CBE31A50C5CCDB8C54A452C0A49326E3A4AB3C7EF051EA90D3E311D0B12E16C',
    '2.0.3': '9F2D353ED2D1719034B8BC1B5DF81C98A8CC66A3F9A13500F83F128B8E3ED4DB',
    '2.0.4': '9BCCBE409CA8EE407D1552541FEAAF6F787B592A5837760A4D923F5E446AA013',
    '2.0.5': '4C7391C2B5AB259FB119C27D66DC13342A72D1F5D19C84898777F94F79DD8438'
};
module.exports = function maintain(root, {checkedPath, present, identity, readRegular, hash, version, helper, lock}) {
    const at = name => checkedPath(root, name);
    const has = name => present(at(name));
    const read = name => readRegular(root, name);
    const state = '.toolbox-update', upgrade = '.toolbox-upgrade';
    const unsafe = () => has(state + '/pending.json') || has(state + '/failure.json');
    const result = {removed: 0, bytes: 0, warnings: []};
    function attempt(label, action) {
        try { action(); } catch (e) { result.warnings.push(label + ': ' + e.message); }
    }
    function inspect(name, expected, id, max = 32 * 1024 * 1024) {
        const file = at(name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > max || stat.nlink !== 1) throw Error('Unexpected file ' + name);
        const before = identity(file);
        if (id && id !== before) throw Error('File replaced ' + name);
        const bytes = read(name);
        if (expected && hash(bytes) !== expected) throw Error('File modified ' + name);
        if (identity(at(name)) !== before) throw Error('File changed ' + name);
        return {name, id:before, bytes, digest:hash(bytes), size:bytes.length};
    }
    function remove(entry) {
        if (unsafe()) throw Error('Update state changed');
        const file = at(entry.name);
        if (identity(file) !== entry.id || fs.lstatSync(file).nlink !== 1 ||
            hash(read(entry.name)) !== entry.digest || identity(at(entry.name)) !== entry.id)
            throw Error('File changed ' + entry.name);
        fs.unlinkSync(file);
        result.removed++; result.bytes += entry.size;
    }
    function empty(name, id) {
        const dir = at(name);
        if (!unsafe() && identity(dir) === id && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
    function transport(release, digest) {
        const rel = upgrade + '/releases/' + release;
        if (!has(rel)) return;
        const manifest = inspect(rel + '/transport-manifest.json', digest);
        const data = JSON.parse(manifest.bytes);
        if (data.version !== (release === '2.0.5-r2' ? '2.0.5' : release)) throw Error('Unexpected transport');
        const entries = [], dirs = new Map();
        function walk(name) {
            const dir = at(name);
            dirs.set(name, identity(dir));
            for (const file of fs.readdirSync(dir, {withFileTypes:true})) {
                const child = name + '/' + file.name;
                if (child === manifest.name) continue;
                if (file.isDirectory()) {
                    const prefix = child.slice(rel.length + 1) + '/';
                    if (!Object.keys(data.files).some(key => key.startsWith(prefix))) throw Error('Unknown directory ' + child);
                    walk(child); continue;
                }
                const expected = data.files[child.slice(rel.length + 1)];
                if (!file.isFile() || typeof expected !== 'string') throw Error('Unrecognized content ' + child);
                entries.push(inspect(child, expected));
            }
        }
        walk(rel);
        for (const entry of entries) remove(entry);
        for (const [name, id] of Array.from(dirs).reverse()) if (name !== rel) empty(name, id);
        if (fs.readdirSync(at(rel)).length === 1) {
            remove(manifest);
            empty(rel, dirs.get(rel));
        }
    }
    function compact(id, current) {
        const rel = state + '/' + id;
        const owner = inspect(rel + '/owner.json', null, null, 1024 * 1024), ledger = JSON.parse(owner.bytes);
        if (!Array.isArray(ledger.files) || ledger.files.length > 2048 || !Array.isArray(ledger.directories) ||
            ledger.schema !== 1 || ledger.root !== root || ledger.directory !== rel ||
            ledger.directoryIdentity !== identity(at(rel)) || ledger.ledgerIdentity !== owner.id ||
            !Number.isSafeInteger(ledger.ownerPid) || ledger.ownerPid <= 0) throw Error('Unverified ownership');
        try { process.kill(ledger.ownerPid, 0); throw Error('Active transaction owner'); }
        catch (e) { if (e.code !== 'ESRCH') throw e; }
        const rows = new Map(ledger.files.map(row => [row.name, row]));
        const owned = name => {
            const row = rows.get(name);
            if (!row || !row.identity || !/^[0-9A-F]{64}$/.test(row.hash)) throw Error('Missing owner entry');
            return inspect(name, row.hash, row.identity);
        };
        const journal = owned(rel + '/journal.json'), data = JSON.parse(journal.bytes);
        const latest = id === current;
        if (data.id !== id || data.root !== root || data.schema !== 2 || !Array.isArray(data.files) ||
            !data.files.length || data.files.length > 1024 || data.completed !== data.files.length ||
            data.files.some(f => !f || f.temp !== null || !f.before || typeof f.before.existed !== 'boolean' ||
                !/^[A-F0-9]{64}$/.test(f.hash) || typeof f.touched !== 'boolean' ||
                f.touched !== data.files[0].touched || !f.newIdentity) ||
            (latest && (!data.files[0].touched || data.version !== version)))
            throw Error('Incomplete transaction');
        for (const item of data.files) require('./update-transaction.cjs').publicPath(item.name);
        if (latest) {
            if (!Array.isArray(data.inventory)) throw Error('Missing installed inventory');
            for (const file of ['bin/update-electron.js','bin/update-maintenance.cjs','bin/core-modules.cjs','package.json']) {
                const match = data.inventory.filter(item => item.name === file);
                if (match.length !== 1 || match[0].existed !== true || match[0].hash !== hash(read(file)))
                    throw Error('Receipt does not match installed ' + file);
            }
        }
        const dirs = new Map(ledger.directories.map(item => [item.name,item.identity]));
        const entries = [];
        let total = 0;
        for (const part of ['old','new']) {
            const name = rel + '/' + part;
            if (!has(name)) continue;
            if (dirs.get(name) !== identity(at(name))) throw Error('Folder replaced');
            for (const index of fs.readdirSync(at(name))) {
                if (!/^(0|[1-9][0-9]*)$/.test(index) || Number(index) >= data.files.length) throw Error('Unknown staged file');
                const item = data.files[index], entry = owned(name + '/' + index);
                if (entry.digest !== (part === 'old' ? item.before.hash : item.hash)) throw Error('Unexpected staged hash');
                total += entry.size;
                if (total > 64 * 1024 * 1024) throw Error('Transaction cleanup size limit');
                delete entry.bytes;
                entries.push(entry);
            }
        }
        for (const entry of entries) remove(entry);
        for (const part of ['old','new']) if (has(rel + '/' + part)) empty(rel + '/' + part, dirs.get(rel + '/' + part));
        // The active receipt and journal are referenced by confirmStartup and repair.
        if (id !== current && fs.readdirSync(at(rel)).length === 2) {
            remove(journal); remove(owner); empty(rel, ledger.directoryIdentity);
        }
        return data.inventory;
    }
    if (unsafe()) return result;
    const shim = read('bin/update-electron.js').toString('utf8');
    const active = upgrade + '/releases/' + version + (version === '2.0.5' ? '-r2' : '');
    const pin = shim.match(/^const MANIFEST = "([^"]+)", EXPECTED = "([a-f0-9]{64})";$/m);
    if (!pin || pin[1] !== active + '/transport-manifest.json' ||
        !shim.includes('const VERSION = "' + version + '", PREFIX = "' + active + '";')) return result;
    function hide(name) {
        attempt(name, () => {
            if (process.platform === 'win32' && !unsafe() && fs.lstatSync(at(name)).isDirectory())
                execFileSync(path.join(process.env.SystemRoot, 'System32', 'attrib.exe'), ['+H', at(name)], {windowsHide:true, timeout:3000});
        });
    }
    if (has(pin[1])) {
        inspect(pin[1], pin[2].toUpperCase());
        hide(upgrade);
    }
    if (!has(state + '/last-result.json')) return result;
    const confirmation = inspect(state + '/last-result.json', null, null, 1024 * 1024);
    const receipt = JSON.parse(confirmation.bytes);
    if (!receipt || receipt.confirmed !== true || receipt.rolledBack || receipt.version !== version ||
        receipt.helperHash !== helper || receipt.lockHash !== lock || !/^[a-f0-9]{32}$/.test(receipt.id)) return result;
    inspect(state + '/recovery-bootstrap.cjs', helper);
    inspect(state + '/runtime-lock.node', lock);
    const installed = compact(receipt.id, receipt.id);
    attempt('Runtime cleanup', () => {
        if (process.platform !== 'win32' || !has('runtime')) return;
        const candidates = fs.readdirSync(at('runtime')).filter(n => /^electron-\d+\.\d+\.\d+-win32-x64$/.test(n));
        if (candidates.length < 2) return;
        const verified = name => {
            const matches = installed.filter(item => item.name === name);
            if (matches.length !== 1 || !matches[0].existed || !matches[0].hash) throw Error('Missing installed file ' + name);
            return inspect(name, matches[0].hash).bytes;
        };
        const spec = JSON.parse(verified('runtime.json'));
        const inventory = JSON.parse(verified('bin/runtime-files.json'));
        if (spec.version !== inventory.version || spec.version !== process.versions.electron ||
            spec.installPath !== 'runtime/electron-' + spec.version + '-win32-x64' ||
            fs.realpathSync(process.execPath).toLowerCase() !== at(spec.installPath + '/electron.exe').toLowerCase()) return;
        verified('TeraToolbox.exe');
        for (const name of candidates) {
            const old = name.slice('electron-'.length, -'-win32-x64'.length);
            if (old === spec.version || !Object.prototype.hasOwnProperty.call(inventory.fingerprints, old)) continue;
            const delta = old.split('.').map((n, i) => Number(n) - Number(spec.version.split('.')[i])).find(x => x !== 0);
            if (!(delta < 0)) continue;
            attempt(name, () => {
                if (unsafe() || identity(at(confirmation.name)) !== confirmation.id) return;
                const dir = at('runtime/' + name);
                if (!fs.lstatSync(dir).isDirectory()) throw Error('Unexpected runtime path');
                try {
                    execFileSync(at('TeraToolbox.exe'), ['--retire-runtime=' + old + ':' + confirmation.digest],
                        { windowsHide: true, stdio: 'ignore' });
                } catch (error) {
                    throw Error('Cleanup deferred. Check for locked or changed files (' + (error.status || error.code || error.message) + ').');
                }
                if (has('runtime/' + name)) throw Error('Runtime still in use');
            });
        }
    });
    hide(state);
    if (!has(pin[1]) && has(upgrade + '/releases') && Object.entries(retired).some(([name, digest]) => {
        const file = upgrade + '/releases/' + name + '/transport-manifest.json';
        return has(file) && inspect(file).digest === digest;
    })) hide(upgrade);
    const older = fs.readdirSync(at(state)).filter(id => id !== receipt.id && /^[a-f0-9]{32}$/.test(id));
    for (const id of older.slice(0, 32)) attempt('Transaction ' + id, () => compact(id, receipt.id));
    for (const [release, digest] of Object.entries(retired))
        if (upgrade + '/releases/' + release !== active) attempt('Transport ' + release, () => transport(release, digest));
    return result;
};
