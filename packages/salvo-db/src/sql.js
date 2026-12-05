export class SqlError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TABLE_PREFIX = "salvo-sql:table:";
const SCHEMA_PREFIX = "salvo-sql:schema:";
const ROW_INDEX_KEY = "salvo-sql:row-index:";

function schemaKey(table) {
  return `${SCHEMA_PREFIX}${table}`;
}
function rowIndexKey(table) {
  return `${ROW_INDEX_KEY}${table}`;
}
function rowKey(table, index) {
  return `${TABLE_PREFIX}${table}:row:${index}`;
}

function parseSqlIdentifier(sql) {
  // Extracts identifiers: backtick-quoted, double-quoted, or plain word tokens
  return sql
    .replace(/`([^`]+)`/g, (_, name) => name)
    .replace(/"([^"]+)"/g, (_, name) => name)
    .trim();
}

function splitArgs(argString) {
  // Splits on commas not inside parens, trims each token
  const tokens = [];
  let depth = 0;
  let current = "";
  for (const ch of argString) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      tokens.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function tokenizeExpression(expr) {
  const tokens = [];
  const remaining = expr.trim();
  let i = 0;
  while (i < remaining.length) {
    if (/\s/.test(remaining[i])) {
      i += 1;
      continue;
    }
    const num = remaining.slice(i).match(/^(\d+\.?\d*)/);
    if (num) {
      tokens.push({ kind: "number", value: Number(num[1]) });
      i += num[1].length;
      continue;
    }
    const str = remaining.slice(i).match(/^('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/);
    if (str) {
      tokens.push({ kind: "string", value: str[1].slice(1, -1) });
      i += str[0].length;
      continue;
    }
    const word = remaining.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (word) {
      const name = word[1].toUpperCase();
      if (name === "TRUE" || name === "FALSE" || name === "NULL") {
        tokens.push({ kind: "literal", value: name });
      } else {
        throw new SqlError(400, "unsupported_expression", `Unsupported token in expression: "${name}"`);
      }
      i += word[0].length;
      continue;
    }
    const op = remaining.slice(i).match(/^([()+\-*/%])/);
    if (op) {
      tokens.push({ kind: "operator", value: op[1] });
      i += op[1].length;
      continue;
    }
    throw new SqlError(400, "unsupported_expression", `Unexpected character in expression: "${remaining[i]}"`);
  }
  return tokens;
}

function parseFactor(tokens, pos) {
  if (pos >= tokens.length) throw new SqlError(400, "unsupported_expression", "Unexpected end of expression.");
  const token = tokens[pos];
  if (token.kind === "number" || token.kind === "string") {
    return { value: token.value, next: pos + 1 };
  }
  if (token.kind === "literal") {
    const value = token.value === "TRUE" ? true : token.value === "FALSE" ? false : null;
    return { value, next: pos + 1 };
  }
  if (token.kind === "operator" && token.value === "(") {
    const result = parseAdditive(tokens, pos + 1);
    if (result.next >= tokens.length || tokens[result.next].value !== ")") {
      throw new SqlError(400, "unsupported_expression", "Expected closing parenthesis.");
    }
    return { value: result.value, next: result.next + 1 };
  }
  if (token.kind === "operator" && (token.value === "+" || token.value === "-")) {
    const result = parseFactor(tokens, pos + 1);
    const value = token.value === "-" ? -result.value : result.value;
    return { value, next: result.next };
  }
  throw new SqlError(400, "unsupported_expression", `Expected a value at position ${pos}.`);
}

function parseTerm(tokens, pos) {
  let result = parseFactor(tokens, pos);
  while (result.next < tokens.length && tokens[result.next].kind === "operator" && /^[*/%]$/.test(tokens[result.next].value)) {
    const op = tokens[result.next].value;
    const right = parseFactor(tokens, result.next + 1);
    if (op === "*") result.value *= right.value;
    else if (op === "/") {
      if (right.value === 0) throw new SqlError(400, "unsupported_expression", "Division by zero.");
      result.value /= right.value;
    } else result.value %= right.value;
    result.next = right.next;
  }
  return result;
}

function parseAdditive(tokens, pos) {
  let result = parseTerm(tokens, pos);
  while (result.next < tokens.length && tokens[result.next].kind === "operator" && /^[+-]$/.test(tokens[result.next].value)) {
    const op = tokens[result.next].value;
    const right = parseTerm(tokens, result.next + 1);
    if (op === "+") result.value += right.value;
    else result.value -= right.value;
    result.next = right.next;
  }
  return result;
}

function evaluateExpression(expr) {
  const tokens = tokenizeExpression(expr);
  const result = parseAdditive(tokens, 0);
  if (result.next !== tokens.length) {
    throw new SqlError(400, "unsupported_expression", `Unexpected trailing tokens in expression: "${expr}"`);
  }
  if (result.value === true) return true;
  if (result.value === false) return false;
  if (result.value === null) return null;
  return result.value;
}

function stripOuterParens(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseLiteral(value) {
  const trimmed = value.trim();
  // String literal (single-quoted)
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  // Number
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  // Boolean / null
  if (/^(true|false|null)$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function createSql(database) {
  async function executeSql(request) {
    const { query } = request.body ?? {};
    if (typeof query !== "string" || query.trim().length === 0) {
      throw new SqlError(400, "invalid_query", "A non-empty SQL query string is required.");
    }
    const trimmed = query.trim();

    // Match keywords case-insensitively, capture everything after
    // CREATE TABLE <name> (<col1> <type>, <col2> <type>, ...)
    {
      const match = trimmed.match(/^CREATE\s+TABLE\s+([\w-]+)\s*\(([\s\S]*?)\)\s*;?$/i);
      if (match) {
        const table = match[1];
        const rawCols = match[2];
        const cols = splitArgs(rawCols).map((arg) => {
          const parts = arg.trim().split(/\s+/);
          return { name: parts[0], type: parts[1] ?? "TEXT" };
        });
        await database.put(schemaKey(table), Buffer.from(JSON.stringify(cols)));
        await database.put(rowIndexKey(table), Buffer.from("0"));
        return { ok: true, message: `Table "${table}" created.` };
      }
    }

    // INSERT INTO <table> VALUES (v1, v2, ...)
    {
      const match = trimmed.match(/^INSERT\s+INTO\s+([\w-]+)\s+VALUES\s*\(([\s\S]*?)\)\s*;?$/i);
      if (match) {
        const table = match[1];
        const rawSchema = await database.get(schemaKey(table));
        if (!rawSchema) {
          throw new SqlError(404, "table_not_found", `Table "${table}" does not exist.`);
        }
        const cols = JSON.parse(rawSchema.toString("utf8"));
        const rawValues = match[2];
        const values = splitArgs(rawValues).map(parseLiteral);
        const indexRaw = await database.get(rowIndexKey(table));
        let index = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        const row = {};
        cols.forEach((col, i) => {
          row[col.name] = values[i] !== undefined ? values[i] : null;
        });
        await database.put(rowKey(table, index), Buffer.from(JSON.stringify(row)));
        index += 1;
        await database.put(rowIndexKey(table), Buffer.from(String(index)));
        return { ok: true, message: `Inserted 1 row into "${table}".`, rows: 1 };
      }
    }

    // SELECT <cols> FROM <table>
    {
      const match = trimmed.match(/^SELECT\s+(.+?)\s+FROM\s+([\w-]+)\s*;?$/i);
      if (match) {
        const cols = parseSqlIdentifier(match[1]).split(",").map((c) => c.trim());
        const table = match[2];
        const rawSchema = await database.get(schemaKey(table));
        if (!rawSchema) {
          throw new SqlError(404, "table_not_found", `Table "${table}" does not exist.`);
        }
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        const rows = [];
        for (let i = 0; i < count; i += 1) {
          const rawRow = await database.get(rowKey(table, i));
          if (rawRow) {
            const row = JSON.parse(rawRow.toString("utf8"));
            const picked = {};
            const selectAll = cols.length === 1 && cols[0] === "*";
            if (selectAll) {
              picked.row = row;
            } else {
              cols.forEach((c) => { picked[c] = row[c] ?? null; });
            }
            rows.push(picked);
          }
        }
        return { ok: true, rows, count: rows.length };
      }
    }

    // DELETE FROM <table>
    {
      const match = trimmed.match(/^DELETE\s+FROM\s+([\w-]+)\s*;?$/i);
      if (match) {
        const table = match[1];
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        for (let i = 0; i < count; i += 1) {
          await database.delete(rowKey(table, i));
        }
        await database.put(rowIndexKey(table), Buffer.from("0"));
        return { ok: true, message: `Deleted ${count} row(s) from "${table}".`, deleted: count };
      }
    }

    // DROP TABLE <table>
    {
      const match = trimmed.match(/^DROP\s+TABLE\s+([\w-]+)\s*;?$/i);
      if (match) {
        const table = match[1];
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        await database.delete(schemaKey(table));
        await database.delete(rowIndexKey(table));
        for (let i = 0; i < count; i += 1) {
          await database.delete(rowKey(table, i));
        }
        return { ok: true, message: `Table "${table}" dropped.` };
      }
    }

    // SELECT <expr> [, <expr> ...] (no FROM - constant expressions)
    {
      const match = trimmed.match(/^SELECT\s+(.+?)\s*;?$/i);
      if (match && !/FROM\b/i.test(match[1])) {
        const exprs = match[1].split(",").map((e) => e.trim());
        const row = {};
        for (const expr of exprs) {
          row[expr] = evaluateExpression(expr);
        }
        return { ok: true, rows: [row], count: 1 };
      }
    }

    throw new SqlError(400, "unsupported_statement",
      "Unsupported SQL statement. Supported: CREATE TABLE, INSERT INTO ... VALUES, SELECT ... FROM, SELECT <expr> (no FROM), DELETE FROM, DROP TABLE.");
  }

  return { executeSql };
}