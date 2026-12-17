#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <cstdio>
#include <cwchar>
#include <filesystem>
#include <string>
#include <vector>
#include <set>
#include <algorithm>
#include <stdexcept>
#include "runtime-inventory.h"
#pragma comment(lib, "User32.lib")
#pragma comment(lib, "Bcrypt.lib")
namespace {
struct Handle {
    HANDLE value = INVALID_HANDLE_VALUE;
    explicit Handle(HANDLE h = INVALID_HANDLE_VALUE) : value(h) {}
    ~Handle() { if (value != INVALID_HANDLE_VALUE && value != nullptr) CloseHandle(value); }
    Handle(const Handle&) = delete; Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value(other.value) { other.value = INVALID_HANDLE_VALUE; }
};
int Report(const std::wstring& message, DWORD code) {
    const std::wstring text = message + L"\nWindows error: " + std::to_wstring(code);
#ifdef LAUNCHER_TEST
    std::fwprintf(stderr, L"%ls\n", text.c_str());
#else
    MessageBoxW(nullptr, text.c_str(), L"toolbox-upgrade", MB_OK | MB_ICONERROR);
#endif
    return 1;
}
bool IsFile(const std::filesystem::path& file) {
    const DWORD attributes = GetFileAttributesW(file.c_str());
    return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}
std::wstring FinalPath(HANDLE handle) {
    const DWORD length = GetFinalPathNameByHandleW(handle, nullptr, 0, FILE_NAME_NORMALIZED);
    if (!length) throw std::runtime_error("Unable to resolve verified file path");
    std::wstring result(length, L'\0');
    const DWORD written = GetFinalPathNameByHandleW(handle, result.data(), length, FILE_NAME_NORMALIZED);
    if (!written || written >= length) throw std::runtime_error("Unable to resolve verified file path");
    result.resize(written); return result;
}
bool EqualPath(const std::wstring& a, const std::wstring& b) {
    const auto normalize = [](std::wstring value) {
        if (value.compare(0, 8, L"\\\\?\\UNC\\") == 0) value = L"\\\\" + value.substr(8);
        else if (value.compare(0, 4, L"\\\\?\\") == 0) value = value.substr(4);
        return std::filesystem::path(value).make_preferred().wstring();
    };
    const auto first = normalize(a), second = normalize(b);
    return CompareStringOrdinal(first.data(), static_cast<int>(first.size()), second.data(), static_cast<int>(second.size()), TRUE) == CSTR_EQUAL;
}
bool Exists(const std::filesystem::path& file) {
    if (GetFileAttributesW(file.c_str()) != INVALID_FILE_ATTRIBUTES) return true;
    const DWORD error = GetLastError();
    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return false;
    throw std::runtime_error("Unable to inspect startup recovery metadata");
}
std::wstring RootPhysical(const std::filesystem::path& root) {
    Handle handle(CreateFileW(root.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
    if (handle.value == INVALID_HANDLE_VALUE) throw std::runtime_error("Unable to resolve installation root");
    return FinalPath(handle.value);
}
std::string Hash(HANDLE file) {
    BCRYPT_ALG_HANDLE algorithm = nullptr; BCRYPT_HASH_HANDLE hash = nullptr; DWORD objectSize = 0, written = 0;
    if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) throw std::runtime_error("SHA256 provider failed");
    std::vector<unsigned char> object;
    try {
        if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize), sizeof(objectSize), &written, 0) < 0) throw std::runtime_error("SHA256 initialization failed");
        object.resize(objectSize);
        if (BCryptCreateHash(algorithm, &hash, object.data(), objectSize, nullptr, 0, 0) < 0) throw std::runtime_error("SHA256 initialization failed");
        unsigned char buffer[65536]; DWORD count;
        for (;;) {
            if (!ReadFile(file, buffer, sizeof(buffer), &count, nullptr)) throw std::runtime_error("Verified file could not be read");
            if (!count) break;
            if (BCryptHashData(hash, buffer, count, 0) < 0) throw std::runtime_error("SHA256 update failed");
        }
        unsigned char digest[32];
        if (BCryptFinishHash(hash, digest, sizeof(digest), 0) < 0) throw std::runtime_error("SHA256 finalization failed");
        BCryptDestroyHash(hash); hash = nullptr; BCryptCloseAlgorithmProvider(algorithm, 0); algorithm = nullptr;
        const char* digits = "0123456789abcdef"; std::string result;
        for (const unsigned char byte : digest) { result += digits[byte >> 4]; result += digits[byte & 15]; }
        return result;
    } catch (...) { if (hash) BCryptDestroyHash(hash); if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0); throw; }
}
bool Verify(const std::filesystem::path& file, const std::wstring& expectedPhysical, std::string expectedHash, unsigned long long size, std::vector<Handle>& held) {
    Handle handle(CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
    if (handle.value == INVALID_HANDLE_VALUE) return false;
    BY_HANDLE_FILE_INFORMATION information{}; LARGE_INTEGER length{};
    if (!GetFileInformationByHandle(handle.value, &information) || (information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) || !GetFileSizeEx(handle.value, &length) || length.QuadPart < 1 || (size && static_cast<unsigned long long>(length.QuadPart) != size) || !EqualPath(FinalPath(handle.value), expectedPhysical)) return false;
    std::transform(expectedHash.begin(), expectedHash.end(), expectedHash.begin(), [](unsigned char c) { return static_cast<char>(c >= 'A' && c <= 'F' ? c + 32 : c); });
    if (Hash(handle.value) != expectedHash) return false;
    held.push_back(std::move(handle)); return true;
}
bool VerifyRuntime(const std::filesystem::path& root, const std::wstring& physical, std::vector<Handle>& held) {
    const auto directory = root / L"runtime" / L"electron-45.8.0-win32-x64";
    const DWORD attr = GetFileAttributesW(directory.c_str());
    if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
    std::set<std::wstring> expected;
    for (const auto& item : RuntimeFiles) expected.insert(item.name);
    size_t found = 0;
    for (const auto& entry : std::filesystem::recursive_directory_iterator(directory)) {
        const DWORD attributes = GetFileAttributesW(entry.path().c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
        if (entry.is_regular_file()) { const auto relative = entry.path().lexically_relative(directory).generic_wstring(); if (expected.find(relative) == expected.end()) return false; ++found; }
    }
    if (found != expected.size()) return false;
    for (const auto& item : RuntimeFiles) {
        const auto relative = std::filesystem::path(L"runtime") / L"electron-45.8.0-win32-x64" / item.name;
        if (!Verify(root / relative, (std::filesystem::path(physical) / relative).wstring(), item.sha, item.bytes, held)) return false;
    }
    return true;
}
std::string ReadSmall(const std::filesystem::path& file) {
    Handle handle(CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (handle.value == INVALID_HANDLE_VALUE) throw std::runtime_error("Update metadata could not be opened");
    BY_HANDLE_FILE_INFORMATION info{}; LARGE_INTEGER length{};
    if (!GetFileInformationByHandle(handle.value, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || !GetFileSizeEx(handle.value, &length) || length.QuadPart < 1 || length.QuadPart > 1048576) throw std::runtime_error("Invalid update metadata");
    std::string bytes(static_cast<size_t>(length.QuadPart), '\0'); DWORD read = 0;
    if (!ReadFile(handle.value, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr) || read != bytes.size()) throw std::runtime_error("Update metadata could not be read");
    return bytes;
}
std::string HexField(const std::string& json, const std::string& key) {
    const std::string token = "\"" + key + "\""; const size_t pos = json.find(token);
    if (pos == std::string::npos || json.find(token, pos + token.size()) != std::string::npos) throw std::runtime_error("Missing or duplicate update checksum");
    size_t cursor = pos + token.size(); const auto skip = [&]() { while (cursor < json.size() && (json[cursor] == ' ' || json[cursor] == '\r' || json[cursor] == '\n' || json[cursor] == '\t')) ++cursor; };
    skip(); if (cursor == json.size() || json[cursor++] != ':') throw std::runtime_error("Invalid update checksum"); skip();
    if (cursor == json.size() || json[cursor++] != '"' || cursor + 65 > json.size()) throw std::runtime_error("Invalid update checksum");
    const std::string result = json.substr(cursor, 64);
    if (json[cursor + 64] != '"' || result.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos) throw std::runtime_error("Invalid update checksum");
    return result;
}
DWORD PidField(const std::string& json, const std::string& key) {
    const std::string token = "\"" + key + "\""; const size_t found = json.find(token);
    if (found == std::string::npos) return 0;
    if (json.find(token, found + token.size()) != std::string::npos) throw std::runtime_error("Duplicate update process identifier");
    size_t cursor = found + token.size();
    while (cursor < json.size() && (json[cursor] == ' ' || json[cursor] == '\r' || json[cursor] == '\n' || json[cursor] == '\t')) ++cursor;
    if (cursor == json.size() || json[cursor++] != ':') throw std::runtime_error("Invalid update process identifier");
    while (cursor < json.size() && (json[cursor] == ' ' || json[cursor] == '\r' || json[cursor] == '\n' || json[cursor] == '\t')) ++cursor;
    unsigned long long pid = 0; size_t digits = 0;
    while (cursor < json.size() && json[cursor] >= '0' && json[cursor] <= '9') { pid = pid * 10 + static_cast<unsigned int>(json[cursor++] - '0'); if (++digits > 10 || pid > MAXDWORD) throw std::runtime_error("Invalid update process identifier"); }
    if (!digits || pid == 0) throw std::runtime_error("Invalid update process identifier");
    return static_cast<DWORD>(pid);
}
bool BusyProcess(DWORD pid, const std::filesystem::path& root) {
    if (!pid) return false;
    Handle process(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    if (!process.value) return GetLastError() == ERROR_ACCESS_DENIED;
    if (WaitForSingleObject(process.value, 0) != WAIT_TIMEOUT) return false;
    std::wstring executable(32768, L'\0'); DWORD size = static_cast<DWORD>(executable.size());
    if (!QueryFullProcessImageNameW(process.value, 0, executable.data(), &size)) return true;
    executable.resize(size);
    return EqualPath(executable, (root / L"runtime" / L"electron-45.6.1-win32-x64" / L"electron.exe").wstring()) || EqualPath(executable, (root / L"runtime" / L"electron-45.7.0-win32-x64" / L"electron.exe").wstring()) || EqualPath(executable, (root / L"runtime" / L"electron-45.8.0-win32-x64" / L"electron.exe").wstring()) || EqualPath(executable, (root / L"node_modules" / L"electron" / L"dist" / L"electron.exe").wstring());
}
void SetMode(bool node) {
    if (!SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", node ? L"1" : nullptr) && GetLastError() != ERROR_ENVVAR_NOT_FOUND) throw std::runtime_error("Unable to prepare runtime mode");
    if (!SetEnvironmentVariableW(L"ELECTRON_NO_ASAR", node ? L"1" : nullptr) && GetLastError() != ERROR_ENVVAR_NOT_FOUND) throw std::runtime_error("Unable to prepare physical runtime verification");
#ifndef LAUNCHER_TEST
    SetEnvironmentVariableW(L"TOOLBOX_GUI_TEST", nullptr); SetEnvironmentVariableW(L"TOOLBOX_TEST_PROFILE", nullptr);
#endif
}
int Start(const std::filesystem::path& root, const std::filesystem::path& executable, const std::filesystem::path& script, const std::wstring& extra, bool node, bool wait) {
    SetMode(node);
    std::wstring command = L"\"" + executable.wstring() + L"\" \"" + script.wstring() + L"\"" + extra;
    STARTUPINFOW startup{}; startup.cb = sizeof(startup); PROCESS_INFORMATION child{};
    // Ignored for the real GUI executable; also keeps disposable console fixtures hidden.
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, root.c_str(), &startup, &child)) return Report(L"Unable to start the verified toolbox-upgrade runtime.", GetLastError());
    Handle process(child.hProcess), thread(child.hThread);
    if (wait) { if (WaitForSingleObject(process.value, 300000) != WAIT_OBJECT_0) return Report(L"Runtime preparation did not finish. Use the verified portable release to repair this installation.", ERROR_TIMEOUT); DWORD result = 1; GetExitCodeProcess(process.value, &result); if (result) return Report(L"Runtime preparation failed. Existing user files were preserved; use the verified portable release to repair this installation.", result); }
    return 0;
}
int Launch() {
    std::vector<wchar_t> module(512);
    for (;;) { const DWORD length = GetModuleFileNameW(nullptr, module.data(), static_cast<DWORD>(module.size())); if (!length) return Report(L"Unable to locate toolbox-upgrade.", GetLastError()); if (length < module.size()) { module.resize(length); break; } if (module.size() >= 32768) return Report(L"The installation path is too long.", ERROR_FILENAME_EXCED_RANGE); module.resize(module.size() * 2); }
    const auto root = std::filesystem::path(std::wstring(module.begin(), module.end())).parent_path(); const auto physical = RootPhysical(root);
    if (Exists(root / L".toolbox-update" / L"failure.json")) return Report(L"Update recovery needs attention. See .toolbox-update/failure.json and use the verified toolbox-upgrade portable repair. No game processes were stopped.", ERROR_INVALID_DATA);
    std::vector<Handle> held;
    const bool target = VerifyRuntime(root, physical, held);
    const auto targetExe = root / L"runtime" / L"electron-45.8.0-win32-x64" / L"electron.exe";
    auto executable = targetExe;
    if (!target) {
        held.clear(); const auto relative = std::filesystem::path(L"node_modules") / L"electron" / L"dist" / L"electron.exe";
        if (!Verify(root / relative, (std::filesystem::path(physical) / relative).wstring(), LegacyExeSha, LegacyExeBytes, held)) return Report(L"No verified runtime is available. Download and extract the complete verified toolbox-upgrade portable release; no global Node installation is required.", ERROR_FILE_NOT_FOUND);
        executable = root / relative;
    }
    const auto pending = root / L".toolbox-update" / L"pending.json";
    if (Exists(pending)) {
        if (!IsFile(pending)) return Report(L"Invalid update recovery metadata. Use verified portable repair.", ERROR_INVALID_DATA);
        const auto json = ReadSmall(pending);
        if (BusyProcess(PidField(json, "startupPid"), root) || BusyProcess(PidField(json, "ownerPid"), root)) return Report(L"This installation is already starting or preparing an update. Wait for the existing toolbox-upgrade window or close it before retrying. No recovery files were changed.", ERROR_BUSY);
        const auto helper = root / L".toolbox-update" / L"recovery-bootstrap.cjs", lock = root / L".toolbox-update" / L"runtime-lock.node";
        auto helperHash = HexField(json, "helperHash"), lockHash = HexField(json, "lockHash");
        const auto lower = [](std::string& value) { std::transform(value.begin(), value.end(), value.begin(), [](unsigned char c) { return static_cast<char>(c >= 'A' && c <= 'F' ? c + 32 : c); }); };
        lower(helperHash); lower(lockHash);
        // Pending state is editable data, never an authority for executable code.
        if (helperHash != RecoveryHelperSha || lockHash != RecoveryLockSha || !Verify(helper, (std::filesystem::path(physical) / L".toolbox-update" / L"recovery-bootstrap.cjs").wstring(), RecoveryHelperSha, 0, held) || !Verify(lock, (std::filesystem::path(physical) / L".toolbox-update" / L"runtime-lock.node").wstring(), RecoveryLockSha, 0, held)) return Report(L"The durable update recovery helper failed checksum validation. Use the verified portable repair.", ERROR_INVALID_DATA);
        return Start(root, executable, helper, L" --root \"" + root.wstring() + L"\" --resume --wait-pid " + std::to_wstring(GetCurrentProcessId()) + L" --launch", true, false);
    }
    const auto script = root / L"bin" / (target ? L"production-bootstrap.cjs" : L"runtime-bootstrap.cjs");
    const char* expected = target ? ProductionBootstrapSha : RuntimeBootstrapSha;
    if (!Verify(script, (std::filesystem::path(physical) / L"bin" / (target ? L"production-bootstrap.cjs" : L"runtime-bootstrap.cjs")).wstring(), expected, 0, held)) return Report(L"The verified production bootstrap is missing or changed. Use the complete verified portable release.", ERROR_INVALID_DATA);
    return Start(root, executable, script, L"", !target, !target);
}
int Run() { try { return Launch(); } catch (...) { return Report(L"Startup validation failed. Use the verified toolbox-upgrade portable release to repair this installation.", ERROR_INVALID_DATA); } }
}
#ifdef LAUNCHER_TEST
int wmain() { return Run(); }
#else
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) { return Run(); }
#endif
