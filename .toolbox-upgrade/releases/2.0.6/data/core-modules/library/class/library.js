const path = require('path');
const fs = require('fs');
const util = require('util');

class SkillClasserino{
    constructor(id, usingMask=true, bossSkill=false) {
        let val = this.calculateValues(id, usingMask, bossSkill);
        this.raw = val.raw;
        this.id = val.id;
        this.skill = val.skill;
        this.sub = val.sub;
        this.level = val.level;
    }

    calculateValues(id, usingMask=true, bossSkill=false) {
        let skillId;
        let raw;
        let skill;
        let sub;
        let level;
        if(bossSkill) {
            // This might be deprecated for boss skills?
            skillId = parseInt('0x' + id.toString(16).slice(-4));
            raw = id;
            skill =  Math.floor(skillId / 100);
            level = 1;
        }else {
            skillId = id - (usingMask ? 0x4000000 : 0);
            raw = id + (usingMask ? 0 : 0x4000000);
            skill = Math.floor(skillId / 10000);
            level = Math.floor(skillId / 100) % 100
        }
        sub = skillId % 100;
        id = skillId;

        return {
            raw,
            id,
            skill,
            sub,
            level
        };
    }

    setValues(id, usingMask=true, bossSkill=false) {
        let val = this.calculateValues(id, usingMask, bossSkill);
        this.raw = val.raw;
        this.id = val.id;
        this.skill = val.skill;
        this.sub = val.sub;
        this.level = val.level;
        return this;
    }

    getBaseId(skill=1, level=1, sub=0) {
        return ((skill * 10000) + (level * 100)) + sub;
    }

    setValuesTo(skill, level, sub) {
        return this.setValues(this.getBaseId(skill, level, sub), false);
    }
}

// All consumers of mod.require.library on this game connection share one instance.
// The client interface returns static JSON data. Never share mutable result objects.
const { serialize, deserialize } = require('v8');
const ENTRY_LIMIT = 256 * 1024;
const CACHE_LIMIT = 4 * 1024 * 1024;

class Catalog {
    constructor(mod) {
        this.mod = mod;
        this.clear();
    }

    itemName(id) { return this.mod.game.data.items.get(Number(id))?.name; }
    buffName(id) { return this.mod.game.data.abnormalities.get(Number(id))?.name; }

    clear() {
        this.connection = this.mod.clientInterface;
        this.entries = new Map();
        this.pending = new Map();
        this.bytes = this.hits = this.misses = this.joined = 0;
    }

    async query(path, args, findAll, children = true, filter = null) {
        const connection = this.mod.clientInterface;
        if (connection !== this.connection || connection?.closed) this.clear();
        if (!connection || connection.closed ||
            !args.every(arg => typeof arg === 'string' || typeof arg === 'boolean' || Number.isFinite(arg)) ||
            !(filter === null || Array.isArray(filter) && filter.every(field => typeof field === 'string')))
            return this.mod.queryData(path, args, findAll, children, filter);

        const key = JSON.stringify([path, args, findAll, children, filter]);
        const cached = this.entries.get(key);
        if (cached) {
            this.hits++;
            this.entries.delete(key);
            this.entries.set(key, cached);
            return deserialize(cached);
        }

        const pending = this.pending;
        if (pending.has(key)) {
            this.joined++;
            return structuredClone(await pending.get(key));
        }
        this.misses++;
        const request = this.mod.queryData(path, args, findAll, children, filter);
        pending.set(key, request);
        try {
            const result = await request;
            if (result == null || pending !== this.pending || connection.closed ||
                this.mod.clientInterface !== connection || key.length > 4096 ||
                (Array.isArray(result) && result.length > 1024)) return result;
            let data;
            try { data = serialize(result); }
            catch { return result; } // Caching must not turn a successful query into a failure.
            if (data.length <= ENTRY_LIMIT) {
                while (this.entries.size >= 128 || this.bytes + data.length > CACHE_LIMIT) {
                    const oldest = this.entries.keys().next().value;
                    this.bytes -= this.entries.get(oldest).length;
                    this.entries.delete(oldest);
                }
                this.entries.set(key, data);
                this.bytes += data.length;
            }
            return result;
        } finally {
            pending.delete(key);
        }
    }

    subscriptions() {
        // Snapshot only when requested. A repeated callback can be intentional.
        const rows = new Map();
        const count = (source, callback) => {
            let row = rows.get(source);
            if (!row) rows.set(source, row = { source, count: 0, callbacks: new Set() });
            row.count++;
            row.callbacks.add(callback);
        };
        for (const groups of this.mod.dispatch.hooks.values())
            for (const group of groups)
                for (const h of group.hooks)
                    count(h.moduleName + ' / ' + h.name + '.' + h.definitionVersion, h.callback);
        const game = this.mod.game;
        for (const name of ['game', 'me', 'inventory', 'contract', 'party', 'glyphs', 'talents']) {
            const emitter = name === 'game' ? game : game[name];
            if (typeof emitter?.eventNames !== 'function') continue;
            for (const event of emitter.eventNames())
                for (const fn of emitter.listeners(event)) count(name + ' / ' + String(event), fn);
        }
        return Array.from(rows.values(), r => ({ source: r.source, count: r.count, repeated: r.count - r.callbacks.size }))
            .sort((a, b) => b.repeated - a.repeated || b.count - a.count || a.source.localeCompare(b.source));
    }

    report(mode = 'status', arg, page) {
        const say = text => this.mod.command.message(text.replace(/[<>\r\n]/g, ' ').slice(0, 215));
        if (mode === 'item' || mode === 'buff') {
            if (!/^\d+$/.test(arg)) return say('Use lib ' + mode + ' <id>.');
            const name = mode === 'item' ? this.itemName(arg) : this.buffName(arg);
            return say(mode + ' ' + arg + ' | ' + (name || 'Unknown or not loaded yet.'));
        }
        if (mode === 'hooks') {
            if (!page && /^\d+$/.test(arg)) { page = arg; arg = undefined; }
            const rows = this.subscriptions().filter(r => !arg || r.source.toLowerCase().includes(arg.toLowerCase()));
            const pages = Math.max(1, Math.ceil(rows.length / 6));
            const n = Math.min(pages, Math.max(1, parseInt(page, 10) || 1));
            say('Subscriptions ' + rows.reduce((total, r) => total + r.count, 0) +
                ' [' + n + '/' + pages + '] | repeated callbacks are review candidates.');
            for (const r of rows.slice((n - 1) * 6, n * 6))
                say(r.source + ' x' + r.count + (r.repeated ? ' | repeated ' + r.repeated : ''));
            return;
        }
        if (mode === 'clear') this.clear();
        const data = this.mod.game.data;
        say('Items ' + data.items.size + ' | Buffs ' + data.abnormalities.size +
            ' | Cached ' + this.entries.size + ' (' + Math.ceil(this.bytes / 1024) + ' KiB)' +
            ' | Hits ' + this.hits + ' | Queries ' + this.misses + ' | Joined ' + this.joined);
        say('lib item <id> | lib buff <id> | lib hooks [filter] [page] | lib clear');
    }
}

class Library{
    async query(query, ...args) {
        args = [...args];
        try {
            return await this.catalog.query(query, args, args.length != 0);
        } catch(e) {
            if (e && e.code === 'ERR_CLIENT_DISCONNECTED') throw e;
            console.log("FATAL ERROR in Library. Failed to execute query:", query);
            throw new Error(e);
        }
    }

    async queryM(queries) {
        let ret = [];

        for(const [query, ...args] of queries) {
            ret.push(await this.catalog.query(query, args, true));
        }

        return ret.reduce((acc, val)=> {
            acc.push(...val);
            return acc;
        }, []);
    }

    async queryF(query, concat=true, findAll=true, children=true, attributeFilter=null) {
        let result;
        try {
            result = await this.catalog.query(query, [], findAll, children, attributeFilter);
        } catch(e) {
            if (e && e.code === 'ERR_CLIENT_DISCONNECTED') throw e;
            console.log("FATAL ERROR in Library. Failed to execute query:", query);
            throw new Error(e);
        }
        
        let ret = {
            attributes: {},
            children: []
        };

        if(concat) {
            for(const res of (Array.isArray(result) ? result : [result])) {
                ret.attributes = {...ret.attributes, ...res.attributes};
                ret.children.push(...res.children);
            }
        } else {
            ret = result;
        }
        return ret;
    }

    /**
     * queryData is the data returned from "query"
     * path is the path to the data you want, accesses the same way as you would through a query
     */
    getQueryEntry(queryData, path, ...argsData) {
        path = path.split("/");
        queryData = queryData.children;

        while(path.length && queryData.length) {
            const path_info = path.shift();
            if(path_info == "") break;
            const name = path_info.split("@")[0];
            const argsNames = (path_info.replace("=?", "").split("@")[1] || "").split("&");
            
            let argData = [];
            for(const i in argsNames) argData.push(argsData.shift());
            //console.log(`Looking for ${name} with args: ${argsNames} == ${argData}`);

            for(const child of queryData) {
                //console.log(child.name, name, child.name == name);
                if(child.name == name) {
                    let found_all = true;
                    for(const i in argsNames) {
                        const name = argsNames[i];
                        const data = argData[i];
                        //console.log(`comparing ${name}: child: ${child.attributes[name]} | data: ${data} | ${child.attributes[name] == data}`)
                        if(child.attributes[name] != data) found_all = false;
                    }
                    if(found_all) {
                        queryData = (path.length && path[0] != "") ? child.children : [child];
                        break;
                    }
                }
            }
        }
        return queryData;
    }

    print(...args) {
        console.log(util.inspect(...args, false, null, true));
    }

    // Checks if the items in array A, is in array b
    arraysItemInArray(a, b) {
        for(let item of a) {
            if(b.includes(item)) return true;
        }
        return false;
    }

    dist2D(loc1, loc2) {
        const dx = loc2.x - loc1.x, dy = loc2.y - loc1.y;
        return Math.sqrt(dx * dx + dy * dy);
    }

    dist3D(loc1, loc2) {
        const dx = loc2.x - loc1.x, dy = loc2.y - loc1.y, dz = loc2.z - loc1.z;
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    getDirectionTo(fromPos, toPos) {
        console.warn(`DeprecationWarning: Library.getDirectionTo is deprecated. Use "Angle" equivalents instead.\n    at ${Error().stack.split('\n')[3].slice(7)}`);
        return Math.atan2(toPos.y - fromPos.y, toPos.x - fromPos.x) * 0x8000 / Math.PI;
    }

    opositeDirection(direction) {
        console.warn(`DeprecationWarning: Library.opositeDirection is deprecated. Use "Angle" equivalents instead.\n    at ${Error().stack.split('\n')[3].slice(7)}`);
        return (direction + 2 * 32768) % (2 * 32768) - 32768;
    }

    jsonEqual(a, b) {
        return JSON.stringify(a) === JSON.stringify(b);
    }

    emptyLong(bool=true) {
        throw new Error(`DeprecationWarning: Library.emptyLong is deprecated. Use BigInt equivalents instead.\n    ${Error().stack}`);
    }

    long(low=0, high=0, unsigned=true) {
        throw new Error(`DeprecationWarning: Library.long is deprecated. Use BigInt equivalents instead.\n    ${Error().stack}`);
    }

    jsonStringify(data, spaces="") {
        return JSON.stringify(data, (key, value)=> {
            if(typeof value === "bigint") {
                return `BI/-${value.toString()}`;
            }

            return value;
        }, spaces);
    }

    parseJson(data) {
        return JSON.parse(data, (key, value)=> {
            if(typeof value === "string" && value.includes("BI/-")) {
                return BigInt(value.replace("BI/-", ""))
            }

            return value;
        });
    }

    getRandomInt(min, max) {
        return Math.floor(Math.random() * (max - min)) + min;
    }

    objectLength(obj) {
        return Object.keys(obj).length;
    }

    positionsIntersect(a, b, aRadius, bRadius) {
        const dx = a.x - b.x, dy = a.y - b.y;
        const sum = dx * dx + dy * dy;
        const diff = aRadius - bRadius, total = aRadius + bRadius;
        return (diff * diff <= sum && sum <= total * total);
    }

    getSkillInfo(id, usingMask=true, bossSkill=false) {
        return new SkillClasserino(id, usingMask, bossSkill);
    }

    fromAngle(w) { return w / Math.PI * 0x8000; }
    toAngle(w) { return w / 0x8000 * Math.PI; }

    // Change and return the loc object
    applyDistance(loc, distance) {
        let r = loc.w; //(loc.w / 0x8000) * Math.PI;
        loc.x += Math.cos(r) * distance;
        loc.y += Math.sin(r) * distance;
        return loc;
    }

    saveFile(filePath, data, dirname=__dirname) {
        const str = typeof data === "object" ? JSON.stringify(data, null, "    ") : data;

        fs.writeFileSync(path.join(dirname, filePath), str);
    }

    getEvent(opcode, packetVersion, payload) {
        return this.dispatch.dispatch.fromRaw(opcode, packetVersion, payload);
        return this.dispatch.dispatch.protocol.parse(this.version, opcode, packetVersion, payload);
    }

    getPayload(opcode, packetVersion, data) {
        return this.dispatch.dispatch.toRaw(opcode, packetVersion, data);
        return this.dispatch.dispatch.protocol.write(this.version, opcode, packetVersion, data);
    }

    getPacketInformation(identifier) {
        return this.dispatch.dispatch.resolve(identifier);
        return this.dispatch.dispatch.protocol.resolveIdentifier(this.version, identifier);
    }

    // Read a file
    readFile(dirname, filePath) {
        return fs.readFileSync(path.join(dirname, filePath));
    }

    /* Caali™
        Converts a string coming from for example S_SYSTEM_MESSAGE like this:
        '@5678 [0x0B] ItemName [0x0B] @item:123456 [0x0B] ItemAmount [0x0B] 5'
        to an easily usable object like this:
        {
            'id': 'SMT_DO_RANDOM_STUFF',
            'tokens': {
                'ItemName': '@item:123456',
                'ItemAmount': 5,
            }
        }
    */
    parseSystemMessage(message) {
        return this.dispatch.parseSystemMessage(message);
    }

    /* Caali™
        Converts something like this:
        {
            'id': 'SMT_DO_RANDOM_STUFF',
            'tokens': {
                'ItemName': '@item:123456',
                'ItemAmount': 5,
            }
        }
        to a string usable for S_SYSTEM_MESSAGE like this:
        '@5678 [0x0B] ItemName [0x0B] @item:123456 [0x0B] ItemAmount [0x0B] 5'
    */
    buildSystemMessage(message) {
        return this.dispatch.buildSystemMessage(message);
    }

    constructor(dispatch, mods) {
        this.dispatch = dispatch;
        this.catalog = new Catalog(dispatch);
        dispatch.hook(...mods.packet.get_all("C_CHECK_VERSION"), {order: 100, filter: {fake: null}},()=> {
            this.version = dispatch.dispatch.protocolVersion;
            this.protocolVersion = dispatch.dispatch.protocolVersion;
        });
        try {
            this.version = dispatch.dispatch.protocolVersion;
            this.protocolVersion = dispatch.dispatch.protocolVersion;
        }catch(e) {}
        this.command = dispatch.command;

        this.sp = false;
        for(let x of ['skill-prediction', 'skill-prediction-master', 'sp', 'sp-master']) {
            try {
                require(x);
                this.sp = true;
            }catch(e){}
        }
    }
}

module.exports = Library;
