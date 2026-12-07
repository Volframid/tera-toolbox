const path = require('path');
const fs = require('fs');
const TestProfile = process.env.TOOLBOX_GUI_TEST === '1' ? global.ToolboxTestProfile : null;
const ConfigFilePath = TestProfile ? TestProfile.configFile : path.join(__dirname, '..', 'config.json');

function loadConfig() {
    let result = null;
    try {
        result = fs.readFileSync(ConfigFilePath, 'utf8');
    } catch (_) {
        result = fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8');
    }

    const value = JSON.parse(result);
    if (TestProfile) { value.noselfupdate = true; value.noupdate = true; value.gui = { ...value.gui, autostart: false }; }
    return value;
}

function saveConfig(newConfig) {
    if (TestProfile) newConfig = { ...newConfig, noselfupdate: true, noupdate: true, gui: { ...newConfig.gui, autostart: false } };
    fs.writeFileSync(ConfigFilePath, JSON.stringify(newConfig, null, 4));
}

module.exports = { loadConfig, saveConfig };
