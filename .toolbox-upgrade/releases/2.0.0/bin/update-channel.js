'use strict';
const channel = 'https://raw.githubusercontent.com/Volframid/tera-toolbox/';
function assertUpdateChannel(updater) {
    const expected = new URL(channel + updater.branch + '/manifest.json');
    const actual = updater.buildURL(0, 'manifest.json');
    const legacyHook = Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(updater), '__cemGraphiteUI');
    if (actual.href !== expected.href || actual.origin !== 'https://raw.githubusercontent.com' || !actual.pathname.startsWith('/Volframid/tera-toolbox/') || legacyHook || typeof updater.constructor.prepareTransaction !== 'function') throw new Error('This installation uses an incompatible updater. Repair it with the current verified toolbox-upgrade portable release before enabling updates.');
    return updater;
}
function createUpdater(branch = 'master') { const Updater = require('./update-self'); return assertUpdateChannel(new Updater(branch)); }
module.exports = { createUpdater, assertUpdateChannel };
