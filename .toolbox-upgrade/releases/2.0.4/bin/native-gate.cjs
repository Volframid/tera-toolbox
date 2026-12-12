'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const manifestPath = path.join(__dirname, 'native-readiness.json');
const artifacts = [
    'bin/runtime-lock.node',
    'node_modules/tera-network-crypto/bin/tera_network_crypto_150.node',
    'node_modules/tera-network-crypto/bin/tera_network_crypto_150_generic.node',
    'node_modules/tera-network-crypto/bin/tera_crypto_cpu.node',
    'node_modules/tera-client-interface/scanner/scanner_150.node',
    'node_modules/tera-client-interface/tera-client-interface-64.dll'
];
function assertReady() {
    if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.electron !== '45.7.0' || process.versions.modules !== '150')
        throw Error('Use toolbox-upgrade with its bundled Electron 45.7.0 x64 runtime.');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (_) { throw Error('Native compatibility validation is incomplete. Proxy startup was refused.'); }
    if (manifest.schema !== 1 || manifest.target !== '45.7.0' || manifest.clientArchitecture !== 'x64' ||
        manifest.ownedScannerTests !== true || manifest.ownedChannelTests !== true ||
        manifest.scannerIndependentReview !== true || manifest.guiIndependentReview !== true)
        throw Error('Native compatibility review is incomplete. Proxy startup was refused.');
    for (const relative of artifacts) {
        const expected = manifest.sha256 && manifest.sha256[relative];
        if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw Error('Native artifact validation is missing: ' + relative);
        let actual;
        try { actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, relative))).digest('hex'); }
        catch (_) { throw Error('Native artifact is missing: ' + relative); }
        if (actual !== expected) throw Error('Native artifact changed after validation: ' + relative);
    }
    const Scanner = require('../node_modules/tera-client-interface/scanner');
    const Crypto = require('../node_modules/tera-network-crypto');
    if (typeof Scanner !== 'function' || !['start', 'stop', 'setInterval', 'inject', 'getStatus'].every(method => typeof Scanner.prototype[method] === 'function') || typeof Crypto !== 'function')
        throw Error('Native module exports are incompatible. Proxy startup was refused.');
    // Loading the modules does not start a listener or touch any game process.
    return { electron: process.versions.electron, abi: process.versions.modules, clientArchitecture: 'x64', liveGameVerified: manifest.liveGameVerified === true };
}
module.exports = { assertReady };
