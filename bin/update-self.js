'use strict';
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const transaction = require('./update-transaction.cjs');
const channel = 'https://raw.githubusercontent.com/Volframid/tera-toolbox/';
const agent = new https.Agent({ keepAlive: true, maxFreeSockets: 2, rejectUnauthorized: true });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
function branchName(branch) {
    if (typeof branch !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid update branch.');
    return branch;
}
class Updater extends EventEmitter {
    constructor(branch = 'master', options = {}) {
        super(); this.setMaxListeners(0); this.branch = branchName(branch);
        this.root = fs.realpathSync(options.root || path.resolve(__dirname, '..'));
        this.restartRequired = false; this.preparedUpdate = null;
        this.transaction = transaction.selectInstaller(this.root);
    }
    buildPath(relpath) { return transaction.resolvePublicPath(this.root, relpath); }
    buildURL(serverIndex, relpath) {
        if (serverIndex !== 0 || typeof relpath !== 'string' || relpath.includes('\\') || relpath.split('/').some(p => !p || p === '.' || p === '..') || /[:?#\x00-\x1f\x7f]/.test(relpath)) throw new Error('Unsafe update URL path.');
        const base = channel + this.branch.split('/').map(encodeURIComponent).join('/') + '/';
        const url = new URL(base + relpath.split('/').map(encodeURIComponent).join('/'));
        if (!url.href.startsWith(base)) throw new Error('Update URL escaped the owned channel.');
        return url;
    }
    async fetchUrl(serverIndex, relpath) {
        // Recovery imports remain usable even during interrupted dependency changes.
        const fetch = require('node-fetch');
        const response = await fetch(this.buildURL(serverIndex, relpath), { agent, size: 128 * 1024 * 1024 });
        if (!response.ok) throw new Error('Update server returned HTTP ' + response.status + ' for ' + relpath);
        return response;
    }
    async downloadRaw(serverIndex, relpath) { return (await this.fetchUrl(serverIndex, relpath)).buffer(); }
    async downloadJSON(serverIndex, relpath) { return (await this.fetchUrl(serverIndex, relpath)).json(); }
    async check(serverIndex = 0) {
        this.emit('check_start', serverIndex);
        try {
            const manifest = await this.downloadJSON(serverIndex, 'manifest.json');
            // Older clients read productionRelease and first install the updater files.
            const targetRelease = manifest.bundleRelease || manifest.fullRelease || manifest.runtimeRelease || manifest.productionRelease;
            const release = transaction.validateRelease(targetRelease);
            // A local candidate can be ahead of its stable channel. Never stage a downgrade.
            const installed = require('../package.json').version;
            const numeric = /^\d+\.\d+\.\d+$/;
            if (numeric.test(installed) && numeric.test(release.version)) {
                const local = installed.split('.').map(Number), remote = release.version.split('.').map(Number);
                const first = local.findIndex((part, i) => part !== remote[i]);
                if (first >= 0 && local[first] > remote[first]) {
                    this.emit('check_success', serverIndex, []);
                    return { serverIndex, operations: [], release: targetRelease };
                }
            }
            const operations = transaction.planRelease(this.root, targetRelease).operations.map(file => ({ type: 'update', hash: file.hash, relpath: file.name, abspath: this.buildPath(file.name) }));
            this.emit('check_success', serverIndex, operations);
            return { serverIndex, operations, release: targetRelease };
        } catch (error) { this.emit('check_fail', serverIndex, error); this.emit('check_fail_all'); return null; }
    }
    async run(checkResult = null) {
        this.emit('run_start'); let current = 'update transaction', staging;
        try {
            const pending = transaction.getPending(this.root);
            if (pending) { this.restartRequired = pending.phase !== 'installed'; this.preparedUpdate = pending; this.emit('run_finish', true); return false; }
            checkResult = checkResult || await this.check();
            if (!checkResult) { this.emit('run_finish', false); return false; }
            const release = transaction.validateRelease(checkResult.release);
            if (!checkResult.operations.length) { this.emit('run_finish', true); return false; }
            this.emit('prepare_start');
            staging = transaction.createStagingContext(this.root);
            const directory = staging.directory;
            // Fetch the complete release, not merely mismatches. Preparation verifies
            // every byte independently and captures the current installation baseline.
            for (const file of release.files) {
                current = file.name; this.emit('download_start', checkResult.serverIndex, file.name);
                const bytes = await this.downloadRaw(checkResult.serverIndex, file.name), actual = hash(bytes);
                if (actual !== file.hash) { this.emit('download_error', file.name, file.hash, actual); throw new Error('Update payload checksum mismatch: ' + file.name); }
                staging.write(file.name, bytes);
                this.emit('download_finish', checkResult.serverIndex, file.name);
            }
            this.emit('prepare_finish');
            let runtimeVerified = false;
            if (release.files.some(file => file.name === 'runtime.json')) {
                await require('./runtime-manager.cjs').ensureRuntime({ root: this.root, sourceRoot: directory, allowDownload: true });
                runtimeVerified = true;
            }
            this.preparedUpdate = await this.transaction.prepareTransaction({ root: this.root, sourceRoot: directory, release: checkResult.release, runtimeVerified });
            this.restartRequired = !!this.preparedUpdate.restartRequired;
            this.emit('stage_finish', this.preparedUpdate); this.emit('run_finish', true);
            // No active file changed. The caller must hand off to recovery before
            // starting the application; never recursively redownload a staged update.
            return false;
        } catch (error) { this.emit('install_error', current, error); this.emit('run_finish', false); return false; }
        finally { if (staging) { const cleanup = staging.cleanup(); if (cleanup.warnings.length) this.emit('stage_cleanup_warning', cleanup.warnings); } }
    }
}
module.exports = Updater;
Object.assign(module.exports, transaction);
