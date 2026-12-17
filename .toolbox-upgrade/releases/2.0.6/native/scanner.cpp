#include <node_api.h>
#include <windows.h>
#include <tlhelp32.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <tuple>
#include <unordered_map>
#include <utility>

namespace {
struct Handle {
    HANDLE value = nullptr;
    explicit Handle(HANDLE v = nullptr) : value(v == INVALID_HANDLE_VALUE ? nullptr : v) {}
    ~Handle() { if (value) CloseHandle(value); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE release() { return std::exchange(value, nullptr); }
    explicit operator bool() const { return value != nullptr; }
};
uint64_t FileTimeValue(const FILETIME& t) { return (uint64_t(t.dwHighDateTime) << 32) | t.dwLowDateTime; }
uint64_t CreationTime(HANDLE p) {
    FILETIME created{}, exited{}, kernel{}, user{};
    return GetProcessTimes(p, &created, &exited, &kernel, &user) ? FileTimeValue(created) : 0;
}
std::wstring BaseName(const std::wstring& p) { return p.substr(p.find_last_of(L"\\/") + 1); }
std::wstring Lower(std::wstring s) {
    if (!s.empty()) CharLowerBuffW(s.data(), static_cast<DWORD>(s.size()));
    return s;
}
std::wstring FullPath(const std::wstring& p) {
    const DWORD length = GetFullPathNameW(p.c_str(), 0, nullptr, nullptr);
    if (!length || length > 32767) return {};
    std::wstring out(length, L'\0');
    const DWORD written = GetFullPathNameW(p.c_str(), length, out.data(), nullptr);
    if (!written || written >= length) return {};
    out.resize(written);
    return out;
}
HANDLE ModuleSnapshot(DWORD pid) {
    HANDLE h;
    for (int i = 0; i < 8; ++i) {
        h = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (h != INVALID_HANDLE_VALUE || GetLastError() != ERROR_BAD_LENGTH) return h;
        Sleep(1);
    }
    return INVALID_HANDLE_VALUE;
}
uintptr_t FindModule(DWORD pid, const std::wstring& name, bool full) {
    Handle snapshot(ModuleSnapshot(pid));
    if (!snapshot) return 0;
    MODULEENTRY32W entry{}; entry.dwSize = sizeof(entry);
    const auto wanted = Lower(name);
    if (Module32FirstW(snapshot.value, &entry)) do {
        const auto candidate = full ? FullPath(entry.szExePath) : std::wstring(entry.szModule);
        if (Lower(candidate) == wanted) return reinterpret_cast<uintptr_t>(entry.modBaseAddr);
    } while (Module32NextW(snapshot.value, &entry));
    return 0;
}
bool IsX64(HANDLE process) {
    USHORT processMachine = 0, nativeMachine = 0;
    return IsWow64Process2(process, &processMachine, &nativeMachine) &&
        processMachine == IMAGE_FILE_MACHINE_UNKNOWN && nativeMachine == IMAGE_FILE_MACHINE_AMD64;
}
bool IsX64DLL(const std::wstring& path) {
    Handle file(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!file) return false;
    IMAGE_DOS_HEADER dos{}; DWORD read = 0;
    if (!ReadFile(file.value, &dos, sizeof(dos), &read, nullptr) || read != sizeof(dos) ||
        dos.e_magic != IMAGE_DOS_SIGNATURE || dos.e_lfanew < sizeof(dos)) return false;
    LARGE_INTEGER offset{}; offset.QuadPart = dos.e_lfanew;
    if (!SetFilePointerEx(file.value, offset, nullptr, FILE_BEGIN)) return false;
    struct { DWORD signature; IMAGE_FILE_HEADER file; } header{};
    return ReadFile(file.value, &header, sizeof(header), &read, nullptr) && read == sizeof(header) &&
        header.signature == IMAGE_NT_SIGNATURE && header.file.Machine == IMAGE_FILE_MACHINE_AMD64 &&
        (header.file.Characteristics & IMAGE_FILE_DLL);
}

using PendingKey = std::tuple<DWORD, uint64_t, std::wstring>;
std::mutex injectionMutex;
std::set<PendingKey> pendingKeys;
std::atomic<uint32_t> pendingCount{0};
struct Pending {
    HANDLE process = nullptr, thread = nullptr;
    void* argument = nullptr;
    HMODULE module = nullptr;
    PTP_WAIT wait = nullptr;
    PendingKey key;
    ~Pending() {
        if (argument && process) VirtualFreeEx(process, argument, 0, MEM_RELEASE);
        if (thread) CloseHandle(thread);
        if (process) CloseHandle(process);
        if (wait) CloseThreadpoolWait(wait);
        if (module) FreeLibrary(module);
    }
};
void CALLBACK ReapPending(PTP_CALLBACK_INSTANCE instance, void* context, PTP_WAIT, TP_WAIT_RESULT) {
    auto* operation = static_cast<Pending*>(context);
    {
        std::lock_guard guard(injectionMutex);
        pendingKeys.erase(operation->key);
    }
    pendingCount.fetch_sub(1);
    // The argument remains valid for a timed-out loader until its thread actually ends.
    // Pin this addon until the callback has returned, even if the Node environment exited.
    HMODULE module = std::exchange(operation->module, nullptr);
    delete operation;
    FreeLibraryWhenCallbackReturns(instance, module);
}
struct Result { bool success; DWORD error; };
Result Inject(DWORD pid, const std::wstring& requested, uint64_t expectedCreation = 0) {
    std::lock_guard guard(injectionMutex);
    if (!pid || pid == GetCurrentProcessId()) return {false, ERROR_INVALID_PARAMETER};
    const auto dll = FullPath(requested);
    if (dll.empty() || !IsX64DLL(dll)) return {false, ERROR_BAD_EXE_FORMAT};
    Handle process(OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION |
        PROCESS_VM_WRITE | PROCESS_VM_READ | SYNCHRONIZE, FALSE, pid));
    if (!process) return {false, GetLastError()};
    const uint64_t creation = CreationTime(process.value);
    if (!creation || (expectedCreation && creation != expectedCreation)) return {false, ERROR_NOT_FOUND};
    if (!IsX64(process.value)) return {false, ERROR_BAD_EXE_FORMAT};
    PendingKey key(pid, creation, Lower(dll));
    if (pendingKeys.count(key)) return {false, ERROR_IO_PENDING};
    if (FindModule(pid, dll, true)) return {true, ERROR_SUCCESS};
    // A game must be restarted when switching Toolbox copies. Loading a second
    // client-interface DLL with the same name could initialize its patches twice.
    if (FindModule(pid, BaseName(dll), false)) return {false, ERROR_ALREADY_EXISTS};

    // Resolve forwarded LoadLibraryW from its real local module and the matching remote module.
    auto loader = GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "LoadLibraryW");
    HMODULE loaderModule = nullptr;
    if (!loader || !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
        GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, reinterpret_cast<LPCWSTR>(loader), &loaderModule))
        return {false, GetLastError()};
    wchar_t localName[32768];
    const DWORD localLength = GetModuleFileNameW(loaderModule, localName, 32768);
    if (!localLength || localLength >= 32768) return {false, ERROR_MOD_NOT_FOUND};
    const uintptr_t remoteBase = FindModule(pid, BaseName(std::wstring(localName, localLength)), false);
    if (!remoteBase) return {false, ERROR_MOD_NOT_FOUND};
    const uintptr_t remoteLoader = remoteBase + reinterpret_cast<uintptr_t>(loader) - reinterpret_cast<uintptr_t>(loaderModule);

    auto operation = std::make_unique<Pending>();
    operation->key = key;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        reinterpret_cast<LPCWSTR>(&ReapPending), &operation->module)) return {false, GetLastError()};
    operation->wait = CreateThreadpoolWait(ReapPending, operation.get(), nullptr);
    if (!operation->wait) return {false, GetLastError()};
    operation->process = process.release();
    const SIZE_T bytes = (dll.size() + 1) * sizeof(wchar_t);
    operation->argument = VirtualAllocEx(operation->process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!operation->argument) return {false, GetLastError()};
    SIZE_T written = 0;
    if (!WriteProcessMemory(operation->process, operation->argument, dll.c_str(), bytes, &written) || written != bytes)
        return {false, GetLastError()};
    // Allocate the tracking node before starting a remote thread: allocation failure must
    // never unwind through a live operation and free its still-in-use argument.
    pendingKeys.insert(key);
    operation->thread = CreateRemoteThread(operation->process, nullptr, 0,
        reinterpret_cast<LPTHREAD_START_ROUTINE>(remoteLoader), operation->argument, 0, nullptr);
    if (!operation->thread) { const DWORD error = GetLastError(); pendingKeys.erase(key); return {false, error}; }
    const DWORD wait = WaitForSingleObject(operation->thread, 2000);
    if (wait == WAIT_OBJECT_0) {
        // A remote HMODULE is pointer-sized; a thread exit code is only DWORD. Check the actual module.
        pendingKeys.erase(key);
        return FindModule(pid, dll, true) ? Result{true, ERROR_SUCCESS} : Result{false, ERROR_DLL_INIT_FAILED};
    }
    // Never free a loader's parameter while its remote thread may still be reading it.
    pendingCount.fetch_add(1);
    Pending* pending = operation.release();
    SetThreadpoolWait(pending->wait, pending->thread, nullptr);
    return {false, static_cast<DWORD>(wait == WAIT_TIMEOUT ? ERROR_TIMEOUT : ERROR_GEN_FAILURE)};
}

struct Listener {
    std::wstring executable, dll32, dll64;
    std::atomic<uint32_t> interval{5};
    std::atomic<bool> running{false}, stopping{false};
    std::atomic<uint64_t> scans{0}, attempts{0}, successes{0};
    std::atomic<DWORD> lastError{0};
    std::mutex waitMutex;
    std::condition_variable wake;
    std::thread worker;
    bool environmentClosing = false;
    struct Attempt { uint64_t creation = 0, next = 0; bool done = false; uint32_t delay = 100; };
    std::unordered_map<DWORD, Attempt> seen;

    void Scan() {
        ++scans;
        Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
        if (!snapshot) { lastError = GetLastError(); return; }
        std::set<DWORD> present;
        PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot.value, &entry)) do {
            if (stopping.load()) break;
            if (_wcsicmp(entry.szExeFile, executable.c_str()) != 0) continue;
            present.insert(entry.th32ProcessID);
            Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID));
            if (!process) { lastError = GetLastError(); continue; }
            // A snapshot PID can be reused before OpenProcess. Verify the identity from
            // the held handle, rather than trusting a stale snapshot's file name.
            wchar_t image[32768]; DWORD imageLength = 32768;
            if (!QueryFullProcessImageNameW(process.value, 0, image, &imageLength) ||
                _wcsicmp(BaseName(std::wstring(image, imageLength)).c_str(), executable.c_str()) != 0) continue;
            const uint64_t creation = CreationTime(process.value);
            if (!creation) { lastError = GetLastError(); continue; }
            auto& attempt = seen[entry.th32ProcessID];
            if (attempt.creation != creation) attempt = Attempt{creation};
            const uint64_t now = GetTickCount64();
            if (attempt.done || now < attempt.next) continue;
            if (!IsX64(process.value)) {
                lastError = ERROR_BAD_EXE_FORMAT;
                attempt.next = now + 5000;
                continue;
            }
            ++attempts;
            const auto result = Inject(entry.th32ProcessID, dll64, creation);
            lastError = result.error;
            if (result.success) { attempt.done = true; ++successes; }
            else {
                attempt.next = GetTickCount64() + attempt.delay;
                attempt.delay = std::min<uint32_t>(5000, attempt.delay * 2);
            }
        } while (Process32NextW(snapshot.value, &entry));
        for (auto i = seen.begin(); i != seen.end();) {
            if (!present.count(i->first)) i = seen.erase(i); else ++i;
        }
    }
    bool Start() {
        if (running.exchange(true)) return false;
        stopping = false;
        seen.clear();
        try {
            worker = std::thread([this] {
                try {
                    while (!stopping.load()) {
                        Scan();
                        std::unique_lock lock(waitMutex);
                        if (!stopping.load()) wake.wait_for(lock, std::chrono::milliseconds(std::max(1u, interval.load())));
                    }
                } catch (...) { lastError = ERROR_UNHANDLED_EXCEPTION; }
                // running remains true until Stop joins the finished thread.
            });
        } catch (...) { running = false; throw; }
        return true;
    }
    bool Stop() {
        if (!running.load()) return false;
        { std::lock_guard guard(waitMutex); stopping = true; }
        wake.notify_all();
        if (worker.joinable()) worker.join();
        running = false;
        seen.clear();
        return true;
    }
    ~Listener() { Stop(); }
};
std::mutex instancesMutex;
std::set<void*> instances;
void Cleanup(void* data) { auto* listener = static_cast<Listener*>(data); listener->environmentClosing = true; listener->Stop(); }
void Finalize(napi_env env, void* data, void*) {
    auto* listener = static_cast<Listener*>(data);
    if (!listener->environmentClosing) napi_remove_env_cleanup_hook(env, Cleanup, listener);
    { std::lock_guard guard(instancesMutex); instances.erase(data); }
    delete listener;
}
napi_value Error(napi_env env, const char* message) { napi_throw_type_error(env, nullptr, message); return nullptr; }
bool String(napi_env env, napi_value value, std::wstring& out) {
    napi_valuetype type;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
    size_t length;
    if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok || !length || length > 32766) return false;
    std::u16string text(length + 1, u'\0');
    if (napi_get_value_string_utf16(env, value, text.data(), text.size(), &length) != napi_ok) return false;
    if (std::find(text.begin(), text.begin() + length, u'\0') != text.begin() + length) return false;
    out.assign(reinterpret_cast<const wchar_t*>(text.data()), length);
    return true;
}
bool Uint(napi_env env, napi_value value, uint32_t& number) {
    double n;
    if (napi_get_value_double(env, value, &n) != napi_ok || !std::isfinite(n) || n < 0 || n > UINT32_MAX || std::floor(n) != n) return false;
    number = static_cast<uint32_t>(n); return true;
}
napi_value Bool(napi_env env, bool value) { napi_value out; napi_get_boolean(env, value, &out); return out; }
napi_value New(napi_env env, napi_callback_info info) {
    size_t count = 5; napi_value args[5], self, target;
    if (napi_get_cb_info(env, info, &count, args, &self, nullptr) != napi_ok ||
        napi_get_new_target(env, info, &target) != napi_ok || !target) return Error(env, "ProcessListener must be constructed with new");
    if (count != 3 && count != 4) return Error(env, "Expected executable, 32-bit DLL, 64-bit DLL, and optional interval");
    auto listener = std::make_unique<Listener>();
    if (!String(env, args[0], listener->executable) || !String(env, args[1], listener->dll32) || !String(env, args[2], listener->dll64))
        return Error(env, "Executable and DLL paths must be nonempty strings without NUL characters");
    if (BaseName(listener->executable) != listener->executable) return Error(env, "Executable must be a file name");
    uint32_t interval = 5;
    if (count == 4 && !Uint(env, args[3], interval)) return Error(env, "Interval must be an unsigned 32-bit integer");
    listener->interval = interval;
    { std::lock_guard guard(instancesMutex); instances.insert(listener.get()); }
    if (napi_add_env_cleanup_hook(env, Cleanup, listener.get()) != napi_ok) {
        { std::lock_guard guard(instancesMutex); instances.erase(listener.get()); }
        return Error(env, "Unable to register scanner cleanup");
    }
    if (napi_wrap(env, self, listener.get(), Finalize, nullptr, nullptr) != napi_ok) {
        napi_remove_env_cleanup_hook(env, Cleanup, listener.get());
        { std::lock_guard guard(instancesMutex); instances.erase(listener.get()); }
        return Error(env, "Unable to initialize scanner");
    }
    listener.release(); return self;
}
Listener* Receiver(napi_env env, napi_callback_info info, size_t& count, napi_value* args) {
    napi_value self; void* data = nullptr;
    if (napi_get_cb_info(env, info, &count, args, &self, nullptr) != napi_ok ||
        napi_unwrap(env, self, &data) != napi_ok || !data) {
        Error(env, "Invalid ProcessListener receiver"); return nullptr;
    }
    { std::lock_guard guard(instancesMutex); if (!instances.count(data)) { Error(env, "Invalid ProcessListener receiver"); return nullptr; } }
    return static_cast<Listener*>(data);
}
napi_value Start(napi_env env, napi_callback_info info) {
    size_t count = 0; auto* listener = Receiver(env, info, count, nullptr); if (!listener) return nullptr;
    try { return Bool(env, listener->Start()); }
    catch (...) { napi_throw_error(env, nullptr, "Unable to start scanner thread"); return nullptr; }
}
napi_value Stop(napi_env env, napi_callback_info info) {
    size_t count = 0; auto* listener = Receiver(env, info, count, nullptr); return listener ? Bool(env, listener->Stop()) : nullptr;
}
napi_value SetInterval(napi_env env, napi_callback_info info) {
    size_t count = 2; napi_value args[2]; auto* listener = Receiver(env, info, count, args); if (!listener) return nullptr;
    uint32_t interval;
    if (count != 1 || !Uint(env, args[0], interval)) return Error(env, "Interval must be an unsigned 32-bit integer");
    { std::lock_guard guard(listener->waitMutex); listener->interval = interval; }
    listener->wake.notify_all(); napi_value out; napi_get_undefined(env, &out); return out;
}
napi_value InjectMethod(napi_env env, napi_callback_info info) {
    size_t count = 3; napi_value args[3]; auto* listener = Receiver(env, info, count, args); if (!listener) return nullptr;
    uint32_t pid; std::wstring dll;
    if (count != 2 || !Uint(env, args[0], pid) || !String(env, args[1], dll)) return Error(env, "Expected an unsigned process ID and nonempty DLL path");
    try { const auto result = Inject(pid, dll); listener->lastError = result.error; return Bool(env, result.success); }
    catch (...) { napi_throw_error(env, nullptr, "Scanner injection failed to allocate resources"); return nullptr; }
}
napi_value Status(napi_env env, napi_callback_info info) {
    size_t count = 0; auto* listener = Receiver(env, info, count, nullptr); if (!listener) return nullptr;
    napi_value out; napi_create_object(env, &out);
    napi_set_named_property(env, out, "running", Bool(env, listener->running));
    DWORD handles = 0; GetProcessHandleCount(GetCurrentProcess(), &handles);
    const std::pair<const char*, double> fields[] = {{"scans", double(listener->scans)}, {"attempts", double(listener->attempts)},
        {"successes", double(listener->successes)}, {"lastError", double(listener->lastError)}, {"pendingLoads", double(pendingCount.load())}, {"processHandles", double(handles)}};
    for (const auto& field : fields) { napi_value value; napi_create_double(env, field.second, &value); napi_set_named_property(env, out, field.first, value); }
    return out;
}
template<napi_value (*Callback)(napi_env, napi_callback_info)>
napi_value Safe(napi_env env, napi_callback_info info) {
    try { return Callback(env, info); }
    catch (...) { napi_throw_error(env, nullptr, "Scanner could not allocate native resources"); return nullptr; }
}
}
napi_value Init(napi_env env, napi_value) {
    napi_value constructor;
    napi_property_descriptor methods[] = {
        {"start", nullptr, Safe<Start>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, Safe<Stop>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"setInterval", nullptr, Safe<SetInterval>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"inject", nullptr, Safe<InjectMethod>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getStatus", nullptr, Safe<Status>, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    if (napi_define_class(env, "ProcessListener", NAPI_AUTO_LENGTH, Safe<New>, nullptr, 5, methods, &constructor) != napi_ok) return nullptr;
    return constructor;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
