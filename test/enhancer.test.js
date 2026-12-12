const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Enhancer, createGainGuard, updateGainGuard } = require('../nr-core.js');
const { preferInputDevice, isBluetoothMicLabel } = require('../mic-pref.js');

const SR = 48000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeEnhancer(opts) {
  const e = new Enhancer(SR);
  e.strength = opts && opts.strength !== undefined ? opts.strength : 0;
  e.gainDb = opts && opts.gainDb !== undefined ? opts.gainDb : 0;
  e.linGain = Math.pow(10, e.gainDb / 20);
  e.duck = 1;
  e.echoOn = !!(opts && opts.echo);
  e.howlOn = opts && opts.howl === false ? false : true;
  if (opts && opts.howl === false) e.howlOn = false;
  if (!(opts && opts.echo)) e.echoOn = false;
  return e;
}

function processBlocks(e, input, ref) {
  const out = new Float32Array(input.length);
  const block = 128;
  const ib = new Float32Array(block);
  const ob = new Float32Array(block);
  const rb = ref ? new Float32Array(block) : null;
  for (let i = 0; i < input.length; i += block) {
    const n = Math.min(block, input.length - i);
    for (let j = 0; j < n; j++) ib[j] = input[i + j];
    for (let j = n; j < block; j++) ib[j] = 0;
    if (rb) {
      for (let j = 0; j < n; j++) rb[j] = ref[i + j];
      for (let j = n; j < block; j++) rb[j] = 0;
    }
    e.process(ib.subarray(0, n), ob.subarray(0, n), rb ? rb.subarray(0, n) : null, null);
    for (let j = 0; j < n; j++) out[i + j] = ob[j];
  }
  return out;
}

function rms(buf, a, b) {
  const i0 = a || 0;
  const i1 = b === undefined ? buf.length : b;
  let s = 0;
  let c = 0;
  for (let i = i0; i < i1; i++) {
    const x = buf[i];
    s += x * x;
    c++;
  }
  return c ? Math.sqrt(s / c) : 0;
}

function db(x) {
  return 20 * Math.log10(Math.max(x, 1e-12));
}

function white(n, seed, scale) {
  const rnd = mulberry32(seed);
  const b = new Float32Array(n);
  const s = scale === undefined ? 1 : scale;
  for (let i = 0; i < n; i++) b[i] = (rnd() * 2 - 1) * s;
  return b;
}

function pink(n, seed, scale) {
  const rnd = mulberry32(seed);
  const b = new Float32Array(n);
  let y = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd() * 2 - 1;
    y = 0.97 * y + 0.03 * w;
    b[i] = y;
  }
  // Match the requested RMS.
  const r = rms(b) || 1;
  const s = (scale === undefined ? 0.05 : scale) / r;
  for (let i = 0; i < n; i++) b[i] *= s;
  return b;
}

function speechLike(n, sr, scale) {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syl = Math.sin(2 * Math.PI * 3.2 * t);
    const env = syl > -0.15 ? Math.pow((syl + 0.15) / 1.15, 0.8) : 0.04;
    let s = 0;
    const f0 = 170 + 12 * Math.sin(2 * Math.PI * 0.7 * t);
    for (let h = 1; h <= 10; h++) s += Math.sin(2 * Math.PI * f0 * h * t) / h;
    // A bit of consonant noise on the rising edge of each syllable.
    const fric = syl > 0.75 ? Math.sin(2 * Math.PI * 3200 * t + i) * 0.35 : 0;
    b[i] = (s * 0.55 + fric) * env;
  }
  const r = rms(b) || 1;
  const g = (scale === undefined ? 0.05 : scale) / r;
  for (let i = 0; i < n; i++) b[i] *= g;
  return b;
}

function mix(a, b, g) {
  const o = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = a[i] + (b ? b[i] * g : 0);
  return o;
}

function delay(buf, n) {
  const o = new Float32Array(buf.length);
  for (let i = n; i < buf.length; i++) o[i] = buf[i - n];
  return o;
}

function corrAt(a, b, lag, i0, i1) {
  let dot = 0, na = 0, nb = 0, c = 0;
  for (let i = i0; i < i1; i++) {
    const j = i - lag;
    if (j < 0 || j >= b.length) continue;
    const x = a[i], y = b[j];
    dot += x * y;
    na += x * x;
    nb += y * y;
    c++;
  }
  if (!c || na < 1e-12 || nb < 1e-12) return 0;
  return dot / Math.sqrt(na * nb);
}

test('strength 0 reconstructs a quiet signal', () => {
  const n = SR;
  const input = white(n, 3, 0.04);
  const e = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: false });
  const out = processBlocks(e, input);
  const delayN = e.N - 1;
  const c = corrAt(out, input, delayN, delayN + 2000, n - 100);
  const rIn = rms(input, 4000, n);
  const rOut = rms(out, 4000 + delayN, n);
  assert.ok(c > 0.98, 'correlation ' + c);
  assert.ok(Math.abs(db(rOut) - db(rIn)) < 1.0, 'rms delta dB ' + (db(rOut) - db(rIn)));
});

test('quiet sounds are not boosted and loud sounds are limited', () => {
  const n = Math.floor(SR * 0.8);
  const quiet = new Float32Array(n);
  for (let i = 0; i < n; i++) quiet[i] = 0.02;
  const e1 = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: false });
  const o1 = processBlocks(e1, quiet);
  const rq = rms(o1, Math.floor(n * 0.5));
  assert.ok(rq > 0.012 && rq < 0.03, 'quiet rms ' + rq);

  const e2 = makeEnhancer({ strength: 0, gainDb: 12, echo: false, howl: false });
  const o2 = processBlocks(e2, quiet);
  const r12 = rms(o2, Math.floor(n * 0.5));
  // +12 dB is about x4, still under the limiter.
  assert.ok(r12 > 0.05 && r12 < 0.12, '+12 dB quiet rms ' + r12);

  const loud = white(n, 9, 1.4);
  const e3 = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: false });
  const o3 = processBlocks(e3, loud);
  let peak = 0;
  for (let i = 0; i < o3.length; i++) {
    const a = Math.abs(o3[i]);
    if (a > peak) peak = a;
  }
  assert.ok(peak < 0.7, 'peak ' + peak);
  assert.ok(rms(o3, Math.floor(n * 0.4)) < 0.45, 'loud rms still limited');
});

test('stationary noise is turned down and a following voice is kept', () => {
  const n = Math.floor(SR * 2.2);
  const noise = pink(n, 11, 0.03);
  const speech = speechLike(n, SR, 0.055);
  // Voice enters after the noise floor has been learned, then keeps going.
  const gateStart = Math.floor(0.45 * SR);
  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) mixed[i] = noise[i] + (i >= gateStart ? speech[i] : 0);

  const eN = makeEnhancer({ strength: 8, gainDb: 0, echo: false, howl: false });
  const oN = processBlocks(eN, noise);
  const eM = makeEnhancer({ strength: 8, gainDb: 0, echo: false, howl: false });
  const oM = processBlocks(eM, mixed);

  const n0 = Math.floor(0.25 * SR);
  const n1 = Math.floor(0.42 * SR);
  const s0 = Math.floor(1.3 * SR);
  const s1 = Math.floor(2.05 * SR);
  const noiseIn = rms(noise, n0, n1);
  const noiseOut = rms(oN, n0, n1);
  const noiseDrop = db(noiseIn) - db(noiseOut);

  const early = rms(oM, Math.floor(0.7 * SR), Math.floor(1.0 * SR));
  const late = rms(oM, s0, s1);
  const pause = rms(oM, Math.floor(0.3 * SR), Math.floor(0.42 * SR));
  const active = rms(oM, s0, s1);
  const snrOut = db(Math.max(active * active - pause * pause, 0) ** 0.5) - db(pause);
  const snrIn = db(rms(speech, s0, s1)) - db(rms(noise, s0, s1));

  assert.ok(noiseDrop > 10, 'noise drop dB ' + noiseDrop.toFixed(1));
  assert.ok(Math.abs(db(late) - db(early)) < 6, 'voice drift dB ' + (db(late) - db(early)).toFixed(1));
  assert.ok(snrOut > snrIn + 3, 'snr in ' + snrIn.toFixed(1) + ' out ' + snrOut.toFixed(1));
});

test('a voice in babble stays intelligible at a modest boost', () => {
  const n = Math.floor(SR * 2.0);
  const noise = pink(n, 21, 0.028);
  const speech = speechLike(n, SR, 0.05);
  const start = Math.floor(0.4 * SR);
  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) mixed[i] = noise[i] + (i >= start ? speech[i] : 0);
  const e = makeEnhancer({ strength: 5, gainDb: 12, echo: false, howl: true });
  const out = processBlocks(e, mixed);
  const a0 = Math.floor(1.15 * SR);
  const a1 = Math.floor(1.9 * SR);
  const p0 = Math.floor(0.22 * SR);
  const p1 = Math.floor(0.38 * SR);
  const active = rms(out, a0, a1);
  const pause = rms(out, p0, p1);
  const snr = db(Math.sqrt(Math.max(active * active - pause * pause, 1e-12))) - db(pause);
  const inSpeech = rms(speech, a0, a1);
  const inNoise = rms(noise, a0, a1);
  const snrIn = db(inSpeech) - db(inNoise);
  assert.ok(snr > snrIn + 2, 'snr in ' + snrIn.toFixed(1) + ' out ' + snr.toFixed(1));
  // The voice itself should still be present, not gated into the noise.
  assert.ok(active > pause * 2.2, 'active ' + active + ' pause ' + pause);
});

test('delayed playback leak is reduced and an unrelated voice is not', () => {
  const n = Math.floor(SR * 2.0);
  const lag = Math.round(0.08 * SR);
  const far = white(n, 5, 0.12);
  const near = white(n, 6, 0.1);
  const echo = delay(far, lag);

  const micEcho = echo;
  const off = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: false });
  const on = makeEnhancer({ strength: 0, gainDb: 0, echo: true, howl: false });
  const dry = processBlocks(off, micEcho);
  const wet = processBlocks(on, micEcho, far);
  const tail = Math.floor(1.2 * SR);
  const dryR = rms(dry, tail);
  const wetR = rms(wet, tail);
  const micR = rms(micEcho, tail);
  assert.ok(dryR > micR * 0.7, 'bypass should keep the echo, dry/mic ' + (dryR / micR));
  assert.ok(wetR < dryR * 0.45, 'echo residual ' + (wetR / dryR).toFixed(3) + ' conf ' + on.echoConf.toFixed(2) + ' lag ' + on.lag + ' mu ' + on.echoMu.toFixed(2));

  const micBoth = mix(near, echo, 1);
  const both = makeEnhancer({ strength: 0, gainDb: 0, echo: true, howl: false });
  const out = processBlocks(both, micBoth, far);
  const nearOnly = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: false });
  const nearOut = processBlocks(nearOnly, near);
  const dly = both.N - 1;
  const i0 = Math.floor(1.2 * SR);
  const cNear = corrAt(out, near, dly, i0, n - 200);
  const cFar = corrAt(out, far, lag + dly, i0, n - 200);
  assert.ok(cNear > 0.75, 'near corr ' + cNear.toFixed(3));
  assert.ok(cNear > cFar + 0.4, 'near ' + cNear.toFixed(3) + ' far ' + cFar.toFixed(3));
  assert.ok(rms(out, tail) > rms(nearOut, tail) * 0.45, 'near energy kept');
});

test('a sustained squeal is notched and a harmonic voice is not', () => {
  const n = Math.floor(SR * 1.2);
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = 0.35 * Math.sin((2 * Math.PI * 2000 * i) / SR);
  const e = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: true });
  const out = processBlocks(e, tone);
  const early = rms(out, Math.floor(0.05 * SR), Math.floor(0.18 * SR));
  const late = rms(out, Math.floor(0.7 * SR), Math.floor(1.15 * SR));
  assert.ok(late < early * 0.45, 'howl early ' + early.toFixed(4) + ' late ' + late.toFixed(4));
  assert.ok(late < 0.12, 'howl residual ' + late);

  const chord = new Float32Array(n);
  const freqs = [220, 440, 660, 880, 1100, 1320, 1760, 2200];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < freqs.length; k++) s += Math.sin((2 * Math.PI * freqs[k] * i) / SR) / (k + 1);
    chord[i] = s * 0.08;
  }
  const e2 = makeEnhancer({ strength: 0, gainDb: 0, echo: false, howl: true });
  const cOut = processBlocks(e2, chord);
  const d = e2.N - 1;
  const cIn = rms(chord, Math.floor(0.4 * SR), Math.floor(1.0 * SR));
  const cR = rms(cOut, Math.floor(0.4 * SR) + d, Math.floor(1.0 * SR) + d);
  assert.ok(cR > cIn * 0.65, 'chord attenuated to ' + (cR / cIn).toFixed(2));
});

test('page scripts parse and the capture path stays off call processing', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const scripts = html.match(/<script>([\s\S]*?)<\/script>/g) || [];
  assert.ok(scripts.length >= 1);
  for (const block of scripts) {
    const code = block.replace(/^<script>/, '').replace(/<\/script>$/, '');
    new vm.Script(code, { filename: 'index-script.js' });
  }
  assert.match(html, /echoCancellation:\s*false/);
  assert.match(html, /autoGainControl:\s*false/);
  assert.match(html, /nr-core\.js/);
  assert.equal(html.includes('createDynamicsCompressor'), false);
  const ids = [
    'flash', 'hs', 'pill', 'bl', 'br', 'lvl', 'ring', 'arrow', 'go', 'side',
    'hp', 'stat', 'err', 'force', 'gain', 'gv', 'voice', 'nr', 'nv', 'find',
    'fstat', 'dir', 'tick', 'cal', 'test', 'dstat', 'mic', 'micwarn', 'sys'
  ];
  for (const id of ids) {
    assert.match(html, new RegExp('id="' + id + '"'), 'missing #' + id);
  }
  new vm.Script(fs.readFileSync(path.join(__dirname, '..', 'nr-core.js'), 'utf8'), { filename: 'nr-core.js' });
  new vm.Script(fs.readFileSync(path.join(__dirname, '..', 'mic-pref.js'), 'utf8'), { filename: 'mic-pref.js' });
});

function closedLoop(opts) {
  const e = makeEnhancer({
    strength: opts.strength,
    gainDb: 24,
    echo: true,
    howl: true
  });
  e.linGain = Math.pow(10, 24 / 20);
  if (opts.bt) e.btMic = true;
  if (opts.neural) e.attachNeural(opts.neural);
  const seconds = opts.seconds || 7;
  const n = Math.floor(SR * seconds);
  const noise = pink(n, opts.seed, opts.noise === undefined ? 0.02 : opts.noise);
  const delayN = Math.round(opts.delayMs / 1000 * SR);
  const out = new Float32Array(n);
  const block = 128;
  const ib = new Float32Array(block);
  const ob = new Float32Array(block);
  const env = [];
  let acc = 0;
  let count = 0;
  const hop = Math.floor(SR * 0.25);
  for (let i = 0; i < n; i += block) {
    const len = Math.min(block, n - i);
    for (let j = 0; j < len; j++) {
      const k = i + j;
      const leak = k >= delayN ? out[k - delayN] * opts.coupling : 0;
      ib[j] = noise[k] + leak;
    }
    e.process(ib.subarray(0, len), ob.subarray(0, len), null, null);
    for (let j = 0; j < len; j++) {
      out[i + j] = ob[j];
      acc += ob[j] * ob[j];
      count++;
      if (count === hop) {
        env.push(Math.sqrt(acc / count));
        acc = 0;
        count = 0;
      }
    }
  }
  const late = env.slice(4);
  let cycles = 0;
  let sawHi = false;
  let sawLo = false;
  for (let i = 0; i < late.length; i++) {
    const v = late[i];
    if (v > 0.12) {
      if (sawLo) { cycles++; sawLo = false; }
      sawHi = true;
    } else if (v < 0.05 && sawHi) sawLo = true;
  }
  const tail = env.slice(Math.max(0, env.length - 6));
  let tailMax = 0;
  let tailMin = 1;
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] > tailMax) tailMax = tail[i];
    if (tail[i] < tailMin) tailMin = tail[i];
  }
  return { cycles, tailMax, tailMin };
}

test('max boost with delayed acoustic leak does not pendulum', () => {
  const cases = [
    { strength: 8, seed: 2, delayMs: 200, coupling: 0.25 },
    { strength: 8, seed: 4, delayMs: 8, coupling: 0.45 },
    { strength: 6, seed: 5, delayMs: 220, coupling: 0.3, bt: true },
    { strength: 5, seed: 6, delayMs: 180, coupling: 0.2, noise: 0.01 },
    { strength: 8, seed: 9, delayMs: 160, coupling: 0.18 }
  ];
  for (const c of cases) {
    const r = closedLoop(c);
    assert.ok(r.cycles === 0, JSON.stringify(c) + ' cycles ' + r.cycles);
    assert.ok(r.tailMax < 0.08, JSON.stringify(c) + ' tail ' + r.tailMax.toFixed(3));
    assert.ok(r.tailMax < r.tailMin * 4 + 0.02, JSON.stringify(c) + ' swing ' + r.tailMin.toFixed(3) + ' ' + r.tailMax.toFixed(3));
  }
});

test('output gain guard stays latched instead of restoring every second', () => {
  const g = createGainGuard();
  let t = 0;
  for (let i = 0; i < 20; i++) { updateGainGuard(g, 0.3, t, 0.05); t += 50; }
  assert.ok(g.duck < 0.8, 'duck ' + g.duck);
  const held = g.duck;
  for (let i = 0; i < 30; i++) { updateGainGuard(g, 0.01, t, 0.05); t += 50; }
  assert.ok(g.duck <= held + 0.02, 'recovered to ' + g.duck + ' from ' + held);
  const before = g.duck;
  for (let i = 0; i < 16; i++) { updateGainGuard(g, 0.28, t, 0.05); t += 50; }
  assert.ok(g.duck <= before + 1e-9, 'rose to ' + g.duck);
});

test('phone microphone is preferred over AirPods', () => {
  const devices = [
    { kind: 'audioinput', deviceId: 'bt', label: 'AirPods Pro' },
    { kind: 'audioinput', deviceId: 'phone', label: 'iPhone Microphone' },
    { kind: 'audiooutput', deviceId: 'spk', label: 'AirPods Pro' }
  ];
  assert.equal(preferInputDevice(devices).deviceId, 'phone');
  assert.equal(isBluetoothMicLabel('AirPods'), true);
  assert.equal(isBluetoothMicLabel('Bluetooth Headset'), true);
  assert.equal(isBluetoothMicLabel('iPhone Microphone'), false);
  assert.equal(isBluetoothMicLabel('Built-in Microphone'), false);
  const android = preferInputDevice([
    { kind: 'audioinput', deviceId: 'buds', label: 'Galaxy Buds' },
    { kind: 'audioinput', deviceId: 'handset', label: 'Built-in Microphone' }
  ]);
  assert.equal(android.deviceId, 'handset');
});

test('GitHub Pages build does not need SharedArrayBuffer and uses relative assets', () => {
  const root = path.join(__dirname, '..');
  const names = ['index.html', 'nr-core.js', 'mic-pref.js', 'rnnoise/rnnoise.js'];
  for (const name of names) {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    assert.equal(text.includes('SharedArrayBuffer'), false, name);
    assert.equal(text.includes('crossOriginIsolated'), false, name);
  }
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /new URL\('rnnoise\/rnnoise\.wasm', document\.baseURI\)/);
  assert.match(html, /new URL\('rnnoise\/rnnoise\.js', document\.baseURI\)/);
  assert.match(html, /new URL\('nr-core\.js', document\.baseURI\)/);
  assert.match(html, /updateGainGuard/);
  assert.equal(html.includes('dt * 0.1'), false);
  assert.equal(/https?:\/\/(cdn\.|unpkg\.|jsdelivr\.)/.test(html), false);
  const wasm = fs.readFileSync(path.join(root, 'rnnoise/rnnoise.wasm'));
  assert.equal(wasm[0], 0x00);
  assert.equal(wasm[1], 0x61);
  assert.equal(wasm[2], 0x73);
  assert.equal(wasm[3], 0x6d);
  const glue = fs.readFileSync(path.join(root, 'rnnoise/rnnoise.js'), 'utf8');
  new vm.Script(glue, { filename: 'rnnoise.js' });
});

test('neural cleanup rejects noise and keeps speech', async () => {
  const create = require('../rnnoise/rnnoise.js');
  const wasm = fs.readFileSync(path.join(__dirname, '..', 'rnnoise/rnnoise.wasm'));
  const mod = create({ wasmBinary: wasm });
  assert.equal(typeof mod._rnnoise_process_frame, 'function');

  const n = Math.floor(SR * 2.4);
  const noise = pink(n, 4, 0.03);
  for (let i = 0; i < n; i++) {
    const burst = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin((2 * Math.PI * 3 * i) / SR));
    noise[i] *= burst;
  }
  const speech = speechLike(n, SR, 0.05);
  const start = Math.floor(0.7 * SR);
  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) mixed[i] = noise[i] + (i >= start ? speech[i] : 0);

  const e = makeEnhancer({ strength: 8, gainDb: 0, echo: false, howl: true });
  assert.equal(e.attachNeural(mod), true);
  const out = processBlocks(e, mixed);

  const n0 = Math.floor(0.25 * SR);
  const n1 = Math.floor(0.55 * SR);
  const noiseDrop = db(rms(noise, n0, n1)) - db(rms(out, n0, n1));
  assert.ok(noiseDrop > 20, 'noise drop dB ' + noiseDrop.toFixed(1));

  const a0 = Math.floor(1.35 * SR);
  const a1 = Math.floor(2.2 * SR);
  let best = 0;
  let bestLag = 0;
  for (let lag = 1400; lag <= 3200; lag += 20) {
    const c = corrAt(out, speech, lag, a0, a1);
    if (c > best) { best = c; bestLag = lag; }
  }
  let fine = best;
  for (let lag = bestLag - 30; lag <= bestLag + 30; lag++) {
    const c = corrAt(out, speech, lag, a0, a1);
    if (c > fine) fine = c;
  }
  assert.ok(fine > 0.8, 'speech corr ' + fine.toFixed(3));
  const active = rms(out, a0, a1);
  const pause = rms(out, n0, n1);
  assert.ok(active > pause * 8, 'active ' + active.toFixed(4) + ' pause ' + pause.toFixed(5));

  const leak = closedLoop({ strength: 8, seed: 2, delayMs: 200, coupling: 0.25, neural: mod, seconds: 5 });
  assert.equal(leak.cycles, 0);
  assert.ok(leak.tailMax < 0.02, 'neural leak tail ' + leak.tailMax.toFixed(4));
});
