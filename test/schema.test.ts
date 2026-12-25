import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {ADDED_COLUMNS, FILTERS_TABLE, RAIDS_TABLE, GROUP_TABLES, ensureSchema, SCHEMA, schemaStatements} from "../src/schema";
import {memoryD1} from "./helpers";

const strip = (s: string) => s.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").trim();

test("built-in schema = the migration file", () => {
  assert.equal(strip(SCHEMA), strip(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8")));
});

test("schema can run twice (first start and every later start)", () => {
  const db = new DatabaseSync(":memory:");
  for (let i = 0; i < 2; i++) for (const s of schemaStatements()) db.exec(s);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r: any) => r.name).sort();
  assert.deepEqual(tables, ["chats", "meta", "pool_scans", "pools", "sent", "tokens", "watches"]);
});

test("wrangler.toml has no placeholder database id (Cloudflare creates the database)", () => {
  const t = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.doesNotMatch(t, /^database_id\s*=\s*"REPLACE/m);
});

test("added columns = migration 0002, and adding them again is fine", async () => {
  const m = readFileSync(new URL("../migrations/0002_more_filters.sql", import.meta.url), "utf8");
  assert.deepEqual(strip(m).split(";").map((x) => x.trim()).filter(Boolean), ADDED_COLUMNS);
  const db = memoryD1(); // already has 0001 + 0002 applied
  await ensureSchema(db);
  const cols = (await db.prepare("PRAGMA table_info(watches)").all<{name: string}>()).results.map((c) => c.name);
  for (const c of ["show_mcap", "show_holders", "ignore_mev", "min_mcap", "max_mcap", "links"]) assert.ok(cols.includes(c), c);
});

test("quick replies table = migration 0003", () => {
  assert.equal(strip(FILTERS_TABLE), strip(readFileSync(new URL("../migrations/0003_filters.sql", import.meta.url), "utf8")));
});

test("raids table = migration 0004", () => {
  assert.equal(strip(RAIDS_TABLE), strip(readFileSync(new URL("../migrations/0004_raids.sql", import.meta.url), "utf8")));
});

test("group protection tables = migration 0005", () => {
  assert.equal(strip(GROUP_TABLES), strip(readFileSync(new URL("../migrations/0005_group_tools.sql", import.meta.url), "utf8")));
});
