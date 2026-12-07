'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const sends = new Set(['init', 'start proxy', 'stop proxy', 'get config', 'set config', 'get mods', 'get installable mods', 'install mod', 'toggle mod load', 'toggle mod autoupdate', 'uninstall mod', 'show mods folder', 'open in notepad']);
const receives = new Set(['set config', 'proxy running', 'is admin', 'proxy starting', 'update available', 'set mods', 'set installable mods', 'log', 'error', 'caption', 'info']);
const bootstrap = ipcRenderer.sendSync('toolbox:bootstrap');
if (!bootstrap || bootstrap.error) throw Error(bootstrap && bootstrap.error || 'Toolbox bootstrap was refused.');
const invoke = (name, ...args) => ipcRenderer.invoke('toolbox:ui', name, ...args);
contextBridge.exposeInMainWorld('ToolboxBridge', {
    bootstrap,
    ipc: {
        send(channel, ...args) { if (!sends.has(channel)) throw Error('Unsupported Toolbox action.'); ipcRenderer.send(channel, ...args); },
        on(channel, callback) {
            if (!receives.has(channel) || typeof callback !== 'function') throw Error('Unsupported Toolbox event.');
            const listener = (_event, ...args) => callback(null, ...args);
            ipcRenderer.on(channel, listener);
            return () => ipcRenderer.removeListener(channel, listener);
        }
    },
    window: {
        minimize: () => invoke('window', 'minimize'), hide: () => invoke('window', 'hide'),
        toggleMaximized: () => invoke('window', 'toggleMaximized'), close: () => invoke('window', 'close'),
        setOpacity: () => {}, setBackgroundColor: color => invoke('backgroundColor', color)
    },
    openExternal: url => invoke('external', url),
    saveLog: text => invoke('saveLog', text),
    chooseBackground: () => invoke('chooseBackground'),
    background: name => invoke('background', name)
});
