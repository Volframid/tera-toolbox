'use strict';
// This module intentionally uses only APIs available in the bundled Node 12 bridge.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path'), https = require('https'), crypto = require('crypto'), os = require('os'), childProcess = require('child_process');
const zip = require('./runtime-zip.cjs');
function failure(code, message) { const error = Error(message); error.code = code; return error; }
function assertSupportedHost() {
    const major = Number(os.release().split('.')[0]);
    if (process.platform !== 'win32' || process.arch !== 'x64' || !Number.isInteger(major) || major < 10)
        throw failure('ERR_RUNTIME_PLATFORM', 'toolbox-upgrade requires Windows 10 or newer on x64. The existing Toolbox core was not changed.');
}
function probeRuntime(runtime) {
    const script = 'process.stdout.write(JSON.stringify({electron:process.versions.electron,abi:process.versions.modules,platform:process.platform,arch:process.arch}))';
    // Do not inherit Node preloads, Electron switches or application test settings.
    const env = { ELECTRON_RUN_AS_NODE: '1' };
    for (const name of ['SystemRoot', 'windir', 'TEMP', 'TMP']) {
        const key = Object.keys(process.env).find(key => key.toLowerCase() === name.toLowerCase());
        if (key) env[name] = process.env[key];
    }
    return new Promise((resolve, reject) => {
        const cannotRun = error => reject(failure('ERR_RUNTIME_EXECUTION', 'The verified Electron runtime could not run on this system. The existing Toolbox core was not changed. ' + error.message));
        try { childProcess.execFile(runtime.executable, ['-e', script], {
        cwd: runtime.directory, env, windowsHide: true, timeout: 15000, maxBuffer: 16384, encoding: 'utf8'
    }, (error, stdout) => {
        if (error) { cannotRun(error); return; }
        let metadata;
        try { metadata = JSON.parse(stdout); } catch (_) { reject(failure('ERR_RUNTIME_COMPATIBILITY', 'The verified Electron runtime returned invalid compatibility metadata. The existing Toolbox core was not changed.')); return; }
        if (!metadata || metadata.electron !== runtime.version || metadata.abi !== '150' || metadata.platform !== 'win32' || metadata.arch !== 'x64') {
            reject(failure('ERR_RUNTIME_COMPATIBILITY', 'The verified Electron runtime does not match Electron ' + runtime.version + ' / ABI 150 / Windows x64. The existing Toolbox core was not changed.')); return;
        }
        resolve(runtime);
        }); } catch (error) { cannotRun(error); }
    });
}
function inside(root, relative) {
    zip.safeName(relative);
    const base = path.resolve(root), target = path.resolve(base, relative);
    if (!target.startsWith(base + path.sep)) throw Error('Runtime path escaped installation');
    return target;
}
function getRuntimeSpec(sourceRoot = path.resolve(__dirname, '..')) {
    const bytes = fs.readFileSync(path.join(sourceRoot, 'runtime.json'));
    const spec = JSON.parse(bytes.toString('utf8'));
    // During the installer-only transition prior runtime specifications require exact pins.
    const previous = spec.version === '45.6.1' && zip.sha256(bytes) === '488702c27dcaf53ef0d858448c488fd2b0503608780f9d9c40a424626ac098b6';
    const previous457 = spec.version === '45.7.0' && zip.sha256(bytes) === 'f0949e96d54c0b4764500ab8c62b5ce5857aca7b70cdbf780fef7441354f5a29';
    const previous458 = spec.version === '45.8.0' && zip.sha256(bytes) === '8bb313518e00dcadc336de265decba6ea1028397f39c83ca46946c88f8680028';
    const previous4581 = spec.version === '45.8.1' && zip.sha256(bytes) === '61a6cfdbe65540ef68d9ee26960943f65217f8fe3bacfc13b7791ba56443a44b';
    if ((!previous && !previous457 && !previous458 && !previous4581 && spec.version !== '45.8.2') || spec.platform !== 'win32-x64' || spec.installPath !== 'runtime/electron-' + spec.version + '-win32-x64' || spec.filesManifest !== 'bin/runtime-files.json' || !/^[a-f0-9]{64}$/.test(spec.sha256) || !Number.isSafeInteger(spec.bytes) || spec.bytes < 1) throw Error('Invalid production runtime specification');
    const inventory = JSON.parse(fs.readFileSync(inside(sourceRoot, spec.filesManifest), 'utf8'));
    if (inventory.version !== spec.version || inventory.platform !== spec.platform || !inventory.files || !inventory.files['electron.exe'] || inventory.files['electron.exe'].sha256 !== spec.executableSHA256) throw Error('Invalid production runtime inventory');
    for (const [name, data] of Object.entries(inventory.files)) { zip.safeName(name); if (!data || !Number.isSafeInteger(data.bytes) || data.bytes < 0 || !/^[a-f0-9]{64}$/.test(data.sha256)) throw Error('Invalid runtime file inventory'); }
    return { ...spec, files: inventory.files };
}
function verifyDirectory(directory, files) {
    if (!fs.existsSync(directory)) return false;
    const found = new Set();
    function walk(dir, prefix) {
        if (fs.lstatSync(dir).isSymbolicLink()) throw failure('ERR_RUNTIME_CORRUPT', 'Runtime contains a symbolic link. Use the verified portable release to repair it.');
        for (const name of fs.readdirSync(dir)) {
            const relative = prefix + name, file = path.join(dir, name), stat = fs.lstatSync(file);
            if (stat.isSymbolicLink()) throw failure('ERR_RUNTIME_CORRUPT', 'Runtime contains a symbolic link: ' + relative);
            if (stat.isDirectory()) { walk(file, relative + '/'); continue; }
            const expected = files[relative];
            if (!stat.isFile() || !expected || stat.size !== expected.bytes || zip.sha256(fs.readFileSync(file)) !== expected.sha256) throw failure('ERR_RUNTIME_CORRUPT', 'Runtime file validation failed: ' + relative + '. Use the verified portable release to repair it.');
            found.add(relative);
        }
    }
    walk(directory, '');
    if (found.size !== Object.keys(files).length) throw failure('ERR_RUNTIME_CORRUPT', 'Runtime files are incomplete. Use the verified portable release to repair it.');
    return true;
}
function verifyRuntime({ root = path.resolve(__dirname, '..'), sourceRoot = path.resolve(__dirname, '..') } = {}) {
    const spec = getRuntimeSpec(sourceRoot), directory = inside(root, spec.installPath);
    const parent = path.dirname(directory);
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw failure('ERR_RUNTIME_CORRUPT', 'Runtime parent directory must not be a symbolic link');
    if (!verifyDirectory(directory, spec.files)) return false;
    return { version: spec.version, directory, executable: path.join(directory, 'electron.exe') };
}
function downloadArchive(url, limit, redirects = 0) {
    const parsed = new URL(url), allowed = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'];
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443') || !allowed.includes(parsed.hostname) || redirects > 5) return Promise.reject(Error('Untrusted runtime download redirect'));
    return new Promise((resolve, reject) => {
        const request = https.get(parsed, { headers: { 'User-Agent': 'toolbox-upgrade-runtime' } }, response => {
            if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) { response.resume(); resolve(downloadArchive(new URL(response.headers.location, parsed).href, limit, redirects + 1)); return; }
            if (response.statusCode !== 200) { response.resume(); reject(Error('Runtime download failed with HTTP ' + response.statusCode)); return; }
            const chunks = []; let size = 0;
            response.on('data', chunk => { size += chunk.length; if (size > limit) response.destroy(Error('Runtime download exceeded its pinned size')); else chunks.push(chunk); });
            response.on('error', reject); response.on('end', () => resolve(Buffer.concat(chunks)));
        });
        request.setTimeout(30000, () => request.destroy(Error('Runtime download timed out'))); request.on('error', reject);
    });
}
function cleanupOwnedStage(stage, identity, files, ownership) {
    const now = fs.lstatSync(stage, { bigint: true });
    if (now.dev !== identity.dev || now.ino !== identity.ino || now.birthtimeNs !== identity.birthtimeNs) throw Error('Runtime staging directory ownership changed');
    function clean(dir, prefix) {
        for (const name of fs.readdirSync(dir)) {
            const file = path.join(dir, name), relative = prefix + name, stat = fs.lstatSync(file);
            if (stat.isSymbolicLink()) throw Error('Foreign runtime staging link preserved');
            if (stat.isDirectory()) clean(file, relative + '/');
            else if (files[relative] && stat.isFile() && stat.size === files[relative].bytes && zip.sha256(fs.readFileSync(file)) === files[relative].sha256) {
                const expected = ownership.get(relative), current = fs.lstatSync(file, { bigint: true });
                if (!expected || current.dev !== expected.dev || current.ino !== expected.ino || current.birthtimeNs !== expected.birthtimeNs) throw Error('Foreign replacement runtime staging file preserved: ' + relative);
                fs.unlinkSync(file);
            }
            else throw Error('Incomplete or foreign runtime staging file preserved: ' + relative);
        }
        fs.rmdirSync(dir);
    }
    clean(stage, '');
}
async function ensureRuntime(options = {}) {
    assertSupportedHost();
    const root = options.root || path.resolve(__dirname, '..'), sourceRoot = options.sourceRoot || path.resolve(__dirname, '..'), existing = verifyRuntime({ root, sourceRoot });
    if (existing) return probeRuntime(existing);
    const spec = getRuntimeSpec(sourceRoot);
    if (!options.archivePath && !options.allowDownload) throw failure('ERR_RUNTIME_UNAVAILABLE', 'Electron ' + spec.version + ' is missing and automatic updates are disabled. Install the verified toolbox-upgrade portable release.');
    const bytes = options.archivePath ? fs.readFileSync(options.archivePath) : await (options.download || downloadArchive)(spec.url, spec.bytes);
    if (!Buffer.isBuffer(bytes) || bytes.length !== spec.bytes || zip.sha256(bytes) !== spec.sha256) throw failure('ERR_RUNTIME_CHECKSUM', 'Official runtime archive checksum mismatch. Nothing was activated.');
    zip.inspectArchive(bytes, spec.files);
    const directory = inside(root, spec.installPath), parent = path.dirname(directory);
    fs.mkdirSync(parent, { recursive: true });
    if (fs.lstatSync(parent).isSymbolicLink()) throw Error('Runtime directory must not be a symbolic link');
    const stage = path.join(parent, '.install-' + spec.version + '-' + process.pid + '-' + crypto.randomBytes(8).toString('hex'));
    fs.mkdirSync(stage); const identity = fs.lstatSync(stage, { bigint: true }), ownership = new Map();
    try {
        zip.extractArchive(bytes, stage, spec.files, ownership); verifyDirectory(stage, spec.files);
        try { fs.renameSync(stage, directory); }
        catch (error) { const winner = verifyRuntime({ root, sourceRoot }); if (!winner) throw error; cleanupOwnedStage(stage, identity, spec.files, ownership); return probeRuntime(winner); }
        return probeRuntime(verifyRuntime({ root, sourceRoot }));
    } catch (error) {
        if (fs.existsSync(stage)) { try { cleanupOwnedStage(stage, identity, spec.files, ownership); } catch (cleanupError) { error.message += '\nOwned runtime staging cleanup requires inspection: ' + stage + '\n' + cleanupError.message; } }
        throw error;
    }
}
module.exports = { getRuntimeSpec, verifyRuntime, ensureRuntime, downloadArchive };
