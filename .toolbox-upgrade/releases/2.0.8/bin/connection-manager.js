const mui = require('tera-toolbox-mui').DefaultInstance;
const { Connection, RealClient } = require('tera-network-proxy');

function onConnectionError(err) {
    switch (err.code) {
        case 'ECONNREFUSED':
        case 'ETIMEDOUT':
            console.error(mui.get('connection-manager/error-ECONNREFUSED-ETIMEDOUT-1', { address: err.address, port: err.port, code: err.code }));
            console.error(mui.get('connection-manager/error-ECONNREFUSED-ETIMEDOUT-2'));
            console.error(mui.get('connection-manager/error-ECONNREFUSED-ETIMEDOUT-3'));
            break;
        case 'ECONNABORTED':
        case 'ECONNRESET':
        case 'EPIPE':
            console.error(mui.get('connection-manager/error-ECONNABORTED-ECONNRESET-EPIPE-1', { code: err.code }));
            console.error(mui.get('connection-manager/error-ECONNABORTED-ECONNRESET-EPIPE-2'));
            console.error(mui.get('connection-manager/error-ECONNABORTED-ECONNRESET-EPIPE-3'));
            break;
        default:
            console.error(err);
            break;
    }
}

class ConnectionManager {
    constructor(modManager) {
        this.modManager = modManager;
        this.activeConnections = new Set;
        this.destroyed = false;
    }

    destructor() {
        this.destroyed = true;
        this.activeConnections.forEach(connection => connection.close());
        this.activeConnections.clear();
    }

    start(target, socket, metadata, clientInterfaceConnection) {
        if (this.destroyed) {
            socket.destroy();
            return;
        }
        socket.setNoDelay(true);

        const connection = new Connection(metadata, clientInterfaceConnection);
        const dispatch = connection.dispatch;

        const client = new RealClient(connection, socket);
        // Pending connects also own sockets and must participate in shutdown.
        this.activeConnections.add(connection);
        let srvConn;
        try {
            srvConn = connection.connect(client, { host: target.ip, port: target.port });
        } catch (error) {
            this.activeConnections.delete(connection);
            connection.close();
            throw error;
        }

        // Initialize server connection
        let remote = '???';

        socket.on('error', onConnectionError);

        srvConn.on('connect', () => {
            if (this.destroyed || !connection.dispatch || !this.activeConnections.has(connection)) {
                connection.close();
            } else {
                remote = `${socket.remoteAddress}:${socket.remotePort}`;
                console.log(mui.get('connection-manager/connected', { remote, remoteAddress: srvConn.remoteAddress, remotePort: srvConn.remotePort }));

                this.modManager.loadAllNetwork(connection.dispatch);
            }
        });

        srvConn.on('error', (err) => {
            this.modManager.unloadAllNetwork(dispatch);

            onConnectionError(err);
            this.activeConnections.delete(connection);
        });

        srvConn.on('close', () => {
            this.modManager.unloadAllNetwork(dispatch);

            console.log(mui.get('connection-manager/disconnected', { remote }));
            this.activeConnections.delete(connection);
        });
    }
}

module.exports = ConnectionManager;
