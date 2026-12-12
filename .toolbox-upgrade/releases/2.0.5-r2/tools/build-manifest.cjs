'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicPath, validateRelease } = require('../bin/update-transaction.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
const COMPAT_RUNTIME_SHA256 = '488702C27DCAF53EF0D858448C488FD2B0503608780F9D9C40A424626AC098B6';
const CORE_FILES = Object.freeze({
    command: 'LICENSE README.md index.js manifest.json module.json settings_migrator.js'.split(' '),
    library: 'README.md class/effect.js class/entity.js class/library.js class/packet.js class/player.js index.js manifest.json module.json'.split(' '),
    'tera-game-state': 'README.md doc/contract.md doc/data.md doc/glyphs.md doc/inventory.md doc/me.md doc/party.md doc/talents.md index.js lib/contract.js lib/glyphs.js lib/inventory.js lib/me.js lib/party.js lib/talents.js manifest.json module.json'.split(' '),
    'external-interface': 'index.js lib/control-interface.js lib/data-interface.js lib/external-interface.js lib/helpers.js lib/rpc-handler.js lib/rpc-server.js manifest.json module.json'.split(' ')
});
function sourcePath(root, name) {
    if (typeof name !== 'string') throw new Error('Invalid source allowlist entry.');
    const normalized = name.replace(/^mods\/([^/]+)/, (_, module) => 'mods/' + module.toLowerCase());
    publicPath(normalized); let cursor = root;
    for (const part of name.split('/')) { cursor = path.join(cursor, part); if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('Public sources must not contain links: ' + name); }
    return cursor;
}
function write(root, name, bytes) { const dest = path.join(root, name); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, bytes, { flag: 'wx' }); }
function buildManifest({ root = path.resolve(__dirname, '..'), outputRoot, version = '2.0.0', transportPrefix = '.toolbox-upgrade/releases/' + version + (version === '2.0.5' ? '-r2' : ''), generateShim }) {
    root = fs.realpathSync(root);
    if (!outputRoot || typeof generateShim !== 'function') throw new Error('An explicit output directory and verified legacy shim generator are required.');
    outputRoot = path.resolve(outputRoot);
    if (outputRoot === root || root.startsWith(outputRoot + path.sep)) throw new Error('The public staging directory must be separate from source.');
    if (fs.existsSync(outputRoot) && fs.readdirSync(outputRoot).length) throw new Error('Public staging directory must be empty.');
    if (!/^[A-Za-z0-9._-]+$/.test(version) || transportPrefix !== '.toolbox-upgrade/releases/' + version + (version === '2.0.5' ? '-r2' : '')) throw new Error('Unsafe immutable release prefix.');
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
    const managed = distribution.coreModulePolicy === 'required-bundle';
    if (!managed && !['2.0.0', '2.0.1', '2.0.2'].includes(version)) throw new Error('A required core-module bundle is missing.');
    if (managed) {
        if (!buffers.has('bin/core-modules.cjs')) throw new Error('The required core-module installer is missing.');
        const pkg = JSON.parse(buffers.get('package.json'));
        const spec = pkg.coreModules, manifestName = 'data/core-modules/manifest.json';
        if (pkg.version !== version || distribution.version !== version || !spec || spec.version !== version || spec.manifest !== manifestName || !/^[a-f0-9]{64}$/i.test(spec.sha256 || '') || !buffers.has(manifestName) || hash(buffers.get(manifestName)) !== spec.sha256.toUpperCase()) throw new Error('Core-module bundle metadata is not bound to this application version.');
        const bundle = JSON.parse(buffers.get(manifestName));
        if (bundle.schema !== 1 || bundle.version !== version || !bundle.modules || Object.keys(bundle.modules).length !== required.length || required.some(name => !Object.prototype.hasOwnProperty.call(bundle.modules, name))) throw new Error('The bundle must contain exactly the four required core modules.');
        const expected = new Set([manifestName]), publicModules = new Set();
        for (const module of required) {
            const entries = bundle.modules[module] && bundle.modules[module].files;
            if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length) throw new Error('Missing core-module file graph: ' + module);
            if (Object.keys(entries).length !== CORE_FILES[module].length || CORE_FILES[module].some(name => !Object.prototype.hasOwnProperty.call(entries, name))) throw new Error('Unsupported core-module file graph: ' + module);
            for (const [relative, metadata] of Object.entries(entries)) {
                const name = 'mods/' + module + '/' + relative, bundled = 'data/core-modules/' + module + '/' + relative;
                publicPath(name); publicPath(bundled);
                if (!buffers.has(name) || !buffers.has(bundled) || !metadata || metadata.hash !== hash(buffers.get(name)) || !buffers.get(name).equals(buffers.get(bundled))) throw new Error('Published and bundled core-module bytes differ: ' + name);
                const descriptor = relative === 'module.json';
                const type = descriptor ? 'descriptor' : /\.(?:md|txt)$/i.test(relative) || /(?:^|\/)(?:LICENSE|NOTICE)$/i.test(relative) ? 'documentation' : 'code';
                if (metadata.type !== type || Object.keys(metadata).some(key => !['hash', 'type', 'overwrite'].includes(key)) || (descriptor ? metadata.overwrite !== false : metadata.overwrite !== undefined)) throw new Error('Invalid bundled core-module metadata: ' + name);
                expected.add(bundled); publicModules.add(name);
            }
        }
        for (const name of buffers.keys()) {
            if (name.startsWith('mods/') && !publicModules.has(name) || name.startsWith('data/core-modules/') && !expected.has(name)) throw new Error('Unbound core-module payload: ' + name);
        }
    }
    const files = {}; for (const name of Array.from(buffers.keys()).sort()) {
        // Legacy and already-installed 2.0.2 updaters must stage the mandatory
        // component bundle as core data before any per-module policy is read.
        if (managed && name.startsWith('mods/')) continue;
        const digest = hash(buffers.get(name));
        if (name.startsWith('mods/')) {
            const type = distribution.fileTypes && distribution.fileTypes[name] || (/\.(?:md|txt)$/i.test(name) || /(?:^|\/)(?:LICENSE|NOTICE)$/i.test(name) ? 'documentation' : /\/module\.json$/.test(name) ? 'descriptor' : 'code');
            files[name] = type === 'descriptor' ? { hash: digest, overwrite: false, type } : { hash: digest, type };
        } else files[name] = digest;
    }
    validateRelease({ schema: 2, version, files });
    // The pre-repair no-op must still reference the original installed runtime.
    if (files['runtime.json'] !== 'F0949E96D54C0B4764500AB8C62B5CE5857ACA7B70CDBF780FEF7441354F5A29') throw new Error('The production runtime pin changed.');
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
        if (Object.prototype.hasOwnProperty.call(files, name)) {
            const transportName = transportPrefix + '/' + name;
            write(outputRoot, transportName, buffers.get(name)); legacyFiles[transportName] = hash(buffers.get(name)); written.push(transportName);
        }
    }
    write(outputRoot, manifestRelative, manifestBytes); legacyFiles[manifestRelative] = transportManifestHash; written.push(manifestRelative);
    write(outputRoot, 'bin/update-electron.js', shim); finalFiles['bin/update-electron.js'] = hash(shim);
    // This is the sole active legacy overwrite, deliberately installed LAST.
    legacyFiles['bin/update-electron.js'] = hash(shim); written.push('bin/update-electron.js');
    const manifest = { schema: 2, files: legacyFiles,
        // Installed pre-repair updaters read only this view. Their unchanged
        // runtime specification makes it a no-op, never a partial core upgrade.
        release: { schema: 2, version: '2.0.0', files: { 'runtime.json': COMPAT_RUNTIME_SHA256 } },
        // The 45.6.1 installer rejects newer runtime.json files before committing.
        // First upgrade only its updater, leaving the verified boot chain intact.
        productionRelease: { schema: 2, version, files: {
            'bin/index-gui.js': finalFiles['bin/index-gui.js'],
            'bin/update-self.js': finalFiles['bin/update-self.js'],
            'bin/runtime-manager.cjs': finalFiles['bin/runtime-manager.cjs']
        } },
        runtimeRelease: { schema: 2, version, transportManifestHash, requiredModules: ['command', 'library', 'tera-game-state', 'external-interface'], files: finalFiles },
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
