import { PlanError, baseNameFromFileName, planChunks } from "./plan-chunks.js";

const EDGE = 0.001;
const MIN_PART_SECONDS = 1;
export const MAX_OUTPUT_FILES = 999;
const MERGE_BASE_NAME = "unione";

function formatSeconds(value) {
  return String(Math.round(value * 1000) / 1000);
}

function assertSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new PlanError("NO_SOURCES");
  }
  for (const source of sources) {
    if (
      typeof source?.duration !== "number" ||
      !Number.isFinite(source.duration) ||
      source.duration <= 0
    ) {
      throw new PlanError("INVALID_DURATION");
    }
  }
}

function assertFileCount(count, totalSeconds) {
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > MAX_OUTPUT_FILES
  ) {
    throw new PlanError("INVALID_FILE_COUNT");
  }
  if (count > 1 && totalSeconds / count < MIN_PART_SECONDS) {
    throw new PlanError("INVALID_FILE_COUNT");
  }
}

export function compareFileNames(left, right) {
  return String(left ?? "").localeCompare(String(right ?? ""), "it", {
    numeric: true,
    sensitivity: "base",
  });
}

export function slicesForRange(sources, start, end) {
  const slices = [];
  let origin = 0;
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex];
    const sourceEnd = origin + source.duration;
    if (sourceEnd > start + 1e-6 && origin < end - 1e-6) {
      const sliceStart = Math.max(start, origin);
      const sliceEnd = Math.min(end, sourceEnd);
      const duration = sliceEnd - sliceStart;
      if (duration > 1e-4) {
        slices.push({
          sourceIndex,
          startInSource: sliceStart - origin,
          duration,
          reachesEnd: sourceEnd - sliceEnd <= EDGE,
          copyAudio: source.copyAudio === true,
        });
      }
    }
    origin = sourceEnd;
    if (origin >= end - 1e-6) break;
  }
  return slices;
}

function withSlices(parts, sources) {
  return parts.map((part) => ({
    ...part,
    slices: slicesForRange(sources, part.start, part.end),
  }));
}

function partsForCount(totalSeconds, count, baseName, sources) {
  assertFileCount(count, totalSeconds);
  const safeBase = baseNameFromFileName(baseName);
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    const start = (totalSeconds * index) / count;
    const end = index === count - 1 ? totalSeconds : (totalSeconds * (index + 1)) / count;
    const number = index + 1;
    parts.push({
      index: number,
      start,
      end,
      duration: end - start,
      filename: `${safeBase}_${String(number).padStart(3, "0")}.mp3`,
    });
  }
  return withSlices(parts, sources);
}

export function planMerge(sources, options = {}) {
  assertSources(sources);
  const totalSeconds = sources.reduce((sum, source) => sum + source.duration, 0);
  const baseName = options.baseName ?? MERGE_BASE_NAME;
  const mode = options.mode ?? "minutes";

  if (mode === "minutes") {
    return {
      totalSeconds,
      mode,
      parts: withSlices(planChunks(totalSeconds, options.minutes, baseName), sources),
    };
  }
  if (mode === "count") {
    return {
      totalSeconds,
      mode,
      parts: partsForCount(totalSeconds, options.count, baseName, sources),
    };
  }
  throw new PlanError("INVALID_MERGE_MODE");
}

export function mergePartStrategy(part) {
  if (!part?.slices?.length) throw new PlanError("NO_SOURCES");
  const wholeCopy = part.slices.every(
    (slice) => slice.copyAudio === true && slice.startInSource <= EDGE && slice.reachesEnd === true,
  );
  if (part.slices.length === 1) return wholeCopy ? "copy" : "encode";
  return wholeCopy ? "concat-copy" : "concat-encode";
}

function audioFilter(index) {
  return `[${index}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,asetpts=PTS-STARTPTS[s${index}]`;
}

export function ffmpegArgsForEncodedJoin(slices, outputPath) {
  if (!Array.isArray(slices) || slices.length === 0) throw new PlanError("NO_SOURCES");
  const args = [];
  const labels = [];
  slices.forEach((slice, index) => {
    if (!slice.whole) {
      const readDuration = slice.reachesEnd ? slice.duration + 1 : slice.duration;
      args.push("-ss", formatSeconds(slice.startInSource), "-t", formatSeconds(readDuration));
    }
    args.push("-i", slice.inputPath);
    labels.push(`[s${index}]`);
  });
  // One sample rate and channel layout, otherwise the concat filter refuses mixed files.
  const filter = `${slices.map((_, index) => audioFilter(index)).join(";")};${labels.join("")}concat=n=${slices.length}:v=0:a=1[joined]`;
  args.push(
    "-filter_complex",
    filter,
    "-map",
    "[joined]",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "128k",
    outputPath,
  );
  return args;
}

export function ffmpegArgsForWholeCopy(inputPath, outputPath) {
  return ["-i", inputPath, "-map", "0:a:0", "-vn", "-c:a", "copy", outputPath];
}

export function concatDemuxerScript(paths) {
  const lines = paths.map((path) => {
    const escaped = String(path).replaceAll("'", "'\\''");
    return `file '${escaped}'`;
  });
  return `${lines.join("\n")}\n`;
}

export function ffmpegArgsForConcatCopy(listPath, outputPath) {
  return ["-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outputPath];
}

export function mergeProgress(parts, activeIndex, finishedInPart, encodedSeconds) {
  const total = parts.reduce((sum, part) => sum + part.duration, 0);
  if (total <= 0) return 0;
  let done = 0;
  for (const part of parts) {
    if (part.index < activeIndex) done += part.duration;
  }
  const active = parts.find((part) => part.index === activeIndex);
  const current = Math.min(
    active ? active.duration : 0,
    Math.max(0, finishedInPart) + Math.max(0, encodedSeconds),
  );
  return Math.min(1, (done + current) / total);
}
