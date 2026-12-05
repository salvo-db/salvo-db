import { readFile, writeFile } from "node:fs/promises";

export const MODES = ["kv", "sql"];

export function modeFilePath(databasePath) {
  return `${databasePath}.mode.json`;
}

export async function loadMode(databasePath) {
  try {
    const raw = await readFile(modeFilePath(databasePath), "utf8");
    const parsed = JSON.parse(raw);
    if (MODES.includes(parsed.mode)) {
      return parsed.mode;
    }
  } catch {
    // No mode file yet; default to KV.
  }
  return "kv";
}

export async function saveMode(databasePath, mode) {
  if (!MODES.includes(mode)) {
    throw new TypeError("mode must be \"kv\" or \"sql\".");
  }
  await writeFile(modeFilePath(databasePath), JSON.stringify({ mode, version: 1 }) + "\n", "utf8");
  return mode;
}
