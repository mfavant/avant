# AGENTS.md

Guidance for agents working in this repo. Only what is easy to miss or to guess wrong; `README.md` and `install_third_party_example.md` hold longer detail.

## Project

Modular C++20 network messaging framework: HTTP(S), WebSocket, TCP/UDP stream (Protobuf), IPC (TCP Protobuf). Linux (x86-64/ARM64) + macOS (Apple Silicon). Each thread (main, worker, other) runs an isolated Lua VM (Lua 5.5 or LuaJIT, chosen at build time) with hot-reload via SIGUSR1.

## Build

Order matters. Generated code must exist before CMake runs.

```bash
cd protocol && make                    # protoc -> protocol/proto_res/*.pb.{cc,h}
cd ..
# Only for -DAVANT_JIT_VERSION=ON: build LuaJIT first
cd external/LuaJIT-2.1
make clean && make -j                  # macOS: prefix with env MACOSX_DEPLOYMENT_TARGET=$(sw_vers -productVersion)
cd ../..
mkdir -p build && cd build && rm -rf *
cmake -DAVANT_JIT_VERSION=ON ..       # or OFF
make -j
```

- `build.sh` runs the full flow but hardcodes `-DAVANT_JIT_VERSION=ON` and builds LuaJIT first. `clean.sh` removes `build/` and `bin/avant`.
- Binary is output to `bin/avant`; `external/` shared libs are built into `build/external/`.
- **CMake compiles with `-Wall -Werror`** — new warnings break the build. Fix warnings rather than suppressing them.
- **`AVANT_JIT_VERSION` is a CMake option (default `OFF`) that becomes a C/C++ macro** (`AVANT_JIT_VERSION` / `AVANT_NO_JIT_VERSION`). Toggling it requires re-running `cmake`; a plain `make` after editing source won't flip it. Lua 5.5 and LuaJIT are mutually exclusive builds — LuaJIT (Lua 5.1 semantics, different integer storage) can change script behavior.
- CMake `GLOB`s `src/**/*.cpp` and `protocol/*.pb.cc` without `CONFIGURE_DEPENDS`. **New `.cpp` files are not picked up until you re-run `cmake`.**

### Dependencies (non-obvious)

- **macOS**: protobuf requires Abseil — CMake does `find_package(absl REQUIRED)` on Apple and links several `absl::` targets. Build abseil with `-DCMAKE_POSITION_INDEPENDENT_CODE=ON`.
- CMake enforces Protobuf ≥3.0 and OpenSSL ≥1.1. Node is needed for Lua codegen. Custom install paths go through `-DPROTOBUF_ROOT_DIR`, `-Dabsl_DIR`, `-DOPENSSL_ROOT_DIR` (see `install_third_party_example.md`).
- `external/avant-redis`, `avant-sql`, `avant-libengine` exist but are **not** wired into `external/CMakeLists.txt` — do not assume they link.

## Lua codegen (regenerate after `.proto` changes)

```bash
make proto      # root Makefile: node ./codegen/generate_proto_lua.js ./protocol ./bin/lua/ProtoLua
```

Only regenerates the gitignored `bin/lua/ProtoLua/*.lua` (including `ProtoLuaImport.lua` in directory mode). Hand-editing those files is futile — fix the `.proto` and re-run `make proto`. See `codegen/README.md`.

## Running

```bash
cd bin && ./avant
```

- SIGINT/SIGTERM = graceful shutdown; **SIGUSR1 = Lua hot-reload** (no restart). SIGPIPE/SIGCHLD are ignored at startup.
- Config is `bin/config/main.ini` (`[server]`, `[ipc]`, `[client]`); only **one** `task_type` (`HTTP_TASK`/`STREAM_TASK`/`WEBSOCKET_TASK`) is active at a time. `[server]` also sets the UDP server via `other_udp_svr_ip`/`other_udp_svr_port`/`other_udp_svr_max_loop`.
- IPC config is `bin/config/ipc.json`; IPC is one-way, client-initiated TCP with app-id auth (`protocol/proto_ipc_stream.proto`).

## Testing

No framework, no `make test`, no CI test job, and tests are not in CMake. `test/*.test.cpp` are compiled by hand; most files carry their exact `g++` command in a header comment (some also document ASan/UBSan variants) — read the first lines of the test instead of guessing flags. Examples:

```bash
g++ -std=c++20 test/json.test.cpp external/avant-json/json.cpp external/avant-json/parser.cpp -o test/json.exe && ./test/json.exe
g++ -std=c++20 test/timer.test.cpp external/avant-timer/timer.cpp external/avant-timer/timer_manager.cpp -o test/timer.exe -I"src/" -lpthread && ./test/timer.exe
```

Other `.test.cpp` files (`buffer`, `fifo`, `inifile`, `log`, `object_pool`, `shm`, `xml`, `udp_client`, `udp_server`) follow the same pattern; the UDP tests talk to `127.0.0.1:20027` (start the server test before the client test). `test/main.cpp` and `test/node_http_server.js` are support files, not tests.

## Architecture (non-obvious)

- **Threading**: the main thread accepts connections and owns IPC forwarding between workers and the center; each worker has its own `event_poller` + connection set + isolated Lua VM; the "other" thread handles UDP. The event loop is `epoll` (Linux) / `kqueue` (macOS) via `avant::event::event_poller`.
- **Lua entry**: `bin/lua/Init.lua` sets `package.path` for subdirs (`Msg/`, `Time/`, `Numeric/`, `Algorithm/`, `Debug/`, `ProtoLua/`) and dispatches to `Main.lua` / `Worker.lua` / `Other.lua`. Lifecycle hooks: `On{Main,Worker,Other}{Init,Tick,Stop,Reload}` — the `Reload` hooks are what SIGUSR1 drives.
- **Protocol buffers**: the 8 `.proto` files in `protocol/` (`proto_cmd`, `proto_err_code`, `proto_example`, `proto_ipc_stream`, `proto_lua`, `proto_message_head`, `proto_tunnel`, `proto_udp`) are compiled into `protocol/proto_res/` and linked into the binary.
- **Code layout**: connection contexts in `src/connection/` (`http_ctx`, `stream_ctx`, `websocket_ctx`, `ipc_stream_ctx`, over `base_ctx`); app handlers in `src/app/` (`http_app`, `stream_app`, `websocket_app`, `other_app`, `lua_plugin`); signal/lifecycle hooks in `src/hooks/`; worker tunnel IDs in `src/global/tunnel_id.cpp/h`.

## Conventions

- Naming: constants `ALL_CAPS`, globals `g_` prefix (e.g. `g_system` in `src/main.cpp`).
- `.luarc.json` ignores `src/`, `protocol/`, `build/`, `client/`, `external/`, `test/` from Lua tooling — those are not Lua sources.
- CI is Docker-image-only (`.github/workflows/docker-image*.yml`); the `Dockerfile` builds both JIT=ON and OFF variants.
- Clients live in `client/` (`cpp`, `websocket`, `javascript` with npm `ws`+`protobufjs`, `go`).