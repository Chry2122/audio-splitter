import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseSplitFile,
  collectFromEntries,
  combineAudioSelection,
  isAcceptedAudio,
  partitionAudioFiles,
  skippedAudioNotice,
  splitDropNotice,
} from "../src/accept-audio.js";

function named(name, type = "") {
  return { name, type };
}

test("accepted audio follows the formats already used by the file picker", () => {
  assert.equal(isAcceptedAudio("lezione.MP3"), true);
  assert.equal(isAcceptedAudio("nota.wav"), true);
  assert.equal(isAcceptedAudio("clip.m4a"), true);
  assert.equal(isAcceptedAudio("film.mp4", "video/mp4"), true);
  assert.equal(isAcceptedAudio("presa.webm", "video/webm"), true);
  assert.equal(isAcceptedAudio("voce", "audio/ogg"), true);
  assert.equal(isAcceptedAudio("appunti.txt", "text/plain"), false);
  assert.equal(isAcceptedAudio("foto.jpg", "image/jpeg"), false);
  assert.equal(isAcceptedAudio("archivio.zip"), false);
  assert.equal(isAcceptedAudio("vuoto"), false);
});

test("a new selection is appended and the whole list is sorted by name", () => {
  const existing = [named("clip_2.wav"), named("già.mp3")];
  const incoming = [named("clip_10.wav"), named("note.txt"), named("clip_1.wav"), named("foto.jpg")];
  const { files, skipped } = combineAudioSelection(existing, incoming);

  assert.deepEqual(
    files.map((file) => file.name),
    ["clip_1.wav", "clip_2.wav", "clip_10.wav", "già.mp3"],
  );
  assert.deepEqual(
    skipped.map((file) => file.name),
    ["note.txt", "foto.jpg"],
  );
});

test("adding nothing but documents leaves the current files untouched", () => {
  const existing = [named("a.wav")];
  const { files, skipped } = combineAudioSelection(existing, [named("a.txt")]);
  assert.deepEqual(files, existing);
  assert.equal(skipped.length, 1);
});

test("split keeps one audio file and reports the rest", () => {
  const choice = chooseSplitFile([
    named("clip_10.wav"),
    named("leggi.txt"),
    named("clip_2.mp3"),
  ]);

  assert.equal(choice.file.name, "clip_2.mp3");
  assert.deepEqual(
    choice.extra.map((file) => file.name),
    ["clip_10.wav"],
  );
  assert.equal(splitDropNotice(choice), "Per dividere serve un solo file: ho usato clip_2.mp3. Ho ignorato 1 file che non è audio: leggi.txt.");
  assert.equal(splitDropNotice(chooseSplitFile([named("solo.wav")])), "");
  assert.equal(
    splitDropNotice(chooseSplitFile([named("a.txt"), named("b.jpg")])),
    "Ho ignorato 2 file che non sono audio: a.txt, b.jpg.",
  );
});

test("the skip notice stays short when many files are ignored", () => {
  assert.equal(skippedAudioNotice([]), "");
  assert.equal(
    skippedAudioNotice(["a.txt", "b.jpg", "c.pdf", "d.zip", "e.doc"]),
    "Ho ignorato 5 file che non sono audio: a.txt, b.jpg, c.pdf e altri 2.",
  );
});

test("a dropped folder yields the audio files inside it, including nested ones", async () => {
  const nested = {
    isFile: false,
    isDirectory: true,
    createReader() {
      let pending = [[fileEntry("interno.flac"), fileEntry("bozza.txt")]];
      return {
        readEntries(ok) {
          ok(pending.shift() ?? []);
        },
      };
    },
  };
  const folder = {
    isFile: false,
    isDirectory: true,
    createReader() {
      const batches = [[fileEntry("prima.wav"), nested], [fileEntry("seconda.mp3")]];
      return {
        readEntries(ok) {
          ok(batches.shift() ?? []);
        },
      };
    },
  };

  const files = await collectFromEntries([folder, fileEntry("sciolto.ogg")]);
  const { accepted, skipped } = partitionAudioFiles(files);

  assert.deepEqual(
    accepted.map((file) => file.name).sort(),
    ["interno.flac", "prima.wav", "sciolto.ogg", "seconda.mp3"],
  );
  assert.deepEqual(
    skipped.map((file) => file.name),
    ["bozza.txt"],
  );
});

function fileEntry(name, type = "audio/wav") {
  return {
    isFile: true,
    isDirectory: false,
    file(ok) {
      ok(new File(["audio"], name, { type: name.endsWith(".txt") ? "text/plain" : type }));
    },
  };
}
