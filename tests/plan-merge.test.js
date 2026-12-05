import assert from "node:assert/strict";
import test from "node:test";
import { PlanError } from "../src/plan-chunks.js";
import {
  compareFileNames,
  concatDemuxerScript,
  ffmpegArgsForConcatCopy,
  ffmpegArgsForEncodedJoin,
  ffmpegArgsForWholeCopy,
  mergePartStrategy,
  mergeProgress,
  planMerge,
} from "../src/plan-merge.js";

function sources(durations, copyAudio = false) {
  return durations.map((duration) => ({ duration, copyAudio }));
}

test("24 files of 5 minutes at 30 minutes become 4 files of 30 minutes", () => {
  const plan = planMerge(sources(Array(24).fill(5 * 60)), { mode: "minutes", minutes: 30 });

  assert.equal(plan.mode, "minutes");
  assert.equal(plan.totalSeconds, 2 * 60 * 60);
  assert.equal(plan.parts.length, 4);
  assert.deepEqual(
    plan.parts.map((part) => part.duration),
    [1800, 1800, 1800, 1800],
  );
  assert.equal(plan.parts[0].filename, "unione_001.mp3");
  assert.equal(plan.parts[3].filename, "unione_004.mp3");
  assert.equal(plan.parts[0].slices.length, 6);
  assert.equal(plan.parts[3].slices[0].sourceIndex, 18);
  assert.ok(plan.parts.every((part) => part.slices.every((slice) => slice.startInSource === 0 && slice.reachesEnd)));
});

test("the same 24 files requested as 2 outputs become 2 files of 60 minutes", () => {
  const plan = planMerge(sources(Array(24).fill(5 * 60)), { mode: "count", count: 2 });

  assert.equal(plan.parts.length, 2);
  assert.equal(plan.parts[0].duration, 60 * 60);
  assert.equal(plan.parts[1].duration, 60 * 60);
  assert.equal(plan.parts[0].slices.length, 12);
  assert.equal(plan.parts[1].slices[0].sourceIndex, 12);
  assert.equal(plan.parts[1].end, plan.totalSeconds);
});

test("a source file is cut across the boundary and the last output is shorter", () => {
  const plan = planMerge(sources([45, 45, 45]), { mode: "minutes", minutes: 1 });

  assert.equal(plan.parts.length, 3);
  assert.deepEqual(
    plan.parts.map((part) => part.duration),
    [60, 60, 15],
  );
  assert.deepEqual(
    plan.parts[0].slices.map((slice) => [slice.sourceIndex, slice.startInSource, slice.duration, slice.reachesEnd]),
    [
      [0, 0, 45, true],
      [1, 0, 15, false],
    ],
  );
  assert.deepEqual(
    plan.parts[1].slices.map((slice) => [slice.sourceIndex, slice.startInSource, slice.duration, slice.reachesEnd]),
    [
      [1, 15, 30, true],
      [2, 0, 30, false],
    ],
  );
  assert.deepEqual(
    plan.parts[2].slices.map((slice) => [slice.sourceIndex, slice.startInSource, slice.duration, slice.reachesEnd]),
    [[2, 30, 15, true]],
  );
});

test("asking for 2 files splits the total in half", () => {
  const plan = planMerge(sources([45, 45, 45]), { mode: "count", count: 2 });

  assert.equal(plan.parts.length, 2);
  assert.equal(plan.parts[0].duration, 67.5);
  assert.equal(plan.parts[1].duration, 67.5);
  assert.deepEqual(
    plan.parts[0].slices.map((slice) => [slice.sourceIndex, slice.startInSource, slice.duration]),
    [
      [0, 0, 45],
      [1, 0, 22.5],
    ],
  );
  assert.deepEqual(
    plan.parts[1].slices.map((slice) => [slice.sourceIndex, slice.startInSource, slice.duration, slice.reachesEnd]),
    [
      [1, 22.5, 22.5, true],
      [2, 0, 45, true],
    ],
  );
});

test("one output file keeps every source whole and in order", () => {
  const plan = planMerge(sources([10, 20, 5]), { mode: "count", count: 1 });

  assert.equal(plan.parts.length, 1);
  assert.equal(plan.parts[0].duration, 35);
  assert.deepEqual(
    plan.parts[0].slices.map((slice) => [slice.sourceIndex, slice.duration, slice.reachesEnd]),
    [
      [0, 10, true],
      [1, 20, true],
      [2, 5, true],
    ],
  );
});

test("a total shorter than the requested length is one shorter file", () => {
  const plan = planMerge(sources([20, 20]), { mode: "minutes", minutes: 30 });

  assert.equal(plan.parts.length, 1);
  assert.equal(plan.parts[0].duration, 40);
  assert.equal(plan.parts[0].filename, "unione_001.mp3");
});

test("slices stay in order and cover every output without gaps", () => {
  const plan = planMerge(sources([2000, 2500]), { mode: "minutes", minutes: 30 });
  let covered = 0;

  for (const part of plan.parts) {
    assert.equal(part.start, covered);
    const sliceSum = part.slices.reduce((sum, slice) => sum + slice.duration, 0);
    assert.ok(Math.abs(sliceSum - part.duration) < 1e-6);
    covered = part.end;
  }
  assert.equal(covered, 4500);
  assert.equal(plan.parts.at(-1).duration, 900);
});

test("source order changes which file is cut", () => {
  const forward = planMerge(sources([10, 50]), { mode: "count", count: 2 });
  const reversed = planMerge(sources([50, 10]), { mode: "count", count: 2 });

  assert.deepEqual(
    forward.parts[0].slices.map((slice) => [slice.sourceIndex, slice.duration]),
    [
      [0, 10],
      [1, 20],
    ],
  );
  assert.deepEqual(
    reversed.parts[0].slices.map((slice) => [slice.sourceIndex, slice.duration, slice.reachesEnd]),
    [[0, 30, false]],
  );
});

test("file names sort with Italian numeric order", () => {
  const names = ["clip_10.wav", "clip_2.wav", "Èpsilon.mp3", "alfa.mp3", "Clip_1.wav"];
  const sorted = names.slice().sort(compareFileNames);

  assert.deepEqual(sorted, ["alfa.mp3", "Clip_1.wav", "clip_2.wav", "clip_10.wav", "Èpsilon.mp3"]);
});

test("merge rejects empty input, bad durations, bad lengths, and too many tiny files", () => {
  assert.throws(() => planMerge([], { mode: "minutes", minutes: 30 }), (error) => {
    assert.equal(error.code, "NO_SOURCES");
    return error instanceof PlanError;
  });
  assert.throws(() => planMerge(sources([0]), { mode: "count", count: 1 }), (error) => {
    assert.equal(error.code, "INVALID_DURATION");
    return true;
  });
  assert.throws(() => planMerge(sources([120]), { mode: "minutes", minutes: 0 }), (error) => {
    assert.equal(error.code, "INVALID_CHUNK_MINUTES");
    return true;
  });
  assert.throws(() => planMerge(sources([120]), { mode: "minutes", minutes: 61 }), (error) => {
    assert.equal(error.code, "INVALID_CHUNK_MINUTES");
    return true;
  });
  assert.throws(() => planMerge(sources([3600]), { mode: "count", count: 1.5 }), (error) => {
    assert.equal(error.code, "INVALID_FILE_COUNT");
    return true;
  });
  assert.throws(() => planMerge(sources([3600]), { mode: "count", count: 0 }), (error) => {
    assert.equal(error.code, "INVALID_FILE_COUNT");
    return true;
  });
  assert.throws(() => planMerge(sources([3600]), { mode: "count", count: 1000 }), (error) => {
    assert.equal(error.code, "INVALID_FILE_COUNT");
    return true;
  });
  assert.throws(() => planMerge(sources([3]), { mode: "count", count: 4 }), (error) => {
    assert.equal(error.code, "INVALID_FILE_COUNT");
    return true;
  });
  assert.throws(() => planMerge(sources([30]), { mode: "parts" }), (error) => {
    assert.equal(error.code, "INVALID_MERGE_MODE");
    return true;
  });
});

test("one output may be shorter than a second, and 999 even pieces are allowed", () => {
  const single = planMerge(sources([0.4]), { mode: "count", count: 1 });
  assert.equal(single.parts.length, 1);
  assert.equal(single.parts[0].duration, 0.4);

  const many = planMerge(sources([999]), { mode: "count", count: 999 });
  assert.equal(many.parts.length, 999);
  assert.equal(many.parts[0].duration, 1);
  assert.equal(many.parts[998].filename, "unione_999.mp3");
});

test("whole mp3 files are copied and a cut forces a new encode", () => {
  const copied = planMerge(sources([300, 300], true), { mode: "count", count: 1 });
  assert.equal(mergePartStrategy(copied.parts[0]), "concat-copy");

  const single = planMerge(sources([300], true), { mode: "count", count: 1 });
  assert.equal(mergePartStrategy(single.parts[0]), "copy");

  const cut = planMerge(sources([45, 45], true), { mode: "minutes", minutes: 1 });
  assert.equal(mergePartStrategy(cut.parts[0]), "concat-encode");
  assert.equal(mergePartStrategy(cut.parts[1]), "encode");

  const wav = planMerge(sources([300, 300], false), { mode: "count", count: 1 });
  assert.equal(mergePartStrategy(wav.parts[0]), "concat-encode");
});

test("encoded joins normalize audio and extend the read only at the end of a source", () => {
  const args = ffmpegArgsForEncodedJoin(
    [
      { inputPath: "/input/src_000.wav", whole: true },
      { inputPath: "/input/src_001.wav", startInSource: 15, duration: 30, reachesEnd: true },
      { inputPath: "/input/src_002.wav", startInSource: 0, duration: 15, reachesEnd: false },
    ],
    "/out/part_001.mp3",
  );

  assert.deepEqual(args.slice(0, 9), [
    "-i",
    "/input/src_000.wav",
    "-ss",
    "15",
    "-t",
    "31",
    "-i",
    "/input/src_001.wav",
    "-ss",
  ]);
  assert.equal(args[9], "0");
  assert.equal(args[10], "-t");
  assert.equal(args[11], "15");
  assert.equal(args.at(-5), "-c:a");
  assert.equal(args.at(-4), "libmp3lame");
  assert.equal(args.at(-7), "-ac");
  assert.equal(args.at(-6), "2");
  assert.equal(args.at(-1), "/out/part_001.mp3");
  assert.match(args[args.indexOf("-filter_complex") + 1], /concat=n=3:v=0:a=1/);
  assert.match(args[args.indexOf("-filter_complex") + 1], /sample_rates=44100:channel_layouts=stereo/);
});

test("concat copy uses a demuxer list and escapes quotes", () => {
  assert.equal(
    concatDemuxerScript(["/input/src_000.mp3", "/input/a'b.mp3"]),
    "file '/input/src_000.mp3'\nfile '/input/a'\\''b.mp3'\n",
  );
  assert.deepEqual(ffmpegArgsForConcatCopy("/work/concat.txt", "/out/part_002.mp3"), [
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    "/work/concat.txt",
    "-c",
    "copy",
    "/out/part_002.mp3",
  ]);
  assert.deepEqual(ffmpegArgsForWholeCopy("/input/src_000.mp3", "/out/part_001.mp3"), [
    "-i",
    "/input/src_000.mp3",
    "-map",
    "0:a:0",
    "-vn",
    "-c:a",
    "copy",
    "/out/part_001.mp3",
  ]);
});

test("merge progress adds finished outputs, finished slices, and the current encode", () => {
  const plan = planMerge(sources([45, 45, 45]), { mode: "minutes", minutes: 1 });

  assert.equal(mergeProgress(plan.parts, 1, 0, 0), 0);
  assert.equal(mergeProgress(plan.parts, 2, 0, 15), 75 / 135);
  assert.equal(mergeProgress(plan.parts, 2, 30, 15), 105 / 135);
  assert.equal(mergeProgress(plan.parts, 3, 0, 100), 1);
});

test("custom base names are sanitized like split names", () => {
  const plan = planMerge(sources([10]), {
    mode: "count",
    count: 1,
    baseName: "Riunione finale.m4a",
  });
  assert.equal(plan.parts[0].filename, "Riunione_finale_001.mp3");
});
