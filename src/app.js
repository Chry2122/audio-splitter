import { FFmpeg } from "./vendor/ffmpeg/index.js";
import {
  PlanError,
  baseNameFromFileName,
  ffmpegArgsForPart,
  overallProgress,
  parseFfmpegClock,
  planChunks,
  shouldCopyAudio,
  sourceFormat,
} from "./plan-chunks.js";
import { buildStoredZipFromBlobs } from "./zip-store.js";

const fileInput = document.querySelector("#file");
const chosen = document.querySelector("#chosen");
const minutesInput = document.querySelector("#minutes");
const fileInfo = document.querySelector("#file-info");
const plan = document.querySelector("#plan");
const splitButton = document.querySelector("#split");
const cancelButton = document.querySelector("#cancel");
const progressPanel = document.querySelector("#progress-panel");
const statusLine = document.querySelector("#status");
const bar = document.querySelector("#bar");
const notice = document.querySelector("#notice");
const errorBox = document.querySelector("#error");
const results = document.querySelector("#results");
const resultsSummary = document.querySelector("#results-summary");
const zipButton = document.querySelector("#zip");
const downloads = document.querySelector("#downloads");

const coreBase = new URL("./ffmpeg/", import.meta.url);
const defaultFileHint =
  "MP3, WAV, M4A, AAC, OGG, FLAC, WEBM e gli altri formati audio più comuni.";

let ffmpeg = null;
let runToken = 0;
let previewToken = 0;
let cachedFile = null;
let cachedDuration = null;
let durationState = "idle";
let readyParts = [];
let objectUrls = [];
let activePart = null;
let plannedParts = [];
let lastPaint = 0;

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0] ?? null;
  const token = ++previewToken;
  cachedFile = file;
  cachedDuration = null;
  durationState = file ? "reading" : "idle";
  clearResults();
  clearError();
  hideNotice();
  updateFileInfo();
  updatePlan();
  if (!file) return;

  readBrowserDuration(file)
    .then((seconds) => {
      if (token !== previewToken) return;
      cachedDuration = seconds;
      durationState = "ready";
      updateFileInfo();
      updatePlan();
    })
    .catch(() => {
      if (token !== previewToken) return;
      durationState = "unknown";
      updateFileInfo();
      updatePlan();
    });
});

minutesInput.addEventListener("input", updatePlan);

splitButton.addEventListener("click", () => {
  split().catch((error) => {
    console.error(error);
    showError(humanError(error));
    setBusy(false);
  });
});

cancelButton.addEventListener("click", () => {
  runToken += 1;
  ffmpeg?.terminate();
  setBusy(false);
  progressPanel.hidden = true;
  showNotice("Operazione annullata. Il file originale non è stato modificato.");
});

zipButton.addEventListener("click", async () => {
  if (readyParts.length === 0) return;
  zipButton.disabled = true;
  const previous = zipButton.textContent;
  zipButton.textContent = "Preparazione dello ZIP…";
  clearError();
  try {
    const blob = await buildStoredZipFromBlobs(
      readyParts.map((part) => ({ name: part.filename, blob: part.blob })),
    );
    const base = baseNameFromFileName(cachedFile?.name);
    triggerDownload(blob, `${base}_mp3.zip`);
  } catch (error) {
    console.error(error);
    showError("Non riesco a creare lo ZIP. Puoi comunque scaricare i file uno per uno.");
  } finally {
    zipButton.disabled = false;
    zipButton.textContent = previous;
  }
});

function parseMinutes(raw) {
  const text = String(raw ?? "")
    .trim()
    .replace(",", ".");
  if (text === "") return Number.NaN;
  return Number(text);
}

function updatePlan() {
  if (!cachedFile) {
    plan.textContent = "";
    return;
  }
  const minutes = parseMinutes(minutesInput.value);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) {
    plan.textContent = "La durata di ogni parte deve essere compresa tra 1 e 60 minuti.";
    return;
  }
  if (cachedDuration == null) {
    plan.textContent =
      durationState === "unknown"
        ? "La durata verrà letta all'inizio della divisione."
        : "Lettura della durata in corso…";
    return;
  }
  try {
    const parts = planChunks(cachedDuration, minutes, cachedFile.name);
    const last = parts.at(-1);
    const count = parts.length === 1 ? "1 file" : `${parts.length} file`;
    let text = `Durata ${formatDurationIt(cachedDuration)}. Ottieni ${count}: ${parts[0].filename}`;
    if (parts.length > 1) {
      text += ` … ${last.filename}. L'ultima parte dura ${formatDurationIt(last.duration)}.`;
    } else {
      text += ".";
    }
    plan.textContent = text;
  } catch (error) {
    plan.textContent = humanError(error);
  }
}

function updateFileInfo() {
  chosen.textContent = cachedFile ? cachedFile.name : "Nessun file selezionato";
  if (!cachedFile) {
    fileInfo.textContent = defaultFileHint;
    return;
  }
  const bits = [cachedFile.name, formatBytes(cachedFile.size)];
  if (cachedDuration != null) bits.push(formatDurationIt(cachedDuration));
  fileInfo.textContent = bits.join(" · ");
}

async function split() {
  const file = fileInput.files?.[0] ?? null;
  clearError();
  hideNotice();
  clearResults();
  if (!file) {
    showError("Scegli un file audio.");
    return;
  }
  if (file.size === 0) {
    showError("Il file è vuoto.");
    return;
  }

  const minutes = parseMinutes(minutesInput.value);
  const token = ++runToken;
  const active = () => token === runToken;
  setBusy(true);
  bar.value = 0;
  statusLine.textContent = "Preparazione…";

  let mounted = false;
  try {
    statusLine.textContent = "Caricamento del motore audio… la prima volta sono circa 31 MB.";
    const engine = await ensureFfmpeg();
    if (!active()) return;

    const mountedInput = await mountInput(engine, file);
    mounted = true;
    if (!active()) return;

    let duration = cachedFile === file ? cachedDuration : null;
    if (duration == null) {
      statusLine.textContent = "Lettura della durata…";
      try {
        duration = await readBrowserDuration(file);
      } catch {
        duration = await probeDuration(engine, mountedInput.inputPath);
      }
      if (cachedFile === file) {
        cachedDuration = duration;
        durationState = "ready";
        updateFileInfo();
      }
    }
    if (!active()) return;

    plannedParts = planChunks(duration, minutes, file.name);
    updatePlan();
    const logs = [];
    const onLog = ({ message }) => {
      if (!message || !active()) return;
      logs.push(message);
      if (logs.length > 40) logs.shift();
      const clock = parseFfmpegClock(message);
      if (clock == null || !activePart) return;
      paint(
        overallProgress(plannedParts, activePart.index, clock),
        `Parte ${activePart.index} di ${plannedParts.length}: ${activePart.filename}`,
      );
    };
    engine.on("log", onLog);

    try {
      for (const part of plannedParts) {
        if (!active()) return;
        activePart = part;
        paint(
          overallProgress(plannedParts, part.index, 0),
          `Parte ${part.index} di ${plannedParts.length}: ${part.filename}`,
        );
        const blob = await producePart(
          engine,
          part,
          mountedInput.inputPath,
          part.index === plannedParts.length,
          mountedInput.copyAudio,
        );
        if (!active()) return;
        readyParts.push({ filename: part.filename, blob });
      }
    } catch (error) {
      console.error(logs.join("\n"));
      throw error;
    } finally {
      activePart = null;
      engine.off("log", onLog);
    }

    if (!active()) return;
    showResults(file);
    progressPanel.hidden = true;
  } catch (error) {
    if (!active()) return;
    console.error(error);
    progressPanel.hidden = true;
    showError(humanError(error));
  } finally {
    if (mounted && ffmpeg?.loaded) {
      await releaseMount(ffmpeg);
    }
    if (active()) setBusy(false);
  }
}

async function ensureFfmpeg() {
  if (!ffmpeg) ffmpeg = new FFmpeg();
  if (!ffmpeg.loaded) {
    await ffmpeg.load({
      coreURL: new URL("ffmpeg-core.js", coreBase).href,
      wasmURL: new URL("ffmpeg-core.wasm", coreBase).href,
    });
  }
  return ffmpeg;
}

async function mountInput(engine, file) {
  const format = sourceFormat(file.name, file.type);
  const safeExt = /^[a-z0-9]{1,8}$/.test(format) ? format : "bin";
  const inputName = `source.${safeExt}`;
  await releaseMount(engine);
  await engine.createDir("/input");
  const ok = await engine.mount(
    "WORKERFS",
    { blobs: [{ name: inputName, data: file }] },
    "/input",
  );
  if (!ok) throw new Error("WORKERFS");
  try {
    await engine.deleteDir("/out");
  } catch {
    /* The output directory is created below. */
  }
  await engine.createDir("/out");
  return {
    inputPath: `/input/${inputName}`,
    copyAudio: shouldCopyAudio(format),
  };
}

async function releaseMount(engine) {
  try {
    await engine.unmount("/input");
  } catch {
    /* Nothing was mounted. */
  }
  try {
    await engine.deleteDir("/input");
  } catch {
    /* The directory is already gone. */
  }
}

async function probeDuration(engine, inputPath) {
  const out = "/out/duration.txt";
  await deleteIfPresent(engine, out);
  const code = await engine.ffprobe([
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    inputPath,
    "-o",
    out,
  ]);
  let text = "";
  try {
    text = String(await engine.readFile(out, "utf8"));
  } catch {
    text = "";
  }
  await deleteIfPresent(engine, out);
  const seconds = Number(text.trim());
  if (Number.isFinite(seconds) && seconds > 0) return seconds;

  let logged = "";
  const onLog = ({ message }) => {
    logged += `${message}\n`;
  };
  engine.on("log", onLog);
  try {
    await engine.exec(["-hide_banner", "-i", inputPath]);
  } catch (error) {
    logged += String(error?.message ?? error);
  } finally {
    engine.off("log", onLog);
  }
  const match = logged.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (match) {
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
  if (code !== 0) throw new Error("duration");
  throw new Error("duration");
}

async function producePart(engine, part, inputPath, isLast, copyAudio) {
  const outputPath = `/out/part_${String(part.index).padStart(3, "0")}.mp3`;
  const attempt = async (copy) => {
    await deleteIfPresent(engine, outputPath);
    const code = await engine.exec(
      ffmpegArgsForPart(part, { inputPath, isLast, copyAudio: copy }),
    );
    if (code !== 0) throw new Error(`ffmpeg ${code}`);
    const data = await engine.readFile(outputPath);
    await deleteIfPresent(engine, outputPath);
    if (!(data instanceof Uint8Array) || !looksLikeMp3(data)) {
      throw new Error("output");
    }
    return new Blob([new Uint8Array(data)], { type: "audio/mpeg" });
  };

  if (!copyAudio) return attempt(false);
  try {
    return await attempt(true);
  } catch (error) {
    console.error(error);
    return attempt(false);
  }
}

async function deleteIfPresent(engine, path) {
  try {
    await engine.deleteFile(path);
  } catch {
    /* The file was not written. */
  }
}

function looksLikeMp3(bytes) {
  if (bytes.length < 64) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

function readBrowserDuration(file, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const audio = document.createElement("audio");
    audio.preload = "metadata";
    const timer = setTimeout(() => finish(new Error("timeout")), timeoutMs);
    const finish = (failure, value) => {
      clearTimeout(timer);
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      if (failure) reject(failure);
      else resolve(value);
    };
    audio.onloadedmetadata = () => {
      const duration = audio.duration;
      if (!Number.isFinite(duration) || duration <= 0) finish(new Error("duration"));
      else finish(null, duration);
    };
    audio.onerror = () => finish(new Error("metadata"));
    audio.src = url;
  });
}

function showResults(file) {
  results.hidden = false;
  const count = readyParts.length === 1 ? "1 file MP3 è pronto" : `${readyParts.length} file MP3 sono pronti`;
  resultsSummary.textContent = `${count}. Scaricali tutti in un unico ZIP, oppure uno per uno.`;
  downloads.replaceChildren();
  for (const part of readyParts) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = part.filename;
    const link = document.createElement("a");
    const url = URL.createObjectURL(part.blob);
    objectUrls.push(url);
    link.href = url;
    link.download = part.filename;
    link.textContent = "Scarica";
    item.append(name, link);
    downloads.append(item);
  }
  showNotice(`Divisione completata per ${file.name}.`);
}

function paint(ratio, text) {
  const now = performance.now();
  if (now - lastPaint < 150 && ratio < 1) return;
  lastPaint = now;
  statusLine.textContent = text;
  bar.value = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
}

function setBusy(busy) {
  splitButton.disabled = busy;
  fileInput.disabled = busy;
  minutesInput.disabled = busy;
  cancelButton.hidden = !busy;
  progressPanel.hidden = !busy;
}

function clearResults() {
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls = [];
  readyParts = [];
  downloads.replaceChildren();
  results.hidden = true;
}

function showError(text) {
  errorBox.hidden = false;
  errorBox.textContent = text;
}

function clearError() {
  errorBox.hidden = true;
  errorBox.textContent = "";
}

function showNotice(text) {
  notice.hidden = false;
  notice.textContent = text;
}

function hideNotice() {
  notice.hidden = true;
  notice.textContent = "";
}

function humanError(error) {
  if (error instanceof PlanError && error.code === "INVALID_CHUNK_MINUTES") {
    return "La durata di ogni parte deve essere compresa tra 1 e 60 minuti.";
  }
  if (error instanceof PlanError && error.code === "INVALID_DURATION") {
    return "La registrazione non ha una durata valida.";
  }
  const message = String(error?.message ?? error);
  if (message.includes("WORKERFS")) {
    return "Questo browser non riesce a leggere il file a blocchi. Prova con Chrome o Firefox aggiornati.";
  }
  if (message.includes("duration")) {
    return "Non riesco a leggere la durata di questo file.";
  }
  if (message.includes("empty")) {
    return "Il file è vuoto.";
  }
  return "La divisione si è interrotta. Controlla che il file contenga una traccia audio e riprova.";
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function formatBytes(size) {
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDurationIt(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts = [];
  if (hours) parts.push(`${hours} ${hours === 1 ? "ora" : "ore"}`);
  if (minutes) parts.push(`${minutes} ${minutes === 1 ? "minuto" : "minuti"}`);
  if (secs || parts.length === 0) parts.push(`${secs} ${secs === 1 ? "secondo" : "secondi"}`);
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} e ${parts.at(-1)}`;
}
