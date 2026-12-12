'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pathToFileURL } = require('url');
const { ipcMain, shell, dialog } = require('electron');
const root = path.resolve(__dirname, '..');
const registrations = new Map();
let installed = false;
let cachedBootstrapStatic = null;
const bundledAssetDirectory = path.join(root, 'data/ui-customizations/graphite/user-assets');
const assetDirectory = bundledAssetDirectory;
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
function trusted(event) {
    const registration = registrations.get(event.sender);
    return registration && !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame && event.senderFrame.url === registration.url ? registration : null;
}
function register(window, file, getConfig) {
    const registration = { window, url: pathToFileURL(file).href, getConfig };
    const contents = window.webContents;
    registrations.set(contents, registration);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.once('closed', () => registrations.delete(contents));
    install();
}
function mainSender(event) {
    const registration = trusted(event);
    return registration && path.basename(new URL(registration.url).pathname) === 'main.html';
}
function on(channel, handler) {
    ipcMain.on(channel, (event, ...args) => {
        if (!mainSender(event)) return;
        try { handler(event, ...args); }
        catch (error) { if (!event.sender.isDestroyed()) event.sender.send('error', String(error.message || error)); }
    });
}
function checkedConfig(value, current) {
    if (!isRecord(value) || !isRecord(value.gui) || JSON.stringify(value).length > 1048576) throw Error('Invalid Toolbox configuration.');
    // Renderer can change known UI preferences only; main-owned network/update paths stay intact.
    const next = structuredClone(current);
    const fields = ['uilanguage', 'updatelog', 'devmode', 'noserverautojoin', 'removecounters', 'noslstags'];
    for (const key of fields) if (Object.hasOwn(value, key)) {
        if (key === 'uilanguage' ? typeof value[key] !== 'string' || value[key].length > 20 : typeof value[key] !== 'boolean') throw Error('Invalid Toolbox setting: ' + key);
        next[key] = value[key];
    }
    const booleans = ['enabled', 'autostart', 'logtimes', 'cleanstart', 'animatedLogo', 'glassEnabled', 'minimizetotray'];
    const numbers = ['glassTransparency', 'glassBlur'];
    for (const key of booleans) if (Object.hasOwn(value.gui, key)) { if (typeof value.gui[key] !== 'boolean') throw Error('Invalid GUI setting: ' + key); next.gui[key] = value.gui[key]; }
    for (const key of numbers) if (Object.hasOwn(value.gui, key)) { if (!Number.isFinite(value.gui[key]) || value.gui[key] < 0 || value.gui[key] > 100) throw Error('Invalid GUI setting: ' + key); next.gui[key] = value.gui[key]; }
    if (Object.hasOwn(value.gui, 'theme')) { if (!['black','grey','white','pink'].includes(value.gui.theme)) throw Error('Invalid theme.'); next.gui.theme = value.gui.theme; }
    if (Object.hasOwn(value.gui, 'glassBackground')) { if (value.gui.glassBackground !== '' && !/^[a-f0-9]{64}\.(png|jpg|webp|gif|mp4)$/.test(value.gui.glassBackground)) throw Error('Invalid background.'); next.gui.glassBackground = value.gui.glassBackground; }
    delete next.gui.transparency;
    return next;
}
function installedModule(value, folder) {
    if (!isRecord(value) || typeof value.name !== 'string') throw Error('Invalid module.');
    const info = require('tera-mod-management').listModuleInfos(folder).find(info => info.name === value.name);
    if (!info) throw Error('Module is no longer installed.');
    return info;
}
async function inspect(file) {
    const info = await fs.promises.stat(file);
    if (!info.isFile() || info.size < 4) throw Error('Choose a valid background file.');
    const handle = await fs.promises.open(file, 'r'), bytes = Buffer.alloc(32);
    try { await handle.read(bytes, 0, bytes.length, 0); } finally { await handle.close(); }
    let type;
    if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) type = 'png';
    else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) type = 'jpg';
    else if (bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') type = 'webp';
    else if (['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6))) type = 'gif';
    else if (bytes.toString('ascii',4,8) === 'ftyp' && bytes.readUInt32BE(0) >= 16) type = 'mp4';
    else throw Error('Choose a PNG, JPEG, WebP, GIF or MP4 file.');
    const limit = (type === 'mp4' ? 128 : 12) * 1024 * 1024;
    if (info.size > limit) throw Error('The background file exceeds the size limit.');
    return { type, limit };
}
function digest(file, limit) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256'), stream = fs.createReadStream(file); let size = 0;
        stream.on('data', bytes => { size += bytes.length; if (size > limit) stream.destroy(Error('The background file exceeds the size limit.')); else hash.update(bytes); });
        stream.on('error', reject); stream.on('end', () => resolve(hash.digest('hex')));
    });
}
async function background(name) {
    if (typeof name !== 'string' || !/^[a-f0-9]{64}\.(png|jpg|webp|gif|mp4)$/.test(name)) throw Error('Invalid background name.');
    let directory = assetDirectory;
    let real;
    try { real = await fs.promises.realpath(path.join(directory, name)); }
    catch (error) { if (error.code !== 'ENOENT' || directory === bundledAssetDirectory) throw error; directory = bundledAssetDirectory; real = await fs.promises.realpath(path.join(directory, name)); }
    if (path.dirname(real).toLowerCase() !== directory.toLowerCase()) throw Error('Background must be an owned local asset.');
    const info = await inspect(real);
    if (await digest(real, info.limit) + '.' + info.type !== name) throw Error('Background integrity check failed.');
    return { name, type: info.type, url: pathToFileURL(real).href };
}
function install() {
    if (installed) return; installed = true;
    ipcMain.on('toolbox:bootstrap', event => {
        const registration = trusted(event);
        if (!registration) { event.returnValue = { error: 'Untrusted Toolbox frame.' }; return; }
        if (!cachedBootstrapStatic) {
            const mui = require('tera-toolbox-mui'), credits = {};
            for (const language of Object.keys(mui.LanguageNames)) credits[language] = new mui.TeraToolboxMUI(language).get('gui/main/static/tabs/credits/content');
            cachedBootstrapStatic = {
                languages: mui.LanguageNames,
                credits,
                supportUrl: 'https://github.com/Volframid/tera-toolbox/issues',
                messages: JSON.parse(fs.readFileSync(path.join(root, 'data/ui-customizations/graphite/js/locales.json'), 'utf8'))
            };
        }
        event.returnValue = {
            config: registration.getConfig(),
            appVersion: require('../package.json').version,
            languages: cachedBootstrapStatic.languages,
            credits: cachedBootstrapStatic.credits,
            supportUrl: cachedBootstrapStatic.supportUrl,
            messages: cachedBootstrapStatic.messages,
            development: false
        };
    });
    ipcMain.handle('toolbox:ui', async (event, action, value) => {
        const registration = trusted(event);
        if (!registration) throw Error('Untrusted Toolbox frame.');
        const window = registration.window;
        if (action === 'window') {
            if (!['minimize','hide','toggleMaximized','close'].includes(value)) throw Error('Invalid window action.');
            if (value === 'toggleMaximized') window.isMaximized() ? window.unmaximize() : window.maximize(); else window[value]();
            return;
        }
        if (action === 'backgroundColor') { if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw Error('Invalid color.'); window.setBackgroundColor(value); return; }
        if (!mainSender(event)) throw Error('This operation requires the main Toolbox window.');
        if (action === 'external') {
            const url = new URL(value); if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('Only web links can be opened.');
            return shell.openExternal(url.href);
        }
        if (action === 'saveLog') {
            if (typeof value !== 'string' || Buffer.byteLength(value) > 16*1024*1024) throw Error('Invalid log text.');
            const selected = await dialog.showSaveDialog(window, { title:'Save Toolbox console', defaultPath:'toolbox.log', filters:[{name:'Log files',extensions:['log']}] });
            if (!selected.canceled && selected.filePath) await fs.promises.writeFile(selected.filePath, value, 'utf8');
            return !selected.canceled;
        }
        if (action === 'background') return background(value);
        if (action === 'chooseBackground') {
            const selected = await dialog.showOpenDialog(window, {title:'Choose a Toolbox background', properties:['openFile'], filters:[{name:'Images and videos',extensions:['png','jpg','jpeg','webp','gif','mp4']}]});
            if (selected.canceled || !selected.filePaths.length) return null;
            const file = await fs.promises.realpath(selected.filePaths[0]), info = await inspect(file), name = await digest(file, info.limit)+'.'+info.type;
            await fs.promises.mkdir(assetDirectory, {recursive:true});
            const target = path.join(assetDirectory,name);
            try { await fs.promises.copyFile(file,target,fs.constants.COPYFILE_EXCL); } catch(error) { if(error.code !== 'EEXIST') throw error; }
            return background(name);
        }
        throw Error('Unsupported Toolbox UI operation.');
    });
}
module.exports = { register, on, checkedConfig, installedModule, trusted };
