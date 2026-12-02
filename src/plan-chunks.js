export class PlanError extends Error {
  constructor(code) {
    super(code);
    this.name = "PlanError";
    this.code = code;
  }
}

const MIME_FORMATS = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/webm": "webm",
  "video/webm": "webm",
  "video/mp4": "mp4",
};

export function baseNameFromFileName(fileName) {
  const leaf = String(fileName ?? "").split(/[/\\]/).pop() ?? "";
  const withoutExtension = leaf.replace(/\.[^.]+$/, "");
  const cleaned = withoutExtension
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "recording";
}

function assertChunkMinutes(chunkMinutes) {
  if (
    typeof chunkMinutes !== "number" ||
    !Number.isFinite(chunkMinutes) ||
    chunkMinutes < 1 ||
    chunkMinutes > 60
  ) {
    throw new PlanError("INVALID_CHUNK_MINUTES");
  }
}

function assertDuration(totalSeconds) {
  if (typeof totalSeconds !== "number" || !Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    throw new PlanError("INVALID_DURATION");
  }
}

export function planChunks(totalSeconds, chunkMinutes, baseName = "recording") {
  assertChunkMinutes(chunkMinutes);
  assertDuration(totalSeconds);

  const chunkSeconds = chunkMinutes * 60;
  let count = Math.floor(totalSeconds / chunkSeconds);
  const remainder = totalSeconds - count * chunkSeconds;
  if (remainder > 0.001) count += 1;
  if (count < 1) count = 1;

  const safeBase = baseNameFromFileName(baseName);
  const parts = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    const end = index === count - 1 ? totalSeconds : Math.min(totalSeconds, start + chunkSeconds);
    const number = index + 1;
    parts.push({
      index: number,
      start,
      end,
      duration: end - start,
      filename: `${safeBase}_${String(number).padStart(3, "0")}.mp3`,
    });
    start = end;
  }
  return parts;
}

export function sourceFormat(fileName, mimeType = "") {
  const match = String(fileName ?? "")
    .toLowerCase()
    .match(/\.([a-z0-9]{1,8})$/);
  if (match) return match[1];
  const mime = String(mimeType ?? "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  return MIME_FORMATS[mime] ?? "bin";
}

export function shouldCopyAudio(format) {
  return String(format ?? "").toLowerCase() === "mp3";
}

function formatSeconds(value) {
  return String(Math.round(value * 1000) / 1000);
}

export function ffmpegArgsForPart(part, { inputPath, isLast, copyAudio }) {
  const duration = isLast ? part.duration + 1 : part.duration;
  const args = [
    "-ss",
    formatSeconds(part.start),
    "-i",
    inputPath,
    "-map",
    "0:a:0",
    "-vn",
    "-t",
    formatSeconds(duration),
  ];
  if (copyAudio) {
    args.push("-c:a", "copy", "-reset_timestamps", "1");
  } else {
    args.push("-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k");
  }
  args.push(`/out/part_${String(part.index).padStart(3, "0")}.mp3`);
  return args;
}

export function parseFfmpegClock(message) {
  const match = String(message).match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (minutes > 59 || seconds >= 60) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

export function overallProgress(parts, activeIndex, encodedSeconds) {
  const total = parts.reduce((sum, part) => sum + part.duration, 0);
  if (total <= 0) return 0;
  let done = 0;
  for (const part of parts) {
    if (part.index < activeIndex) done += part.duration;
  }
  const active = parts.find((part) => part.index === activeIndex);
  const current = Math.min(active.duration, Math.max(0, encodedSeconds));
  return Math.min(1, (done + current) / total);
}
