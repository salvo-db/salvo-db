export class SqlError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const TABLE_PREFIX = "salvo-sql:table:";
const SCHEMA_PREFIX = "salvo-sql:schema:";
const ROW_INDEX_KEY = "salvo-sql:row-index:";
const schemaKey = (t) => `${SCHEMA_PREFIX}${t}`;
const rowIndexKey = (t) => `${ROW_INDEX_KEY}${t}`;
const rowKey = (t, i) => `${TABLE_PREFIX}${t}:row:${i}`;

const splitArgs = (s) => {
  const t = [], d = 0, c = [];
  for (const ch of s) {
    if (ch === "(") d++;
    if (ch === ")") d--;
    if (ch === "," && d === 0) { t.push(c.join("").trim()); c.length = 0; }
    else c.push(ch);
  }
  if (c.join("").trim()) t.push(c.join("").trim());
  return t;
};

const tokenizeExpression = (expr) => {
  const tokens = [], r = expr.trim();
  let i = 0;
  while (i < r.length) {
    if (/\s/.test(r[i])) { i++; continue; }
    const num = r.slice(i).match(/^(\d+\.?\d*)/);
    if (num) {
      const raw = num[1];
      const big = !raw.includes(".") && BigInt(raw) > BigInt(Number.MAX_SAFE_INTEGER);
      tokens.push({ k: big ? "bigint" : "number", v: big ? BigInt(raw) : Number(raw) });
      i += raw.length;
      continue;
    }
    const str = r.slice(i).match(/^('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/);
    if (str) {
      tokens.push({ k: "string", v: str[1].slice(1, -1) });
      i += str[0].length;
      continue;
    }
    const word = r.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (word) {
      const name = word[1].toUpperCase();
      if (name === "TRUE" || name === "FALSE" || name === "NULL") tokens.push({ k: "literal", v: name });
      else throw new SqlError(400, "unsupported_expression", `Unsupported token: "${name}"`);
      i += word[0].length;
      continue;
    }
    const op = r.slice(i).match(/^([()+\-*/%=<>!])/);
    if (op) { tokens.push({ k: "operator", v: op[1] }); i += op[1].length; continue; }
    throw new SqlError(400, "unsupported_expression", `Unexpected character: "${r[i]}"`);
  }
  return tokens;
};

const parseFactor = (tokens, pos) => {
  if (pos >= tokens.length) throw new SqlError(400, "unsupported_expression", "Unexpected end of expression.");
  const token = tokens[pos];
  if (token.k === "number" || token.k === "string" || token.k === "bigint") return { value: token.v, next: pos + 1 };
  if (token.k === "literal") return { value: token.v === "TRUE" ? true : token.v === "FALSE" ? false : null, next: pos + 1 };
  if (token.k === "operator" && token.v === "(") {
    const result = parseAdditive(tokens, pos + 1);
    if (result.next >= tokens.length || tokens[result.next].v !== ")") throw new SqlError(400, "unsupported_expression", "Expected closing parenthesis.");
    return { value: result.value, next: result.next + 1 };
  }
  if (token.k === "operator" && (token.v === "+" || token.v === "-")) {
    const result = parseFactor(tokens, pos + 1);
    return { value: token.v === "-" ? -result.value : result.value, next: result.next };
  }
  throw new SqlError(400, "unsupported_expression", `Expected a value at position ${pos}.`);
};

const toNumericPair = (left, right) => {
  if (typeof left === "bigint" || typeof right === "bigint") {
    const lIsInt = typeof left === "bigint" || (typeof left === "number" && Number.isInteger(left));
    const rIsInt = typeof right === "bigint" || (typeof right === "number" && Number.isInteger(right));
    if (lIsInt && rIsInt) return [typeof left === "bigint" ? left : BigInt(left), typeof right === "bigint" ? right : BigInt(right)];
    return [typeof left === "bigint" ? Number(left) : left, typeof right === "bigint" ? Number(right) : right];
  }
  return [left, right];
};

const parseTerm = (tokens, pos) => {
  let result = parseFactor(tokens, pos);
  while (result.next < tokens.length && tokens[result.next].k === "operator" && /^[*/%]$/.test(tokens[result.next].v)) {
    const op = tokens[result.next].v;
    const right = parseFactor(tokens, result.next + 1);
    const [l, r] = toNumericPair(result.value, right.value);
    if (typeof l === "bigint") {
      if (op === "*") result.value = l * r;
      else if (op === "/") { if (r === 0n) throw new SqlError(400, "unsupported_expression", "Division by zero."); result.value = l / r; }
      else result.value = l % r;
    } else {
      if (op === "*") result.value = l * r;
      else if (op === "/") { if (r === 0) throw new SqlError(400, "unsupported_expression", "Division by zero."); result.value = l / r; }
      else result.value = l % r;
    }
    result.next = right.next;
  }
  return result;
};

const parseAdditive = (tokens, pos) => {
  let result = parseTerm(tokens, pos);
  while (result.next < tokens.length && tokens[result.next].k === "operator" && /^[+-]$/.test(tokens[result.next].v)) {
    const op = tokens[result.next].v;
    const right = parseTerm(tokens, result.next + 1);
    const [l, r] = toNumericPair(result.value, right.value);
    if (typeof l === "bigint") {
      if (op === "+") result.value = l + r;
      else result.value = l - r;
    } else {
      if (op === "+") result.value = l + r;
      else result.value = l - r;
    }
    result.next = right.next;
  }
  return result;
};

const evaluateExpression = (expr) => {
  const tokens = tokenizeExpression(expr);
  const result = parseAdditive(tokens, 0);
  if (result.next !== tokens.length) throw new SqlError(400, "unsupported_expression", `Unexpected trailing tokens in expression: "${expr}"`);
  return result.value;
};

const safeStringify = (v) => JSON.stringify(v, (_, v) => typeof v === "bigint" ? v.toString() : v);

const parseLiteral = (value) => {
  const t = value.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) {
    const n = Number(t);
    if (!t.includes(".") && Math.abs(n) > Number.MAX_SAFE_INTEGER) return BigInt(t);
    return n;
  }
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  if (/^null$/i.test(t)) return null;
  return t;
};

const enforceType = (col, value) => {
  if (value === null || value === undefined) return null;
  const type = col.type.toUpperCase();
  switch (type) {
    case "INTEGER": case "INT": case "SMALLINT": case "BIGINT":
      if (typeof value === "bigint") return value;
      if (typeof value === "number" && Number.isInteger(value)) return value;
      if (typeof value === "string") {
        if (/^-?\d+$/.test(value)) {
          const n = Number(value);
          if (Math.abs(n) > Number.MAX_SAFE_INTEGER) return BigInt(value);
          return n;
        }
      }
      throw new SqlError(400, "type_error", `Column "${col.name}" is type ${col.type} but received non-integer value: ${safeStringify(value)}`);
    case "TEXT": case "VARCHAR": case "CHARACTER": case "CHAR":
      if (typeof value === "string") return value;
      throw new SqlError(400, "type_error", `Column "${col.name}" is type ${col.type} but received non-text value: ${safeStringify(value)}`);
    case "REAL": case "FLOAT": case "DOUBLE": case "DOUBLE PRECISION":
      if (typeof value === "number") return value;
      if (typeof value === "bigint") return Number(value);
      if (typeof value === "string") { const n = Number(value); if (!Number.isNaN(n)) return n; }
      throw new SqlError(400, "type_error", `Column "${col.name}" is type ${col.type} but received non-numeric value: ${safeStringify(value)}`);
    case "BOOLEAN": case "BOOL":
      if (typeof value === "boolean") return value;
      throw new SqlError(400, "type_error", `Column "${col.name}" is type ${col.type} but received non-boolean value: ${safeStringify(value)}`);
    default: return value;
  }
};

const parseComparison = (cond) => {
  const m = cond.match(/^(.+?)\s*(=|!=|<>|<=|>=|<|>)\s*(.+)$/);
  if (!m) throw new SqlError(400, "unsupported_expression", `Invalid WHERE condition: "${cond}"`);
  return { column: m[1].trim(), operator: m[2], value: parseLiteral(m[3].trim()) };
};

const evaluateCondition = (cond, row) => {
  const left = row[cond.column] ?? null;
  switch (cond.operator) {
    case "=": return left === cond.value;
    case "!=": case "<>": return left !== cond.value;
    case "<": return left < cond.value;
    case ">": return left > cond.value;
    case "<=": return left <= cond.value;
    case ">=": return left >= cond.value;
    default: return false;
  }
};

const parseWhereClause = (where) => {
  const parts = [];
  let depth = 0, current = "";
  const upper = where.toUpperCase();
  for (let i = 0; i < where.length; i++) {
    const ch = where[i];
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0) {
      const and = upper.slice(i).match(/^AND\b/);
      const or = upper.slice(i).match(/^OR\b/);
      if (and || or) {
        if (current.trim()) parts.push({ type: "cond", value: current.trim() });
        parts.push({ type: and ? "AND" : "OR", value: and ? "AND" : "OR" });
        i += (and ? 3 : 2);
        while (i < where.length && where[i] === " ") i++;
        i--;
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push({ type: "cond", value: current.trim() });
  return parts;
};

const evaluateWhere = (parts, row) => {
  if (parts.length === 0) return true;
  let result = evaluateCondition(parseComparison(parts[0].value), row);
  for (let i = 1; i < parts.length; i += 2) {
    const op = parts[i].value;
    const next = evaluateCondition(parseComparison(parts[i + 1].value), row);
    if (op === "AND") result = result && next;
    else result = result || next;
  }
  return result;
};

export function createSql(database) {
  async function executeSql(request) {
    const { query } = request.body ?? {};
    if (typeof query !== "string" || query.trim().length === 0) throw new SqlError(400, "invalid_query", "A non-empty SQL query string is required.");
    const trimmed = query.trim();

    // CREATE TABLE <name> (<col> <type>, ...)
    {
      const match = trimmed.match(/^CREATE\s+TABLE\s+([\w-]+)\s*\(([\s\S]*?)\)\s*;?$/i);
      if (match) {
        const table = match[1];
        const cols = splitArgs(match[2]).map((arg) => { const parts = arg.trim().split(/\s+/); return { name: parts[0], type: parts[1] ?? "TEXT" }; });
        await database.put(schemaKey(table), Buffer.from(JSON.stringify(cols)));
        await database.put(rowIndexKey(table), Buffer.from("0"));
        return { ok: true, message: `Table "${table}" created.` };
      }
    }

    // INSERT INTO <table> VALUES (...)
    {
      const match = trimmed.match(/^INSERT\s+INTO\s+([\w-]+)\s+VALUES\s*\(([\s\S]*?)\)\s*;?$/i);
      if (match) {
        const table = match[1];
        const rawSchema = await database.get(schemaKey(table));
        if (!rawSchema) throw new SqlError(404, "table_not_found", `Table "${table}" does not exist.`);
        const cols = JSON.parse(rawSchema.toString("utf8"));
        const values = splitArgs(match[2]).map(parseLiteral);
        const indexRaw = await database.get(rowIndexKey(table));
        let index = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        const row = {};
        cols.forEach((col, i) => { row[col.name] = enforceType(col, values[i] !== undefined ? values[i] : null); });
        await database.put(rowKey(table, index), Buffer.from(safeStringify(row)));
        index++;
        await database.put(rowIndexKey(table), Buffer.from(String(index)));
        return { ok: true, message: `Inserted 1 row into "${table}".`, rows: 1 };
      }
    }

    // SELECT ... FROM ... [WHERE ...] [ORDER BY ...] [LIMIT ...]
    {
      const match = trimmed.match(/^SELECT\s+(.+?)\s+FROM\s+([\w-]+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER BY\s+(\w+)(?:\s+(ASC|DESC))?)?(?:\s+LIMIT\s+(\d+))?\s*;?$/i);
      if (match) {
        const cols = match[1].split(",").map((c) => c.trim());
        const table = match[2];
        const whereParts = match[3] ? parseWhereClause(match[3]) : [];
        const orderCol = match[4];
        const orderDir = match[5] ? match[5].toUpperCase() : "ASC";
        const limit = match[6] ? Number(match[6]) : Infinity;

        const rawSchema = await database.get(schemaKey(table));
        if (!rawSchema) throw new SqlError(404, "table_not_found", `Table "${table}" does not exist.`);

        const selectAll = cols.length === 1 && cols[0] === "*";
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        const rows = [];
        for (let i = 0; i < count; i++) {
          const rawRow = await database.get(rowKey(table, i));
          if (rawRow) {
            const row = JSON.parse(rawRow.toString("utf8"));
            if (whereParts.length === 0 || evaluateWhere(whereParts, row)) {
              const picked = {};
              if (selectAll) { picked.row = row; } else { cols.forEach((c) => { picked[c] = row[c] ?? null; }); }
              rows.push({ ...picked, _row: row });
            }
          }
        }

        if (orderCol) {
          rows.sort((a, b) => {
            const av = a._row[orderCol] ?? null;
            const bv = b._row[orderCol] ?? null;
            if (av === bv) return 0;
            if (av === null) return orderDir === "ASC" ? -1 : 1;
            if (bv === null) return orderDir === "ASC" ? 1 : -1;
            return orderDir === "ASC" ? (av < bv ? -1 : 1) : (av > bv ? -1 : 1);
          });
        }

        const limited = rows.slice(0, limit);
        return { ok: true, rows: limited.map((r) => { const { _row: _, ...rest } = r; return rest; }), count: limited.length };
      }
    }

    // DELETE FROM <table>
    {
      const match = trimmed.match(/^DELETE\s+FROM\s+([\w-]+)\s*;?$/i);
      if (match) {
        const table = match[1];
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        for (let i = 0; i < count; i++) await database.delete(rowKey(table, i));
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
        for (let i = 0; i < count; i++) await database.delete(rowKey(table, i));
        return { ok: true, message: `Table "${table}" dropped.` };
      }
    }

    // SELECT <expr> [, ...] (no FROM)
    {
      const match = trimmed.match(/^SELECT\s+(.+?)\s*;?$/i);
      if (match && !/FROM\b/i.test(match[1])) {
        const exprs = match[1].split(",").map((e) => e.trim());
        const row = {};
        for (const expr of exprs) row[expr] = evaluateExpression(expr);
        return { ok: true, rows: [row], count: 1 };
      }
    }

    throw new SqlError(400, "unsupported_statement", "Unsupported SQL statement.");
  }

  return { executeSql };
}
