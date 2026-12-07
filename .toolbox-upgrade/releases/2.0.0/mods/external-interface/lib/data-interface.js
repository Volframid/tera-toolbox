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

        mod.command.add('ext', (cmd, arg) =>
        {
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
            this.warnEndpoint(error);
            this.stop();
        };
        this.interface.on('error', this.onServerError);
        this.onConnection = (socket) =>
        {
            if (this.stopped) { socket.destroy(); return; }
            this.connectedClients.push(socket);

            this.mod.log(socket.remoteAddress + ":" + socket.remotePort + " connected!")
            const onEnd = () =>
            {
                this.mod.log(socket.remoteAddress + ":" + socket.remotePort + " disconnected!")
                this.removeClient(socket);
            };
            const onError = (err) =>
            {
                if(err.code === 'ECONNRESET' || err.errno === 'ECONNRESET' || socket.destroyed || socket.writable === false)
                {
                    this.destroySocket(socket);
                    this.mod.error(socket.remoteAddress + ":" + socket.remotePort + " encountered an error and was disconnected!")
                    return;
                }
                this.mod.error(err.code || err.errno);
            };
            const onClose = () => this.detachSocket(socket);
            this.socketHandlers.set(socket, { onEnd, onError, onClose });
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
        try { socket.write(data); }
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
        this.mod.command.remove('ext');
        for (const handle of this.rawHooks.values()) this.mod.unhook(handle);
        this.rawHooks.clear();
        this.mod.unhook(this.selectHook);
        this.selectHook = null;
        this.interface.removeListener('connection', this.onConnection);
        for (const socket of Array.from(this.socketHandlers.keys()))
        {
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
        this.removeClient(socket);
        if (!socket.destroyed) socket.destroy();
    }

    destructor()
    {
        this.stop();
    }
}

exports.DataInterface = DataInterface;
