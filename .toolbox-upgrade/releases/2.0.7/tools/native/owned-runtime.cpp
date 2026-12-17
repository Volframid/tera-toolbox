#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cwchar>
#include <string>
int wmain(int argc, wchar_t** argv) {
    wchar_t output[32768], cwd[32768], mode[16];
    if (!GetEnvironmentVariableW(L"CEM_OWNED_LAUNCH_RECORD", output, 32768)) return 2;
    GetCurrentDirectoryW(32768, cwd);
    const DWORD inherited = GetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", mode, 16);
    std::wstring record = L"argc=" + std::to_wstring(argc) + L"\ncwd=" + cwd + L"\nnodeMode=" + std::to_wstring(inherited) + L"\n";
    for (int i = 0; i < argc; ++i) record += L"arg" + std::to_wstring(i) + L"=" + argv[i] + L"\n";
    HANDLE file = CreateFileW(output, GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return 3;
    // Explicit UTF-16LE bytes, independent of the C runtime's locale/stream mode.
    const DWORD bytes = static_cast<DWORD>(record.size() * sizeof(wchar_t)); DWORD written = 0;
    const BOOL ok = WriteFile(file, record.data(), bytes, &written, nullptr);
    CloseHandle(file);
    wchar_t hold[16];
    if (GetEnvironmentVariableW(L"TOOLBOX_OWNED_HOLD_MS", hold, 16)) { const unsigned long delay = wcstoul(hold, nullptr, 10); if (delay <= 60000) Sleep(delay); }
    return ok && written == bytes ? 0 : 4;
}
