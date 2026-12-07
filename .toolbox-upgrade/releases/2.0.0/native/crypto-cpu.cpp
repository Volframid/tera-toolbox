#include <node_api.h>
#include <intrin.h>
#include <cstdint>

// Baseline x64 code: never compile this detector with /arch:AVX2.
// XGETBV itself is executed only when the CPU and OS advertise XSAVE support.
static napi_value Init(napi_env env, napi_value exports) {
    int registers[4] = {};
    __cpuid(registers, 0);
    const unsigned int maxLeaf = static_cast<unsigned int>(registers[0]);
    bool xsave = false, osxsave = false, avx = false, avx2 = false, bmi2 = false, osAvx = false;
    if (maxLeaf >= 1) {
        __cpuidex(registers, 1, 0);
        const unsigned int ecx = static_cast<unsigned int>(registers[2]);
        xsave = (ecx & (1u << 26)) != 0;
        osxsave = (ecx & (1u << 27)) != 0;
        avx = (ecx & (1u << 28)) != 0;
        if (xsave && osxsave && avx)
            osAvx = (_xgetbv(0) & 6u) == 6u; // XMM and YMM state are enabled by the OS.
    }
    if (maxLeaf >= 7) {
        __cpuidex(registers, 7, 0);
        const unsigned int ebx = static_cast<unsigned int>(registers[1]);
        avx2 = (ebx & (1u << 5)) != 0;
        bmi2 = (ebx & (1u << 8)) != 0;
    }
    const char* names[] = { "xsave", "osxsave", "avx", "avx2", "bmi2", "osAvx" };
    const bool values[] = { xsave, osxsave, avx, avx2, bmi2, osAvx };
    for (unsigned int i = 0; i < 6; ++i) {
        napi_value value;
        if (napi_get_boolean(env, values[i], &value) != napi_ok ||
            napi_set_named_property(env, exports, names[i], value) != napi_ok) {
            napi_throw_error(env, nullptr, "tera-network-crypto: CPU feature detection failed");
            return nullptr;
        }
    }
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
