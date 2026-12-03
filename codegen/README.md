# Proto Lua Code Generator

`generate_proto_lua.js` reads the `.proto` files under `protocol/`, generates LuaCATS/EmmyLua
type annotations, and writes them to `bin/lua/ProtoLua/` for Lua editor autocompletion,
type checking, and runtime `require` usage.

## Features

- Parses `message`, `enum`, nested types, `oneof`, `repeated`, `map`, field comments, and trailing comments
- Generates one `ProtoLua<filename>.lua` per `.proto` file
- In directory mode, additionally generates `ProtoLuaImport.lua`, which automatically `require`s all modules containing enums
- Maps 64-bit integers (`int64`/`uint64`/`sint64`/`fixed64`/`sfixed64`) to Lua `string`, matching the runtime conversion in `lua_plugin.cpp`
- No third-party npm dependencies — only Node.js is required

## Usage

Run from the project root:

```bash
# Recommended: generate via the root Makefile
make proto

# Direct invocation: directory mode
node ./codegen/generate_proto_lua.js ./protocol ./bin/lua/ProtoLua

# Single-file mode (does not update ProtoLuaImport.lua)
node ./codegen/generate_proto_lua.js ./protocol/proto_example.proto ./bin/lua/ProtoLua

# With no arguments, default paths are used (relative to the project root)
node ./codegen/generate_proto_lua.js
```

Argument format:

```text
node codegen/generate_proto_lua.js [<proto file or directory> [<output directory>]]
```

- No arguments: input is `protocol/`, output is `bin/lua/ProtoLua/`
- Only an input path: output is still `bin/lua/ProtoLua/`
- Two arguments: input and output directories, respectively
- More than two arguments: exits with an error

Default paths are resolved relative to the script's own directory (the `codegen/` directory at the project root);
explicitly provided relative paths are resolved relative to the current working directory.

## Output Files

| File | Description |
| --- | --- |
| `ProtoLua<filename>.lua` | LuaCATS type definitions for each `.proto` file |
| `ProtoLuaImport.lua` | Generated in directory mode; lists the enum modules that need to be `require`d |

For example, `protocol/proto_message_head.proto` generates `bin/lua/ProtoLua/ProtoLuaMessageHead.lua`.

The output directory is created automatically if it does not exist. Generated files under
`bin/lua/ProtoLua/` are ignored by `.gitignore` — do not edit them by hand; after changing a
`.proto` file, simply re-run `make proto`.

## Relationship to Other Build Scripts

- The `proto` target of the root `Makefile` invokes this script
- `build.sh` and the `Dockerfile` trigger code generation via `make proto`
- `codegen/proto_codegen_test.proto` is a test case for the parsing/generation logic, covering
  comments, nested types, enums, `oneof`, `repeated`, `map`, cross-file types, and other branches

## Notes

- `map<K, V>` currently generates type annotations only; `lua_plugin.cpp` does not yet have runtime
  support for maps, and a warning is emitted during generation
- Single-file mode does not update `ProtoLuaImport.lua`; use directory mode or `make proto` when you
  need it updated
- Comments are emitted in LuaCATS `---` form; comments on a `oneof` declaration are attached before
  the first field of that `oneof`
- The script also exports functions such as `tokenizeProto`, `parseProto`, and `generateLuaClasses`
  for testing or reuse
