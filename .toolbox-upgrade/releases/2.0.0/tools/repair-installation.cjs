'use strict';
const fs = require('fs');
const path = require('path');
const transaction = require('../bin/update-transaction.cjs');
async function repairInstallation({ source = path.resolve(__dirname, '..'), target, backup, allowDownload = false, activate = false }) {
    source = fs.realpathSync(source); target = fs.realpathSync(target);
    if (source === target) throw new Error('Use separate verified source and installation directories.');
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));
    transaction.validateRelease(manifest.release);
    let runtimeVerified = false;
    if (Object.prototype.hasOwnProperty.call(manifest.release.files, 'runtime.json')) {
        await require('../bin/runtime-manager.cjs').ensureRuntime({ root: target, sourceRoot: source, allowDownload });
        runtimeVerified = true;
    }
    const result = await transaction.prepareTransaction({ root: target, sourceRoot: source, release: manifest.release, runtimeVerified });
    if (activate && result.restartRequired) throw new Error('Update is verified and staged. Close Toolbox and use its Admin launcher to activate; repair does not modify a running installation.');
    // Legacy backup argument is accepted for API compatibility. The durable,
    // hash-verified transaction contains only changed-file rollback payloads.
    return Object.assign({}, result, { recovery: path.join(target, '.toolbox-update'), legacyBackupArgument: backup || null });
}
module.exports = { repairInstallation };
if (require.main === module) {
    const args = process.argv.slice(2), n = args.indexOf('--target');
    if (n < 0 || !args[n + 1]) { console.error('Use the verified Admin Toolbox repair route with an explicit installation target.'); process.exitCode = 1; }
    else repairInstallation({ target: args[n + 1], allowDownload: args.includes('--allow-runtime-download') }).then(result => console.log(JSON.stringify(result)), error => { console.error(error.message); process.exitCode = 1; });
}
