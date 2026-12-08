'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicPath, validateRelease } = require('../bin/update-transaction.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
const COMPAT_RUNTIME_SHA256 = '488702C27DCAF53EF0D858448C488FD2B0503608780F9D9C40A424626AC098B6';
function sourcePath(root, name) {
    if (typeof name !== 'string') throw new Error('Invalid source allowlist entry.');
    const normalized = name.replace(/^mods\/([^/]+)/, (_, module) => 'mods/' + module.toLowerCase());
    publicPath(normalized); let cursor = root;
    for (const part of name.split('/')) { cursor = path.join(cursor, part); if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('Public sources must not contain links: ' + name); }
    return cursor;
}
function write(root, name, bytes) { const dest = path.join(root, name); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, bytes, { flag: 'wx' }); }
function buildManifest({ root = path.resolve(__dirname, '..'), outputRoot, version = '2.0.0', transportPrefix = '.toolbox-upgrade/releases/' + version, generateShim }) {
    root = fs.realpathSync(root);
    if (!outputRoot || typeof generateShim !== 'function') throw new Error('An explicit output directory and verified legacy shim generator are required.');
    outputRoot = path.resolve(outputRoot);
    if (outputRoot === root || root.startsWith(outputRoot + path.sep)) throw new Error('The public staging directory must be separate from source.');
    if (fs.existsSync(outputRoot) && fs.readdirSync(outputRoot).length) throw new Error('Public staging directory must be empty.');
    if (!/^[A-Za-z0-9._-]+$/.test(version) || transportPrefix !== '.toolbox-upgrade/releases/' + version) throw new Error('Unsafe immutable release prefix.');
    const distribution = JSON.parse(fs.readFileSync(path.join(root, 'distribution-files.json'), 'utf8'));
    if (!Array.isArray(distribution.files)) throw new Error('Distribution allowlist is missing.');
    const required = ['command', 'library', 'tera-game-state', 'external-interface'];
    if (!Array.isArray(distribution.defaultModules) || distribution.defaultModules.length !== required.length || required.some(name => !distribution.defaultModules.includes(name))) throw new Error('The public default module policy must contain exactly the four supported modules.');
    const buffers = new Map(), names = new Set();
    for (const name of distribution.files) {
        if (name === 'manifest.json' || name === 'bin/update-electron.js') continue;
        publicPath(name); if (names.has(name.toLowerCase())) throw new Error('Case-colliding public path: ' + name); names.add(name.toLowerCase());
        const source = distribution.sourceMap && distribution.sourceMap[name] || name;
        buffers.set(name, fs.readFileSync(sourcePath(root, source)));
    }
    // Published paths are canonical; local Windows case aliases are never
    // needed by a clean portable/archive/GitHub checkout on another filesystem.
    if (buffers.has('distribution-files.json')) { const published = Object.assign({}, distribution); delete published.sourceMap; buffers.set('distribution-files.json', Buffer.from(JSON.stringify(published, null, 2) + '\n')); }
    const files = {}; for (const name of Array.from(buffers.keys()).sort()) {
        const digest = hash(buffers.get(name));
        if (name.startsWith('mods/')) {
            const type = distribution.fileTypes && distribution.fileTypes[name] || (/\.(?:md|txt)$/i.test(name) || /(?:^|\/)(?:LICENSE|NOTICE)$/i.test(name) ? 'documentation' : /\/module\.json$/.test(name) ? 'descriptor' : 'code');
            files[name] = type === 'descriptor' ? { hash: digest, overwrite: false, type } : { hash: digest, type };
        } else files[name] = digest;
    }
    validateRelease({ schema: 2, version, files });
    if (files['runtime.json'] !== COMPAT_RUNTIME_SHA256) throw new Error('The backward-safe runtime compatibility pin changed.');
    if (!files['bin/runtime-bootstrap.cjs']) throw new Error('The verified legacy transport entry is missing from the public allowlist.');
    const transportManifest = { version, entry: 'bin/runtime-bootstrap.cjs', files };
    const manifestBytes = Buffer.from(JSON.stringify(transportManifest, null, 2) + '\n'), transportManifestHash = hash(manifestBytes), manifestRelative = transportPrefix + '/transport-manifest.json';
    const generated = generateShim({ version, transportPrefix, transportManifestHash, transportManifestRelative: manifestRelative });
    if (generated && typeof generated.then === 'function') throw new Error('Legacy shim generator must be synchronous.');
    const shim = Buffer.isBuffer(generated) ? generated : Buffer.from(generated);
    if (!shim.length) throw new Error('Empty legacy compatibility shim.');
    fs.mkdirSync(outputRoot, { recursive: true });
    const legacyFiles = {}, finalFiles = Object.assign({}, files), written = [];
    for (const name of Array.from(buffers.keys()).sort()) {
        write(outputRoot, name, buffers.get(name)); written.push(name);
        const transportName = transportPrefix + '/' + name;
        write(outputRoot, transportName, buffers.get(name)); legacyFiles[transportName] = hash(buffers.get(name)); written.push(transportName);
    }
    write(outputRoot, manifestRelative, manifestBytes); legacyFiles[manifestRelative] = transportManifestHash; written.push(manifestRelative);
    write(outputRoot, 'bin/update-electron.js', shim); finalFiles['bin/update-electron.js'] = hash(shim);
    // This is the sole active legacy overwrite, deliberately installed LAST.
    legacyFiles['bin/update-electron.js'] = hash(shim); written.push('bin/update-electron.js');
    const manifest = { schema: 2, files: legacyFiles,
        // Installed pre-repair updaters read only this view. Their unchanged
        // runtime specification makes it a no-op, never a partial core upgrade.
        release: { schema: 2, version: '2.0.0', files: { 'runtime.json': COMPAT_RUNTIME_SHA256 } },
        productionRelease: { schema: 2, version, transportManifestHash, requiredModules: ['command', 'library', 'tera-game-state', 'external-interface'], files: finalFiles },
        transport: { prefix: transportPrefix, manifest: manifestRelative, hash: transportManifestHash } };
    write(outputRoot, 'manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')); written.push('manifest.json');
    if (Object.keys(legacyFiles).pop() !== 'bin/update-electron.js' || Object.keys(legacyFiles).some(name => name !== 'bin/update-electron.js' && !name.startsWith(transportPrefix + '/'))) throw new Error('Legacy update view contains an active core overwrite.');
    return { manifest, transportManifest, transportManifestHash, outputRoot, filesWritten: written };
}
module.exports = { buildManifest };
if (require.main === module) {
    const args = process.argv.slice(2), n = args.indexOf('--output'), g = args.indexOf('--generator');
    try {
        if (n < 0 || !args[n + 1] || g < 0 || !args[g + 1]) throw new Error('Usage: build-manifest.cjs --output <empty public staging directory> --generator <trusted shim generator module>');
        const generator = require(path.resolve(args[g + 1]));
        const result = buildManifest({ outputRoot: args[n + 1], generateShim: generator.generateShim || generator });
        console.log(JSON.stringify({ outputRoot: result.outputRoot, publicFiles: result.filesWritten.length, transportManifestHash: result.transportManifestHash }));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
}
