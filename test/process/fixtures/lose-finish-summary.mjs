// Interrupt finish after its legacy output file, before its protocol-2 acknowledgement.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (String(to).endsWith("/result.json")) process.exit(17);
};
syncBuiltinESMExports();
