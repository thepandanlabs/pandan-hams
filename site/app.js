// Hams: Arabic dictation in the browser. Speech recognition runs on this device with TinyASR (engine/worker.js) or
// tinydam (engine/tinydam-worker.js), which runs the same model and speaks the same worker messages.
// The microphone and file plumbing follow TinyASR's web demo (https://github.com/dkaraush/tinyasr, Apache-2.0).
"use strict";

// Models come from Hugging Face, pinned to one revision so they match the engine in engine/ (TinyASR commit c2e03f2).
const HF = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/";
const MODEL = { url: HF + "ar.tzf.gz", file: "ar.tzf", mb: 31.3 };
const VAD = HF + "silero_vad.onnx.gz", PARA = HF + "tinypar.tpar.gz";
const CACHE = "hams-models-v1";
// Speaker labels (tinydam only): the CAM++ speaker model in tinydam's 16-bit form, served by this site
const SPK = { url: "models/campplus-16k-common-advanced.campp16", mb: 14.0 };

// Dialect codes of the Arabic model; the first five are chips, the rest in the select
const DIALECTS = [
  ["ar-Gulf", "خليجي", "Gulf"], ["ar", "فصحى", "Standard"], ["ar-EG", "مصري", "Egyptian"], ["ar-Levantine", "شامي", "Levantine"],
  ["ar-IQ", "عراقي", "Iraqi"], ["ar-YE", "يمني", "Yemeni"], ["ar-SD", "سوداني", "Sudanese"], ["ar-LY", "ليبي", "Libyan"],
  ["ar-TN", "تونسي", "Tunisian"], ["ar-DZ", "جزائري", "Algerian"], ["ar-MA", "مغربي", "Moroccan"], ["ar-MR", "موريتاني", "Mauritanian"],
];
const CHIPS = 4, HOLD_MS = 450;

const $ = id => document.getElementById(id);
const status = s => { $("status").textContent = s; };
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ---- dialect picker ----
let dialect = DIALECTS.some(d => d[0] === store.get("hams.dialect")) ? store.get("hams.dialect") : "ar-Gulf";
function renderDialects() {
  $("chips").innerHTML = DIALECTS.slice(0, CHIPS).map(([c, n, en]) =>
    `<button class="chip" role="radio" data-c="${c}" aria-checked="${c === dialect}"><span class="chip-ar">${n}</span><span class="chip-en">${en}</span></button>`).join("");
  const more = DIALECTS.slice(CHIPS), inMore = more.some(d => d[0] === dialect);
  $("more").innerHTML = `<option value="">${inMore ? "" : "لهجات أخرى"}</option>` +
    more.map(([c, n, en]) => `<option value="${c}"${c === dialect ? " selected" : ""}>${n} · ${en}</option>`).join("");
  if (!inMore) $("more").value = "";
  $("more").classList.toggle("picked", inMore);
}
function setDialect(c) {
  if (!c || c === dialect) return;
  dialect = c; store.set("hams.dialect", c); renderDialects();
  if (recording) { stopMic(); status("غيّرت اللهجة. اضغط الزر لتبدأ من جديد."); }
}
$("chips").addEventListener("click", e => { const b = e.target.closest(".chip"); if (b) setDialect(b.dataset.c); });
$("more").addEventListener("change", e => setDialect(e.target.value));
renderDialects();

// ---- downloads, kept in Cache Storage so later visits work offline ----
async function cached(url, onProgress) {
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(url); if (hit) return hit.arrayBuffer(); } catch {}
  const r = await fetch(url, { mode: "cors" });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  const total = +r.headers.get("content-length") || 0, rd = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; onProgress?.(got, total); }
  const blob = new Blob(parts);
  try { await cache?.put(url, new Response(blob, { headers: { "content-type": "application/gzip" } })); } catch {}
  return blob.arrayBuffer();
}
async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}
const get = f => fetch(f).then(r => { if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.arrayBuffer(); });
// the relaxed-SIMD build where the browser has it (same results, faster), else the plain one
const pick = name => get(`engine/${name}-relaxed.wasm`).catch(() => null)
  .then(b => b && WebAssembly.validate(b) ? b : get(`engine/${name}.wasm`));
const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function" ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

// ---- engine ----
// TinyASR or tinydam: ?engine= in the address, else the last one picked (hams.engine), else TinyASR
const ENGINES = {
  tinyasr: { name: "TinyASR", worker: "engine/worker.js", wasm: () => pick("tinyasr"), mt: () => pick("tinyasr-mt"), para: true },
  tinydam: { name: "tinydam", worker: "engine/tinydam-worker.js", wasm: () => get("engine/tinydam.wasm"), mt: () => get("engine/tinydam-mt.wasm"), para: false },
};
const askedEngine = new URLSearchParams(location.search).get("engine");
let engine = ENGINES[askedEngine] ? askedEngine : ENGINES[store.get("hams.engine")] ? store.get("hams.engine") : "tinyasr";
if (ENGINES[askedEngine]) store.set("hams.engine", askedEngine);
let engineThreads = 1;
let worker = null, ready = false, modelLoaded = false, modelPromise = null, onLoaded = null;
// speakers: the switch (off unless turned on, hams.speakers), the model in this worker, and whether this run labels
let speakersOn = store.get("hams.speakers") === "1", spkLoaded = false, spkPromise = null, onSpk = null, runSpk = false;
const spkActive = () => engine === "tinydam" && speakersOn;
async function boot() {
  const e = ENGINES[engine], asked = engine;
  const [wasm, vad, para, mt, helper] = await Promise.all([
    e.wasm(),
    cached(VAD).then(gunzip),
    e.para ? cached(PARA).then(gunzip).catch(() => null) : null,
    threads > 1 ? e.mt().catch(() => null) : null,
    fetch("engine/helper.js").then(r => r.text()),
  ]);
  if (asked !== engine) return;  // switched again while this one was downloading
  worker = new Worker(e.worker);
  worker.onmessage = onWorker;
  worker.onerror = ev => status("تعذّر تشغيل المحرّك: " + (ev.message || "خطأ"));
  worker.postMessage({ type: "init", wasm, vad, para, mt, threads, helper }, [wasm, vad].concat(para ? [para] : []).concat(mt ? [mt] : []));
}
function renderEngine() {
  document.querySelectorAll("#engine .eng").forEach(b => b.setAttribute("aria-checked", String(b.dataset.e === engine)));
  renderSpeakers();
}
// the Speakers switch is shown only with tinydam
function renderSpeakers() {
  $("spkrow").hidden = engine !== "tinydam";
  // the diagram names the engine in use, and speakers when they are on
  $("flowengine").textContent = engine === "tinydam" ? (speakersOn ? "tinydam + speakers" : "tinydam") : "TinyASR";
  document.querySelectorAll("#spkrow .spkb").forEach(b => b.setAttribute("aria-checked", String((b.dataset.s === "1") === speakersOn)));
}
function setSpeakers(on) {
  if (on === speakersOn || filing) return;
  if (recording) stopMic();
  speakersOn = on; store.set("hams.speakers", on ? "1" : "0"); renderSpeakers();
  // the speaker model is downloaded the first time the switch is turned on
  if (spkActive() && ready) getSpk().catch(() => {});
}
$("spkrow").addEventListener("click", ev => { const b = ev.target.closest(".spkb"); if (b) setSpeakers(b.dataset.s === "1"); });
// a new worker for the other engine; the model is sent again from the cache at the next recording or file
function setEngine(name) {
  if (!ENGINES[name] || name === engine || filing) return;
  if (recording) stopMic();
  engine = name; store.set("hams.engine", name); renderEngine();
  const u = new URL(location.href); u.searchParams.set("engine", name); history.replaceState(null, "", u);
  worker?.terminate(); worker = null;
  base = ""; words = []; openW = []; tail = []; $("out").contentEditable = "false"; render();  // each engine starts clean
  ready = false; modelLoaded = false; modelPromise = null; onLoaded = null; engineThreads = 1;
  spkLoaded = false; spkPromise = null; onSpk = null;
  $("mic").disabled = true; $("file").disabled = true; $("drop").classList.add("off"); $("dl").hidden = true;
  status("يجهّز المحرّك…");
  boot().catch(err => status("تعذّر تشغيل المحرّك: " + err.message));
}
$("engine").addEventListener("click", ev => { const b = ev.target.closest(".eng"); if (b) setEngine(b.dataset.e); });
renderEngine();
function getModel() {
  if (modelLoaded) return Promise.resolve();
  if (modelPromise) return modelPromise;
  modelPromise = new Promise((resolve, reject) => {
    onLoaded = resolve;
    (async () => {
      $("dl").hidden = false; $("dltext").textContent = "تحميل نموذج اللغة العربية (مرة واحدة)";
      const show = (a, b) => {
        b = b || MODEL.mb * 1e6;
        $("dlbar").style.width = (100 * a / b).toFixed(1) + "%";
        $("dlmb").textContent = `${(a / 1e6).toFixed(1)} / ${(b / 1e6).toFixed(1)} MB`;
      };
      show(0, 0);
      const buf = await gunzip(await cached(MODEL.url, show));
      $("dltext").textContent = "يجهّز النموذج…"; $("dlmb").textContent = "";
      worker.postMessage({ type: "model", file: MODEL.file, buf }, [buf]);
    })().catch(err => {
      modelPromise = null; $("dl").hidden = true;
      status("تعذّر تحميل النموذج. تأكّد من اتصالك بالإنترنت وحاول مرة أخرى. (" + err.message + ")");
      reject(err);
    });
  });
  return modelPromise;
}

// the speaker model into this worker: from the cache, else downloaded once (shown in the download bar)
function getSpk() {
  if (spkLoaded) return Promise.resolve();
  if (spkPromise) return spkPromise;
  spkPromise = new Promise((resolve, reject) => {
    onSpk = { resolve, reject };
    (async () => {
      $("dl").hidden = false; $("dltext").textContent = "تحميل نموذج المتحدثين (مرة واحدة)";
      const show = (a, b) => {
        b = b || SPK.mb * 1e6;
        $("dlbar").style.width = (100 * a / b).toFixed(1) + "%";
        $("dlmb").textContent = `${(a / 1e6).toFixed(1)} / ${(b / 1e6).toFixed(1)} MB`;
      };
      show(0, 0);
      const buf = await cached(SPK.url, show);
      $("dltext").textContent = "يجهّز نموذج المتحدثين…"; $("dlmb").textContent = "";
      worker.postMessage({ type: "spkmodel", buf }, [buf]);
    })().catch(err => {
      spkPromise = null; onSpk = null; $("dl").hidden = true;
      status("تعذّر تحميل نموذج المتحدثين. تأكّد من اتصالك بالإنترنت وحاول مرة أخرى. (" + err.message + ")");
      reject(err);
    });
  });
  return spkPromise;
}

// ---- transcript ----
// base: the text already in the box when this recording or file started (with the user's edits); then this run's
// committed words, then the words not final yet (open, tail)
let base = "", words = [], openW = [], tail = [], hasText = false;
const join = ws => ws.map((w, i) => (w.text === "\n" || w.text === "\n\n") ? w.text : (i && !w.join && !/\n$/.test(ws[i - 1].text) ? " " : "") + w.text).join("");
const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const arDigits = n => String(n).replace(/\d/g, d => "٠١٢٣٤٥٦٧٨٩"[d]);
const WHO = /المتحدث [٠-٩]+:/g;
// this run's words as HTML: with speakers, a paragraph per run of one speaker's words, "المتحدث N:" first
function doneHtml() {
  if (!runSpk || !words.some(w => w.speaker)) return esc(join(words));
  let h = "", i = 0;
  while (i < words.length) {
    const k = words[i].speaker || 0;
    let j = i;
    while (j < words.length && (words[j].speaker || 0) === k) j++;
    h += (i ? "\n\n" : "") + (k ? `<span class="who">المتحدث ${arDigits(k)}:</span> ` : "") + esc(join(words.slice(i, j)));
    i = j;
  }
  return h;
}
function render() {
  const out = $("out"), done = join(words), live = join(openW.concat(tail));
  const sep = base && (done || live) ? "\n\n" : "";
  hasText = !!(base || done || live);
  if (!hasText) { out.innerHTML = '<span class="empty">سيظهر كلامك هنا.</span>'; }
  else out.innerHTML = esc(base + sep) + doneHtml() + (live ? `<span class="open">${done ? " " : ""}${esc(live)}</span>` : "");
  out.scrollTop = out.scrollHeight;
  ["copy", "save", "clear", "fix"].forEach(id => $(id).disabled = !hasText);
}
function currentText() { return hasText ? $("out").innerText.trim() : ""; }
// fresh: a file starts its own transcript; the microphone adds to the text already in the box
function beginRun(fresh, spk) {
  base = fresh ? "" : currentText(); words = []; openW = []; tail = []; runSpk = !!spk;
  $("out").contentEditable = "false"; render();
}
function endRun() {
  openW = []; tail = []; render();
  base = currentText(); words = [];
  if (hasText) $("out").contentEditable = "true";
}

function onWorker(ev) {
  const m = ev.data;
  if (m.type === "ready") {
    ready = true; engineThreads = m.threads || 1; $("mic").disabled = false; $("file").disabled = false; $("drop").classList.remove("off");
    $("enginenote").textContent = `${ENGINES[engine].name} · ${engineThreads} ${engineThreads > 1 ? "threads" : "thread"}`;
    status(store.get("hams.model") ? "جاهز." : `جاهز. أول ضغطة تحمّل نموذج العربية (${MODEL.mb} MB، مرة واحدة).`);
  } else if (m.type === "loaded") {
    modelLoaded = true; store.set("hams.model", "1"); $("dl").hidden = true; onLoaded?.();
  } else if (m.type === "spkloaded") {
    spkLoaded = true; $("dl").hidden = true; onSpk?.resolve(); onSpk = null;
    if (!filing && !recording) status(`نموذج المتحدثين جاهز (${SPK.mb} MB، محفوظ على جهازك).`);
  } else if (m.type === "spkstart") {
    status("يميّز المتحدثين…");
  } else if (m.type === "error") {
    status("خطأ في المحرّك: " + m.text.split("\n")[0]);
    if (onSpk) { onSpk.reject(new Error(m.text)); onSpk = null; spkPromise = null; $("dl").hidden = true; }
    if (filing) { endRun(); busy(false); }
  } else if (m.type === "events") {
    for (const e of m.ev) {
      // a live commit carries its sentence's provisional speaker; a speakers event the final label of each word
      if (e.type === "commit") { words.push(...(e.speaker ? e.words.map(w => ({ ...w, speaker: e.speaker })) : e.words)); openW = []; tail = []; }
      else if (e.type === "speakers") { words = words.map((w, i) => ({ ...w, speaker: e.labels[i] || w.speaker })); }
      else if (e.type === "replace") { words = e.words.slice(); openW = []; tail = []; }
      else if (e.type === "partial") { openW = e.open; tail = e.tail; }
    }
    render();
  } else if (m.type === "stopped") {
    endRun(); status(hasText ? "انتهى. يمكنك تعديل النص قبل نسخه." : "لم أسمع كلامًا. جرّب مرة أخرى أقرب إلى الميكروفون.");
  } else if (m.type === "progress") {
    status(`يفرّغ الملف… ${Math.round(100 * m.done)}%`);
  } else if (m.type === "filedone") {
    endRun(); busy(false);
    status("انتهى. يمكنك تعديل النص قبل نسخه.");
  }
}

// ---- microphone ----
// The device's own rate, resampled to 16 kHz in a worklet (as in the TinyASR demo); 40 ms pieces to onChunk.
// raw: without echo cancellation, noise suppression and gain control (the model was trained on raw audio).
async function openMic(raw, onChunk) {
  lastSource = "mic";
  const stream = await navigator.mediaDevices.getUserMedia({ audio: raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true });
  const ctx = new AudioContext();
  const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;
  const url = URL.createObjectURL(new Blob([proc], { type: "text/javascript" }));
  await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
  const src = ctx.createMediaStreamSource(stream), node = new AudioWorkletNode(ctx, "p");
  node.port.onmessage = ev => onChunk(ev.data);
  src.connect(node);
  if (ctx.state === "suspended") await ctx.resume();
  return { stream, ctx };
}
function closeMic(m) { m.stream.getTracks().forEach(t => t.stop()); m.ctx.close(); }

let recording = null, starting = false;
function micUI(on) {
  $("mic").classList.toggle("on", on);
  $("mic").setAttribute("aria-label", on ? "أوقف التسجيل" : "ابدأ التسجيل");
  $("miclabel").innerHTML = on ? '<b>يستمع…</b><span class="sub" dir="ltr" lang="en">Listening</span>' : '<b>اضغط وتكلّم</b><span class="sub" dir="ltr" lang="en">Tap to talk</span>';
  $("mic").style.setProperty("--lvl", 1);
}
async function startMic() {
  if (recording || starting || !ready) return;
  starting = true;
  try {
    if (!modelLoaded) { status("يحمّل نموذج العربية…"); await getModel(); }
    const spk = spkActive();
    if (spk && !spkLoaded) { status("يحمّل نموذج المتحدثين…"); await getSpk(); }
    beginRun(false, spk);
    const session = { peak: 0, heard: 0, raw: true };
    const onChunk = x => {
      let s = 0;
      for (const v of x) { s += v * v; session.peak = Math.max(session.peak, Math.abs(v)); }
      $("mic").style.setProperty("--lvl", (1 + Math.min(0.35, Math.sqrt(s / x.length) * 6)).toFixed(3));
      session.heard += x.length;
      // some setups give silence without the browser's processing: retry once with it on
      if (session.heard >= 2 * 16000 && session.peak < 0.001 && recording?.session === session && session.raw) {
        session.raw = false; session.heard = 0; closeMic(recording);
        openMic(false, onChunk).then(m => { if (recording?.session === session) Object.assign(recording, m); else closeMic(m); })
          .catch(err => status("الميكروفون: " + err.message));
      }
      worker.postMessage({ type: "audio", x }, [x.buffer]);
    };
    const m = await openMic(true, onChunk);
    worker.postMessage({ type: "start", file: MODEL.file, lang: dialect, speakers: spk ? "auto" : undefined });
    recording = { ...m, session };
    micUI(true); status("تكلّم… اضغط الزر مرة أخرى عندما تنتهي.");
  } catch (err) {
    const denied = err && (err.name === "NotAllowedError" || err.name === "SecurityError");
    status(denied ? "لم يُسمح بالميكروفون. اسمح لهذا الموقع باستخدامه من إعدادات المتصفح ثم حاول مرة أخرى." : "تعذّر تشغيل الميكروفون: " + (err?.message || err));
    endRun();
  } finally { starting = false; }
}
function stopMic() {
  if (!recording) return;
  const r = recording; recording = null;
  closeMic(r); micUI(false);
  worker.postMessage({ type: "stop" });
  status("ينهي آخر جملة…");
}

// tap: start, tap again: stop. Press and hold: records while held. Space: start / stop.
let downAt = 0, pressStarted = false;
$("mic").addEventListener("pointerdown", e => {
  e.preventDefault();
  if (recording) { stopMic(); pressStarted = false; return; }
  downAt = performance.now(); pressStarted = modelLoaded; startMic();
});
const release = () => { if (pressStarted && recording && performance.now() - downAt > HOLD_MS) stopMic(); pressStarted = false; };
$("mic").addEventListener("pointerup", release);
$("mic").addEventListener("pointercancel", release);
$("mic").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); recording ? stopMic() : startMic(); } });
document.addEventListener("keydown", e => {
  if (e.code !== "Space" || e.repeat || $("fb").open || e.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  e.preventDefault(); recording ? stopMic() : startMic();
});

// ---- files: voice notes, audio, video ----
let filing = false;
function busy(b) { filing = b; $("mic").disabled = b || !ready; $("file").disabled = b || !ready; $("drop").classList.toggle("off", b); }
async function transcribeFile(f) {
  lastSource = "file";
  if (!ready || !f) return;
  if (recording) stopMic();
  busy(true);
  try {
    if (!modelLoaded) { status("يحمّل نموذج العربية…"); await getModel(); }
    status(`يقرأ ${f.name}…`);
    let dec;
    try {
      const tmp = new AudioContext(); dec = await tmp.decodeAudioData(await f.arrayBuffer()); tmp.close();
    } catch { throw new Error("لم يستطع المتصفح قراءة هذا الملف. جرّب Chrome، أو صدّره بصيغة m4a أو mp3."); }
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(dec.duration * 16000)), 16000);
    const s = off.createBufferSource(); s.buffer = dec; s.connect(off.destination); s.start();
    const x = (await off.startRendering()).getChannelData(0).slice();
    const spk = spkActive();
    if (spk && !spkLoaded) { status("يحمّل نموذج المتحدثين…"); await getSpk(); }
    beginRun(true, spk);
    status("يفرّغ الملف…");
    worker.postMessage({ type: "file", file: MODEL.file, x, lang: dialect, speakers: spk ? "auto" : undefined }, [x.buffer]);
  } catch (err) { busy(false); status(err.message); }
}
$("file").addEventListener("change", () => { transcribeFile($("file").files[0]); $("file").value = ""; });
const drop = $("drop");
["dragenter", "dragover"].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(t => document.addEventListener(t, e => { if (t === "dragleave" && e.relatedTarget) return; drop.classList.remove("over"); }));
document.addEventListener("drop", e => { e.preventDefault(); transcribeFile(e.dataTransfer.files[0]); });

// ---- copy, download, clear ----
$("copy").addEventListener("click", async () => {
  const t = currentText(); if (!t) return;
  try { await navigator.clipboard.writeText(t); }
  catch { const r = document.createRange(); r.selectNodeContents($("out")); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.execCommand("copy"); s.removeAllRanges(); }
  $("copylbl").textContent = "نُسخ ✓"; setTimeout(() => $("copylbl").textContent = "نسخ", 1500);
});
$("save").addEventListener("click", () => {
  const t = currentText(); if (!t) return;
  const a = document.createElement("a"), d = new Date();
  a.href = URL.createObjectURL(new Blob([t + "\n"], { type: "text/plain;charset=utf-8" }));
  a.download = `hams-${d.toISOString().slice(0, 16).replace(/[T:]/g, "-")}.txt`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$("clear").addEventListener("click", () => {
  if (recording) return;
  base = ""; words = []; openW = []; tail = []; $("out").contentEditable = "false"; render();
});
$("out").addEventListener("input", () => { hasText = !!$("out").innerText.trim(); ["copy", "save", "clear", "fix"].forEach(id => $(id).disabled = !hasText); });

// ---- start ----
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
if (!window.isSecureContext || !navigator.mediaDevices) status("افتح همس عبر https ليعمل الميكروفون.");
boot().catch(err => status("تعذّر تشغيل همس: " + err.message));

// ---- corrections: the tester marks words Hams got wrong and types what it should have been ----
// Only what they send leaves the device: the marked words, their fix, a few words around them, the dialect.
let lastSource = "", fbTokens = [], fbFrom = -1, fbTo = -1, fbSent = 0;
const FB_VERSION = "v1";
function fbRender() {
  $("fbwords").innerHTML = fbTokens.map((w, i) =>
    `<button type="button" class="w${i >= fbFrom && i <= fbTo && fbFrom >= 0 ? " on" : ""}" data-i="${i}">${esc(w)}</button>`).join(" ");
}
function fbMarked() { return fbFrom < 0 ? "" : fbTokens.slice(fbFrom, fbTo + 1).join(" "); }
function fbMark(from, to) {
  fbFrom = Math.min(from, to); fbTo = Math.max(from, to); fbRender();
  $("fbcorrect").value = fbMarked(); $("fbcorrect").focus(); $("fbcorrect").select();
}
// pre-mark whatever the tester had selected in the transcript
function fbFromSelection() {
  const sel = getSelection(), s = sel && sel.rangeCount && $("out").contains(sel.anchorNode) ? sel.toString().trim() : "";
  if (!s) return false;
  const want = s.split(/\s+/);
  for (let i = 0; i + want.length <= fbTokens.length; i++)
    if (want.every((w, j) => fbTokens[i + j].includes(w) || w.includes(fbTokens[i + j]))) { fbMark(i, i + want.length - 1); return true; }
  return false;
}
$("fix").addEventListener("click", () => {
  fbTokens = currentText().replace(WHO, " ").split(/\s+/).filter(Boolean).slice(-400);
  fbFrom = fbTo = -1; $("fbcorrect").value = ""; $("fbmsg").textContent = "";
  $("fbname").value = store.get("hams.tester") || "";
  fbRender();
  $("fb").showModal();
  if (!fbFromSelection()) $("fbwords").querySelector(".w")?.focus();
});
$("fbwords").addEventListener("click", e => {
  const b = e.target.closest(".w"); if (!b) return;
  const i = +b.dataset.i;
  // first tap marks one word; a second tap extends to a phrase; tapping inside a phrase starts again
  if (fbFrom >= 0 && fbFrom === fbTo && i !== fbFrom) fbMark(fbFrom, i); else fbMark(i, i);
});
$("fbsend").addEventListener("click", async () => {
  const correct = $("fbcorrect").value.trim(), note = $("fbnote").value.trim(), heard = fbMarked();
  if (!correct && !note) { $("fbmsg").textContent = "اكتب التصحيح أولًا."; $("fbcorrect").focus(); return; }
  if (correct && correct === heard && !note) { $("fbmsg").textContent = "التصحيح مطابق للنص. غيّره أو أضف ملاحظة."; return; }
  const name = $("fbname").value.trim(); store.set("hams.tester", name);
  const lo = Math.max(0, (fbFrom < 0 ? 0 : fbFrom) - 5), hi = fbFrom < 0 ? 12 : fbTo + 6;
  const body = { heard, correct, note, context: fbTokens.slice(lo, hi).join(" "), dialect, source: lastSource, tester: name, version: FB_VERSION, engine: `${engine} ${engineThreads}t${engine === "tinydam" ? ` speakers:${speakersOn ? "on" : "off"}` : ""}` };
  $("fbsend").disabled = true; $("fbmsg").textContent = "يرسل…";
  try {
    const r = await fetch("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(r.status);
    fbSent++;
    $("fbmsg").textContent = `وصل، شكرًا لك ✓ ${fbSent > 1 ? `(${fbSent})` : ""} يمكنك تحديد كلمة أخرى.`;
    fbFrom = fbTo = -1; $("fbcorrect").value = ""; $("fbnote").value = ""; fbRender();
  } catch {
    $("fbmsg").textContent = "لم يصل. تأكّد من الاتصال وحاول مرة أخرى.";
  } finally { $("fbsend").disabled = false; }
});
$("fbcorrect").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); $("fbsend").click(); } });
