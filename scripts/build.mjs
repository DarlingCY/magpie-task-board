#!/usr/bin/env node
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

for (const [entry, output] of [
  ["src/mcp/bin.ts", "mcp.mjs"],
  ["src/cli.ts", "taskboard.mjs"],
  ["src/service/index.ts", "service.mjs"],
]) {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    outdir: dist,
    target: "node",
    format: "esm",
    naming: output,
    banner: "#!/usr/bin/env node",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

await cp(join(root, "src", "server", "public"), join(dist, "public"), {
  recursive: true,
});

console.log("Built dist/mcp.mjs, dist/taskboard.mjs, dist/service.mjs, dist/public/");
