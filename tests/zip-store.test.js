import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildStoredZipBytes, buildStoredZipFromBlobs, crc32 } from "../src/zip-store.js";

const execFileAsync = promisify(execFile);

async function unzip(bytes) {
  const dir = await mkdtemp(join(tmpdir(), "dividi-zip-"));
  const zipPath = join(dir, "parti.zip");
  await writeFile(zipPath, bytes);
  try {
    const { stdout } = await execFileAsync("python3", [
      "-c",
      `
import json, zipfile
path = ${JSON.stringify(zipPath)}
with zipfile.ZipFile(path) as archive:
    bad = archive.testzip()
    if bad:
        raise SystemExit(f"bad crc: {bad}")
    print(json.dumps({
        "names": archive.namelist(),
        "files": {name: list(archive.read(name)) for name in archive.namelist()},
    }))
`,
    ]);
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("crc32 matches the standard check value", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

test("stored zip keeps mp3 parts in order, including a short name with unicode", async () => {
  const first = Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3]);
  const second = new TextEncoder().encode("parte-corta");
  const bytes = buildStoredZipBytes([
    { name: "città_001.mp3", data: first },
    { name: "città_002.mp3", data: second },
  ]);

  const archive = await unzip(bytes);
  assert.deepEqual(archive.names, ["città_001.mp3", "città_002.mp3"]);
  assert.deepEqual(archive.files["città_001.mp3"], [...first]);
  assert.equal(Buffer.from(archive.files["città_002.mp3"]).toString("utf8"), "parte-corta");
});

test("zip entries can be built from blobs without compressing them", async () => {
  const payload = Uint8Array.from([9, 8, 7, 6, 5]);
  const blob = await buildStoredZipFromBlobs([
    { name: "recording_001.mp3", blob: new Blob([payload]) },
    { name: "recording_002.mp3", blob: new Blob([new Uint8Array([1])]) },
  ]);
  const archive = await unzip(new Uint8Array(await blob.arrayBuffer()));

  assert.deepEqual(archive.names, ["recording_001.mp3", "recording_002.mp3"]);
  assert.deepEqual(archive.files["recording_001.mp3"], [...payload]);
  assert.deepEqual(archive.files["recording_002.mp3"], [1]);
});

test("zip names cannot escape the archive", () => {
  assert.throws(() => buildStoredZipBytes([{ name: "../segreto.mp3", data: new Uint8Array([1]) }]));
  assert.throws(() => buildStoredZipBytes([{ name: "a/b.mp3", data: new Uint8Array([1]) }]));
});
