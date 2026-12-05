#!/usr/bin/env node
import { createInterface } from "node:readline";
import { createInterface as createPromptInterface } from "node:readline/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PORT, startDatabaseServer } from "./server.js";
import { EncryptionKeyMissingError, FileDatabase } from "./database.js";
import { loadMode, saveMode } from "./mode.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJsonUrl = new URL("../package.json", import.meta.url);

async function readVersion() {
  try {
    const pkg = JSON.parse((await readFile(packageJsonUrl, "utf8")).replace(/^\uFEFF/, ""));
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const colors = {
  orange: "\u001b[38;5;208m",
  bold: "\u001b[1m",
  muted: "\u001b[38;5;244m",
  cyan: "\u001b[36m",
  green: "\u001b[32m",
  purple: "\u001b[35m",
  red: "\u001b[31m",
  yellow: "\u001b[33m",
  white: "\u001b[37m",
  reset: "\u001b[0m",
};

const logoRows = [
  "      ##############",
  "  ######################",
  "##########################",
  "  ######################",
  "##    ##############    ##",
  "######              ######",
  "####################  ####",
  "  ######################",
  "##    ##############    ##",
  "######              ######",
  "####################  ####",
  "  ######################",
  "##    ##############    ##",
  "######              ######",
  "####################  ####",
  "  ######################",
  "      ##############",
];

function paint(value, style, enabled) {
  return enabled ? `${style}${value}${colors.reset}` : value;
}

function fit(value, width) {
  const characters = Array.from(value);
  if (characters.length <= width) {
    return value;
  }
  return `${characters.slice(0, Math.max(0, width - 3)).join("")}...`;
}

function renderWelcome(databasePath, baseUrl, color, terminalWidth, mode) {
  const width = Math.max(30, Math.min(76, terminalWidth - 2));
  const modeLabel = mode === "sql" ? "SQL" : "KV";
  const sidePanel = [
    paint("SALVO DB", `${colors.orange}${colors.bold}`, color),
    paint("DEVELOPER CONSOLE", colors.bold, color),
    "",
    "DATABASE  SINGLE FILE",
    "API       VERSION 1",
    "SERVICE   LOCAL",
    "DASHBOARD AVAILABLE",
    paint(`MODE      ${modeLabel}`, `${colors.purple}${colors.bold}`, color),
  ];
  const mark = width >= 64
    ? logoRows.map((row, index) =>
        `${paint(row.padEnd(28), colors.orange, color)}  ${sidePanel[index] ?? ""}`,
      )
    : [
        ...logoRows.map((row) => paint(row, colors.orange, color)),
        "",
        paint("SALVO DB DEVELOPER CONSOLE", `${colors.orange}${colors.bold}`, color),
      ];
  const rule = paint("-".repeat(width), colors.muted, color);

  return [
    "",
    ...mark,
    "",
    rule,
    `  ${paint("DATABASE FILE", colors.orange, color)}`,
    `  ${fit(JSON.stringify(databasePath), width - 4)}`,
    `  ${paint("HTTP SERVICE", colors.orange, color)}`,
    `  ${baseUrl}`,
    `  ${paint("DASHBOARD", colors.orange, color)}`,
    `  ${baseUrl}/`,
    rule,
    "",
  ].join("\n");
}

function renderHelp(color, version, mode) {
  const command = (name, description) =>
    `  ${paint(name.padEnd(22), colors.cyan, color)}${paint("·", colors.muted, color)} ${description}`;

  const kvCommands = [
    command("help", "Show this help"),
    command("status", "Service health check"),
    command("stats", "Database statistics (entries, size)"),
    command("keys", "List all key names"),
    command("inspect", "File diagnostics"),
    command("get <key>", "Read a value"),
    command("put <key> <text>", "Write UTF-8 text"),
    command("delete <key>", "Delete a value (asks to confirm)"),
    command("exit / quit", "Close the console"),
  ];

  const sqlCommands = [
    command("sql <query>", "Execute SQL query (mode requires auth or SQL mode)"),
  ];

  const allCommands = kvCommands;
  if (mode === "sql") {
    allCommands.push(...sqlCommands);
  }

  return [
    "",
    paint("╭─ SALVO DB DEVELOPER CONSOLE", `${colors.orange}${colors.bold}`, color),
    paint(`│  Version ${version} · Single-file key-value store`, colors.muted, color),
    paint("╰─", colors.muted, color),
    "",
    paint("COMMANDS", colors.bold, color),
    ...allCommands,
    "",
  ].join("\n");
}

function renderBanner(title, color) {
  const bar = paint("─".repeat(52), colors.orange, color);
  return `\n${bar}\n  ${paint(title, `${colors.bold}${colors.cyan}`, color)}\n${bar}\n`;
}

function splitCommand(line) {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(line.trimStart());
  const command = match?.[1];
  return command === undefined
    ? { command: "", args: "" }
    : { command: command.toLowerCase(), args: match?.[2] ?? "" };
}

function getBaseUrl(value) {
  const port = Number(process.env.SALVO_DB_PORT ?? DEFAULT_PORT);
  const url = new URL(value ?? `http://127.0.0.1:${port}`);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new TypeError("The developer console only connects to a local HTTP service.");
  }
  return url.origin;
}

async function request(baseUrl, path, options = {}) {
  let response;
  try {
    response = await fetch(new URL(path, baseUrl), {
      ...options,
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    throw new Error(
      `Could not reach ${baseUrl}. Start the database service with "npm start".`,
      { cause: error },
    );
  }

  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      const parsed = JSON.parse(body);
      message = parsed.error?.message ?? body;
    } catch {
      message = body || response.statusText;
    }
    throw new Error(`Service returned HTTP ${response.status}: ${message}`);
  }
  return response;
}

export async function runCli(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const databasePath = resolve(
    options.databasePath ?? process.env.SALVO_DB_FILE ?? "salvo.db",
  );
  const baseUrl = getBaseUrl(options.baseUrl);
  const terminalWidth = options.terminalWidth ?? output.columns ?? 80;
  const color =
    options.color ??
    (input.isTTY === true &&
      output.isTTY === true &&
      process.env.NO_COLOR === undefined &&
      process.env.TERM !== "dumb");
  const version = await readVersion();
  const mode = await loadMode(databasePath);

  const terminal = createInterface({
    input,
    output,
    terminal: input.isTTY === true && output.isTTY === true,
  });
  const lines = terminal[Symbol.asyncIterator]();
  const ask = async (prompt) => {
    output.write(prompt);
    const line = await lines.next();
    return line.done ? undefined : line.value;
  };

  try {
    output.write(renderWelcome(databasePath, baseUrl, color, terminalWidth, mode));
    output.write(`${renderHelp(color, version, mode)}\n`);

    while (true) {
      const line = await ask("salvodb-dev> ");
      if (line === undefined) {
        break;
      }

      if (line.includes("\n") || line.includes("\r")) {
        output.write("Error: Paste detected multiple commands. Please paste one command at a time.\n");
        continue;
      }

      const { command, args } = splitCommand(line);
      if (command.length === 0) {
        continue;
      }
      if (command === "exit" || command === "quit" || command === "q") {
        break;
      }

      try {
        if (command === "help") {
          output.write(`${renderHelp(color, version, mode)}\n`);
        } else if (command === "version" || command === "--version" || command === "-v") {
          output.write(`\n  SALVO DB v${version}\n`);
        } else if (command === "status") {
          const response = await request(baseUrl, "/v1/health");
          const health = await response.json();
          const ok = health.status === "ok";
          output.write(
            `\n${renderBanner("SERVICE STATUS", color)}` +
              `  ${paint("Status", colors.cyan, color)}    ${paint(ok ? "● ONLINE" : "● OFFLINE", ok ? colors.green : colors.red, color)}\n` +
              `  ${paint("Service", colors.cyan, color)}   ${health.service ?? "salvo-db"}\n` +
              `  ${paint("Storage", colors.cyan, color)}   ${health.storage ?? "single-file"}\n` +
              `  ${paint("API", colors.cyan, color)}       ${health.api ?? "v1"}\n`,
          );
        } else if (command === "stats") {
          const response = await request(baseUrl, "/v1/stats");
          const stats = await response.json();
          output.write(
            `\n${renderBanner("DATABASE STATISTICS", color)}` +
              `  ${paint("File", colors.cyan, color)}       ${databasePath}\n` +
              `  ${paint("Entries", colors.cyan, color)}    ${paint(String(stats.entries), colors.bold, color)}\n` +
              `  ${paint("File size", colors.cyan, color)}  ${formatBytes(stats.databaseBytes)}\n`,
          );
        } else if (command === "keys" || command === "list-keys" || command === "ls") {
          const response = await request(baseUrl, "/v1/keys");
          const result = await response.json();
          const keys = result.keys ?? [];
          output.write(`\n${renderBanner("ALL KEYS", color)}`);
          if (keys.length === 0) {
            output.write(`  ${paint("No keys in database.", colors.muted, color)}\n`);
          } else {
            output.write(`  ${paint(`Total: ${result.count}`, colors.muted, color)}\n`);
            for (const key of keys) {
              output.write(`  ${paint("▸", colors.orange, color)} ${paint(JSON.stringify(key), colors.white, color)}\n`);
            }
          }
          output.write("\n");
        } else if (command === "inspect" || command === "debug") {
          const response = await request(baseUrl, "/v1/stats");
          const stats = await response.json();
          output.write(
            `\n${renderBanner("FILE DIAGNOSTICS", color)}` +
              `  ${paint("Database file", colors.cyan, color)}  ${databasePath}\n` +
              `  ${paint("Entries", colors.cyan, color)}         ${stats.entries}\n` +
              `  ${paint("File size", colors.cyan, color)}       ${formatBytes(stats.databaseBytes)}\n` +
              `  ${paint("Encryption", colors.cyan, color)}      ${paint("AES-256-GCM", colors.green, color)}\n`,
          );
        } else if (command === "put") {
          const separator = args.search(/\s/);
          if (separator < 1) {
            output.write("\n  Usage: put <key> <text>\n");
            continue;
          }
          const key = args.slice(0, separator);
          const value = args.slice(separator + 1);
          const response = await request(
            baseUrl,
            `/v1/kv/${encodeURIComponent(key)}`,
            { method: "PUT", body: Buffer.from(value, "utf8") },
          );
          output.write(`\n  ${paint("✓", colors.green, color)} Saved ${paint(JSON.stringify(key), colors.cyan, color)} (${value.length} text units).\n`);
          await response.body?.cancel();
        } else if (command === "get") {
          const key = args.trim();
          if (key.length === 0) {
            output.write("\n  Usage: get <key>\n");
            continue;
          }
          const response = await request(
            baseUrl,
            `/v1/kv/${encodeURIComponent(key)}`,
          );
          const value = Buffer.from(await response.arrayBuffer());
          output.write(
            `\n  ${paint("Key", colors.cyan, color)}    ${JSON.stringify(key)}\n` +
              `  ${paint("Bytes", colors.cyan, color)}  ${value.byteLength}\n` +
              `  ${paint("Value", colors.cyan, color)}  ${JSON.stringify(value.toString("utf8"))}\n`,
          );
        } else if (command === "delete") {
          const key = args.trim();
          if (key.length === 0) {
            output.write("\n  Usage: delete <key>\n");
            continue;
          }
          const confirmation = await ask(`  Confirm delete ${JSON.stringify(key)}? [y/N]: `);
          if (confirmation === undefined) {
            break;
          }
          if (!/^y(es)?$/i.test(confirmation.trim())) {
            output.write("\n  Delete cancelled.\n");
          } else {
            await request(baseUrl, `/v1/kv/${encodeURIComponent(key)}`, {
              method: "DELETE",
            });
            output.write(`\n  ${paint("✓", colors.green, color)} Deleted ${paint(JSON.stringify(key), colors.cyan, color)}.\n`);
          }
        } else if (command === "sql") {
          const query = args.trim();
          if (query.length === 0) {
            output.write("\n  Usage: sql <query>\n");
            continue;
          }
          const response = await request(baseUrl, "/v1/sql", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query }),
          });
          const result = await response.json();
          output.write(`\n${renderBanner("SQL RESULT", color)}`);
          if (result.ok !== undefined) {
            output.write(`  ${paint("OK", colors.green, color)} ${result.message ?? ""}\n`);
          }
          if (result.rows !== undefined && Array.isArray(result.rows)) {
            if (result.rows.length === 0) {
              output.write(`  ${paint("No rows.", colors.muted, color)}\n`);
            } else {
              for (const row of result.rows) {
                output.write(`  ${paint(JSON.stringify(row), colors.white, color)}\n`);
              }
            }
            output.write(`  ${paint("Rows:", colors.muted, color)} ${result.rows.length}\n`);
          }
          output.write("\n");
        } else {
          output.write(
            `\n  ${paint(`Unknown command: ${JSON.stringify(command)}`, colors.red, color)}. Try "help".\n`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.write(
          `\n  ${paint("Command failed:", colors.red, color)} ${JSON.stringify(message)}\n`,
        );
      }
    }

    output.write("\n  Developer console closed.\n");
  } finally {
    terminal.close();
  }
}

export async function runCliWithServer(options = {}) {
  const service = await startDatabaseServer({
    databasePath: options.databasePath,
    keyPath: options.keyPath,
    host: options.host,
    port: options.port,
  });
  const address = service.server.address();
  if (address === null || typeof address !== "object") {
    await service.close();
    throw new Error("The database service did not provide a network address.");
  }

  try {
    await runCli({
      input: options.input,
      output: options.output,
      color: options.color,
      terminalWidth: options.terminalWidth,
      databasePath: service.database.databasePath,
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
  } finally {
    await service.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "init") {
    await initializeEncryptionInteractively();
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "SALVO DB Developer Console\n\n" +
        "`salvo-db init` configures the local encryption key.\n" +
        "`npm run cli` starts the database service and console together.\n" +
        "`npm start` runs the service without the console.\n" +
        "`--version` or `-v` prints the version.\n",
    );
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    const version = await readVersion();
    process.stdout.write(`\n  SALVO DB v${version}\n`);
    return;
  }

  try {
    await runCliWithServer();
  } catch (error) {
    if (!(error instanceof EncryptionKeyMissingError) || process.stdin.isTTY !== true) {
      throw error;
    }
    await initializeEncryptionInteractively();
    await runCliWithServer();
  }
}

function localAddresses() {
  const out = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal) continue;
      if (entry.family === "IPv4") out.push(entry.address);
    }
  }
  return [...new Set(out)];
}

function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Number(bytes);
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  return `${size.toFixed(unitIndex === 0 ? 0 : 2)} ${units[unitIndex]}`;
}

async function initializeEncryptionInteractively() {
  const databasePath = resolve(process.env.SALVO_DB_FILE ?? "salvo.db");
  const prompts = createPromptInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    process.stdout.write(
      "\nSALVO DB encryption setup\n" +
        "Database records use AES-256-GCM. Encryption is required.\n" +
        "Choose a key source. Split key is experimental.\n\n",
    );
    let choice;
    while (choice !== "1" && choice !== "2" && choice !== "3") {
      choice = (await prompts.question(
        "1) Generate a new local key (recommended)\n" +
          "2) Import a local key file\n" +
          "3) Use remote key server (EXPERIMENTAL split key)\n" +
          "Choose [1]: ",
      )).trim();
      if (choice.length === 0) {
        choice = "1";
      }
      if (choice !== "1" && choice !== "2" && choice !== "3") {
        process.stdout.write("Choose 1, 2, or 3.\n");
      }
    }

    const options = {};
    if (choice === "2") {
      options.importFrom = (await prompts.question("Path to existing 32-byte key file: ")).trim();
      if (options.importFrom.length === 0) {
        throw new Error("A key file path is required for import.");
      }
    }
    if (choice === "3") {
      const keyId = randomUUID();
      const token = randomBytes(24).toString("base64url");
      const port = 7420;
      const ips = localAddresses();
      const suggestedHost = ips[0] ?? "<key-server-ip>";
      const suggestedUrl = `http://${suggestedHost}:${port}/v1/keys/${encodeURIComponent(keyId)}`;
      const command =
        `npx -y -p salvo-db salvo-db-key-server --generate --host 0.0.0.0 --port ${port} --key-file ./salvo-db-master.key --key-id ${keyId} --token ${token} --daemon`;
      process.stdout.write(
        "\nEXPERIMENTAL SPLIT KEY\n" +
          "The DB stores only a key reference file. The real 32-byte key stays on the key server.\n" +
          "Run this on the KEY SERVER machine (paste as-is):\n\n" +
          command + "\n\n" +
          "Detected local address(es): " + (ips.length > 0 ? ips.join(", ") : "none detected; use the key server IP") + "\n" +
          "Suggested key URL: " + suggestedUrl + "\n" +
          "After starting it, confirm the URL below (use the key server's reachable IP/hostname).\n" +
          "Warning: protect the key server (firewall/VPN/TLS). Anyone with URL+token can fetch the key.\n\n",
      );
      const url = (await prompts.question(`Key server URL [${suggestedUrl}]: `)).trim() || suggestedUrl;
      let tokenValue = token;
      if (url !== suggestedUrl) {
        process.stdout.write("Using an existing key server URL. Paste the bearer token that key server was started with.\n");
        tokenValue = (await prompts.question("Bearer token: ")).trim();
        if (tokenValue.length === 0) {
          throw new Error("A bearer token is required when using an existing key server URL.");
        }
      }
      let resolvedKeyId = keyId;
      if (url !== suggestedUrl) {
        try {
          const parsed = new URL(url);
          const segments = parsed.pathname.split("/").filter(Boolean);
          const last = segments[segments.length - 1];
          if (last && last.length > 0) resolvedKeyId = last;
        } catch {}
      }
      options.splitKey = { type: "salvo-db-key-ref", version: 1, url, keyId: resolvedKeyId, token: tokenValue, experimental: "split-key" };
    }

    const existingMode = await loadMode(databasePath);
    let modeChoice;
    try {
      while (modeChoice !== "1" && modeChoice !== "2") {
        modeChoice = (await prompts.question(
          "\nChoose database mode:\n" +
            "1) Key-value (KV) mode (recommended)\n" +
            "2) SQL mode (experimental)\n" +
            `Choose [${existingMode === "sql" ? "2" : "1"}]: `,
        )).trim();
        if (modeChoice.length === 0) {
          modeChoice = existingMode === "sql" ? "2" : "1";
        }
        if (modeChoice !== "1" && modeChoice !== "2") {
          process.stdout.write("Choose 1 or 2.\n");
        }
      }
    } catch {
      modeChoice = "1"; // default to KV if stdin is closed / non-interactive
    }
    await saveMode(databasePath, modeChoice === "2" ? "sql" : "kv");

    const result = await FileDatabase.initializeKey(databasePath, options);
    const keyPath = typeof result === "string" ? result : result.keyPath;
    const modeLabel = modeChoice === "2" ? "SQL" : "KV";
    if (choice === "3") {
      process.stdout.write(
        `\nSplit-key reference configured at ${JSON.stringify(keyPath)}.\n` +
          `Mode: ${modeLabel}. The database server will fetch the key from the configured key server.\n` +
          "Keep the key server secure and backed up.\n\n",
      );
    } else {
      process.stdout.write(
        `\nEncryption key configured at ${JSON.stringify(keyPath)}.\n` +
          `Mode: ${modeLabel}. Back up this key securely. It cannot be recovered if lost.\n\n`,
      );
    }
  } finally {
    prompts.close();
  }
}

function isInvokedAsMain() {
  const invokedPath = process.argv[1];
  if (invokedPath === undefined) {
    return false;
  }
  try {
    return realpathSync(resolve(invokedPath)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(invokedPath)).href === import.meta.url;
  }
}

if (isInvokedAsMain()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`SALVO DB Developer Console failed: ${JSON.stringify(message)}\n`);
    process.exitCode = 1;
  });
}
