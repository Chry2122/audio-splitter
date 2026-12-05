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
import {
  compareFileNames,
  concatDemuxerScript,
  ffmpegArgsForConcatCopy,
  ffmpegArgsForEncodedJoin,
  ffmpegArgsForWholeCopy,
  mergePartStrategy,
  mergeProgress,
  planMerge,
} from "./plan-merge.js";
import { buildStoredZipFromBlobs } from "./zip-store.js";
import {
  chooseSplitFile,
  collectFromEntries,
  combineAudioSelection,
  skippedAudioNotice,
  splitDropNotice,
} from "./accept-audio.js";

const ACCEPT_HINT =
  "MP3, WAV, M4A, AAC, OGG, FLAC, WEBM e gli altri formati audio più comuni.";
const JOIN_BATCH = 12;

const fileInput = document.querySelector("#file");
const chosen = document.querySelector("#chosen");
const minutesInput = document.querySelector("#minutes");
const fileInfo = document.querySelector("#file-info");
const plan = document.querySelector("#plan");
const splitButton = document.querySelector("#split");
const mergeButton = document.querySelector("#merge");
const mergeFileInput = document.querySelector("#merge-files");
const mergeChosen = document.querySelector("#merge-chosen");
const mergeMinutesInput = document.querySelector("#merge-minutes");
const mergeCountInput = document.querySelector("#merge-count");
const mergeModeMinutes = document.querySelector("#merge-mode-minutes");
const mergeModeCount = document.querySelector("#merge-mode-count");
const mergeRadios = [...document.querySelectorAll('input[name="merge-mode"]')];
const mergeSortButton = document.querySelector("#merge-sort");
const mergeClearButton = document.querySelector("#merge-clear");
const mergeList = document.querySelector("#merge-list");
const splitDrop = document.querySelector("#split-drop");
const mergeDrop = document.querySelector("#merge-drop");
const mergePlan = document.querySelector("#merge-plan");
const tabSplit = document.querySelector("#tab-split");
const tabMerge = document.querySelector("#tab-merge");
const panelSplit = document.querySelector("#panel-split");
const panelMerge = document.querySelector("#panel-merge");
const modeTabs = [tabSplit, tabMerge];
const lead = document.querySelector("#lead");
const cancelRow = document.querySelector("#cancel-row");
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
const splitLead = lead.textContent;
const mergeLead =
  "Unisce tante registrazioni, nell'ordine che scegli, in uno o più MP3. I file non lasciano questo browser: niente account e niente caricamento su un server.";

let ffmpeg = null;
let runToken = 0;
let previewToken = 0;
let mergePreviewToken = 0;
let mergeSeq = 0;
let cachedFile = null;
let cachedDuration = null;
let durationState = "idle";
let readyParts = [];
let objectUrls = [];
let activePart = null;
let plannedParts = [];
let lastPaint = 0;
let currentMode = "split";
let busy = false;
let zipBaseName = "recording";
let mergeItems = [];
let dragFrom = null;
let durationWatch = Promise.resolve();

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

mergeFileInput.addEventListener("change", () => {
  const files = [...(mergeFileInput.files ?? [])];
  mergeFileInput.value = "";
  addMergeFiles(files);
});

mergeClearButton.addEventListener("click", clearMergeList);

mergeMinutesInput.addEventListener("input", updateMergePlan);
mergeCountInput.addEventListener("input", updateMergePlan);
for (const radio of mergeRadios) {
  radio.addEventListener("change", () => {
    if (!busy) syncMergeInputs();
    updateMergePlan();
  });
}
mergeSortButton.addEventListener("click", () => {
  mergeItems.sort((left, right) => compareFileNames(left.file.name, right.file.name));
  renderMergeList();
  updateMergePlan();
});

mergeButton.addEventListener("click", () => {
  merge().catch((error) => {
    console.error(error);
    showError(humanError(error));
    setBusy(false);
  });
});

for (const tab of modeTabs) {
  tab.addEventListener("click", () => {
    showMode(tab === tabMerge ? "merge" : "split");
  });
  tab.addEventListener("keydown", (event) => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = modeTabs.indexOf(tab);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % modeTabs.length;
    if (event.key === "ArrowLeft") next = (index - 1 + modeTabs.length) % modeTabs.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = modeTabs.length - 1;
    const target = modeTabs[next];
    showMode(target === tabMerge ? "merge" : "split");
    target.focus();
  });
}

cancelButton.addEventListener("click", () => {
  runToken += 1;
  ffmpeg?.terminate();
  setBusy(false);
  progressPanel.hidden = true;
  showNotice("Operazione annullata. I file originali restano come sono.");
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
    triggerDownload(blob, `${zipBaseName}_mp3.zip`);
  } catch (error) {
    console.error(error);
    showError("Non riesco a creare lo ZIP. Puoi comunque scaricare i file uno per uno.");
  } finally {
    zipButton.disabled = false;
    zipButton.textContent = previous;
  }
});

syncMergeInputs();
bindFileDrag();
bindDropZone(splitDrop, (dataTransfer) => {
  receiveSplitDrop(dataTransfer).catch((error) => {
    console.error(error);
    showError("Non riesco a leggere i file rilasciati.");
  });
});
bindDropZone(mergeDrop, (dataTransfer) => {
  receiveMergeDrop(dataTransfer).catch((error) => {
    console.error(error);
    showError("Non riesco a leggere i file rilasciati.");
  });
});
bindZonePicker(splitDrop, fileInput);
bindZonePicker(mergeDrop, mergeFileInput);

function showMode(mode) {
  if (busy || mode === currentMode) return;
  currentMode = mode;
  const merging = mode === "merge";
  panelSplit.hidden = merging;
  panelMerge.hidden = !merging;
  tabSplit.setAttribute("aria-selected", merging ? "false" : "true");
  tabMerge.setAttribute("aria-selected", merging ? "true" : "false");
  tabSplit.tabIndex = merging ? -1 : 0;
  tabMerge.tabIndex = merging ? 0 : -1;
  lead.textContent = merging ? mergeLead : splitLead;
  document.title = merging ? "Unisci audio" : "Dividi audio";
  clearResults();
  clearError();
  hideNotice();
  progressPanel.hidden = true;
}

function parseMinutes(raw) {
  const text = String(raw ?? "")
    .trim()
    .replace(",", ".");
  if (text === "") return Number.NaN;
  return Number(text);
}

function parseCount(raw) {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) return Number.NaN;
  return Number(text);
}

function mergeOptionsFromForm() {
  if (mergeModeCount.checked) {
    return { mode: "count", count: parseCount(mergeCountInput.value) };
  }
  return { mode: "minutes", minutes: parseMinutes(mergeMinutesInput.value) };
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

function updateMergePlan() {
  if (mergeItems.length === 0) {
    mergePlan.textContent = "";
    return;
  }
  const options = mergeOptionsFromForm();
  if (options.mode === "minutes" && (!Number.isFinite(options.minutes) || options.minutes < 1 || options.minutes > 60)) {
    mergePlan.textContent = "La durata di ogni file deve essere compresa tra 1 e 60 minuti.";
    return;
  }
  if (
    options.mode === "count" &&
    (!Number.isInteger(options.count) || options.count < 1 || options.count > 999)
  ) {
    mergePlan.textContent = "Il numero di file deve essere un intero da 1 a 999.";
    return;
  }
  if (mergeItems.some((item) => item.durationState === "empty")) {
    mergePlan.textContent = "Uno dei file è vuoto. Toglilo dalla lista per continuare.";
    return;
  }
  if (mergeItems.some((item) => item.durationState === "reading")) {
    mergePlan.textContent = "Lettura delle durate in corso…";
    return;
  }
  if (mergeItems.some((item) => item.duration == null)) {
    mergePlan.textContent = "La durata di alcuni file verrà letta all'inizio dell'unione.";
    return;
  }
  try {
    const planned = planMerge(
      mergeItems.map((item) => ({ duration: item.duration })),
      options,
    );
    mergePlan.textContent = describeMerge(planned);
  } catch (error) {
    mergePlan.textContent = humanError(error);
  }
}

function describeMerge(planned) {
  const outputs = planned.parts;
  const sourcesLabel =
    mergeItems.length === 1 ? "1 file in ingresso" : `${mergeItems.length} file in ingresso`;
  const text = `${sourcesLabel}, durata totale ${formatDurationIt(planned.totalSeconds)}. `;
  const first = outputs[0];
  const last = outputs.at(-1);
  if (outputs.length === 1) {
    return `${text}Ottieni 1 file da ${formatDurationIt(first.duration)}: ${first.filename}.`;
  }
  const equal = outputs.every((part) => Math.abs(part.duration - first.duration) < 0.5);
  if (equal) {
    return `${text}Ottieni ${outputs.length} file da ${formatDurationIt(first.duration)} ciascuno: ${first.filename} … ${last.filename}.`;
  }
  return `${text}Ottieni ${outputs.length} file: ${first.filename} … ${last.filename}. L'ultimo dura ${formatDurationIt(last.duration)}.`;
}

function updateFileInfo() {
  chosen.textContent = cachedFile ? cachedFile.name : "Nessun file selezionato";
  if (!cachedFile) {
    fileInfo.textContent = ACCEPT_HINT;
    return;
  }
  const bits = [cachedFile.name, formatBytes(cachedFile.size)];
  if (cachedDuration != null) bits.push(formatDurationIt(cachedDuration));
  fileInfo.textContent = bits.join(" · ");
}

function updateMergeChosen() {
  if (mergeItems.length === 0) {
    mergeChosen.textContent = "Nessun file selezionato";
    return;
  }
  const count =
    mergeItems.length === 1 ? "1 file selezionato" : `${mergeItems.length} file selezionati`;
  const bits = [count, formatBytes(mergeItems.reduce((sum, item) => sum + item.file.size, 0))];
  if (mergeItems.every((item) => item.duration != null)) {
    bits.push(formatDurationIt(mergeItems.reduce((sum, item) => sum + item.duration, 0)));
  }
  mergeChosen.textContent = bits.join(" · ");
}

function itemMeta(item) {
  const bits = [formatBytes(item.file.size)];
  if (item.durationState === "reading") bits.push("lettura…");
  else if (item.durationState === "empty") bits.push("file vuoto");
  else if (item.duration != null) bits.push(formatDurationIt(item.duration));
  else bits.push("durata da leggere");
  return bits.join(" · ");
}

function watchDurations(token) {
  const queue = mergeItems.filter((item) => item.durationState === "reading");
  let cursor = 0;
  const run = async () => {
    while (cursor < queue.length) {
      const item = queue[cursor];
      cursor += 1;
      try {
        const seconds = await readBrowserDuration(item.file);
        if (token !== mergePreviewToken) return;
        item.duration = seconds;
        item.durationState = "ready";
      } catch {
        if (token !== mergePreviewToken) return;
        item.durationState = "unknown";
      }
      if (token !== mergePreviewToken) return;
      const meta = mergeList.querySelector(`[data-id="${item.id}"] .meta`);
      if (meta) meta.textContent = itemMeta(item);
      updateMergeChosen();
      updateMergePlan();
    }
  };
  return Promise.all(Array.from({ length: Math.min(4, queue.length) }, run));
}

function renderMergeList(focus) {
  syncListTools();
  mergeList.replaceChildren();
  mergeItems.forEach((item, index) => {
    const row = document.createElement("li");
    row.className = "merge-item";
    row.dataset.id = String(item.id);

    const handle = document.createElement("span");
    handle.className = "handle";
    handle.draggable = !busy;
    handle.title = "Trascina per riordinare";
    handle.setAttribute("aria-hidden", "true");
    handle.textContent = "⋮⋮";

    const text = document.createElement("div");
    text.className = "merge-text";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.file.name;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = itemMeta(item);
    text.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const up = rowButton("Su", `Sposta in alto ${item.file.name}`, "up", () => moveMergeItem(index, -1));
    const down = rowButton("Giù", `Sposta in basso ${item.file.name}`, "down", () =>
      moveMergeItem(index, 1),
    );
    const remove = rowButton("Togli", `Togli ${item.file.name}`, "remove", () => removeMergeItem(index));
    up.disabled = index === 0 || busy;
    down.disabled = index === mergeItems.length - 1 || busy;
    remove.disabled = busy;
    actions.append(up, down, remove);

    wireDrag(handle, row, index);
    row.append(handle, text, actions);
    mergeList.append(row);
  });
  if (focus) {
    mergeList
      .querySelector(`[data-id="${mergeItems[focus.index]?.id}"] [data-action="${focus.action}"]`)
      ?.focus();
  }
}

function rowButton(label, ariaLabel, action, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.setAttribute("aria-label", ariaLabel);
  button.dataset.action = action;
  button.addEventListener("click", onClick);
  return button;
}

function moveMergeItem(index, delta) {
  const next = index + delta;
  if (busy || next < 0 || next >= mergeItems.length) return;
  const [item] = mergeItems.splice(index, 1);
  mergeItems.splice(next, 0, item);
  renderMergeList({ index: next, action: delta < 0 ? "up" : "down" });
  updateMergePlan();
}

function removeMergeItem(index) {
  if (busy) return;
  mergeItems.splice(index, 1);
  const focusIndex = Math.min(index, mergeItems.length - 1);
  renderMergeList(focusIndex >= 0 ? { index: focusIndex, action: "remove" } : null);
  updateMergeChosen();
  updateMergePlan();
}

function addMergeFiles(files) {
  if (busy) return;
  const existing = mergeItems.map((item) => item.file);
  const { files: combined, skipped } = combineAudioSelection(existing, files);
  const noticeText = skippedAudioNotice(skipped.map((file) => file.name));
  const freshFiles = combined.filter((file) => !existing.includes(file));
  if (freshFiles.length === 0) {
    if (noticeText) showNotice(noticeText);
    return;
  }
  const token = ++mergePreviewToken;
  const fresh = freshFiles.map((file) => ({
    id: ++mergeSeq,
    file,
    duration: null,
    durationState: file.size === 0 ? "empty" : "reading",
  }));
  mergeItems = mergeItems.concat(fresh).sort((left, right) => compareFileNames(left.file.name, right.file.name));
  dragFrom = null;
  clearResults();
  clearError();
  if (noticeText) showNotice(noticeText);
  else hideNotice();
  renderMergeList();
  updateMergeChosen();
  updateMergePlan();
  durationWatch = watchDurations(token);
}

function clearMergeList() {
  if (busy || mergeItems.length === 0) return;
  mergePreviewToken += 1;
  mergeItems = [];
  dragFrom = null;
  clearResults();
  clearError();
  hideNotice();
  renderMergeList();
  updateMergeChosen();
  updateMergePlan();
}

function syncListTools() {
  mergeSortButton.hidden = mergeItems.length < 2;
  mergeClearButton.hidden = mergeItems.length === 0;
  mergeSortButton.disabled = busy;
  mergeClearButton.disabled = busy;
}

function isFileDrag(event) {
  const types = event.dataTransfer?.types;
  return types != null && [...types].includes("Files");
}

function bindFileDrag() {
  window.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    document.body.classList.add("file-drag");
  });
  window.addEventListener("dragleave", (event) => {
    if (event.relatedTarget) return;
    document.body.classList.remove("file-drag");
  });
  window.addEventListener("drop", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    document.body.classList.remove("file-drag");
    splitDrop.classList.remove("drop-active");
    mergeDrop.classList.remove("drop-active");
  });
}

function bindDropZone(zone, onDrop) {
  let depth = 0;
  zone.addEventListener("dragenter", (event) => {
    if (!isFileDrag(event) || busy) return;
    event.preventDefault();
    event.stopPropagation();
    depth += 1;
    zone.classList.add("drop-active");
    document.body.classList.add("file-drag");
  });
  zone.addEventListener("dragover", (event) => {
    if (!isFileDrag(event) || busy) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    zone.classList.add("drop-active");
  });
  zone.addEventListener("dragleave", () => {
    depth -= 1;
    if (depth <= 0) {
      depth = 0;
      zone.classList.remove("drop-active");
    }
  });
  zone.addEventListener("drop", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    depth = 0;
    zone.classList.remove("drop-active");
    document.body.classList.remove("file-drag");
    if (busy) return;
    onDrop(event.dataTransfer);
  });
}

function bindZonePicker(zone, input) {
  let ignoreClick = false;
  const open = () => {
    if (!busy && !ignoreClick) input.click();
  };
  zone.addEventListener("drop", () => {
    ignoreClick = true;
    setTimeout(() => {
      ignoreClick = false;
    }, 300);
  });
  zone.addEventListener("click", open);
  zone.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    open();
  });
}

async function filesFromDrop(dataTransfer) {
  const items = [...(dataTransfer?.items ?? [])];
  const entries = [];
  for (const item of items) {
    if (item.kind && item.kind !== "file") continue;
    let entry = null;
    try {
      entry = item.webkitGetAsEntry?.() ?? null;
    } catch {
      entry = null;
    }
    if (entry) entries.push(entry);
  }
  if (entries.length > 0) {
    const nested = await collectFromEntries(entries);
    if (nested.length > 0) return nested;
  }
  return [...(dataTransfer?.files ?? [])];
}

async function receiveSplitDrop(dataTransfer) {
  const choice = chooseSplitFile(await filesFromDrop(dataTransfer));
  const noticeText = splitDropNotice(choice);
  if (!choice.file) {
    if (noticeText) showNotice(noticeText);
    return;
  }
  const transfer = new DataTransfer();
  transfer.items.add(choice.file);
  fileInput.files = transfer.files;
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  if (noticeText) showNotice(noticeText);
}

async function receiveMergeDrop(dataTransfer) {
  addMergeFiles(await filesFromDrop(dataTransfer));
}

function wireDrag(handle, row, index) {
  handle.addEventListener("dragstart", (event) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    dragFrom = index;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(index));
    row.classList.add("dragging");
  });
  row.addEventListener("dragover", (event) => {
    if (dragFrom == null || busy) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.classList.add("drag-over");
  });
  row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
  row.addEventListener("drop", (event) => {
    event.preventDefault();
    row.classList.remove("drag-over");
    const from = dragFrom;
    dragFrom = null;
    if (busy || from == null || from === index) return;
    const [moved] = mergeItems.splice(from, 1);
    mergeItems.splice(index, 0, moved);
    renderMergeList();
    updateMergePlan();
  });
  handle.addEventListener("dragend", () => {
    dragFrom = null;
    row.classList.remove("dragging");
  });
}

function syncMergeInputs() {
  const byMinutes = mergeModeMinutes.checked;
  mergeMinutesInput.disabled = !byMinutes;
  mergeCountInput.disabled = byMinutes;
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
    showResults(`Divisione completata per ${file.name}.`, baseNameFromFileName(file.name));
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

async function merge() {
  clearError();
  hideNotice();
  clearResults();
  const items = mergeItems.slice();
  const options = mergeOptionsFromForm();
  const watch = durationWatch;
  if (items.length === 0) {
    showError("Scegli almeno un file audio.");
    return;
  }
  const empty = items.find((item) => item.file.size === 0 || item.durationState === "empty");
  if (empty) {
    showError(`Il file ${empty.file.name} è vuoto.`);
    return;
  }
  if (options.mode === "minutes" && (!Number.isFinite(options.minutes) || options.minutes < 1 || options.minutes > 60)) {
    showError("La durata di ogni file deve essere compresa tra 1 e 60 minuti.");
    return;
  }
  if (
    options.mode === "count" &&
    (!Number.isInteger(options.count) || options.count < 1 || options.count > 999)
  ) {
    showError("Il numero di file deve essere un intero da 1 a 999.");
    return;
  }

  const token = ++runToken;
  const active = () => token === runToken;
  const progress = { base: 0 };
  setBusy(true);
  bar.value = 0;
  statusLine.textContent = "Preparazione…";

  let mounted = false;
  try {
    statusLine.textContent = "Caricamento del motore audio… la prima volta sono circa 31 MB.";
    const engine = await ensureFfmpeg();
    if (!active()) return;
    await watch;
    if (!active()) return;

    for (const item of items) {
      if (item.duration != null || item.durationState === "ready") continue;
      if (!active()) return;
      statusLine.textContent = `Lettura della durata di ${item.file.name}…`;
      try {
        item.duration = await readBrowserDuration(item.file);
        item.durationState = "ready";
      } catch {
        item.duration = null;
        item.durationState = "unknown";
      }
    }

    const mountedInputs = await mountInputs(engine, items);
    mounted = true;
    if (!active()) return;

    for (let index = 0; index < items.length; index += 1) {
      if (items[index].duration != null) continue;
      if (!active()) return;
      statusLine.textContent = `Lettura della durata di ${items[index].file.name}…`;
      items[index].duration = await probeDuration(engine, mountedInputs[index].inputPath);
      items[index].durationState = "ready";
    }
    if (!active()) return;
    updateMergeChosen();

    const planned = planMerge(
      items.map((item, index) => ({
        duration: item.duration,
        copyAudio: mountedInputs[index].copyAudio,
      })),
      options,
    );
    plannedParts = planned.parts;
    updateMergePlan();
    const logs = [];
    const onLog = ({ message }) => {
      if (!message || !active()) return;
      logs.push(message);
      if (logs.length > 40) logs.shift();
      const clock = parseFfmpegClock(message);
      if (clock == null || !activePart || clock > activePart.duration + 2) return;
      paint(
        mergeProgress(plannedParts, activePart.index, progress.base, clock),
        `File ${activePart.index} di ${plannedParts.length}: ${activePart.filename}`,
      );
    };
    engine.on("log", onLog);

    try {
      for (const part of planned.parts) {
        if (!active()) return;
        activePart = part;
        progress.base = 0;
        paint(
          mergeProgress(planned.parts, part.index, 0, 0),
          `File ${part.index} di ${planned.parts.length}: ${part.filename}`,
        );
        const blob = await produceMergedPart(engine, part, mountedInputs, progress);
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
    const sourcesLabel = items.length === 1 ? "1 file" : `${items.length} file`;
    showResults(`Unione completata a partire da ${sourcesLabel}.`, "unione");
    progressPanel.hidden = true;
  } catch (error) {
    if (!active()) return;
    console.error(error);
    progressPanel.hidden = true;
    showError(humanError(error));
  } finally {
    if (mounted && ffmpeg?.loaded) {
      await cleanupEngine(ffmpeg);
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
  await ensureDir(engine, "/out");
  return {
    inputPath: `/input/${inputName}`,
    copyAudio: shouldCopyAudio(format),
  };
}

async function mountInputs(engine, items) {
  await releaseMount(engine);
  await engine.createDir("/input");
  const mounted = items.map((item, index) => {
    const format = sourceFormat(item.file.name, item.file.type);
    const safeExt = /^[a-z0-9]{1,8}$/.test(format) ? format : "bin";
    const name = `src_${String(index).padStart(3, "0")}.${safeExt}`;
    return {
      name,
      inputPath: `/input/${name}`,
      copyAudio: shouldCopyAudio(format),
      data: item.file,
    };
  });
  const ok = await engine.mount(
    "WORKERFS",
    { blobs: mounted.map(({ name, data }) => ({ name, data })) },
    "/input",
  );
  if (!ok) throw new Error("WORKERFS");
  await ensureDir(engine, "/out");
  await ensureDir(engine, "/work");
  return mounted;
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

async function cleanupEngine(engine) {
  await releaseMount(engine);
  await deleteFilesIn(engine, "/work");
  await deleteFilesIn(engine, "/out");
  for (const path of ["/work", "/out"]) {
    try {
      await engine.deleteDir(path);
    } catch {
      /* The directory is already gone or still holds a mount. */
    }
  }
}

async function ensureDir(engine, path) {
  try {
    await engine.createDir(path);
  } catch {
    /* The directory already exists. */
  }
  await deleteFilesIn(engine, path);
}

async function deleteFilesIn(engine, path) {
  let entries = [];
  try {
    entries = await engine.listDir(path);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry?.name || entry.name === "." || entry.name === ".." || entry.isDir) continue;
    await deleteIfPresent(engine, `${path}/${entry.name}`);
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
    return readOutputBlob(engine, outputPath);
  };

  if (!copyAudio) return attempt(false);
  try {
    return await attempt(true);
  } catch (error) {
    console.error(error);
    return attempt(false);
  }
}

async function produceMergedPart(engine, part, inputs, progress) {
  const outputPath = `/out/part_${String(part.index).padStart(3, "0")}.mp3`;
  const strategy = mergePartStrategy(part);
  if (strategy === "copy" || strategy === "concat-copy") {
    try {
      return await produceCopiedPart(engine, part, inputs, outputPath);
    } catch (error) {
      console.error(error);
    }
  }
  return produceEncodedPart(engine, part, inputs, outputPath, progress);
}

async function produceCopiedPart(engine, part, inputs, outputPath) {
  if (part.slices.length === 1) {
    const input = inputs[part.slices[0].sourceIndex];
    await execOk(engine, ffmpegArgsForWholeCopy(input.inputPath, outputPath));
    return readOutputBlob(engine, outputPath);
  }
  const paths = part.slices.map((slice) => inputs[slice.sourceIndex].inputPath);
  const listPath = "/work/concat.txt";
  await engine.writeFile(listPath, concatDemuxerScript(paths));
  try {
    await execOk(engine, ffmpegArgsForConcatCopy(listPath, outputPath));
    return await readOutputBlob(engine, outputPath);
  } finally {
    await deleteIfPresent(engine, listPath);
  }
}

async function produceEncodedPart(engine, part, inputs, outputPath, progress) {
  const slices = part.slices.map((slice) => joinSlice(slice, inputs[slice.sourceIndex].inputPath));
  if (slices.length <= JOIN_BATCH) {
    progress.base = 0;
    await execOk(engine, ffmpegArgsForEncodedJoin(slices, outputPath));
    return readOutputBlob(engine, outputPath);
  }

  const batchPaths = [];
  try {
    for (let offset = 0; offset < slices.length; offset += JOIN_BATCH) {
      const batch = slices.slice(offset, offset + JOIN_BATCH);
      const batchPath = `/work/batch_${String(batchPaths.length).padStart(3, "0")}.mp3`;
      progress.base = part.slices.slice(0, offset).reduce((sum, slice) => sum + slice.duration, 0);
      await execOk(engine, ffmpegArgsForEncodedJoin(batch, batchPath));
      batchPaths.push(batchPath);
    }
    progress.base = part.duration;
    const listPath = "/work/concat.txt";
    await engine.writeFile(listPath, concatDemuxerScript(batchPaths));
    try {
      try {
        await execOk(engine, ffmpegArgsForConcatCopy(listPath, outputPath));
      } catch (error) {
        console.error(error);
        await execOk(
          engine,
          ffmpegArgsForEncodedJoin(
            batchPaths.map((inputPath) => ({ inputPath, whole: true })),
            outputPath,
          ),
        );
      }
    } finally {
      await deleteIfPresent(engine, listPath);
    }
    return await readOutputBlob(engine, outputPath);
  } finally {
    for (const path of batchPaths) await deleteIfPresent(engine, path);
  }
}

function joinSlice(slice, inputPath) {
  if (slice.startInSource <= 0.001 && slice.reachesEnd) return { inputPath, whole: true };
  return {
    inputPath,
    startInSource: slice.startInSource,
    duration: slice.duration,
    reachesEnd: slice.reachesEnd,
  };
}

async function execOk(engine, args) {
  const outputPath = args.at(-1);
  await deleteIfPresent(engine, outputPath);
  const code = await engine.exec(args);
  if (code !== 0) throw new Error(`ffmpeg ${code}`);
}

async function readOutputBlob(engine, outputPath) {
  const data = await engine.readFile(outputPath);
  if (!(data instanceof Uint8Array) || !looksLikeMp3(data)) {
    await deleteIfPresent(engine, outputPath);
    throw new Error("output");
  }
  const copy = new Uint8Array(data);
  await deleteIfPresent(engine, outputPath);
  return new Blob([copy], { type: "audio/mpeg" });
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

function showResults(noticeText, baseName) {
  zipBaseName = baseName;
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
  showNotice(noticeText);
}

function paint(ratio, text) {
  const now = performance.now();
  if (now - lastPaint < 150 && ratio < 1) return;
  lastPaint = now;
  statusLine.textContent = text;
  bar.value = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
}

function setBusy(next) {
  busy = next;
  document.body.classList.toggle("is-busy", next);
  splitButton.disabled = next;
  fileInput.disabled = next;
  minutesInput.disabled = next;
  mergeButton.disabled = next;
  mergeFileInput.disabled = next;
  mergeSortButton.disabled = next;
  mergeClearButton.disabled = next;
  tabSplit.disabled = next;
  tabMerge.disabled = next;
  for (const radio of mergeRadios) radio.disabled = next;
  mergeList.dataset.busy = next ? "true" : "false";
  if (next) {
    mergeMinutesInput.disabled = true;
    mergeCountInput.disabled = true;
    for (const button of mergeList.querySelectorAll("button")) button.disabled = true;
  } else {
    syncMergeInputs();
    renderMergeList();
  }
  cancelRow.hidden = !next;
  progressPanel.hidden = !next;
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
    return currentMode === "merge"
      ? "La durata di ogni file deve essere compresa tra 1 e 60 minuti."
      : "La durata di ogni parte deve essere compresa tra 1 e 60 minuti.";
  }
  if (error instanceof PlanError && error.code === "INVALID_DURATION") {
    return currentMode === "merge"
      ? "Uno dei file non ha una durata valida."
      : "La registrazione non ha una durata valida.";
  }
  if (error instanceof PlanError && error.code === "NO_SOURCES") {
    return "Scegli almeno un file audio.";
  }
  if (error instanceof PlanError && error.code === "INVALID_FILE_COUNT") {
    return "Il numero di file deve essere un intero da 1 a 999, e ogni file deve durare almeno un secondo.";
  }
  if (error instanceof PlanError && error.code === "INVALID_MERGE_MODE") {
    return "Scegli la durata di ogni file oppure quanti file vuoi.";
  }
  const message = String(error?.message ?? error);
  if (message.includes("WORKERFS")) {
    return "Questo browser non riesce a leggere il file a blocchi. Prova con Chrome o Firefox aggiornati.";
  }
  if (message.includes("duration")) {
    return currentMode === "merge"
      ? "Non riesco a leggere la durata di uno dei file."
      : "Non riesco a leggere la durata di questo file.";
  }
  if (message.includes("empty")) {
    return "Il file è vuoto.";
  }
  if (currentMode === "merge") {
    return "L'unione si è interrotta. Controlla che i file contengano una traccia audio e riprova.";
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
