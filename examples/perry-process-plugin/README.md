# Perry process plugin example

TypeScript plugin that compiles with [PerryTS](https://github.com/PerryTS/perry) into a TikTools `runtime: "process"` executable. The host launches that binary and exchanges length-prefixed JSON on stdin/stdout. This is separate from `@tiktools/plugin-sdk`, which targets the `napi-vm` QuickJS guest.

The reusable adapter lives in [`src/process-runtime.ts`](src/process-runtime.ts): frame codec, `TIKTOOLS_PLUGIN_*` environment, stderr logging, and `host.call` over the loopback socket.

## Requirements

- Perry 0.5.1665 (`npm install -g @perryts/perry@0.5.1665`)
- A C linker (`clang` or `cc`)
- Python 3.9+ for the protocol test

## Build

From this directory:

```bash
mkdir -p dist
perry compile src/index.ts -o dist/perry-process-plugin
```

On Windows the output name needs the `.exe` suffix, and a manually staged manifest `entry` must match that file name.

Pin the CPU baseline when the binary will run on another machine:

```bash
perry compile src/index.ts -o dist/perry-process-plugin --march x86-64-v2
```

A hello-world Perry binary can be tens of kilobytes. This plugin links `node:fs` and `node:net`, so the Linux x86-64 build is on the order of 12 MB. That is expected: the runtime and the socket extension are linked into the executable.

## Protocol rules

- Speak only framed JSON on stdout. The adapter writes a 4-byte little-endian length plus the payload.
- Send every diagnostic line to stderr with `log()` from the adapter. `console.log` writes to stdout and breaks the frame stream.
- Read identity and paths from `TIKTOOLS_PLUGIN_ID`, `TIKTOOLS_PLUGIN_VERSION`, `TIKTOOLS_PLUGIN_DIRECTORY`, `TIKTOOLS_PLUGIN_DATA_DIR` and `TIKTOOLS_PLUGIN_STORAGE_FILE`.
- Reverse calls use `hostRemoteExecute`. The host supplies `TIKTOOLS_PLUGIN_HOST_CALL_ADDR` and `TIKTOOLS_PLUGIN_HOST_CALL_TOKEN`. The first frame on that socket is the token as a JSON string; later frames are `host.call` requests.
- The process keeps the operating-system permissions of the user. It is crash-isolated, not a `napi-vm` sandbox.

The example handles `action`, `poll`, `enrich` and `event`. `perry.host-status` performs one `host.call` for `remote.host.status` and returns the host result.

## Test

```bash
mkdir -p dist
perry compile src/index.ts -o dist/perry-process-plugin
python3 tests/protocol.py
```

The test starts a loopback host, checks the manifest, and drives framing, `action`, `poll`, `enrich`, `event` and a `host.call` round-trip. It also asserts that stdout contains only frames and that logs landed on stderr.

## Caveats

- Perry 0.5.1665 is the release used to verify this example. Later Perry versions may change Node compatibility.
- `--output-type dylib` produces Perry's own plugin ABI (`plugin_activate`), not TikTools `tiktools_plugin_init`. Use a process executable for this contract.
- `@tiktools/plugin-sdk` `definePlugin` is the `napi-vm` entry. Compiling that module with Perry yields a native binary, which the process loader will not treat as a QuickJS guest.
- Build one binary per target (`linux-x64-gnu`, `win32-x64-msvc`, `darwin-arm64-darwin`, and so on). The process loader rejects `.js` and `.ts` entries.
