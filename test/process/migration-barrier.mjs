// Pause the real migration after SQLite has returned the old columns. Starting two
// processes at the same time alone cannot reliably reproduce a stale schema snapshot.
import { readSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  if (sql !== "pragma table_info(projects)") return statement;
  const all = statement.all.bind(statement);
  statement.all = (...args) => {
    const rows = all(...args);
    if (!rows.some((row) => row.name === "source")) {
      process.stdout.write("migration: read legacy projects schema\n");
      readSync(0, Buffer.alloc(1), 0, 1);
    }
    return rows;
  };
  return statement;
};
