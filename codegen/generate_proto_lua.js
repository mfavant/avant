const {
  existsSync,
  statSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} = require('fs');
const { join, basename } = require('path');

const PREFIX = 'ProtoLua_';

// proto 标量类型 -> lua 类型
// 64 位整数在 lua_plugin.cpp 中会转成 string，这里保持一致
const TYPE_MAP = {
  int32: "integer",
  int64: "string",
  uint32: "integer",
  uint64: "string",
  sint32: "integer",
  sint64: "string",
  fixed32: "integer",
  fixed64: "string",
  sfixed32: "integer",
  sfixed64: "string",
  float: "number",
  double: "number",
  bool: "boolean",
  string: "string",
  bytes: "string",
};

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * 将注释数组逐行渲染为 LuaCATS/EmmyLua 的 `---` 注释
 * @param {string[]} comments 注释数组（每行注释一个元素）
 * @param {string} indent 每行的缩进前缀
 * @returns 渲染后的注释文本（以 \n 结尾，可直接拼接）
 */
function renderComments(comments, indent = '') {
  let s = '';
  for (const c of comments) {
    // 空注释行（如裸 // ）输出为不带尾巴的 ---，避免行尾空格
    s += `${indent}---${c ? ` ${c}` : ''}\n`;
  }
  return s;
}

/**
 * 将 proto 文本切分为 token。
 * 块注释直接跳过，避免注释里的 proto 代码被解析。
 * @param {string} protoContent proto 文件文本内容
 * @returns {Array<{type: string, value: string, line: number}>} token 数组
 */
function tokenizeProto(protoContent) {
  const tokens = [];
  let i = 0;
  let line = 1;

  while (i < protoContent.length) {
    const ch = protoContent[i];

    // 换行
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }

    // 行注释
    if (ch === '/' && protoContent[i + 1] === '/') {
      let j = i + 2;
      while (j < protoContent.length && protoContent[j] !== '\n') {
        j++;
      }
      // 去掉首尾空白，兼容 CRLF 行尾的 \r
      const value = protoContent.slice(i + 2, j).trim();
      tokens.push({ type: 'comment', value, line });
      i = j;
      continue;
    }

    // 块注释：直接跳过，里面的内容不能参与解析
    if (ch === '/' && protoContent[i + 1] === '*') {
      let j = i + 2;
      while (
        j < protoContent.length &&
        !(protoContent[j] === '*' && protoContent[j + 1] === '/')
      ) {
        if (protoContent[j] === '\n') {
          line++;
        }
        j++;
      }
      if (j >= protoContent.length) {
        throw new Error(`unterminated block comment (line ${line})`);
      }
      i = j + 2;
      continue;
    }

    // 字符串：整个字符串作为一个 token，避免里面的 { } ; // 干扰解析
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < protoContent.length) {
        if (protoContent[j] === '\\') {
          j += 2;
          continue;
        }
        if (protoContent[j] === quote) {
          j++;
          closed = true;
          break;
        }
        if (protoContent[j] === '\n') {
          line++;
        }
        j++;
      }
      if (!closed) {
        throw new Error(`unterminated string (line ${line})`);
      }
      tokens.push({ type: 'string', value: protoContent.slice(i, j), line });
      i = j;
      continue;
    }

    // 标识符（允许带点，如 avant.ProtoPackage / Outer.Inner）
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < protoContent.length && /[A-Za-z0-9_.]/.test(protoContent[j])) {
        j++;
      }
      tokens.push({ type: 'ident', value: protoContent.slice(i, j), line });
      i = j;
      continue;
    }

    // 数字（支持 0x 十六进制）
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < protoContent.length && /[0-9a-fA-FxX.]/.test(protoContent[j])) {
        j++;
      }
      tokens.push({ type: 'number', value: protoContent.slice(i, j), line });
      i = j;
      continue;
    }

    // 其它符号
    tokens.push({ type: 'punct', value: ch, line });
    i++;
  }

  tokens.push({ type: 'eof', value: '', line });
  return tokens;
}

/**
 * 解析 proto 整数（支持十进制、0x 十六进制、0 开头的八进制）
 * @param {string} text 整数字面量
 * @returns {number} 解析后的整数
 */
function parseProtoInt(text) {
  if (/^0[xX]/.test(text)) {
    return parseInt(text, 16);
  }
  if (/^0[0-7]+$/.test(text)) {
    return parseInt(text, 8);
  }
  return parseInt(text, 10);
}

/**
 * 处理proto文件内容解析
 * @param {string} protoContent proto文件文本内容
 * @returns {{ messages: object, enums: object }} 解析出的内容
 *   message 形状: { name, protoName, comment: string[], fields: Array }
 *   enum 形状:    { name, protoName, comment: string[], values: Array }
 *   field 形状:   { fieldName, protoType, comment: string[], repeated?, oneof?, map?, mapKeyType?, mapValueType?, oneofComment? }
 *   其中 comment 为数组，每行注释一个元素（无注释时为空数组）
 */
function parseProto(protoContent) {
  const tokens = tokenizeProto(protoContent);
  const messages = {};
  const enums = {};
  const scopeStack = [];
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || tokens[tokens.length - 1];
  const next = () => tokens[pos++];
  // 跳过声明中间出现的注释（文档注释已在语句边界由 collectLeadingComments 收集）
  const skipComments = () => {
    while (peek().type === 'comment') {
      next();
    }
  };
  const isPunct = (value, offset = 0) => {
    const t = peek(offset);
    return t.type === 'punct' && t.value === value;
  };
  const isIdent = (value, offset = 0) => {
    const t = peek(offset);
    return t.type === 'ident' && t.value === value;
  };
  const error = (message, token = peek()) => {
    throw new Error(`${message} (line ${token.line})`);
  };
  const expectPunct = (value) => {
    skipComments();
    const t = next();
    if (t.type !== 'punct' || t.value !== value) {
      error(`expected '${value}', got '${t.value}'`, t);
    }
    return t;
  };
  const expectIdent = () => {
    skipComments();
    const t = next();
    if (t.type !== 'ident') {
      error(`expected identifier, got '${t.value}'`, t);
    }
    return t;
  };
  const skipBalanced = (open, close) => {
    const start = expectPunct(open);
    let depth = 1;
    while (depth > 0) {
      const t = next();
      if (t.type === 'eof') {
        error(`unterminated '${open}'`, start);
      }
      if (t.type === 'punct' && t.value === open) {
        depth++;
      } else if (t.type === 'punct' && t.value === close) {
        depth--;
      }
    }
  };
  const consumeTrailingComment = (line) => {
    if (peek().type === 'comment' && peek().line === line) {
      return next().value;
    }
    return null;
  };
  const skipUntilSemicolon = () => {
    while (peek().type !== 'eof' && !isPunct(';') && !isPunct('}')) {
      if (isPunct('{')) {
        skipBalanced('{', '}');
        continue;
      }
      next();
    }
    if (isPunct(';')) {
      const semicolon = next();
      consumeTrailingComment(semicolon.line);
    }
  };
  const skipDeclaration = () => {
    while (peek().type !== 'eof') {
      if (isPunct(';')) {
        const semicolon = next();
        consumeTrailingComment(semicolon.line);
        return;
      }
      if (isPunct('{')) {
        skipBalanced('{', '}');
        return;
      }
      if (isPunct('}')) {
        return;
      }
      next();
    }
  };
  const collectLeadingComments = () => {
    const comments = [];
    let lastLine = null;
    while (peek().type === 'comment') {
      const c = next();
      // 空行会打断注释块，避免注释跨空行粘到下一个声明
      if (lastLine !== null && c.line !== lastLine + 1) {
        comments.length = 0;
      }
      comments.push(c.value);
      lastLine = c.line;
    }
    if (comments.length) {
      const t = peek();
      if (t.line !== lastLine + 1) {
        comments.length = 0;
      }
    }
    return comments;
  };
  const parseTypeName = () => {
    skipComments();
    let prefix = '';
    if (isPunct('.')) {
      next();
      prefix = '.';
    }
    const t = expectIdent();
    return prefix + t.value;
  };
  const parseFieldDecl = (leadingComments, extra = {}) => {
    let label = null;
    if (isIdent('optional') || isIdent('required') || isIdent('repeated')) {
      label = next().value;
    }

    let protoType;
    let mapKeyType = null;
    let mapValueType = null;
    let isMap = false;

    // 标签和类型之间可能夹着注释，如 repeated /* x */ map<...>
    skipComments();
    if (isIdent('map')) {
      next();
      expectPunct('<');
      mapKeyType = parseTypeName();
      expectPunct(',');
      mapValueType = parseTypeName();
      expectPunct('>');
      isMap = true;
      protoType = `map<${mapKeyType},${mapValueType}>`;
    } else {
      protoType = parseTypeName();
    }

    const fieldName = expectIdent().value;
    expectPunct('=');
    skipComments();
    const numberToken = next();
    if (numberToken.type !== 'number') {
      error(`expected field number, got '${numberToken.value}'`, numberToken);
    }

    // 跳过字段 options，如 [deprecated = true]
    if (isPunct('[')) {
      skipBalanced('[', ']');
    }

    const semicolon = expectPunct(';');
    const comment = [...leadingComments];
    const trailing = consumeTrailingComment(semicolon.line);
    if (trailing !== null) {
      comment.push(trailing);
    }

    const field = {
      fieldName,
      protoType,
      comment,
      ...extra,
    };

    if (isMap) {
      field.map = true;
      field.mapKeyType = mapKeyType;
      field.mapValueType = mapValueType;
    }
    if (label === 'repeated') {
      field.repeated = true;
    }

    return field;
  };

  const parseEnum = (leadingComments) => {
    next(); // enum
    const nameToken = expectIdent();
    const name = nameToken.value;
    const protoName = [...scopeStack, name].join('.');
    const luaName = [...scopeStack, name].join('_');

    if (hasOwn(messages, luaName) || hasOwn(enums, luaName)) {
      error(`duplicate type '${luaName}'`, nameToken);
    }

    const brace = expectPunct('{');
    const comment = [...leadingComments];
    const trailing = consumeTrailingComment(brace.line);
    if (trailing !== null) {
      comment.push(trailing);
    }

    const enumData = {
      name: luaName,
      protoName,
      comment,
      values: [],
    };
    enums[luaName] = enumData;

    while (!isPunct('}')) {
      if (peek().type === 'eof') {
        error(`unterminated enum '${protoName}'`);
      }

      const valueLeadingComments = collectLeadingComments();
      if (isPunct('}')) {
        break;
      }

      if (isIdent('option') || isIdent('reserved') || isIdent('extensions')) {
        skipUntilSemicolon();
        continue;
      }

      const valueName = expectIdent().value;
      expectPunct('=');
      skipComments();

      let sign = '';
      if (isPunct('-')) {
        next();
        sign = '-';
      } else if (isPunct('+')) {
        next();
      }

      const numberToken = next();
      if (numberToken.type !== 'number') {
        error(`expected enum value, got '${numberToken.value}'`, numberToken);
      }

      // 跳过枚举值 options，如 [deprecated = true]
      if (isPunct('[')) {
        skipBalanced('[', ']');
      }

      const semicolon = expectPunct(';');
      const valueComment = [...valueLeadingComments];
      const valueTrailing = consumeTrailingComment(semicolon.line);
      if (valueTrailing !== null) {
        valueComment.push(valueTrailing);
      }

      enumData.values.push({
        name: valueName,
        value: String(sign === '-' ? -parseProtoInt(numberToken.value) : parseProtoInt(numberToken.value)),
        comment: valueComment,
      });
    }

    const close = expectPunct('}');
    consumeTrailingComment(close.line);
  };

  const parseOneof = (message, leadingComments) => {
    next(); // oneof
    const oneofName = expectIdent().value;
    const brace = expectPunct('{');
    const oneofComment = [...leadingComments];
    const trailing = consumeTrailingComment(brace.line);
    if (trailing !== null) {
      oneofComment.push(trailing);
    }

    let firstField = true;
    while (!isPunct('}')) {
      if (peek().type === 'eof') {
        error(`unterminated oneof '${oneofName}'`);
      }

      const fieldLeadingComments = collectLeadingComments();
      if (isPunct('}')) {
        break;
      }

      if (isIdent('option')) {
        skipUntilSemicolon();
        continue;
      }

      const field = parseFieldDecl(fieldLeadingComments, {
        oneof: oneofName,
      });

      if (firstField && oneofComment.length) {
        field.oneofComment = [...oneofComment];
        firstField = false;
      }

      message.fields.push(field);
    }

    const close = expectPunct('}');
    consumeTrailingComment(close.line);
  };

  const parseMessage = (leadingComments) => {
    next(); // message
    const nameToken = expectIdent();
    const name = nameToken.value;
    const protoName = [...scopeStack, name].join('.');
    const luaName = [...scopeStack, name].join('_');

    if (hasOwn(messages, luaName) || hasOwn(enums, luaName)) {
      error(`duplicate type '${luaName}'`, nameToken);
    }

    const brace = expectPunct('{');
    const comment = [...leadingComments];
    const trailing = consumeTrailingComment(brace.line);
    if (trailing !== null) {
      comment.push(trailing);
    }

    const message = {
      name: luaName,
      protoName,
      comment,
      fields: [],
    };
    messages[luaName] = message;

    scopeStack.push(name);
    while (!isPunct('}')) {
      if (peek().type === 'eof') {
        error(`unterminated message '${protoName}'`);
      }

      const fieldLeadingComments = collectLeadingComments();
      if (isPunct('}')) {
        break;
      }

      if (isIdent('message')) {
        parseMessage(fieldLeadingComments);
        continue;
      }
      if (isIdent('enum')) {
        parseEnum(fieldLeadingComments);
        continue;
      }
      if (isIdent('oneof')) {
        parseOneof(message, fieldLeadingComments);
        continue;
      }
      if (isIdent('extend')) {
        skipDeclaration();
        continue;
      }
      if (isIdent('option') || isIdent('reserved') || isIdent('extensions')) {
        skipUntilSemicolon();
        continue;
      }

      // 空语句
      if (isPunct(';')) {
        next();
        continue;
      }

      const field = parseFieldDecl(fieldLeadingComments);
      message.fields.push(field);
    }
    scopeStack.pop();

    const close = expectPunct('}');
    consumeTrailingComment(close.line);
  };

  // 顶层解析
  while (peek().type !== 'eof') {
    const leadingComments = collectLeadingComments();
    const t = peek();
    if (t.type === 'eof') {
      break;
    }

    if (t.type === 'ident') {
      if (t.value === 'message') {
        parseMessage(leadingComments);
        continue;
      }
      if (t.value === 'enum') {
        parseEnum(leadingComments);
        continue;
      }
      if (
        t.value === 'syntax' ||
        t.value === 'package' ||
        t.value === 'option' ||
        t.value === 'import'
      ) {
        skipUntilSemicolon();
        continue;
      }
      if (t.value === 'service' || t.value === 'extend') {
        skipDeclaration();
        continue;
      }

      // 顶层其它声明直接跳过
      skipUntilSemicolon();
      continue;
    }

    // 空语句 / 多余的分号或花括号
    next();
  }

  return { messages, enums };
}

/**
 * 构建当前文件内 proto 类型名 -> Lua 类名的映射
 * @param {object} messages parseProto 解析生成的 messages
 * @param {object} enums parseProto 解析生成的 enums
 * @returns {Map<string, string>} 类型映射
 */
function buildTypeRegistry(messages, enums) {
  const registry = new Map();

  for (const [luaName, message] of Object.entries(messages)) {
    registry.set(message.protoName, luaName);
    registry.set(luaName, luaName);
  }
  for (const [luaName, enumData] of Object.entries(enums)) {
    registry.set(enumData.protoName, luaName);
    registry.set(luaName, luaName);
  }

  return registry;
}

/**
 * 解析字段类型名，返回 Lua 注解里使用的类型
 * @param {string} protoType proto 字段类型
 * @param {string[]} scope 当前 message 的作用域，如 ['Outer', 'Inner']
 * @param {Map<string, string>} registry 类型映射
 * @returns {string} Lua 类型
 */
function resolveTypeName(protoType, scope, registry) {
  const isAbsolute = protoType.startsWith('.');
  const normalized = isAbsolute ? protoType.slice(1) : protoType;

  if (hasOwn(TYPE_MAP, normalized)) {
    return TYPE_MAP[normalized];
  }

  if (isAbsolute) {
    if (registry.has(normalized)) {
      return `${PREFIX}${registry.get(normalized)}`;
    }
  } else {
    // 从当前作用域向外逐层查找
    for (let i = scope.length; i >= 0; i--) {
      const candidate = [...scope.slice(0, i), normalized].join('.');
      if (registry.has(candidate)) {
        return `${PREFIX}${registry.get(candidate)}`;
      }
    }
  }

  // 跨文件 / 带包名的类型：去掉小写包名前缀，剩余部分用 _ 连接
  const segments = normalized.split('.');
  const typeSegments = segments.filter(segment => /^[A-Z_]/.test(segment));
  const name = typeSegments.length
    ? typeSegments.join('_')
    : segments[segments.length - 1];

  return `${PREFIX}${name}`;
}

/**
 * 生成 LuaCATS 类型约束注释
 * @param {object} messages parseProto 解析生成的 messages
 * @param {object} enums parseProto 解析生成的 enums
 * @returns {string} lua文件文本内容
 */
function generateLuaClasses(messages, enums) {
  const registry = buildTypeRegistry(messages, enums);
  let out = '';

  // 处理每个枚举类型
  for (const [name, enumData] of Object.entries(enums)) {
    // 输出枚举的注释（每行注释各占一条 ---）
    if (enumData.comment.length) {
      out += renderComments(enumData.comment);
    }
    out += `---@enum ${PREFIX}${name}\n`;
    out += `${PREFIX}${name} = {\n`;

    enumData.values.forEach(v => {
      // 输出枚举值的注释（每行注释各占一条 ---）
      if (v.comment.length) {
        out += renderComments(v.comment, '    ');
      }
      out += `    ${v.name} = ${v.value},\n`;
    });
    out += `}\n\n`;
  }

  // message类型
  for (const [msg, msgData] of Object.entries(messages)) {
    // 输出 message 的注释（每行注释各占一条 ---）
    if (msgData.comment.length) {
      out += renderComments(msgData.comment);
    }

    out += `---@class ${PREFIX}${msg}\n`;
    const scope = msgData.protoName.split('.');

    msgData.fields.forEach(f => {
      // oneof 声明上的注释，挂到该 oneof 的第一个字段前
      if (f.oneofComment && f.oneofComment.length) {
        out += renderComments(f.oneofComment);
      }

      // 字段注释多行时，除最后一行外各占一条 ---，最后一行保持内联
      if (f.comment.length > 1) {
        out += renderComments(f.comment.slice(0, -1));
      }

      let luaType;
      if (f.map) {
        const keyType = resolveTypeName(f.mapKeyType, scope, registry);
        const valueType = resolveTypeName(f.mapValueType, scope, registry);
        luaType = `table<${keyType},${valueType}>`;
      } else {
        const baseType = resolveTypeName(f.protoType, scope, registry);
        luaType = f.repeated ? `table<integer,${baseType}>` : baseType;
      }

      // 构建注释部分
      let commentPart = f.protoType;
      const lastComment = f.comment[f.comment.length - 1];
      if (lastComment) {
        commentPart += ` ${lastComment}`;
      }

      if (f.oneof) {
        out += `---@field ${f.fieldName} ${luaType}|nil ${commentPart} -- oneof ${f.oneof}\n`;
      } else if (f.map) {
        // commentPart 本身就是 map<K,V>，再补一个 map 前缀会变成 "map map<...>"
        out += `---@field ${f.fieldName} ${luaType} ${commentPart}\n`;
      } else if (f.repeated) {
        out += `---@field ${f.fieldName} ${luaType} repeated ${commentPart}\n`;
      } else {
        out += `---@field ${f.fieldName} ${luaType} ${commentPart}\n`;
      }
    });
    out += `\n`;
  }

  return out;
}

/**
 * 将 str 从 proto_message_head 转为 ProtoLuaMessageHead 返回
 * @param {string} str 形如 proto_message_head
 * @returns {string} 形如 ProtoLuaMessageHead
 */
function toProtoFormat(str) {
  // 替换开头的 'proto' 为 'ProtoLua'
  if (str.startsWith('proto_')) {
    str = 'ProtoLua' + str.slice(5);
  }

  return str
    .split('_')
    .map((word, index) => {
      if (index === 0) {
        return word.charAt(0).toUpperCase() + word.slice(1);
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join('');
}

/**
 * 处理单个 proto 文件
 * @param {string} protoFileFullPath 要处理的文件路径
 * @param {string} outDir 输出路径
 * @returns {{ baseName: string, hasEnums: boolean, hasTypes: boolean }} 处理结果
 */
function processProtoFile(protoFileFullPath, outDir) {
  // 同步读出输入文件全部文本内容（去掉可能存在的BOM）
  const protoContent = readFileSync(protoFileFullPath, 'utf8').replace(/^\uFEFF/, '');
  // 解析proto文件内容
  const { messages, enums } = parseProto(protoContent);

  for (const message of Object.values(messages)) {
    for (const field of message.fields) {
      if (field.map) {
        console.warn(
          `警告: ${protoFileFullPath} 的字段 ${message.protoName}.${field.fieldName} 使用了 map，` +
          `lua_plugin.cpp 目前没有 map 运行时支持`
        );
      }
    }
  }

  const baseName = toProtoFormat(basename(protoFileFullPath, '.proto'));
  const hasEnums = Object.keys(enums).length > 0;
  const hasTypes = Object.keys(messages).length > 0 || hasEnums;

  if (!hasTypes) {
    console.warn(`跳过: ${protoFileFullPath} 没有 message/enum 定义`);
    return { baseName, hasEnums: false, hasTypes: false };
  }

  // 生成lua文件内容
  const luaCode = generateLuaClasses(messages, enums);
  // 拼接输出文件路径和.lua文件名称
  const outFile = join(outDir, `${baseName}.lua`);
  // 同步写目标lua文件
  writeFileSync(outFile, luaCode);

  console.log(`生成成功: ${outFile}`);

  return { baseName, hasEnums, hasTypes: true };
}

/**
 * 收集要处理的 proto 文件
 * @param {string} inputPath 输入文件或目录
 * @returns {{ files: string[], isDirectory: boolean }} 文件列表
 */
function collectProtoFiles(inputPath) {
  const inputPathStat = statSync(inputPath);

  if (inputPathStat.isFile()) {
    if (!inputPath.endsWith('.proto')) {
      throw new Error(`输入文件不是 .proto: ${inputPath}`);
    }
    return { files: [inputPath], isDirectory: false };
  }

  if (inputPathStat.isDirectory()) {
    const files = readdirSync(inputPath, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.proto'))
      .map(entry => entry.name)
      .sort()
      .map(file => join(inputPath, file));
    return { files, isDirectory: true };
  }

  throw new Error(`输入路径既不是文件也不是目录: ${inputPath}`);
}

/**
 * 生成 ProtoLuaImport.lua。
 * 只在目录模式下调用；单文件模式不会碰它，避免把其它 proto 的 require 覆盖掉。
 * 清单完全由本次扫描结果决定，保证重复运行结果一致。
 * @param {string} outDir 输出目录
 * @param {string[]} protoImport 含枚举定义的 Lua 模块名
 */
function writeImportFile(outDir, protoImport) {
  const importPath = join(outDir, 'ProtoLuaImport.lua');
  const content = protoImport.map(name => `require("${name}");`).join('\n');
  const finalContent = content ? `${content}\n` : '';

  // 内容没变化时不动文件，避免无意义的 mtime 变化
  if (existsSync(importPath) && readFileSync(importPath, 'utf8') === finalContent) {
    console.log(`未变化: ${importPath}`);
    return;
  }

  writeFileSync(importPath, finalContent);
  console.log(`生成成功: ${importPath}`);
}

// node codegen/generate_proto_lua.js [<proto文件或目录> [<输出目录>]]
function main() {
  const args = process.argv.slice(2);

  if (args.length > 2) {
    console.error('用法: node codegen/generate_proto_lua.js [<proto文件或目录> [<输出目录>]]');
    process.exit(1);
  }

  // 默认路径相对项目根目录解析（脚本位于 codegen/ 下），避免从其它工作目录运行时读写到错误位置
  const projectRoot = join(__dirname, '..');
  const inputPath = args[0] || join(projectRoot, 'protocol');
  const outDir = args[1] || join(projectRoot, 'bin', 'lua', 'ProtoLua');

  if (args.length === 0) {
    console.warn(`using default inputPath=${inputPath} outDir=${outDir}`);
  } else if (args.length === 1) {
    console.warn(`using default outDir=${outDir}`);
  }

  try {
    if (!existsSync(inputPath)) {
      throw new Error(`找不到输入路径: ${inputPath}`);
    }

    // 检查输出目标目录是否存在，不存在则创建
    if (!existsSync(outDir)) {
      mkdirSync(outDir, { recursive: true });
    } else if (!statSync(outDir).isDirectory()) {
      throw new Error(`输出路径不是目录: ${outDir}`);
    }

    const { files, isDirectory } = collectProtoFiles(inputPath);
    if (files.length === 0) {
      console.warn(`目录下没有 .proto 文件: ${inputPath}`);
      return;
    }

    const protoImport = [];
    for (const protoFile of files) {
      console.log(`Prepare to process: ${protoFile}`);
      const result = processProtoFile(protoFile, outDir);
      if (result.hasEnums) {
        protoImport.push(result.baseName);
      }
    }

    if (isDirectory) {
      console.log('内部含有枚举的Lua文件 ', protoImport);
      writeImportFile(outDir, protoImport);
    } else if (protoImport.length > 0) {
      console.warn('单文件模式不会更新 ProtoLuaImport.lua，如需更新请运行目录模式');
    }

    console.log('处理完成');
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  TYPE_MAP,
  tokenizeProto,
  parseProto,
  buildTypeRegistry,
  resolveTypeName,
  generateLuaClasses,
  toProtoFormat,
  processProtoFile,
  collectProtoFiles,
  writeImportFile,
  main,
};
