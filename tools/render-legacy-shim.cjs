'use strict';
function generateShim({ transportManifestHash, transportManifestRelative, version, transportPrefix }) {
    if (!/^[a-f0-9]{64}$/i.test(transportManifestHash) || !/^\d+\.\d+\.\d+$/.test(version) || transportPrefix !== '.toolbox-upgrade/releases/' + version + (version === '2.0.5' ? '-r2' : '') || !['/transport-manifest.json', '/transport.json'].some(name => transportManifestRelative === transportPrefix + name)) throw Error('Invalid verified bridge generation inputs');
    transportManifestHash = transportManifestHash.toLowerCase();
    return `'use strict';\n// Node 12-compatible late-loaded bridge; transport is verified before executing code.\n` +
`const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path'), crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const RequiredVersion = '45.7.0';
const VERSION = ${JSON.stringify(version)}, PREFIX = ${JSON.stringify(transportPrefix)};
const MANIFEST = ${JSON.stringify(transportManifestRelative)}, EXPECTED = ${JSON.stringify(transportManifestHash)};
function sha(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function safe(relative) {
    if (typeof relative !== 'string' || !relative || /[\\\\:\\x00-\\x1f]/.test(relative) || relative.startsWith('/') || relative.split('/').some(p => !p || p === '.' || p === '..')) throw Error('Unsafe upgrade transport path');
    return relative;
}
function verifiedTransport() {
    const bytes = fs.readFileSync(path.join(root, MANIFEST));
    if (sha(bytes) !== EXPECTED) throw Error('Upgrade transport manifest changed after validation. Retry the existing Admin TeraToolbox.exe.');
    const transport = JSON.parse(bytes.toString('utf8')), sourceRoot = path.join(root, PREFIX);
    if (transport.version !== VERSION || !transport.files || typeof transport.files !== 'object' || Array.isArray(transport.files)) throw Error('Invalid upgrade transport manifest');
    const realRoot = fs.realpathSync(root), realSource = fs.realpathSync(sourceRoot);
    if (!realSource.startsWith(realRoot + path.sep)) throw Error('Upgrade transport escaped the installation');
    for (const relative of Object.keys(transport.files)) {
        safe(relative); const item = transport.files[relative], expected = typeof item === 'string' ? item : item && item.hash;
        if (typeof expected !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expected)) throw Error('Invalid upgrade transport checksum');
        const file = path.join(sourceRoot, relative), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || sha(fs.readFileSync(file)).toUpperCase() !== expected.toUpperCase()) throw Error('Upgrade transport file changed: ' + relative);
        if (!fs.realpathSync(file).startsWith(realSource + path.sep)) throw Error('Upgrade transport file escaped its directory');
    }
    const entry = safe(transport.entry || 'bin/runtime-bootstrap.cjs');
    if (!Object.prototype.hasOwnProperty.call(transport.files, entry)) throw Error('Upgrade transport entry is not verified');
    return { transport, sourceRoot, entry };
}
function updateRequired() {
    return process.versions.electron !== RequiredVersion || process.versions.modules !== '150' || fs.existsSync(path.join(root, '.toolbox-update', 'pending.json'));
}
async function update() {
    const verified = verifiedTransport();
    const bootstrap = require(path.join(verified.sourceRoot, verified.entry));
    return bootstrap.beginMajorUpgrade({ root, sourceRoot: verified.sourceRoot, transportManifest: verified.transport, transportHash: EXPECTED });
}
module.exports = { RequiredVersion, updateRequired, update };
`;
}
module.exports = { generateShim };
