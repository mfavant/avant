# Proto Lua 代码生成器

`generate_proto_lua.js` 读取 `protocol/` 下的 `.proto` 文件，生成 LuaCATS/EmmyLua
类型注解，输出到 `bin/lua/ProtoLua/`，供 Lua 编辑器补全、类型检查和运行时 `require` 使用。

## 功能

- 解析 `message`、`enum`、嵌套类型、`oneof`、`repeated`、`map`、字段注释和尾随注释
- 每个 `.proto` 文件生成一个 `ProtoLua<文件名>.lua`
- 目录模式下额外生成 `ProtoLuaImport.lua`，自动 `require` 所有包含枚举的模块
- 64 位整数（`int64`/`uint64`/`sint64`/`fixed64`/`sfixed64`）映射为 Lua `string`，与 `lua_plugin.cpp` 的运行时转换保持一致
- 无第三方 npm 依赖，只需要 Node.js

## 使用方法

在项目根目录执行：

```bash
# 推荐：通过根目录 Makefile 生成
make proto

# 直接调用：目录模式
node ./tools/generate_proto_lua.js ./protocol ./bin/lua/ProtoLua

# 单文件模式（不会更新 ProtoLuaImport.lua）
node ./tools/generate_proto_lua.js ./protocol/proto_example.proto ./bin/lua/ProtoLua

# 不传参数时使用默认路径（相对项目根目录）
node ./tools/generate_proto_lua.js
```

参数格式：

```text
node tools/generate_proto_lua.js [<proto 文件或目录> [<输出目录>]]
```

- 不传参数：输入 `protocol/`，输出 `bin/lua/ProtoLua/`
- 只传输入路径：输出仍为 `bin/lua/ProtoLua/`
- 传入两个参数：分别指定输入和输出目录
- 超过两个参数：报错退出

默认路径基于脚本所在目录（项目根目录下的 `tools/`）解析；显式传入的相对路径则相对于当前工作目录解析。

## 输出文件

| 文件 | 说明 |
| --- | --- |
| `ProtoLua<文件名>.lua` | 每个 `.proto` 文件对应的 LuaCATS 类型定义 |
| `ProtoLuaImport.lua` | 目录模式下生成，汇总需要 `require` 的枚举模块 |

例如 `protocol/proto_message_head.proto` 会生成 `bin/lua/ProtoLua/ProtoLuaMessageHead.lua`。

生成目录不存在时会自动创建。`bin/lua/ProtoLua/` 下的生成文件已在 `.gitignore` 中忽略，
不要手工修改；`.proto` 变更后重新执行 `make proto` 即可。

## 与其他构建脚本的关系

- 根目录 `Makefile` 的 `proto` 目标调用本脚本
- `build.sh` 和 `Dockerfile` 通过 `make proto` 触发代码生成
- `protocol/proto_codegen_test.proto` 是解析/生成逻辑的测试用例，覆盖注释、嵌套类型、
  枚举、`oneof`、`repeated`、`map`、跨文件类型等分支

## 注意事项

- `map<K, V>` 目前只生成类型注解；`lua_plugin.cpp` 还没有 map 的运行时支持，生成时会输出警告
- 单文件模式不会更新 `ProtoLuaImport.lua`，需要更新时请使用目录模式或 `make proto`
- 注释会按 LuaCATS 的 `---` 形式输出，`oneof` 声明上的注释会挂到该 `oneof` 的第一个字段前
- 脚本同时导出 `tokenizeProto`、`parseProto`、`generateLuaClasses` 等函数，便于编写测试或复用
