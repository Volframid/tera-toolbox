'use strict'

const PRIVATE_CHANNEL_INDEX = 7,
    PRIVATE_CHANNEL_ID = -2,
    PUBLIC_MATCH = /^!([^!].*)$/;


class CommandBase {
    constructor(mod) {
        this.mod = mod;
        this.loaded = false;
        this.queue = [];
        this.hooks = new Map();
        this.details = new Map();
        this.conflicts = [];

        mod.hook('S_LOGIN', 'event', () => { this.loaded = false; });

        mod.hook('S_SPAWN_ME', 'event', () => {
            if (this.loaded)
                return;

            this.loaded = true;
            process.nextTick(() => {
                mod.send('S_JOIN_PRIVATE_CHANNEL', 2, {
                    index: PRIVATE_CHANNEL_INDEX,
                    channelId: PRIVATE_CHANNEL_ID,
                    unk: [],
                    name: this.mod.settings.private_channel_name,
                });

                if (this.mod.settings.login_message)
                    this.message(null, `${this.mod.publisher.toUpperCase()}-${this.mod.majorPatchVersion}.${this.mod.minorPatchVersion} ${this.mod.environment !== 'live' ? `${this.mod.environment} ` : ''}(${this.mod.dispatch.protocolVersion})`);

                mod.setTimeout(() => {
                    if (this.queue) {
                        const queue = this.queue;
                        this.queue = null;
                        queue.forEach(entry => this.message(...entry));
                    }
                }, 2000);
            });
        })

        mod.hook('S_JOIN_PRIVATE_CHANNEL', 2, event => event.index === PRIVATE_CHANNEL_INDEX ? false : undefined);
        mod.hook('C_LEAVE_PRIVATE_CHANNEL', 1, event => event.index === PRIVATE_CHANNEL_INDEX ? false : undefined);

        if (mod.majorPatchVersion >= 35) {
            mod.hook('C_REQUEST_PRIVATE_CHANNEL_INFO', 2, event => {
                if (event.channelId === PRIVATE_CHANNEL_ID) {
                    mod.send('S_REQUEST_PRIVATE_CHANNEL_INFO', 2, {
                        owner: true,
                        password: 0,
                        members: [],
                        friends: []
                    });
                    return false;
                }
            });
        }

        let lastError,
            hookCommand = message => {
                let args = null;

                try {
                    args = parseArgs(stripOuterHTML(message));
                } catch (e) {
                    return `Syntax error: ${e.message}`;
                }

                try {
                    if (!this.exec(args))
                        return `Unknown command "${args[0]}"`;
                } catch (e) {
                    this.message(null, `Error running callback for command "${args[0]}"`);
                    mod.error(e);
                }
            }

        mod.hook('C_CHAT', 1, { order: -10 }, event => {
            if (event.channel === 11 + PRIVATE_CHANNEL_INDEX) {
                lastError = hookCommand(event.message);
                if (!lastError)
                    return false;
            } else if (this.mod.settings.public_enable) {
                const str = PUBLIC_MATCH.exec(stripOuterHTML(event.message));

                if (str) {
                    lastError = hookCommand(str[1]);
                    if (!lastError)
                        return false;
                }
            }
        });

        // Let other modules handle possible commands before we silence them
        mod.hook('C_CHAT', 1, { order: 10, filter: { silenced: null } }, event => {
            if (lastError) {
                if (!event.$silenced)
                    this.message(null, lastError);
                lastError = undefined;
                return false;
            }
        });

        mod.hook('C_WHISPER', mod.majorPatchVersion >= 108 ? 2 : 1, { order: -10 }, event => {
            if (!this.mod.settings.public_enable)
                return;

            const str = PUBLIC_MATCH.exec(stripOuterHTML(event.message));

            if (str) {
                lastError = hookCommand(str[1]);
                if (!lastError)
                    return false;
            }
        });

        // Let other modules handle possible commands before we silence them
        mod.hook('C_WHISPER', mod.majorPatchVersion >= 108 ? 2 : 1, { order: 10, filter: { silenced: null } }, event => {
            if (!this.mod.settings.public_enable)
                return;

            if (lastError) {
                if (!event.$silenced)
                    this.message(null, lastError);
                lastError = undefined;
                return false;
            }
        });

        // Add own commands
        this.add('help', this.help, this);
        this.add(['toolbox', 'proxy'], {
            $default() {
                this.message(null, `TERA Toolbox commands:`);
                this.message(null, `silent - Toggles ability to hide command messages from game chat`);
                this.message(null, `onlychannel - Toggles ability to enter commands in Toolbox channel only (recommended) or all channels`);
                this.message(null, `loginmessage - Toggles the status message shown on login`);
                this.message(null, `load [module name] [0(default) - load network part, 1 - load fully] - Loads the given module`);
                this.message(null, `unload [module name] [0(default) - unload network part, 1 - unload fully] - Unloads the given module`);
                this.message(null, `reload [module name] - Reloads the given module`);
            },
            silent() {
                this.mod.settings.silent_mode = !this.mod.settings.silent_mode;
                this.message(null, `Command messages in game chat will be ${this.mod.settings.silent_mode ? 'hidden' : 'visible'}`);
            },
            onlychannel() {
                this.mod.settings.public_enable = !this.mod.settings.public_enable;
                this.message(null, `Commands can now be entered in ${this.mod.settings.public_enable ? 'all chat channels' : 'Toolbox channel only'}`);
            },
            loginmessage() {
                this.mod.settings.login_message = !this.mod.settings.login_message;
                this.message(null, `Toolbox login message ${this.mod.settings.login_message ? 'enabled' : 'disabled'}`);
            },
            load(name, mode = "0") {
                if (!name) {
                    this.message(null, 'No module name specified!');
                    return;
                }

                if(mode == "0") {
                    let modRef = mod.manager.get(name);
                    if (modRef) { 
                        modRef.loadNetworkInstance(this.mod.dispatch);
                        this.message(null, `Loaded network instance for mod "${name}" in current connection!`);
                    }
                    else {
                        this.message(null, `Unable to load network instance for mod "${name}"!`);
                    }
                    return;
                }

                const result = this.mod.manager.load(name);
                if (result)
                    this.message(null, `Loaded "${name}"!`);
                else
                    this.message(null, `Unable to load "${name}", check log for details!`);
            },
            unload(name, mode = "0") {
                if (!name) {
                    this.message(null, 'No module name specified!');
                    return;
                }

                if(mode == "0") {
                    let modRef = mod.manager.get(name);
                    if (modRef) { 
                        modRef.unloadNetworkInstance(this.mod.dispatch);
                        this.message(null, `Unloaded network instance for mod "${name}" in current connection!`);
                    }
                    else {
                        this.message(null, `Unable to unload network instance for mod "${name}"!`);
                    }
                    return;
                }

                const result = this.mod.manager.unload(name);
                if (result)
                    this.message(null, `Unloaded "${name}"!`);
                else
                    this.message(null, `Unable to unload "${name}", check log for details!`);
            },
            reload(name) {
                if (!name) {
                    this.message(null, 'No module name specified!');
                    return;
                }

                const result = this.mod.manager.reload(name);
                if (result)
                    this.message(null, `Reloaded "${name}"!`);
                else
                    this.message(null, `Unable to reload "${name}", check log for details!`);
            },
        }, this);
    }

    exec(str) {
        const args = Array.isArray(str) ? str : parseArgs(str);
        if (args.length === 0)
            return false;

        const cb = this.hooks.get(args[0].toLowerCase());

        if (cb) {
            cb.call(...args);
            return true;
        }

        return false;
    }

    add(cmd, cb, ctx, owner = this.mod.info, token = null) {
        const names = Array.isArray(cmd) ? cmd : [cmd];
        const module = String(owner?.name || owner?.rawName || 'command');
        const aliases = new Set();
        // Validate the entire group first. Never leave a partial alias registered.
        for (const name of names) {
            if (typeof name !== 'string' || !name.length)
                throw new Error('Command must be a non-empty string');
            const key = name.toLowerCase();
            const previous = this.details.get(key);
            if (previous || aliases.has(key)) {
                const conflict = key + ' | ' + (previous?.module || module) + ' vs ' + module;
                if (!this.conflicts.includes(conflict)) {
                    if (this.conflicts.length >= 32) this.conflicts.shift();
                    this.conflicts.push(conflict);
                }
                throw new Error('Command already registered: ' + conflict);
            }
            aliases.add(key);
        }

        const routes = [];
        function describe(tree, parent) {
            for (const name of Object.keys(tree)) {
                if (name.startsWith('$')) continue;
                const route = (parent + name).toLowerCase();
                routes.push(route);
                if (tree[name] && typeof tree[name] === 'object') describe(tree[name], route + ' ');
            }
        }
        if (typeof cb === 'function') {
            if (ctx !== undefined) cb = cb.bind(ctx);
        } else if (cb && typeof cb === 'object') {
            describe(cb, '');
            cb = makeSubCommandHandler(cb, ctx);
        } else {
            throw new Error('Callback must be a function or object');
        }

        const entry = { module, token, routes, aliases, description: String(owner?.description || ''),
            label: String(owner?.options?.guiName || owner?.options?.cliName || module) };
        for (const key of aliases) {
            this.hooks.set(key, cb);
            this.details.set(key, entry);
        }
    }

    remove(cmd, token = null) {
        for (const name of Array.isArray(cmd) ? cmd : [cmd]) {
            if (typeof name !== 'string' || !name.length) throw new Error('Invalid command');
            const key = name.toLowerCase();
            const entry = this.details.get(key);
            if (!entry || entry.token !== token) continue;
            entry.aliases.delete(key);
            this.details.delete(key);
            this.hooks.delete(key);
        }
    }

    help(...args) {
        const say = line => this.message(null, String(line).replace(/[<>\r\n]/g, ' ').slice(0, 215));
        const mode = (args.shift() || '').toLowerCase();
        const starred = new Set(Array.isArray(this.mod.settings.helpFavorites)
            ? this.mod.settings.helpFavorites.filter(k => typeof k === 'string') : []);
        if (mode === 'fav' && args.length) {
            const key = args.join(' ').toLowerCase();
            if (!starred.has(key) && !this.details.has(key)) return say('Unknown command. Try help search <text>.');
            if (!starred.delete(key)) starred.add(key);
            this.mod.settings.helpFavorites = [...starred];
            this.mod.saveSettings();
            return say(key + (starred.has(key) ? ' added to favorites.' : ' removed from favorites.'));
        }

        let page = 1;
        if (/^\d+$/.test(mode)) page = Number(mode);
        else if (args.length && /^\d+$/.test(args.at(-1)) && (args.length > 1 || mode !== 'search'))
            page = Number(args.pop());
        const query = args.join(' ').toLowerCase();
        const rows = [];
        const entries = [...new Set(this.details.values())].sort((a, b) => a.module.localeCompare(b.module));
        let title = 'Commands';
        if (mode === 'conflicts') {
            title = 'Rejected registrations this session';
            rows.push(...this.conflicts);
        } else if (mode === 'favorites' || mode === 'fav') {
            title = 'Favorites';
            for (const name of starred) rows.push(name + ' | ' + (this.details.get(name)?.module || 'unloaded'));
        } else {
            const search = mode === 'search' || mode === 'find';
            const module = mode === 'module';
            const term = search || module ? query : (/^\d+$/.test(mode) ? '' : mode);
            if (!term && (search || module)) return say('Use help search <text> or help module <name>.');
            const match = !module && !search && this.details.get(term);
            if (term) title = search ? 'Matches for ' + term : 'Help for ' + term;
            const mark = key => (starred.has(key) ? '* ' : '') + key;
            for (const entry of entries) {
                const keys = [...entry.aliases];
                const tags = [entry.module, entry.label, ...keys].join(' ').toLowerCase();
                const exact = [entry.module, entry.label].some(v => v.toLowerCase() === term);
                const group = term && !search && (module ? exact : match ? match === entry : exact);
                if (term && !group && !search) continue;
                const all = !term || group || tags.includes(term);
                const routes = entry.routes.filter(route => all || route.includes(term));
                if (!all && !routes.length) continue;
                const prefix = keys.map(mark).join(' / ') + ' | ' + entry.module;
                if (group && entry.description && !rows.length) rows.push(entry.description);
                rows.push(prefix);
                if (group || (search && !all)) {
                    for (const route of routes) rows.push('  ' + keys[0] + ' ' + route);
                }
            }
        }
        const pages = Math.max(1, Math.ceil(rows.length / 7));
        page = Math.min(pages, Math.max(1, page));
        say(title + ' [' + page + '/' + pages + '] | Add a page number to continue.');
        if (!rows.length) say('No entries.');
        for (const row of rows.slice((page - 1) * 7, page * 7)) say(row);
        if (!mode || !rows.length) say('help 2 | help search <text> | help module <name> | help <command> | help fav <command> | help favorites | help conflicts');
    }

    message(modName, msg) {
        const showModName = modName && !this.mod.settings.hide_module_names;
        
        if (this.queue) {
            // Not ready yet, delay sending the message
            this.queue.push([modName, msg]);
        } else {
            if (this.mod.settings.silent_mode)
                this.mod.log(showModName ? `[${modName}] ${msg}` : msg);
            else
                this.mod.send('S_PRIVATE_CHAT', 1, {
                    channel: PRIVATE_CHANNEL_ID,
                    authorID: 0,
                    authorName: '',
                    message: (showModName) ? `[${modName}] ${msg}` : ` ${msg}`,
                });
        }
    }
}

function makeSubCommandHandler(_obj, ctx) {
    const obj = {};

    for (let cmd in _obj) {
        const cb = _obj[cmd];

        cmd = cmd.toLowerCase();

        if (typeof cb === 'function')
            obj[cmd] = ctx !== undefined ? cb.bind(ctx) : cb;
        else if (typeof cb === 'object')
            obj[cmd] = makeSubCommandHandler(cb, ctx);
        else
            throw new Error('Sub-command callback must be a function or object');
    }

    return function subCommandHandler(cmd) {
        const cb = (cmd !== undefined ? obj[cmd.toLowerCase()] : obj.$none) || obj.$default;

        if (cb)
            cb.apply(null, (arguments && cb !== obj.$default) ? Array.prototype.slice.call(arguments, 1) : arguments);
    }
}

function stripOuterHTML(str) {
    return str.replace(/^<[^>]+>|<\/[^>]+><[^\/][^>]*>|<\/[^>]+>$/g, '');
}

function parseArgs(str) {
    const parseHTML = /.*?<\/.*?>/g,
        args = [];

    let arg = '',
        quote = '';

    for (let i = 0, c = ''; i < str.length; i++) {
        c = str[i];

        switch (c) {
            case '<':
                parseHTML.lastIndex = i + 1;

                let len = parseHTML.exec(str);

                if (!len)
                    throw new Error('HTML parsing failure');

                len = len[0].length;
                arg += str.substr(i, len + 1);
                i += len;
                break;
            case '\\':
                c = str[++i];

                if (c === undefined)
                    throw new Error('Unexpected end of line');

                arg += c;
                break;
            case '\'':
            case '"':
                if (arg === '' && quote === '') {
                    quote = c;
                    break;
                }
                if (quote === c) {
                    quote = '';
                    break;
                }
                arg += c;
                break
            case ' ':
                if (quote === '') {
                    if (arg !== '') {
                        args.push(arg);
                        arg = '';
                    }
                    break;
                }
            default:
                arg += c;
        }
    }

    if (arg !== '') {
        if (quote !== '')
            throw new Error('Expected ' + quote);

        args.push(arg);
    }

    return args;
}


class Command {
    constructor(mod, base) {
        this.mod = mod;
        this.base = base || new CommandBase(mod);
        this.commands = new Set();
        this.token = Symbol('command-owner');
    }

    destructor() {
        this.base.remove(Array.from(this.commands), this.token);
        this.commands.clear();
    }

    exec(str) {
        return this.base.exec(str);
    }

    add(cmd, cb, ctx) {
        this.base.add(cmd, cb, ctx, this.mod.info, this.token);

        if (Array.isArray(cmd)) {
            for (let c of cmd)
                this.commands.add(c);
        } else {
            this.commands.add(cmd);
        }
    }

    remove(cmd) {
        this.base.remove(cmd, this.token);

        if (Array.isArray(cmd)) {
            for (let c of cmd)
                this.commands.delete(c);
        } else {
            this.commands.delete(cmd);
        }
    }

    message(msg) {
        return this.base.message(this.mod.info.options.cliName || this.mod.info.rawName, msg);
    }

    createInstance(mod) {
        return new Command(mod, this.base);
    }
}

module.exports = {
    NetworkMod: Command,
    RequireInterface: (globalMod, clientMod, networkMod, requiredBy) => networkMod,
};
