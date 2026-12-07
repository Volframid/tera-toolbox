const EventEmitter = require('events');

const GameStates = {
    INVALID: 0,
    CHARACTER_LOBBY: 1,
    INGAME: 2
}

class ClientMod {
    constructor(mod) {
        this.users = new Map;
        this.items = new Map;
        this.continents = new Map;
        this.abnormalities = new Map;

        const connection = mod.clientInterface;
        let active = true;
        const available = () => active && !connection.closed;
        const onReady = async () => {
            if (!available()) return;
            try {
            // Pipeline independent client data queries concurrently to avoid 6 sequential TCP RTT stalls
            const userDataP = mod.queryData('/UserData/Template/', [], true, false, ['id', 'class', 'race', 'gender']);
            const heroDataP = mod.majorPatchVersion >= 99
                ? mod.queryData('/HeroData/Template/', [], true, false, ['id', 'class', 'race', 'gender'])
                : Promise.resolve(null);
            const continentP = mod.queryData('/ContinentData/Continent/', [], true, false, ['id', 'channelType']);
            const itemDataP = mod.queryData('/ItemData/Item/', [], true, false, ['id', 'combatItemType', 'rareGrade']);
            const itemStrP = mod.queryData('/StrSheet_Item/String/', [], true, false);
            const abnDataP = mod.queryData('/Abnormality/Abnormal/', [], true, true, ['id', 'bySkillCategory', 'infinity', 'time', 'method', 'tickInterval', 'type', 'value']);
            const abnStrP = mod.queryData('/StrSheet_Abnormality/String/', [], true, false);

            // Publish each independent table as soon as it is ready. Only its own
            // dependent enrichment waits; unrelated strings must not delay login data.
            const usersReady = userDataP.then(userData => {
                if (!available()) return;
                for (let i = 0; i < userData.length; i++) {
                    const attr = userData[i].attributes;
                    this.users.set(attr.id, attr);
                }
            });
            const heroesReady = Promise.all([usersReady, heroDataP]).then(([, heroData]) => {
                if (!available() || !heroData) return;
                for (let i = 0; i < heroData.length; i++) {
                    const attr = heroData[i].attributes;
                    this.users.set(attr.id, attr);
                }
            });
            const continentsReady = continentP.then(continents => {
                if (!available()) return;
                for (let i = 0; i < continents.length; i++) {
                    const attr = continents[i].attributes;
                    this.continents.set(attr.id, attr);
                }
            });
            const itemsReady = itemDataP.then(items => {
                if (!available()) return;
                for (let i = 0; i < items.length; i++) {
                    const attr = items[i].attributes;
                    this.items.set(attr.id, attr);
                }
            });
            const itemNamesReady = Promise.all([itemsReady, itemStrP]).then(([, itemStrs]) => {
                if (!available()) return;
                for (let i = 0; i < itemStrs.length; i++) {
                    const attr = itemStrs[i].attributes;
                    const item = this.items.get(attr.id);
                    if (item) {
                        item.name = attr.string;
                        item.tooltip = attr.toolTip;
                    }
                }
            });
            const abnormalitiesReady = abnDataP.then(abnormalities => {
                if (!available()) return;
                for (let i = 0; i < abnormalities.length; i++) {
                    const res = abnormalities[i];
                    const attr = res.attributes;
                    const children = res.children;
                    const effects = new Array(children.length);
                    for (let j = 0; j < children.length; j++) effects[j] = children[j].attributes;
                    attr.effects = effects;
                    this.abnormalities.set(attr.id, attr);
                }
            });
            const abnormalityNamesReady = Promise.all([abnormalitiesReady, abnStrP]).then(([, abnStrs]) => {
                if (!available()) return;
                for (let i = 0; i < abnStrs.length; i++) {
                    const attr = abnStrs[i].attributes;
                    const abnormality = this.abnormalities.get(attr.id);
                    if (abnormality) {
                        abnormality.name = attr.name;
                        abnormality.tooltip = attr.tooltip;
                    }
                }
            });
            await Promise.all([heroesReady, continentsReady, itemNamesReady, abnormalityNamesReady]);
            } catch (error) {
                if (error && error.code === 'ERR_CLIENT_DISCONNECTED') return;
                mod.error('Could not initialize client game data.', error);
            }
        };
        connection.once('ready', onReady);
        this.destructor = () => {
            active = false;
            connection.removeListener('ready', onReady);
        };
    }
}

class NetworkMod extends EventEmitter {
    constructor(mod) {
        super();
        this.setMaxListeners(0);

        this.mod = mod;
        this.state = GameStates.INVALID;
        this.isInLoadingScreen = false;
        this.language = null;
        this.accountId = null;
        this.accountName = null;
        this.isTBA = false;
        this.loadedSubmodules = {};

        // Make sure to load game data first
        this.data = mod.clientMod;

        // Now initialize default submodules
        this.installHooks();
        this.initialize('me');
    }

    destructor() {
        this.setState(GameStates.INVALID);

        for (let submodule in this.loadedSubmodules) {
            this.loadedSubmodules[submodule].destructor();
            delete this[submodule];
        }

        this.loadedSubmodules = undefined;
        this.data = undefined;
        this.mod = undefined;
    }

    initialize(submodules) {
        if (typeof submodules === 'string')
            submodules = [submodules];

        for (const submodule of submodules) {
            const [name, feature] = submodule.split('.');
            if (!this.loadedSubmodules[name]) {
                try {
                    let req = require(`./lib/${name}`);
                    this.loadedSubmodules[name] = new req(this);
                    this[name] = this.loadedSubmodules[name];
                }
                catch (e) {
                    this.mod.error(`Unable to load submodule ${name}:`);
                    this.mod.error(e);
                }
            }

            if (feature && this.loadedSubmodules[name]) {
                try {
                    this.loadedSubmodules[name].initialize(feature);
                } catch (e) {
                    this.mod.error(`Unable to initialize submodule feature ${name}.${feature}:`);
                    this.mod.error(e);
                }
            }
        }
    }

    installHook(name, version, cb) {
        this.mod.hook(name, version, { order: -9999, filter: { fake: null, modified: null, silenced: null } }, cb);
    }

    installHooks() {
        this.installHook('C_LOGIN_ARBITER', 2, event => {
            this.language = event.language;
            this.accountName = event.name;
        });
        
        this.installHook('S_LOGIN_ACCOUNT_INFO', this.mod.majorPatchVersion >= 100 ? 3 : 2, event => {
            this.accountId = event.accountId;
        });

        this.installHook('S_GET_USER_LIST', 'event', () => { this.setState(GameStates.CHARACTER_LOBBY); });
        this.installHook('S_RETURN_TO_LOBBY', 'event', () => { this.setState(GameStates.CHARACTER_LOBBY); this.isTBA = false; });
        this.installHook('S_LOGIN', 'event', () => { this.setLoadingScreen(true); this.setState(GameStates.INGAME); });
        this.installHook('S_LOAD_TOPO', 'event', () => { this.setLoadingScreen(true); });
        this.installHook('S_SPAWN_ME', 'event', () => { this.setLoadingScreen(false); });
        this.installHook('S_EXIT', 'event', () => { this.setState(GameStates.INVALID); });

        if (this.mod.majorPatchVersion >= 99) {
            this.installHook('S_SELECT_USER', 'event', () => { this.isTBA = false; });
            this.installHook('S_TBA_SELECT_USER', 'event', () => { this.isTBA = true; });
        }
    }

    setState(state) {
        if (this.state !== state) {
            switch (this.state) {
                case GameStates.CHARACTER_LOBBY: this.emit('leave_character_lobby'); break;
                case GameStates.INGAME: this.emit('leave_game'); break;
            }

            this.state = state;

            switch (this.state) {
                case GameStates.CHARACTER_LOBBY: this.emit('enter_character_lobby'); break;
                case GameStates.INGAME: this.emit('enter_game'); break;
            }
        }
    }

    setLoadingScreen(isInLoadingScreen) {
        if (this.isInLoadingScreen !== isInLoadingScreen) {
            this.isInLoadingScreen = isInLoadingScreen;
            this.emit(isInLoadingScreen ? 'enter_loading_screen' : 'leave_loading_screen');
        }
    }

    get isIngame() { return this.state === GameStates.INGAME; }
    get serverId() { return this.mod.serverId; }
}

module.exports = {
    ClientMod,
    NetworkMod,
    RequireInterface: (globalMod, clientMod, networkMod, requiredBy) => networkMod,
};
