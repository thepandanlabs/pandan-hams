// tinydam in a browser worker. It speaks the same messages as the TinyASR worker of Hams (init, model, start,
// audio, stop, file -> ready, loaded, events, stopped, progress, filedone, error), so a page can switch engines
// by switching worker scripts. The WebAssembly module comes from web/build.sh (the exports of src/web.blood);
// the threaded build also takes its helper workers the way TinyASR's web build does (helper.js).
//
// Speaker labels (tinydam only): `spkmodel {buf}` loads the CAM++ model (tinydam's campp16 file; answered with
// `spkloaded`). Then `file` and `start` take `speakers` ("auto" or a count 1..12; absent: off). A file's words are
// followed by `spkstart` and then an `events` message with one `{type: "speakers", labels, turns}` event: a speaker (1..) per word of
// the file, and the speaker turns ([start, end, speaker], in samples).
// In a live session each commit carries a provisional `speaker`, and the finish events end with a `speakers` event
// holding the final label of every word committed in the session.
"use strict";
let MEM, H = 0, ctl, runTask, X = null;
const SPIN = 2000;
const mem = () => new Uint8Array(MEM.buffer);
const now = () => performance.now() / 1000;

// one step of parallel work over n tasks: the helpers and this thread take tasks until none are left
function parallel_for(n, task, ctx) {
  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
}

async function instantiate(m) {
  if (m.mt && m.threads > 1 && self.crossOriginIsolated && typeof SharedArrayBuffer === "function") {
    const helpers = [];
    let src, timeout;
    try {
      MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
      ctl = new Int32Array(new SharedArrayBuffer(64));
      const mod = new WebAssembly.Module(m.mt);
      const ex = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;
      runTask = ex.tinydam_web_task;
      if (!runTask) throw new Error("not a threaded build");
      // this thread's thread-locals at address 0 (the bottom of its stack area): Blood's prebuilt runtime addresses
      // them from 0, so only this thread may run Blood code; helpers run C tasks only
      ex.__wasm_init_tls(0);
      ex.__wasm_call_ctors?.();
      const STACK = 1 << 20, alloc = n => ex.blood_alloc(n, 16) >>> 0;
      src = URL.createObjectURL(new Blob([m.helper], { type: "text/javascript" }));
      await new Promise((resolve, reject) => {
        let up = 0;
        timeout = setTimeout(() => reject(new Error("helper startup timed out")), 10000);
        for (let k = 1; k < m.threads; k++) {
          const w = new Worker(src);
          helpers.push(w);
          w.onerror = w.onmessageerror = e => { e.preventDefault(); reject(e); };
          w.onmessage = () => { if (++up === m.threads - 1) resolve(); };
          w.postMessage({ mod, name: "tinydam", memory: MEM, ctl, top: alloc(STACK) + STACK, tls: alloc(ex.__tls_size.value), spin: SPIN });
        }
      });
      H = helpers.length;
      for (const w of helpers) w.onerror = w.onmessageerror = w.onmessage = null;
      ex.tinydam_set_threads(H + 1);
      return ex;
    } catch (err) {
      helpers.forEach(w => w.terminate());
      runTask = null; H = 0;
      console.warn("tinydam: using one thread", err);
    } finally {
      clearTimeout(timeout);
      if (src) URL.revokeObjectURL(src);
    }
  }
  const ex = new WebAssembly.Instance(new WebAssembly.Module(m.wasm), { env: { now } }).exports;
  MEM = ex.memory;
  ex.__wasm_call_ctors?.();
  return ex;
}

// bytes into the module's memory: [pointer, length]; free with drop
function put(b) {
  const n = Math.max(b.length, 1), p = X.blood_alloc(n, 16) >>> 0;
  if (!p) throw new Error("out of memory");
  mem().set(b, p);
  return [p, n, b.length];
}
function putF32(a) {
  const n = Math.max(a.length * 4, 4), p = X.blood_alloc(n, 16) >>> 0;
  if (!p) throw new Error("out of memory");
  new Float32Array(MEM.buffer, p, a.length).set(a);
  return [p, n, a.length];
}
const drop = ([p, n]) => X.blood_free(p, n);
const errBuf = () => { const e = put(new Uint8Array(512)); return e; };
function errText(e) {
  const m = mem(); let end = e[0];
  while (end < e[0] + e[2] && m[end]) end++;
  return new TextDecoder().decode(m.slice(e[0], end));
}
// the JSON the engine holds after a call that reported n bytes
function json(h, n) {
  n = n >>> 0;
  if (!n) return null;
  const b = put(new Uint8Array(n));
  try {
    const got = X.dam_web_read(h, b[0], n) >>> 0;
    return JSON.parse(new TextDecoder().decode(mem().slice(b[0], b[0] + got)));
  } finally { drop(b); }
}

let vad = null, E = 0n, S = false, models = {}, spk = null, spkIn = new Set();
const BEAM = 1;

// model bytes a piece at a time into a buffer of the engine's own: its handle
function bytesIn(all, what) {
  const PIECE = 1 << 20;
  const b = X.dam_web_bytes_new(BigInt(all.length));
  if (!b) throw new Error("out of memory");
  const piece = put(new Uint8Array(Math.min(PIECE, Math.max(all.length, 1))));
  try {
    for (let o = 0; o < all.length; o += PIECE) {
      const part = all.subarray(o, Math.min(o + PIECE, all.length));
      mem().set(part, piece[0]);
      if (!X.dam_web_bytes_put(b, piece[0], part.length)) throw new Error("could not load " + what);
    }
  } finally { drop(piece); }
  return b;
}

// "auto" -> 0, a count 1..12 -> itself, anything else -> -1 (off)
function spkCount(v) {
  if (v === "auto" || v === 0) return 0;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : -1;
}

// the speaker model into engine h (once per engine)
function spkLoad(h) {
  if (!spk) throw new Error("no speaker model");
  if (spkIn.has(h)) return;
  const b = bytesIn(spk, "the speaker model"), e = errBuf();
  const ok = X.dam_web_speakers_load(h, b, e[0], e[2]);
  const why = errText(e); drop(e);
  if (!ok) throw new Error(why || "could not load the speaker model");
  spkIn.add(h);
}

function load(file, buf) {
  if (models[file]) { E = models[file]; return; }
  const b = bytesIn(new Uint8Array(buf), file);
  const v = put(vad), e = errBuf();
  let h;
  try { h = X.dam_web_load(b, v[0], v[2], e[0], e[2]); }
  finally { drop(v); }
  const why = errText(e); drop(e);
  if (!h) throw new Error(why || "could not load " + file);
  models[file] = E = h;
}
function start(lang, speakers) {
  const l = put(new TextEncoder().encode(lang || "")), e = errBuf();
  const ok = X.dam_web_session_new(E, l[0], l[2], BEAM, 0, e[0], e[2]);
  drop(l);
  const why = errText(e); drop(e);
  if (!ok) throw new Error(why || "could not start recognition");
  S = true;
  const n = spkCount(speakers);
  if (n >= 0) {
    spkLoad(E);
    if (!X.dam_web_session_speakers(E, n)) throw new Error("could not start speaker labels");
  }
}
function stop() {
  if (!S) return;
  S = false;
  postMessage({ type: "events", ev: json(E, X.dam_web_session_finish(E)) || [] });
}

self.onmessage = async ev => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      vad = new Uint8Array(m.vad);
      X = await instantiate(m);
      postMessage({ type: "ready", threads: H + 1 });
    } else if (m.type === "model") {
      const t = performance.now();
      load(m.file, m.buf);
      postMessage({ type: "loaded", file: m.file, ms: performance.now() - t });
    } else if (m.type === "spkmodel") {
      const t = performance.now();
      spk = new Uint8Array(m.buf); spkIn = new Set();
      if (E) spkLoad(E);
      postMessage({ type: "spkloaded", ms: performance.now() - t });
    } else if (m.type === "start") {
      stop();
      E = models[m.file];
      start(m.lang, m.speakers);
    } else if (m.type === "audio") {
      if (S) {
        const p = putF32(m.x);
        try { postMessage({ type: "events", ev: json(E, X.dam_web_session_push(E, p[0], p[2])) || [] }); }
        finally { drop(p); }
      }
    } else if (m.type === "stop") {
      stop(); postMessage({ type: "stopped" });
    } else if (m.type === "file") {
      stop();
      E = models[m.file];
      const t = performance.now(), totalSec = m.x.length / 16000;
      // the recording in pieces of 80000 samples (5 s) into the engine's own buffer
      const PIECE = 80000;
      if (!X.dam_web_file_begin(E, BigInt(m.x.length))) throw new Error("could not start recognition");
      const piece = putF32(new Float32Array(Math.min(PIECE, Math.max(m.x.length, 1))));
      try {
        for (let o = 0; o < m.x.length; o += PIECE) {
          const part = m.x.subarray(o, Math.min(o + PIECE, m.x.length));
          new Float32Array(MEM.buffer, piece[0], part.length).set(part);
          X.dam_web_file_push(E, piece[0], part.length);
        }
      } finally { drop(piece); }
      const l = put(new TextEncoder().encode(m.lang || "")), e = errBuf();
      let ok;
      try { ok = X.dam_web_file_new(E, l[0], l[2], BEAM, e[0], e[2]); }
      finally { drop(l); }
      const why = errText(e); drop(e);
      if (!ok) throw new Error(why || "could not start recognition");
      for (let r; (r = json(E, X.dam_web_file_next(E)));) {
        postMessage({ type: "events", ev: [{ type: "commit", words: r }] });
        postMessage({ type: "progress", done: totalSec > 0 ? Math.min(1, X.dam_web_file_position(E) / totalSec) : 1, lang: m.lang });
      }
      let spkMs;
      const n = spkCount(m.speakers);
      if (n >= 0) {
        spkLoad(E);
        postMessage({ type: "spkstart" });
        const t1 = performance.now();
        const r = json(E, X.dam_web_file_speakers(E, n));
        spkMs = performance.now() - t1;
        if (!r) throw new Error("could not label the speakers");
        postMessage({ type: "events", ev: [{ type: "speakers", labels: r.labels, turns: r.turns }] });
      }
      X.dam_web_file_free(E);
      postMessage({ type: "filedone", rtf: (performance.now() - t) / 1000 / totalSec, lang: m.lang, spk_ms: spkMs });
    } else if (m.type === "__mem") {
      postMessage({ type: "__mem", bytes: MEM.buffer.byteLength });
    }
  } catch (err) { postMessage({ type: "error", text: String(err && err.stack || err) }); }
};
