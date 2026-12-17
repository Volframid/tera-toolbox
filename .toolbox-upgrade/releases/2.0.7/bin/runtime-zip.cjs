'use strict';
// Electron's normal fs treats .asar files as virtual directories; installation needs raw bytes.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function safeName(name) {
    if (!name || name.includes('\\') || /[:<>|?*]/.test(name) || /^[\/]/.test(name) || /[\x00-\x1f\x7f]/.test(name)) throw Error('Unsafe runtime archive path');
    const directory = name.endsWith('/'), parts = (directory ? name.slice(0, -1) : name).split('/');
    if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(?:CON|CONIN\$|CONOUT\$|CLOCK\$|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) throw Error('Unsafe runtime archive path: ' + name);
    return { name, directory, parts };
}
function inspectArchive(bytes, inventory) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 22) throw Error('Truncated runtime archive');
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); --i) {
        if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
    }
    if (end < 0 || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) throw Error('Unsupported runtime archive directory');
    const count = bytes.readUInt16LE(end + 10), size = bytes.readUInt32LE(end + 12), start = bytes.readUInt32LE(end + 16);
    if (count === 0xffff || count !== bytes.readUInt16LE(end + 8) || count > 10000 || start + size !== end) throw Error('Invalid runtime archive directory');
    const entries = [], names = new Set(), ranges = []; let offset = start, total = 0;
    for (let n = 0; n < count; ++n) {
        if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw Error('Invalid runtime archive entry');
        const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), compressed = bytes.readUInt32LE(offset + 20), length = bytes.readUInt32LE(offset + 24), nameLength = bytes.readUInt16LE(offset + 28), extraLength = bytes.readUInt16LE(offset + 30), commentLength = bytes.readUInt16LE(offset + 32), local = bytes.readUInt32LE(offset + 42), attributes = bytes.readUInt32LE(offset + 38);
        const next = offset + 46 + nameLength + extraLength + commentLength;
        if (next > end || flags & ~0x0808 || ![0, 8].includes(method) || compressed === 0xffffffff || length > 536870912 || bytes.readUInt16LE(offset + 34) !== 0 || ((attributes >>> 16) & 0xf000) === 0xa000) throw Error('Unsupported runtime archive entry');
        const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength), name = rawName.toString('utf8');
        if (!Buffer.from(name, 'utf8').equals(rawName)) throw Error('Invalid runtime archive filename encoding');
        const parsed = safeName(name), key = name.replace(/\/$/, '').toLowerCase();
        if (names.has(key)) throw Error('Duplicate runtime archive path: ' + name); names.add(key);
        if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) throw Error('Invalid local runtime archive header');
        const localNameLength = bytes.readUInt16LE(local + 26), localExtra = bytes.readUInt16LE(local + 28), dataStart = local + 30 + localNameLength + localExtra;
        if (dataStart + compressed > start || !bytes.subarray(local + 30, local + 30 + localNameLength).equals(rawName)) throw Error('Invalid local runtime archive bounds');
        if (!(flags & 8) && (bytes.readUInt32LE(local + 18) !== compressed || bytes.readUInt32LE(local + 22) !== length || bytes.readUInt32LE(local + 14) !== bytes.readUInt32LE(offset + 16))) throw Error('Inconsistent runtime archive size');
        ranges.push([local, dataStart + compressed]);
        if (!parsed.directory) {
            const expected = inventory[name];
            if (!expected || expected.bytes !== length || !/^[a-f0-9]{64}$/.test(expected.sha256)) throw Error('Unexpected runtime archive file: ' + name);
            total += length; if (total > 2147483648) throw Error('Runtime archive is too large');
            entries.push({ name, length, compressed, dataStart, method, expected });
        } else if (length !== 0) throw Error('Nonempty runtime archive directory');
        offset = next;
    }
    if (offset !== end || entries.length !== Object.keys(inventory).length) throw Error('Runtime archive file inventory mismatch');
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; ++i) if (ranges[i][0] < ranges[i - 1][1]) throw Error('Overlapping runtime archive entries');
    return entries;
}
function extractArchive(bytes, destination, inventory, ownership = new Map()) {
    const entries = inspectArchive(bytes, inventory), base = path.resolve(destination);
    for (const entry of entries) {
        const compressed = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressed), data = entry.method === 0 ? compressed : zlib.inflateRawSync(compressed);
        if (data.length !== entry.length || sha256(data) !== entry.expected.sha256) throw Error('Runtime archive file checksum mismatch: ' + entry.name);
        const file = path.resolve(base, ...safeName(entry.name).parts);
        if (!file.startsWith(base + path.sep)) throw Error('Runtime extraction escaped its staging directory');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fd = fs.openSync(file, 'wx');
        ownership.set(entry.name, fs.fstatSync(fd, { bigint: true }));
        try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return entries.length;
}
module.exports = { safeName, inspectArchive, extractArchive, sha256 };
