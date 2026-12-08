# Native source and build requirements

The scanner compatibility implementation, CPU detector and both cipher implementations are supplied here. Original cipher credits and license are preserved in the sources and `crypto-LICENSE`. The administrative launcher and installation mutex sources are under `tools/native/`.

Use an existing Windows x64 MSVC/Windows SDK developer environment and the official **Electron 45.6.1** headers and x64 `node.lib`. No build tool or header is downloaded by these scripts. Runtime binaries are not system Node.js headers.

`tools/build-native.cjs` builds the launcher or N-API installation mutex into an explicit output directory. `tools/build-compatibility.cmd` builds the scanner, CPU detector and cipher implementations. Run its command from an x64 Native Tools command prompt, passing the existing Electron headers directory and an empty output directory. Outputs are development artifacts and are never installed automatically.

The CPU detector, scanner, mutex and generic cipher must use the baseline x64 instruction set. Only `crypto-fast.cpp` is built with AVX2/BMI2 optimization flags. The JavaScript loader checks CPU and operating system support before selecting that optimized cipher. Do not remove its fallback or integrity checks.

Compiler, SDK, Electron headers, flags and source changes can change binary hashes. A rebuild requires repeating native compatibility, cipher vector and CPU/ISA reviews, then updating the reviewed integrity pins consistently. A successful compilation alone does not authorize replacing a published binary or establish live game compatibility. Builds are not claimed to be byte-identical across compiler versions.

The existing client-interface DLL is distributed unchanged with its original notices under `node_modules/tera-client-interface/third party licenses`. Its source was not recovered or invented as part of the scanner compatibility implementation.
