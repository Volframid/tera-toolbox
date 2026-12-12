const net = require('net');
// TODO: move these to settings ------
const address = '127.0.0.60';
const port = 5301;
// -----------------------------------

class DataInterface
{
    installRawHook(opcode)
    {
        if (this.stopped || this.rawHooks.has(opcode)) return;
        let options = { order: -Infinity };
        try
        {
            const handle = this.mod.hook(opcode, 'raw', options, (code, data) =>
            {
                this.send(this.build(data));
            });
            this.rawHooks.set(opcode, handle);

        } catch (err)
        {
            //this.mod.log('Failed to install hook for ' + opcode + ' ' + err);
        }
    }
    removeRawHook(opcode)
    {
        if (!this.rawHooks.has(opcode)) return;
        this.mod.unhook(this.rawHooks.get(opcode));
        this.rawHooks.delete(opcode);
    }
    installHooks(mod)
    {
        let opcodes = ['C_CHECK_VERSION', 'C_LOGIN_ARBITER'];

        opcodes.forEach(o =>
        {
            if (this.rawHooks.has(o)) return;
            const handle = mod.hook(o, 'raw', { order: -Infinity }, (code, data) =>
            {
                this.send(this.build(data));
            });
            this.rawHooks.set(o, handle);
        });
    }
    printInfo()
    {
        this.mod.log('Installed hooks: ' + Array.from(this.rawHooks.keys()));
    }

    
    status(cmd, arg, label)
    {
        const say = text => this.mod.command.message(text);
        const now = performance.now();
        const age = at => Math.max(0, Math.floor((now - at) / 1000)) + 's';
        const stats = this.stats;
        if (cmd === 'label') {
            const client = [...this.socketHandlers.values()].find(h => h.info.id === Number(arg));
            if (!client || !/^[\p{L}\p{N}_. -]{1,32}$/u.test(label || ''))
                return say('Use ext label <client ID> <name> for a connected app.');
            client.info.label = label;
            return say('Client #' + arg + ' labeled ' + label + ' until disconnect.');
        }
        if (cmd === 'history') {
            if (!this.recent.length) say('No stream disconnects this session.');
            for (const event of this.recent.slice().reverse())
                say(age(event.at) + ' ago | ' + event.name + ' | ' + event.reason +
                    ' | connected ' + event.seconds + 's | ' + event.bytes + ' B');
            return;
        }
        if (cmd === 'clients') {
            const page = Math.min(Math.max(1, parseInt(arg, 10) || 1), Math.max(1, Math.ceil(this.connectedClients.length / 6)));
            say('Local stream clients: ' + this.connectedClients.length + ' | page ' + page + ' | ext label <id> <name>');
            for (const socket of this.connectedClients.slice((page - 1) * 6, page * 6)) {
                const { info } = this.socketHandlers.get(socket);
                say(this.clientName(info) + ' | up ' + age(info.start) + ' | ' + info.bytes +
                    ' B | queued ' + socket.writableLength + ' B | last write ' +
                    (info.last === null ? 'none' : age(info.last) + ' ago'));
            }
            return;
        }
        const rpc = this.mod.globalMod?.server;
        const state = this.interface.listening ? 'online' : this.endpointError || (this.stopped ? 'offline' : 'starting');
        say('Stream ' + state + ' | Control ' + (rpc?.server?.listening ? 'online' : rpc?.lastError || 'offline') +
            ' | Clients ' + this.connectedClients.length + ' | Disconnects ' + stats.closed);
        say('Processed ' + stats.frames + ' frames / ' + stats.bytes + ' B | Client writes ' +
            stats.sent + ' B | Backpressure ' + stats.slow);
        const latency = stats.samples ? (stats.ms / stats.samples).toFixed(2) + ' ms avg / ' +
            stats.peak.toFixed(2) + ' ms max' : 'no samples';
        say('Local write completion: ' + latency + ' | Samples ' + stats.samples);
        if (cmd === 'stats' && rpc?.metrics) {
            const m = rpc.metrics;
            say('Control requests ' + m.requests + ' | Errors ' + m.errors +
                ' | Handler avg ' + (m.requests ? (m.ms / m.requests).toFixed(2) + ' ms' : 'n/a'));
        }
        if (!this.connectedClients.length && !this.stopped)
            say('No stream client. If Meter is open, check its Toolbox connection and ext history.');
        say('ext clients [page] | ext history | ext stats | ext print');
    }

    clientName(info)
    {
        return '#' + info.id + ' ' + info.label + ' (port ' + info.port + ')';
    }

    noteClose(socket, reason)
    {
        const info = this.socketHandlers.get(socket)?.info;
        if (!info || info.closed) return;
        info.closed = true;
        const at = performance.now();
        this.stats.closed++;
        if (this.recent.length === 6) this.recent.shift();
        this.recent.push({ at, reason, name: this.clientName(info), bytes: info.bytes,
            seconds: Math.floor((at - info.start) / 1000) });
    }

    constructor(mod)
    {
        this.mod = mod;
        this.stopped = false;
        this.rawHooks = new Map();
        this.socketHandlers = new Map();
        this.connectedClients = [];
        this.cachedPackets = [];
        this.isCaching = true;
        this.endpointWarning = false;

        this.stats = { frames: 0, bytes: 0, sent: 0, slow: 0, closed: 0, samples: 0, ms: 0, peak: 0 };
        this.serial = 0;
        this.recent = [];
        mod.command.add('ext', (cmd = 'status', arg, ...label) =>
        {
            if (this.stopped || !['add', 'rem', 'print'].includes(cmd))
                return this.status(cmd, arg, label.join(' '));
            switch (cmd)
            {
                case 'add':
                    this.installRawHook(arg);
                    break;
                case 'rem':
                    this.removeRawHook(arg);
                    break;
                case 'print':
                    this.printInfo();
                    break;
            }
        });
        this.interface = new net.Server();
        this.onServerError = error =>
        {
            this.endpointError = error.code || 'unavailable';
            this.warnEndpoint(error);
            this.stop();
        };
        this.interface.on('error', this.onServerError);
        this.onConnection = (socket) =>
        {
            if (this.stopped) { socket.destroy(); return; }
            this.connectedClients.push(socket);
            const info = { id: ++this.serial, port: socket.remotePort, label: 'Local client',
                start: performance.now(), last: null, bytes: 0, sampleAt: 0, closed: false };

            this.mod.log(socket.remoteAddress + ":" + socket.remotePort + " connected!")
            const onEnd = () =>
            {
                this.mod.log(socket.remoteAddress + ":" + socket.remotePort + " disconnected!")
                this.noteClose(socket, 'remote end');
                this.removeClient(socket);
            };
            const onError = (err) =>
            {
                if(err.code === 'ECONNRESET' || err.errno === 'ECONNRESET' || socket.destroyed || socket.writable === false)
                {
                    this.noteClose(socket, err.code || err.errno || 'socket error');
                    this.destroySocket(socket);
                    this.mod.error(socket.remoteAddress + ":" + socket.remotePort + " encountered an error and was disconnected!")
                    return;
                }
                this.mod.error(err.code || err.errno);
            };
            const onClose = hadError => {
                this.noteClose(socket, hadError ? 'socket error' : 'closed');
                this.detachSocket(socket);
            };
            this.socketHandlers.set(socket, { onEnd, onError, onClose, info });
            socket.on('end', onEnd);
            socket.on('error', onError);
            socket.on('close', onClose);

            if (this.isCaching)
            {
                this.cachedPackets.forEach(p => this.writeSocket(socket, p));
            }
        };
        this.interface.on('connection', this.onConnection);

        this.installHooks(mod);

        // just stop caching if the user is logging in a character
        this.selectHook = mod.hook("C_SELECT_USER", "raw", ev =>
        {
            this.isCaching = false;
            this.cachedPackets.length = 0;
        });
        // The legacy wire protocol has one fixed endpoint, without a game-session
        // selector. A failed second listener must never replace the current owner.
        this.interface.listen(port, address);
    }

    warnEndpoint(error)
    {
        if (this.endpointWarning) return;
        this.endpointWarning = true;
        const code = error.code || error.errno || 'UNKNOWN';
        const message = `External interface stream unavailable at ${address}:${port} (${code}). This connection's stream was disabled. The fixed endpoint supports one game connection; an existing owner is left unchanged.`;
        if (typeof this.mod.warn === 'function') this.mod.warn(message);
        else this.mod.error(message);
    }

    build(payload)
    {
        return Buffer.from(payload);
    }

    send(data)
    {
        if (this.stopped) return;
        this.stats.frames++;
        this.stats.bytes += data.length;
        if (this.isCaching) this.cachedPackets.push(data);

        // Removing a dead socket must not skip the healthy client behind it.
        for (let index = 0; index < this.connectedClients.length;)
        {
            const socket = this.connectedClients[index];
            this.writeSocket(socket, data);
            if (this.connectedClients[index] === socket) index++;
        }
    }

    writeSocket(socket, data)
    {
        if (socket.destroyed || socket.writable === false) { this.destroySocket(socket); return; }
        const info = this.socketHandlers.get(socket)?.info;
        const stats = this.stats;
        try {
            const now = performance.now();
            let ok;
            // Sample at most one local write per second per peer. No probes or payload history.
            if (info && now >= info.sampleAt) {
                info.sampleAt = now + 1000;
                ok = socket.write(data, error => {
                    if (error || info.closed) return;
                    const elapsed = performance.now() - now;
                    stats.ms += elapsed;
                    stats.peak = Math.max(stats.peak, elapsed);
                    stats.samples++;
                });
            } else ok = socket.write(data);
            if (ok === false) stats.slow++;
            stats.sent += data.length;
            if (info) {
                info.bytes += data.length;
                info.last = now;
            }
        }
        catch (error) {
            if (socket.destroyed || socket.writable === false) this.destroySocket(socket);
            else throw error;
        }
    }

    removeClient(socket)
    {
        const index = this.connectedClients.indexOf(socket);
        if (index !== -1) this.connectedClients.splice(index, 1);
    }

    detachSocket(socket)
    {
        this.removeClient(socket);
        const handlers = this.socketHandlers.get(socket);
        if (!handlers) return;
        socket.removeListener('end', handlers.onEnd);
        socket.removeListener('error', handlers.onError);
        socket.removeListener('close', handlers.onClose);
        this.socketHandlers.delete(socket);
    }

    stop()
    {
        if (this.stopped) return;
        this.stopped = true;
        if (!this.endpointError) this.mod.command.remove('ext');
        for (const handle of this.rawHooks.values()) this.mod.unhook(handle);
        this.rawHooks.clear();
        this.mod.unhook(this.selectHook);
        this.selectHook = null;
        this.interface.removeListener('connection', this.onConnection);
        for (const socket of Array.from(this.socketHandlers.keys()))
        {
            this.socketHandlers.get(socket).info.closed = true;
            this.detachSocket(socket);
            // A queued write failure can arrive after destroy(). Keep one
            // temporary consumer until the final close; no instance collection
            // or timer retains the stopped socket.
            const ignoreLateError = () => {};
            socket.on('error', ignoreLateError);
            socket.once('close', () => socket.removeListener('error', ignoreLateError));
            socket.destroy();
        }
        this.interface.close(error =>
        {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') this.warnEndpoint(error);
        });
        this.isCaching = true;
        this.cachedPackets.length = 0;
    }

    destroySocket(socket)
    {
        this.noteClose(socket, 'unwritable');
        this.removeClient(socket);
        if (!socket.destroyed) socket.destroy();
    }

    destructor()
    {
        this.stop();
        if (this.endpointError) this.mod.command.remove('ext');
    }
}

exports.DataInterface = DataInterface;
