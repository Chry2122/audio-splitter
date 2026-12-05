import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "vendor", "ffmpeg"), { recursive: true });
await mkdir(join(dist, "ffmpeg"), { recursive: true });

for (const file of ["index.html", "styles.css", "app.js", "accept-audio.js", "plan-chunks.js", "plan-merge.js", "zip-store.js"]) {
  await cp(join(root, "src", file), join(dist, file));
}

await cp(join(root, "node_modules/@ffmpeg/ffmpeg/dist/esm"), join(dist, "vendor/ffmpeg"), {
  recursive: true,
});
await cp(
  join(root, "node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.js"),
  join(dist, "ffmpeg/ffmpeg-core.js"),
);
await cp(
  join(root, "node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.wasm"),
  join(dist, "ffmpeg/ffmpeg-core.wasm"),
);
