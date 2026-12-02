import assert from "node:assert/strict";
import test from "node:test";
import {
  PlanError,
  baseNameFromFileName,
  ffmpegArgsForPart,
  overallProgress,
  parseFfmpegClock,
  planChunks,
  shouldCopyAudio,
  sourceFormat,
} from "../src/plan-chunks.js";

test("seven hours at 30 minutes is 14 equal parts", () => {
  const total = 7 * 60 * 60;
  const parts = planChunks(total, 30);

  assert.equal(parts.length, 14);
  assert.equal(parts[0].start, 0);
  assert.equal(parts[0].end, 1800);
  assert.equal(parts[0].duration, 1800);
  assert.equal(parts[13].start, 13 * 1800);
  assert.equal(parts[13].end, total);
  assert.equal(parts[13].duration, 1800);
  assert.equal(parts[0].filename, "recording_001.mp3");
  assert.equal(parts[13].filename, "recording_014.mp3");
  assert.equal(parts[13].index, 14);
});

test("a short last part covers the remainder", () => {
  const total = 75 * 60;
  const parts = planChunks(total, 30);

  assert.equal(parts.length, 3);
  assert.deepEqual(
    parts.map((part) => [part.start, part.end, part.duration]),
    [
      [0, 1800, 1800],
      [1800, 3600, 1800],
      [3600, 4500, 900],
    ],
  );
  assert.equal(parts[2].filename, "recording_003.mp3");
});

test("seven hours and 10 minutes ends with a 10 minute part", () => {
  const total = 7 * 3600 + 10 * 60;
  const parts = planChunks(total, 30);

  assert.equal(parts.length, 15);
  assert.equal(parts[14].start, 14 * 1800);
  assert.equal(parts[14].end, total);
  assert.equal(parts[14].duration, 600);
  assert.equal(parts[14].filename, "recording_015.mp3");
});

test("a recording shorter than one chunk is a single short part", () => {
  const parts = planChunks(125.5, 30);

  assert.equal(parts.length, 1);
  assert.equal(parts[0].start, 0);
  assert.equal(parts[0].end, 125.5);
  assert.equal(parts[0].duration, 125.5);
  assert.equal(parts[0].filename, "recording_001.mp3");
});

test("60 minutes is the maximum chunk length and splits an exact hour in one part", () => {
  const parts = planChunks(60 * 60, 60);

  assert.equal(parts.length, 1);
  assert.equal(parts[0].start, 0);
  assert.equal(parts[0].end, 3600);
});

test("one extra second after a 60 minute chunk starts a short second part", () => {
  const parts = planChunks(60 * 60 + 1, 60);

  assert.equal(parts.length, 2);
  assert.equal(parts[1].start, 3600);
  assert.equal(parts[1].end, 3601);
  assert.equal(parts[1].duration, 1);
});

test("parts stay contiguous and cover the whole duration", () => {
  const total = 10000.4;
  const parts = planChunks(total, 12.5);

  assert.ok(parts.length > 1);
  assert.equal(parts[0].start, 0);
  assert.equal(parts.at(-1).end, total);
  assert.ok(parts.at(-1).duration < 12.5 * 60);

  for (let index = 1; index < parts.length; index += 1) {
    assert.equal(parts[index].start, parts[index - 1].end);
    assert.equal(parts[index].index, index + 1);
    assert.ok(parts[index].duration > 0);
  }

  const sum = parts.reduce((totalSeconds, part) => totalSeconds + part.duration, 0);
  assert.ok(Math.abs(sum - total) < 1e-6);
});

test("chunk length 1 minute is valid", () => {
  const parts = planChunks(90, 1);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].duration, 30);
});

test("chunk length 0 is invalid", () => {
  assert.throws(() => planChunks(3600, 0), (error) => {
    assert.ok(error instanceof PlanError);
    assert.equal(error.code, "INVALID_CHUNK_MINUTES");
    return true;
  });
});

test("chunk length over 60 minutes is invalid", () => {
  assert.throws(() => planChunks(3600, 61), (error) => {
    assert.equal(error.code, "INVALID_CHUNK_MINUTES");
    return true;
  });
  assert.throws(() => planChunks(3600, 60.001), (error) => {
    assert.equal(error.code, "INVALID_CHUNK_MINUTES");
    return true;
  });
});

test("negative, fractional under a minute, and non-numeric chunk lengths are invalid", () => {
  for (const minutes of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => planChunks(3600, minutes), (error) => {
      assert.equal(error.code, "INVALID_CHUNK_MINUTES");
      return true;
    });
  }
});

test("duration 0 is invalid", () => {
  assert.throws(() => planChunks(0, 30), (error) => {
    assert.equal(error.code, "INVALID_DURATION");
    return true;
  });
});

test("negative and non-numeric durations are invalid", () => {
  for (const duration of [-10, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => planChunks(duration, 30), (error) => {
      assert.equal(error.code, "INVALID_DURATION");
      return true;
    });
  }
});

test("file names become safe numbered mp3 names", () => {
  assert.equal(baseNameFromFileName("Riunione finale.m4a"), "Riunione_finale");
  assert.equal(planChunks(10, 30, "Riunione finale.m4a")[0].filename, "Riunione_finale_001.mp3");
  assert.equal(baseNameFromFileName("../../segreto.wav"), "segreto");
  assert.equal(baseNameFromFileName("   "), "recording");
  assert.equal(baseNameFromFileName(""), "recording");
  assert.equal(planChunks(10, 30)[0].filename, "recording_001.mp3");
  assert.equal(baseNameFromFileName(`${"a".repeat(80)}.mp3`).length, 48);
});

test("source format prefers the extension and falls back to the mime type", () => {
  assert.equal(sourceFormat("lezione.M4A", ""), "m4a");
  assert.equal(sourceFormat("clip.webm", "video/webm"), "webm");
  assert.equal(sourceFormat("a.flac", "audio/mpeg"), "flac");
  assert.equal(sourceFormat("voce", "audio/mpeg"), "mp3");
  assert.equal(sourceFormat("voce", "audio/wav"), "wav");
  assert.equal(sourceFormat("voce", "audio/ogg"), "ogg");
  assert.equal(sourceFormat("x", ""), "bin");
});

test("only mp3 input is copied instead of re-encoded", () => {
  assert.equal(shouldCopyAudio("mp3"), true);
  assert.equal(shouldCopyAudio("MP3"), true);
  assert.equal(shouldCopyAudio("wav"), false);
  assert.equal(shouldCopyAudio("m4a"), false);
  assert.equal(shouldCopyAudio("bin"), false);
});

test("ffmpeg seeks each part and re-encodes non-mp3 audio", () => {
  const part = {
    index: 2,
    start: 1800,
    end: 3600,
    duration: 1800,
    filename: "recording_002.mp3",
  };

  assert.deepEqual(
    ffmpegArgsForPart(part, {
      inputPath: "/input/source.wav",
      isLast: false,
      copyAudio: false,
    }),
    [
      "-ss",
      "1800",
      "-i",
      "/input/source.wav",
      "-map",
      "0:a:0",
      "-vn",
      "-t",
      "1800",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "/out/part_002.mp3",
    ],
  );
});

test("the last part may be short and the encoder is allowed one extra second", () => {
  const part = {
    index: 3,
    start: 3600,
    end: 4500,
    duration: 900,
    filename: "recording_003.mp3",
  };

  const args = ffmpegArgsForPart(part, {
    inputPath: "/input/source.flac",
    isLast: true,
    copyAudio: false,
  });

  assert.equal(args[0], "-ss");
  assert.equal(args[1], "3600");
  assert.deepEqual(args.slice(args.indexOf("-t"), args.indexOf("-t") + 2), ["-t", "901"]);
  assert.equal(args.at(-1), "/out/part_003.mp3");
});

test("mp3 input is stream-copied from the planned start", () => {
  const part = {
    index: 1,
    start: 0,
    end: 1800,
    duration: 1800,
    filename: "recording_001.mp3",
  };

  assert.deepEqual(
    ffmpegArgsForPart(part, {
      inputPath: "/input/source.mp3",
      isLast: false,
      copyAudio: true,
    }),
    [
      "-ss",
      "0",
      "-i",
      "/input/source.mp3",
      "-map",
      "0:a:0",
      "-vn",
      "-t",
      "1800",
      "-c:a",
      "copy",
      "-reset_timestamps",
      "1",
      "/out/part_001.mp3",
    ],
  );
});

test("ffmpeg clock logs become seconds", () => {
  assert.equal(parseFfmpegClock("size=128kB time=01:02:03.50 bitrate=128.0kbits/s"), 3723.5);
  assert.equal(parseFfmpegClock("time=00:00:00.00"), 0);
  assert.equal(parseFfmpegClock("Duration: 00:01:00.00"), null);
});

test("progress sums finished parts and the current encode", () => {
  const parts = planChunks(75 * 60, 30);
  assert.equal(overallProgress(parts, 2, 900), 2700 / 4500);
  assert.equal(overallProgress(parts, 3, 10_000), 1);
  assert.equal(overallProgress(parts, 1, 0), 0);
});
