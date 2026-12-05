import { sourceFormat } from "./plan-chunks.js";
import { compareFileNames } from "./plan-merge.js";

const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "oga",
  "opus",
  "flac",
  "webm",
  "wma",
  "aiff",
  "aif",
  "aifc",
  "mp4",
  "mpeg",
  "mp2",
  "caf",
  "m4b",
  "mkv",
]);

export function isAcceptedAudio(fileName, mimeType = "") {
  const format = sourceFormat(fileName, "");
  if (AUDIO_EXTENSIONS.has(format)) return true;
  const mime = String(mimeType ?? "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  return mime.startsWith("audio/") || mime === "video/webm" || mime === "video/mp4";
}

export function partitionAudioFiles(files) {
  const accepted = [];
  const skipped = [];
  for (const file of files ?? []) {
    if (isAcceptedAudio(file?.name, file?.type)) accepted.push(file);
    else skipped.push(file);
  }
  return { accepted, skipped };
}

export function combineAudioSelection(existingFiles, incomingFiles) {
  const { accepted, skipped } = partitionAudioFiles(incomingFiles);
  const files = [...(existingFiles ?? []), ...accepted].sort((left, right) =>
    compareFileNames(left?.name, right?.name),
  );
  return { files, skipped };
}

export function chooseSplitFile(files) {
  const { accepted, skipped } = partitionAudioFiles(files);
  const sorted = accepted.slice().sort((left, right) => compareFileNames(left.name, right.name));
  return { file: sorted[0] ?? null, extra: sorted.slice(1), skipped };
}

export function skippedAudioNotice(names) {
  const list = (names ?? []).filter(Boolean);
  if (list.length === 0) return "";
  const label = list.length === 1 ? "1 file che non è audio" : `${list.length} file che non sono audio`;
  const shown = list.slice(0, 3).join(", ");
  const extra = list.length > 3 ? ` e altri ${list.length - 3}` : "";
  return `Ho ignorato ${label}: ${shown}${extra}.`;
}

export function splitDropNotice(choice) {
  const parts = [];
  if (choice?.file && choice.extra?.length > 0) {
    parts.push(`Per dividere serve un solo file: ho usato ${choice.file.name}.`);
  }
  const skipped = skippedAudioNotice((choice?.skipped ?? []).map((file) => file?.name));
  if (skipped) parts.push(skipped);
  return parts.join(" ");
}

function fileFromEntry(entry) {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const read = () => {
      reader.readEntries((batch) => {
        if (!batch?.length) {
          resolve(all);
          return;
        }
        all.push(...batch);
        read();
      }, reject);
    };
    read();
  });
}

async function readEntry(entry, files) {
  if (!entry) return;
  if (entry.isFile) {
    try {
      const file = await fileFromEntry(entry);
      if (file) files.push(file);
    } catch {
      /* This entry could not be read. */
    }
    return;
  }
  if (!entry.isDirectory || typeof entry.createReader !== "function") return;
  let children = [];
  try {
    children = await readAllEntries(entry.createReader());
  } catch {
    return;
  }
  for (const child of children) await readEntry(child, files);
}

export async function collectFromEntries(entries) {
  const files = [];
  for (const entry of entries ?? []) await readEntry(entry, files);
  return files;
}
