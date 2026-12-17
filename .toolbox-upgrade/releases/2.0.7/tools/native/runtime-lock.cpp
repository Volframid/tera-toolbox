#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <node_api.h>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <cstdio>

namespace {
struct Lease;
struct State { bool closing = false; std::map<std::wstring, std::shared_ptr<Lease>> held; };
std::mutex registryMutex;
// Per DLL image. The transaction engine permits one verified image per process.
std::map<std::wstring, DWORD> registry;
struct Lease {
    std::wstring name; HANDLE handle = nullptr; DWORD owner = 0; std::weak_ptr<State> state;
    ~Lease() { if (handle) { if (GetCurrentThreadId() == owner) ReleaseMutex(handle); CloseHandle(handle); } }
};
struct StateHolder { std::shared_ptr<State> state; };
struct LeaseHolder { std::shared_ptr<Lease> lease; };
napi_value Error(napi_env env, const char* message) { napi_throw_error(env, "ERR_TOOLBOX_INSTALL_LOCK", message); return nullptr; }
bool ReleaseNative(const std::shared_ptr<Lease>& lease) {
    if (!lease->handle) return false;
    if (lease->owner != GetCurrentThreadId()) throw std::runtime_error("Installation lock must be released by its owner thread");
    if (!ReleaseMutex(lease->handle)) throw std::runtime_error("Unable to release installation mutex");
    CloseHandle(lease->handle); lease->handle = nullptr;
    { std::lock_guard<std::mutex> guard(registryMutex); registry.erase(lease->name); }
    if (const auto state = lease->state.lock()) state->held.erase(lease->name);
    return true;
}
void FinalizeLease(napi_env, void* data, void*) { delete static_cast<LeaseHolder*>(data); }
void Cleanup(void* data) {
    auto* holder = static_cast<StateHolder*>(data); holder->state->closing = true;
    while (!holder->state->held.empty()) {
        const auto lease = holder->state->held.begin()->second;
        try { ReleaseNative(lease); }
        catch (...) { std::fputs("toolbox-upgrade: installation mutex cleanup failed\n", stderr); holder->state->held.erase(lease->name); }
    }
    delete holder;
}
napi_value Release(napi_env env, napi_callback_info info) {
    try {
        napi_value self; void* data = nullptr; size_t argc = 0;
        if (napi_get_cb_info(env, info, &argc, nullptr, &self, &data) != napi_ok) return Error(env, "Invalid installation lock receiver");
        void* wrapped = nullptr;
        if (napi_unwrap(env, self, &wrapped) != napi_ok || wrapped != data) { napi_throw_type_error(env, nullptr, "Invalid installation lock receiver"); return nullptr; }
        napi_value result; const bool released = ReleaseNative(static_cast<LeaseHolder*>(data)->lease);
        if (napi_get_boolean(env, released, &result) != napi_ok) return Error(env, "Unable to return installation lock status");
        return result;
    } catch (const std::exception& error) { return Error(env, error.what()); }
    catch (...) { return Error(env, "Installation lock release failed"); }
}
napi_value TryAcquire(napi_env env, napi_callback_info info) {
    std::shared_ptr<Lease> acquired;
    try {
        napi_value args[1]; size_t argc = 1; void* data = nullptr;
        if (napi_get_cb_info(env, info, &argc, args, nullptr, &data) != napi_ok || argc != 1) return Error(env, "Installation mutex name is required");
        auto state = static_cast<StateHolder*>(data)->state;
        if (state->closing) return Error(env, "Installation lock environment is closing");
        char text[128]; size_t length = 0;
        if (napi_get_value_string_utf8(env, args[0], text, sizeof(text), &length) != napi_ok) { napi_throw_type_error(env, nullptr, "Installation mutex name must be a string"); return nullptr; }
        const std::string name(text, length), prefix = "Global\\toolbox-upgrade-";
        if (name.size() != prefix.size() + 64 || name.compare(0, prefix.size(), prefix) != 0 || name.find_first_not_of("0123456789abcdef", prefix.size()) != std::string::npos) return Error(env, "Invalid canonical installation mutex name");
        const std::wstring wide(name.begin(), name.end());
        napi_value none; if (napi_get_null(env, &none) != napi_ok) return Error(env, "Unable to create lock result");
        {
            std::lock_guard<std::mutex> guard(registryMutex);
            if (registry.find(wide) != registry.end()) return none; // Windows mutexes themselves allow same-thread reentry.
            HANDLE handle = CreateMutexW(nullptr, FALSE, wide.c_str());
            if (!handle) return Error(env, "Unable to open installation mutex (access denied or Windows error)");
            const DWORD wait = WaitForSingleObject(handle, 0);
            if (wait == WAIT_TIMEOUT) { CloseHandle(handle); return none; }
            if (wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED) { CloseHandle(handle); return Error(env, "Unable to acquire installation mutex"); }
            try {
                acquired = std::make_shared<Lease>(); acquired->name = wide; acquired->owner = GetCurrentThreadId(); acquired->state = state;
                registry.emplace(wide, acquired->owner); state->held.emplace(wide, acquired);
                acquired->handle = handle;
            } catch (...) { registry.erase(wide); ReleaseMutex(handle); CloseHandle(handle); throw; }
        }
        napi_value object, method;
        if (napi_create_object(env, &object) != napi_ok) { ReleaseNative(acquired); return Error(env, "Unable to create installation lock lease"); }
        auto holder = std::make_unique<LeaseHolder>(); holder->lease = acquired;
        if (napi_wrap(env, object, holder.get(), FinalizeLease, nullptr, nullptr) != napi_ok) { ReleaseNative(acquired); return Error(env, "Unable to wrap installation lock lease"); }
        LeaseHolder* wrapped = holder.release();
        if (napi_create_function(env, "release", NAPI_AUTO_LENGTH, Release, wrapped, &method) != napi_ok || napi_set_named_property(env, object, "release", method) != napi_ok) { ReleaseNative(acquired); return Error(env, "Unable to create installation lock release method"); }
        return object;
    } catch (const std::exception& error) { if (acquired && acquired->handle) { try { ReleaseNative(acquired); } catch (...) {} } return Error(env, error.what()); }
    catch (...) { if (acquired && acquired->handle) { try { ReleaseNative(acquired); } catch (...) {} } return Error(env, "Installation mutex acquisition failed"); }
}
napi_value IsElevated(napi_env env, napi_callback_info) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return Error(env, "Unable to query process elevation");
    TOKEN_ELEVATION elevation{}; DWORD length = 0;
    const BOOL ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &length);
    CloseHandle(token);
    if (!ok || length != sizeof(elevation)) return Error(env, "Unable to read process elevation");
    napi_value result;
    if (napi_get_boolean(env, elevation.TokenIsElevated != 0, &result) != napi_ok) return Error(env, "Unable to return process elevation");
    return result;
}
napi_value Init(napi_env env, napi_value exports) {
    try {
        auto holder = std::make_unique<StateHolder>(); holder->state = std::make_shared<State>();
        if (napi_add_env_cleanup_hook(env, Cleanup, holder.get()) != napi_ok) return Error(env, "Unable to register installation lock cleanup");
        StateHolder* state = holder.release(); napi_value fn;
        if (napi_create_function(env, "tryAcquire", NAPI_AUTO_LENGTH, TryAcquire, state, &fn) != napi_ok || napi_set_named_property(env, exports, "tryAcquire", fn) != napi_ok) return Error(env, "Unable to register installation lock helper");
        if (napi_create_function(env, "isElevated", NAPI_AUTO_LENGTH, IsElevated, nullptr, &fn) != napi_ok || napi_set_named_property(env, exports, "isElevated", fn) != napi_ok) return Error(env, "Unable to register process elevation query");
        return exports;
    } catch (...) { return Error(env, "Unable to initialize installation lock helper"); }
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
}
