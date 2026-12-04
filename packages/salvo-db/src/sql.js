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
        await database.delete(schemaKey(table));
        await database.delete(rowIndexKey(table));
        const indexRaw = await database.get(rowIndexKey(table));
        const count = indexRaw ? Number(indexRaw.toString("utf8")) : 0;
        for (let i = 0; i < count; i += 1) {
          await database.delete(rowKey(table, i));
        }
        return { ok: true, message: `Table "${table}" dropped.` };
      }
    }

    throw new SqlError(400, "unsupported_statement",
      "Unsupported SQL statement. Supported: CREATE TABLE, INSERT INTO ... VALUES, SELECT ... FROM, DELETE FROM, DROP TABLE.");
  }

  return { executeSql };
}