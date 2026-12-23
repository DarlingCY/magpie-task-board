import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must never read or advance the user's real task-numbering counter:
// every store without an explicit `numberingFile` uses this throwaway file.
process.env.TASKBOARD_NUMBERING_FILE = join(
  mkdtempSync(join(tmpdir(), "taskboard-numbering-test-")),
  "numbering.json",
);
