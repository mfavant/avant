PROTO_DIR := ./protocol
LUA_PROTO_DIR := ./bin/lua/ProtoLua
PROTO_CODEGEN := ./codegen/generate_proto_lua.js

.PHONY: proto clean

proto:
	node $(PROTO_CODEGEN) $(PROTO_DIR) $(LUA_PROTO_DIR)

clean:
	rm -rf $(LUA_PROTO_DIR)/*.lua
