"""Package a verified, explicit public tree plus the pinned official runtime."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

MODULES = {"command", "library", "tera-game-state", "external-interface"}
CORE_FILES = {
    "command": set("LICENSE README.md index.js manifest.json module.json settings_migrator.js".split()),
    "library": set("README.md class/effect.js class/entity.js class/library.js class/packet.js class/player.js index.js manifest.json module.json".split()),
    "tera-game-state": set("README.md doc/contract.md doc/data.md doc/glyphs.md doc/inventory.md doc/me.md doc/party.md doc/talents.md index.js lib/contract.js lib/glyphs.js lib/inventory.js lib/me.js lib/party.js lib/talents.js manifest.json module.json".split()),
    "external-interface": set("index.js lib/control-interface.js lib/data-interface.js lib/external-interface.js lib/helpers.js lib/rpc-handler.js lib/rpc-server.js manifest.json module.json".split()),
}
RETIRED = {"Start-Electron-Upgrade.cmd", "TeraToolbox_NoAdmin.exe", "TeraToolboxCLI.exe", "TeraToolboxCLI_NoAdmin.exe"}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(name):
    path = PurePosixPath(name)
    if not isinstance(name, str) or not name or path.is_absolute() or "\\" in name or ":" in name or any(p in {"", ".", ".."} for p in name.split("/")):
        raise ValueError("Unsafe public path: " + str(name))
    if any(p.endswith((" ", ".")) or re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", p) for p in path.parts):
        raise ValueError("Unsupported Windows path: " + name)
    lower = [p.lower() for p in path.parts]
    if any(p in {"local_updates.md", "performance_todo.txt", "optimization_report.md", "work", "profiles", "logs", ".git", ".serena", ".toolbox-update", "user-assets", "ui-backups"} for p in lower):
        raise ValueError("Private path in public payload: " + name)
    if any(p in RETIRED for p in path.parts) or "module.config.json" in lower or lower[-1].endswith((".log", ".jsonl", ".pdb", ".obj")):
        raise ValueError("Excluded public path: " + name)
    if "mods" in lower:
        index = lower.index("mods")
        if len(lower) <= index + 2 or lower[index + 1] not in MODULES or lower[index + 2] == "config.json":
            raise ValueError("Nonpublic module or settings: " + name)
    if name == "config.json" or name.startswith("node_modules/electron/") or name.startswith("runtime/"):
        raise ValueError("User state/runtime must be supplied separately: " + name)
    return path


def read_regular(root, name):
    safe(name)
    cursor = root
    for part in PurePosixPath(name).parts:
        cursor = cursor / part
        info = cursor.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0):
            raise ValueError("Linked public source: " + name)
    if not cursor.is_file() or cursor.stat().st_nlink != 1:
        raise ValueError("Public source must be a regular single-link file: " + name)
    return cursor.read_bytes()


def expected_hash(value):
    value = value.get("hash") if isinstance(value, dict) else value
    if not isinstance(value, str) or not re.fullmatch("[0-9a-fA-F]{64}", value):
        raise ValueError("Invalid public checksum")
    return value.lower()


def verify_public(public):
    distribution = json.loads(read_regular(public, "distribution-files.json"))
    manifest = json.loads(read_regular(public, "manifest.json"))
    package = json.loads(read_regular(public, "package.json"))
    if "runtimeRelease" in manifest or "fullRelease" in manifest:
        raise ValueError("Clients through 45.8.0 must install the updater first")
    release = manifest["bundleRelease"]
    bridge = {name: release["files"][name] for name in ("bin/index-gui.js", "bin/update-self.js", "bin/runtime-manager.cjs")}
    if manifest["productionRelease"] != {"schema": 2, "version": release["version"], "files": bridge}:
        raise ValueError("Invalid first-stage installer update")
    compatibility = {"schema": 2, "version": "2.0.0", "files": {"runtime.json": "488702C27DCAF53EF0D858448C488FD2B0503608780F9D9C40A424626AC098B6"}}
    if manifest.get("release") != compatibility:
        raise ValueError("Unsafe pre-repair updater compatibility view")
    if distribution.get("product") != "toolbox-upgrade" or package.get("name") != "toolbox-upgrade" or not (distribution["version"] == package["version"] == release["version"]):
        raise ValueError("Product/version mismatch")
    if set(distribution["defaultModules"]) != MODULES or set(release["requiredModules"]) != MODULES:
        raise ValueError("Exactly four bundled modules are required")
    listed = distribution["files"]
    managed = distribution.get("coreModulePolicy") == "required-bundle"
    if not managed and distribution["version"] not in {"2.0.0", "2.0.1", "2.0.2"}:
        raise ValueError("Required core-module bundle is missing")
    module_paths = {name for name in listed if name.startswith("mods/")} if managed else set()
    if len(listed) != len(set(name.lower() for name in listed)) or set(release["files"]) != set(listed) - {"manifest.json"} - module_paths:
        raise ValueError("Release graph differs from explicit public allowlist")
    root_payload = {name: read_regular(public, name) for name in listed}
    if digest(root_payload["runtime.json"]) != '665940c70168f44c70f22c5e665f02f55886dfc416e9e7859940e125872fa6a3':
        raise ValueError("Production runtime pin differs from the public payload")
    for name, value in release["files"].items():
        if digest(root_payload[name]) != expected_hash(value):
            raise ValueError("Public release checksum mismatch: " + name)
    if managed:
        if 'bin/core-modules.cjs' not in root_payload:
            raise ValueError('Required core-module installer is missing')
        spec = package.get("coreModules")
        location = "data/core-modules/manifest.json"
        if not isinstance(spec, dict) or spec.get("version") != package["version"] or spec.get("manifest") != location or digest(root_payload[location]) != expected_hash(spec.get("sha256")):
            raise ValueError("Core-module bundle binding mismatch")
        bundle = json.loads(root_payload[location])
        if bundle.get("schema") != 1 or bundle.get("version") != package["version"] or set(bundle.get("modules", {})) != MODULES:
            raise ValueError("Exactly four bound core components are required")
        expected_module_paths, expected_bundle_paths = set(), {location}
        for module in MODULES:
            component = bundle["modules"][module]
            if not isinstance(component, dict):
                raise ValueError("Invalid core-module component")
            entries = component.get("files")
            if not isinstance(entries, dict) or not entries:
                raise ValueError("Missing core-module component file graph")
            if set(entries) != CORE_FILES[module]:
                raise ValueError("Unsupported core-module component file graph: " + module)
            for relative, value in entries.items():
                if not isinstance(value, dict):
                    raise ValueError("Invalid core-module file metadata")
                name, bundled = "mods/" + module + "/" + relative, "data/core-modules/" + module + "/" + relative
                safe(name)
                safe(bundled)
                if name not in root_payload or bundled not in root_payload or root_payload[name] != root_payload[bundled] or digest(root_payload[name]) != expected_hash(value):
                    raise ValueError("Published and bundled module bytes disagree: " + name)
                descriptor = relative == "module.json"
                kind = "descriptor" if descriptor else "documentation" if re.search(r"\.(?:md|txt)$", relative, re.I) or re.search(r"(?:^|/)(?:LICENSE|NOTICE)$", relative) else "code"
                if value.get("type") != kind or set(value) - {"hash", "type", "overwrite"} or (value.get("overwrite") is not False if descriptor else "overwrite" in value):
                    raise ValueError("Invalid core-module bundle descriptor: " + name)
                expected_module_paths.add(name)
                expected_bundle_paths.add(bundled)
        if module_paths != expected_module_paths or {n for n in listed if n.startswith("data/core-modules/")} != expected_bundle_paths:
            raise ValueError("Unbound or extra core-module bundle paths")
    transport = manifest["transport"]
    prefix = ".toolbox-upgrade/releases/" + distribution["version"] + ("-r2" if distribution["version"] == "2.0.5" else "")
    if transport["prefix"] != prefix or transport["manifest"] != prefix + "/transport-manifest.json":
        raise ValueError("Unexpected immutable transport location")
    transport_bytes = read_regular(public, transport["manifest"])
    if digest(transport_bytes) != expected_hash(transport["hash"]) or digest(transport_bytes) != expected_hash(release["transportManifestHash"]):
        raise ValueError("Transport binding mismatch")
    flat = json.loads(transport_bytes)
    if set(flat) != {"version", "entry", "files"} or flat["version"] != release["version"] or flat["entry"] != "bin/runtime-bootstrap.cjs" or set(flat["files"]) != set(release["files"]) - {"bin/update-electron.js"}:
        raise ValueError("Legacy transport graph is incomplete or cyclic")
    expected_legacy = {prefix + "/" + name for name in flat["files"]} | {transport["manifest"], "bin/update-electron.js"}
    if set(manifest["files"]) != expected_legacy or list(manifest["files"])[-1] != "bin/update-electron.js":
        raise ValueError("Legacy view may only add immutable files before its final compatibility hook")
    payload = dict(root_payload)
    for name, value in manifest["files"].items():
        data = read_regular(public, name)
        if digest(data) != expected_hash(value):
            raise ValueError("Legacy transport checksum mismatch: " + name)
        payload[name] = data
    for name, value in flat["files"].items():
        if expected_hash(value) != expected_hash(release["files"][name]) or payload[prefix + "/" + name] != root_payload[name]:
            raise ValueError("Transport/release disagreement: " + name)
    actual = {p.relative_to(public).as_posix() for p in public.rglob("*") if not p.is_dir()}
    if actual != set(payload):
        raise ValueError("Unexpected or missing public staging files: " + repr(sorted(actual ^ set(payload))))
    return distribution, payload


def package_release(public, runtime_path, output):
    distribution, payload = verify_public(public)
    runtime = json.loads(payload["runtime.json"])
    inventory = json.loads(payload[runtime["filesManifest"]])["files"]
    archive_bytes = runtime_path.read_bytes()
    if len(archive_bytes) != runtime["bytes"] or digest(archive_bytes) != runtime["sha256"]:
        raise ValueError("Official runtime archive checksum/size mismatch")
    config = json.loads(payload["config.example.json"])
    if config.get("noselfupdate") is not False or config.get("noupdate") is not False or config.get("gui", {}).get("autostart") is not False:
        raise ValueError("Fresh configuration must enable updates and wait for Start Toolbox")
    output.mkdir(parents=True, exist_ok=True)
    name = "toolbox-upgrade-v" + distribution["version"] + "-windows-x64"
    archive, checksum = output / (name + ".zip"), output / (name + ".sha256")
    if archive.exists() or checksum.exists():
        raise ValueError("Release assets already exist; choose a new explicit output directory")
    prefix = name + "/"
    with zipfile.ZipFile(runtime_path) as electron:
        entries = [item for item in electron.infolist() if not item.is_dir()]
        names = [item.filename for item in entries]
        if len(names) != len(set(name.lower() for name in names)) or set(names) != set(inventory):
            raise ValueError("Official runtime inventory mismatch")
        for item in entries:
            safe(item.filename)
            if stat.S_ISLNK((item.external_attr >> 16) & 0xFFFF) or item.file_size != inventory[item.filename]["bytes"]:
                raise ValueError("Invalid runtime ZIP entry")
        with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as release:
            def add(relative, data):
                info = zipfile.ZipInfo(prefix + relative, (2026, 12, 7, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                release.writestr(info, data, compresslevel=6)
            for relative in sorted(payload):
                add(relative, payload[relative])
            add("config.json", payload["config.example.json"])
            for item in sorted(entries, key=lambda entry: entry.filename):
                data = electron.read(item)
                if digest(data) != inventory[item.filename]["sha256"]:
                    raise ValueError("Runtime file checksum mismatch: " + item.filename)
                add(runtime["installPath"] + "/" + item.filename, data)
    release_digest = digest(archive.read_bytes())
    checksum.write_text(release_digest + "  " + archive.name + "\n", encoding="ascii")
    return {"archive": str(archive), "checksumFile": str(checksum), "bytes": archive.stat().st_size, "sha256": release_digest, "publicFiles": len(payload), "runtimeFiles": len(inventory), "defaultModules": sorted(MODULES)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public", required=True, help="Empty-tree manifest builder output, not the development folder")
    parser.add_argument("--runtime", required=True, help="Pinned official Electron ZIP")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        result = package_release(Path(args.public).resolve(strict=True), Path(args.runtime).resolve(strict=True), Path(args.output).resolve())
        print(json.dumps(result, indent=2))
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        raise SystemExit(str(error))
