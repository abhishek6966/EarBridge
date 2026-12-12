// EarBridge live enhancer.
// Speech-preserving noise suppression, earbud-leak echo control, and a limiter
// that only turns peaks down. Browser echo cancellation stays off on purpose:
// turning it on puts a phone into call mode, which often grabs the earbud mic
// (the wrong ear) and drops Bluetooth to a narrowband call link.
class Enhancer {
  constructor(sr) {
    this.sr = sr;
    const N = 1024;
    const H = N >> 1;
    const K = N >> 1;
    this.N = N;
    this.H = H;
    this.K = K;
    this.strength = 5;
    this.gainDb = 12;
    this.duck = 1;
    this.echoOn = true;
    this.howlOn = true;

    this.win = new Float32Array(N);
    for (let i = 0; i < N; i++) this.win[i] = Math.sqrt(0.5 * (1 - Math.cos((2 * Math.PI * i) / N)));

    this.cosT = new Float32Array(K);
    this.sinT = new Float32Array(K);
    for (let i = 0; i < K; i++) {
      this.cosT[i] = Math.cos((2 * Math.PI * i) / N);
      this.sinT[i] = -Math.sin((2 * Math.PI * i) / N);
    }
    this.rev = new Uint16Array(N);
    const bits = Math.log2(N) | 0;
    for (let i = 0; i < N; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.rev[i] = r;
    }

    this.re = new Float32Array(N);
    this.im = new Float32Array(N);
    this.micRe = new Float32Array(N);
    this.micIm = new Float32Array(N);

    this.inBuf = new Float32Array(N);
    this.inFill = 0;
    this.acc = new Float32Array(N);
    this.q = new Float32Array(8192);
    this.qMask = 8191;
    this.qh = 0;
    this.qt = 0;

    const B = K + 1;
    this.P = new Float32Array(B);
    this.Sm = new Float32Array(B);
    this.cur = new Float32Array(B);
    this.cur.fill(1e30);
    this.curSeen = new Uint8Array(B);
    const hopSec = H / sr;
    this.U = Math.max(4, Math.round(0.12 / hopSec));
    this.D = Math.max(6, Math.round(1.0 / (this.U * hopSec)));
    this.ring = new Float32Array(this.D * B);
    this.ring.fill(1e30);
    this.ringMin = new Float32Array(B);
    this.ringMin.fill(1e30);
    this.noise = new Float32Array(B);
    this.noise.fill(1e-8);
    this.prevG = new Float32Array(B);
    this.prevG.fill(1);
    this.prevP = new Float32Array(B);
    this.G = new Float32Array(B);
    this.gs = new Float32Array(B);
    this.gSm = new Float32Array(B);
    this.gSm.fill(1);
    this.spp = new Float32Array(B);
    this.bias = 1.5;
    this.sub = 0;
    this.subCount = 0;
    this.frames = 0;
    this.hang = 0;
    this.gate = 1;

    const refLen = 1 << Math.ceil(Math.log2(Math.max(8192, Math.round(0.55 * sr))));
    this.refRing = new Float32Array(refLen);
    this.micRing = new Float32Array(refLen);
    this.refMask = refLen - 1;
    this.refW = 0;
    this.refLatest = 0;
    this.prevOut = 0;
    this.lag = 0;
    this.echoConf = 0;
    this.echoMu = 0;
    this.refPower = 0;
    this.refPeak = 0;
    this.Pr = new Float32Array(B);
    this.Cr = new Float32Array(B);
    this.Ci = new Float32Array(B);

    this.decim = Math.max(1, Math.round(sr / 2000));
    this.envLen = 2048;
    this.envM = new Float32Array(this.envLen);
    this.envR = new Float32Array(this.envLen);
    this.envW = 0;
    this.envCount = 0;
    this.envAccM = 0;
    this.envAccR = 0;
    this.envN = 0;
    this.envEvery = Math.max(20, Math.round(0.08 * (sr / this.decim)));
    this.pendingLag = false;
    this.scanning = false;
    this.scanCorrs = new Float32Array(this.envLen);
    this.scanLag = 0;
    this.scanBest = 0;
    this.scanBestL = 0;
    this.scanI = 0;
    this.scanEnd = 0;
    this.scanWin = 0;
    this.minLagE = Math.max(4, Math.round((0.015 * sr) / this.decim));
    this.maxLagE = Math.min(this.envLen - 160, Math.round((0.45 * sr) / this.decim));
    this.minLagSamp = this.minLagE * this.decim;

    this.linGain = Math.pow(10, this.gainDb / 20);
    this.autoGain = 1;
    this.duckLocal = 1;
    this.howlK = -1;
    this.howlHold = 0;
    this.notchK = -1;
    this.notchAtten = 1;
    this.howling = false;
    this.howlEdge = false;
    this.howlLatched = false;
    this.hzPerBin = sr / N;
  }

  fft(inverse) {
    const N = this.N;
    const re = this.re;
    const im = this.im;
    const rev = this.rev;
    const cosT = this.cosT;
    const sinT = this.sinT;
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cosT[k];
          const wi = inverse ? -sinT[k] : sinT[k];
          const a = i + j;
          const b = a + half;
          const tr = wr * re[b] - wi * im[b];
          const ti = wr * im[b] + wi * re[b];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      const inv = 1 / N;
      for (let i = 0; i < N; i++) { re[i] *= inv; im[i] *= inv; }
    }
  }

  startScan() {
    if (!this.echoOn || this.scanning) return;
    const win = Math.min(96, this.envCount - this.maxLagE - 2);
    if (win < 40) return;
    this.scanning = true;
    this.scanLag = this.minLagE;
    this.scanBest = 0;
    this.scanBestL = this.minLagE;
    this.scanI = 0;
    this.scanEnd = (this.envW - 1 + this.envLen) % this.envLen;
    this.scanWin = win;
  }

  // A few dozen lags per block, so the search never stalls the audio thread.
  // Every envelope lag is checked: the peak is only one lag wide.
  continueScan() {
    const len = this.envLen;
    const end = this.scanEnd;
    const win = this.scanWin;
    const mEnv = this.envM;
    const rEnv = this.envR;
    const corrs = this.scanCorrs;
    let left = 40;
    while (left > 0 && this.scanLag <= this.maxLagE) {
      const lag = this.scanLag++;
      left--;
      let sumA = 0, sumB = 0, sumAB = 0, sumA2 = 0, sumB2 = 0;
      for (let j = 0; j < win; j++) {
        const a = mEnv[(end - j + len) % len];
        const b = rEnv[(end - j - lag + len * 4) % len];
        sumA += a;
        sumB += b;
        sumAB += a * b;
        sumA2 += a * a;
        sumB2 += b * b;
      }
      const denA = win * sumA2 - sumA * sumA;
      const denB = win * sumB2 - sumB * sumB;
      const c = denA > 1e-8 && denB > 1e-8 ? (win * sumAB - sumA * sumB) / Math.sqrt(denA * denB) : 0;
      corrs[this.scanI++] = c;
      if (c > this.scanBest) { this.scanBest = c; this.scanBestL = lag; }
    }
    if (this.scanLag > this.maxLagE) {
      this.scanning = false;
      this.finishScan();
    }
  }

  finishScan() {
    const tmp = Array.prototype.slice.call(this.scanCorrs.subarray(0, this.scanI));
    tmp.sort(function (a, b) { return a - b; });
    const median = tmp[tmp.length >> 1] || 0;
    const best = this.scanBest;
    if (!(best > 0.38 && best > median + 0.1 && best > median * 1.45)) {
      this.echoConf *= 0.92;
      if (this.echoConf < 0.12) this.echoMu *= 0.98;
      return;
    }
    const coarse = this.scanBestL * this.decim;
    const refined = this.refineLag(coarse);
    const samp = refined.lag;
    if (this.lag === 0 || this.echoConf < 0.3) this.lag = samp;
    else if (Math.abs(samp - this.lag) < this.sr * 0.02) this.lag = Math.round(this.lag * 0.6 + samp * 0.4);
    else this.lag = samp;
    this.echoConf = this.echoConf * 0.7 + Math.max(best, refined.corr) * 0.3;
  }

  rawCorr(lag, win) {
    const latest = this.refLatest;
    const mask = this.refMask;
    const mic = this.micRing;
    const ref = this.refRing;
    let dot = 0, nm = 0, nr = 0;
    for (let j = 0; j < win; j++) {
      const m = mic[(latest - j) & mask];
      const r = ref[(latest - j - lag) & mask];
      dot += m * r;
      nm += m * m;
      nr += r * r;
    }
    if (nr < 1e-12 || nm < 1e-12) return 0;
    return dot / Math.sqrt(nm * nr);
  }

  // Sample-accurate lag. A one-tap canceller only hits a leak when the delay
  // is exact; the envelope search is a few dozen samples wide.
  refineLag(coarse) {
    const span = this.decim + 16;
    const minLag = this.minLagSamp;
    const maxAvail = this.refRing.length - 200;
    let best = -1;
    let bestL = coarse;
    for (let lag = coarse - span; lag <= coarse + span; lag += 4) {
      if (lag < minLag || lag > maxAvail) continue;
      const c = this.rawCorr(lag, 160);
      if (c > best) { best = c; bestL = lag; }
    }
    const around = bestL;
    for (let lag = around - 4; lag <= around + 4; lag++) {
      if (lag < minLag || lag > maxAvail) continue;
      const c = this.rawCorr(lag, 160);
      if (c > best) { best = c; bestL = lag; }
    }
    return { lag: bestL, corr: best > 0 ? best : 0 };
  }

  pushEnv(m, r) {
    this.envM[this.envW] = m;
    this.envR[this.envW] = r;
    this.envW = (this.envW + 1) % this.envLen;
    this.envCount++;
    if (this.echoOn && !this.scanning && this.envCount > this.maxLagE + 80 && this.envCount % this.envEvery === 0) this.pendingLag = true;
  }

  cancelEchoSample(x) {
    if (!this.echoOn || !(this.echoConf > 0.36) || this.lag < this.minLagSamp) return x;
    const rs = this.refRing[(this.refLatest - this.lag) & this.refMask];
    this.refPower = this.refPower * 0.995 + rs * rs * 0.005;
    if (!(this.refPower > 1e-8)) return x;
    const ax = x < 0 ? -x : x;
    // Freeze the step when the near end is much louder than the playback
    // (someone talking over the leak). Still subtract the current estimate.
    const freeze = this.refPeak > 1e-4 && ax > this.refPeak * 3.2;
    if (!freeze) {
      const e = x - this.echoMu * rs;
      this.echoMu += (0.18 * e * rs) / (this.refPower + 1e-4);
      if (this.echoMu > 1.6) this.echoMu = 1.6;
      else if (this.echoMu < -0.2) this.echoMu = -0.2;
    }
    return x - this.echoMu * rs;
  }

  trackNoise() {
    const K = this.K;
    const P = this.P;
    const Sm = this.Sm;
    const cur = this.cur;
    const curSeen = this.curSeen;
    const ring = this.ring;
    const ringMin = this.ringMin;
    const noise = this.noise;
    const B = K + 1;
    const warmup = this.frames < 18;
    for (let k = 0; k <= K; k++) {
      const p = P[k];
      Sm[k] = this.frames === 0 ? p : Sm[k] * 0.85 + p * 0.15;
      const ratio = Sm[k] / (noise[k] + 1e-20);
      if (warmup || ratio <= 2.8) {
        if (Sm[k] < cur[k]) cur[k] = Sm[k];
        curSeen[k] = 1;
      }
    }
    if (++this.subCount >= this.U) {
      this.subCount = 0;
      const off = this.sub * B;
      for (let k = 0; k <= K; k++) {
        ring[off + k] = curSeen[k] ? cur[k] : ringMin[k];
        cur[k] = 1e30;
        curSeen[k] = 0;
      }
      this.sub = (this.sub + 1) % this.D;
      for (let k = 0; k <= K; k++) {
        let m = 1e30;
        const base = k;
        for (let d = 0; d < this.D; d++) {
          const v = ring[d * B + base];
          if (v < m) m = v;
        }
        ringMin[k] = m;
      }
    }
    const upA = warmup ? 0.5 : 0.025;
    const dnA = warmup ? 0.55 : 0.2;
    for (let k = 0; k <= K; k++) {
      let raw = cur[k] < ringMin[k] ? cur[k] : ringMin[k];
      if (!(raw < 1e20)) raw = Sm[k];
      let target = raw * this.bias;
      if (target < 1e-12) target = 1e-12;
      const ratio = Sm[k] / (noise[k] + 1e-20);
      const isSpeech = !warmup && ratio > 2.8;
      if (isSpeech) {
        if (P[k] > noise[k]) noise[k] *= 1.0003;
      } else if (noise[k] < target) noise[k] += (target - noise[k]) * upA;
      else noise[k] += (target - noise[k]) * dnA;
      if (noise[k] < 1e-12) noise[k] = 1e-12;
    }
  }

  spectralGains() {
    const K = this.K;
    const s = this.strength;
    const P = this.P;
    const noise = this.noise;
    const prevG = this.prevG;
    const prevP = this.prevP;
    const G = this.G;
    const gs = this.gs;
    const gSm = this.gSm;
    const spp = this.spp;
    if (s <= 0) {
      for (let k = 0; k <= K; k++) {
        gs[k] = 1;
        spp[k] = 0;
        prevG[k] = 1;
        prevP[k] = P[k];
        gSm[k] = 1;
      }
      this.gate = 1;
      this.hang = 0;
      return;
    }
    const gmin = Math.pow(10, -(6 + s * 2.2) / 20);
    const q = Math.min(0.78, 0.5 + s * 0.02);
    const qOdds = q / (1 - q + 1e-6);
    const aDD = this.frames < 10 ? 0.5 : 0.96;
    const voiced = this.hang > 0;
    let sppSum = 0;
    let sppN = 0;
    const lo = Math.max(1, (250 / this.hzPerBin) | 0);
    const hi = Math.min(K - 1, (4500 / this.hzPerBin) | 0);

    for (let k = 0; k <= K; k++) {
      const nz = noise[k] > 1e-12 ? noise[k] : 1e-12;
      let gamma = P[k] / nz;
      if (gamma > 500) gamma = 500;
      const post = gamma > 1 ? gamma - 1 : 0;
      let xi = aDD * ((prevG[k] * prevG[k] * prevP[k]) / nz) + (1 - aDD) * post;
      if (xi < 1e-3) xi = 1e-3;
      else if (xi > 500) xi = 500;
      const wien = xi / (1 + xi);
      const v = (gamma * xi) / (1 + xi);
      let sp = 1 / (1 + qOdds * (1 + xi) * Math.exp(-v));
      if (sp < 0) sp = 0;
      else if (sp > 1) sp = 1;
      let g = gmin + (wien - gmin) * sp;
      const hz = k * this.hzPerBin;
      if (voiced && hz >= 200 && hz <= 5200 && gamma > 1.35 && g < 0.52) g = 0.52;
      if (hz < 130) g *= 0.4;
      else if (voiced && hz >= 1500 && hz <= 4200 && sp > 0.55) g *= 1.12;
      if (g > 1.15) g = 1.15;
      if (g < 0.02) g = 0.02;
      G[k] = g;
      spp[k] = sp;
      if (k >= lo && k <= hi) { sppSum += sp; sppN++; }
    }

    for (let k = 0; k <= K; k++) {
      const km2 = k > 1 ? k - 2 : 0;
      const km1 = k > 0 ? k - 1 : 0;
      const kp1 = k < K ? k + 1 : K;
      const kp2 = k < K - 1 ? k + 2 : K;
      const sm = 0.1 * G[km2] + 0.2 * G[km1] + 0.4 * G[k] + 0.2 * G[kp1] + 0.1 * G[kp2];
      const coef = sm > gSm[k] ? 0.32 : 0.7;
      gSm[k] = coef * gSm[k] + (1 - coef) * sm;
      gs[k] = gSm[k];
      prevG[k] = gSm[k];
      prevP[k] = P[k];
    }

    const sppWide = sppN ? sppSum / sppN : 0;
    const hangFrames = Math.max(1, (0.16 * this.sr / this.H) | 0);
    let target;
    if (sppWide > 0.5) { this.hang = hangFrames; target = 1; }
    else if (this.hang > 0) { this.hang--; target = 1; }
    else target = Math.max(0.26, 0.58 - s * 0.028);
    const gCoef = target > this.gate ? 0.6 : 0.2;
    this.gate += (target - this.gate) * gCoef;
    if (this.gate < 0.999) {
      const gate = this.gate;
      for (let k = 0; k <= K; k++) gs[k] *= gate;
    }
  }

  applyEchoSpectrum() {
    if (!this.echoOn || !(this.echoConf > 0.5) || this.lag < this.minLagSamp) return;
    const N = this.N;
    const K = this.K;
    const win = this.win;
    const re = this.re;
    const im = this.im;
    const end = (this.refLatest - this.lag) & this.refMask;
    const mask = this.refMask;
    const ring = this.refRing;
    for (let i = 0; i < N; i++) {
      re[i] = ring[(end - (N - 1) + i) & mask] * win[i];
      im[i] = 0;
    }
    this.fft(false);
    const Pr = this.Pr;
    const Cr = this.Cr;
    const Ci = this.Ci;
    const P = this.P;
    const gs = this.gs;
    const micRe = this.micRe;
    const micIm = this.micIm;
    for (let k = 0; k <= K; k++) {
      const rr = re[k];
      const ii = im[k];
      const pr = rr * rr + ii * ii;
      Pr[k] = Pr[k] * 0.8 + pr * 0.2;
      const cr = micRe[k] * rr + micIm[k] * ii;
      const ci = micIm[k] * rr - micRe[k] * ii;
      Cr[k] = Cr[k] * 0.8 + cr * 0.2;
      Ci[k] = Ci[k] * 0.8 + ci * 0.2;
      const cross = Cr[k] * Cr[k] + Ci[k] * Ci[k];
      const coh = cross / (P[k] * Pr[k] + 1e-12);
      const echoP = cross / (Pr[k] + 1e-12);
      if (coh > 0.55 && Pr[k] > 1e-10 && echoP > P[k] * 0.55) {
        const remain = P[k] - 0.8 * echoP;
        const floor = P[k] * 0.12;
        const num = remain > floor ? remain : floor;
        let ge = Math.sqrt(num / (P[k] + 1e-12));
        if (ge > 1) ge = 1;
        else if (ge < 0.2) ge = 0.2;
        gs[k] *= ge;
      }
    }
  }

  applyHowl() {
    if (!this.howlOn) return;
    const K = this.K;
    const P = this.P;
    const noise = this.noise;
    const gs = this.gs;
    const lo = Math.max(2, (450 / this.hzPerBin) | 0);
    const hi = Math.min(K - 3, (5000 / this.hzPerBin) | 0);
    let total = 0;
    let peak = 0;
    let peakK = lo;
    for (let k = lo; k <= hi; k++) {
      total += P[k];
      if (P[k] > peak) { peak = P[k]; peakK = k; }
    }
    const side = P[peakK - 2] + P[peakK + 2] + 1e-20;
    const narrow = peak / side > 8;
    const frac = total > 0 ? peak / total : 0;
    const dominant = frac > 0.45;
    // A howl that is already the whole signal gets learned as "noise", so the
    // noise-floor test alone never fires. A single bin this dominant and this
    // narrow is a squeal either way; speech spreads across many harmonics.
    const above = peak > noise[peakK] * 8 || frac > 0.55;
    if (narrow && dominant && above) {
      if (this.howlK >= 0 && Math.abs(peakK - this.howlK) <= 1) this.howlHold++;
      else { this.howlK = peakK; this.howlHold = 1; }
    } else if (this.howlHold > 0) this.howlHold--;

    const need = Math.max(8, Math.round((0.18 * this.sr) / this.H));
    if (this.howlHold >= need && this.howlK >= 0) {
      this.notchK = this.howlK;
      this.notchAtten *= 0.6;
      if (this.notchAtten < 0.06) this.notchAtten = 0.06;
      this.howling = true;
      if (!this.howlLatched) { this.howlLatched = true; this.howlEdge = true; }
    } else {
      this.notchAtten += (1 - this.notchAtten) * 0.1;
      if (this.notchAtten > 0.985) {
        this.notchAtten = 1;
        this.howling = false;
        this.howlLatched = false;
      }
    }
    if (this.notchAtten < 0.999 && this.notchK >= 2 && this.notchK <= K - 2) {
      const depth = 1 - this.notchAtten;
      for (let dk = -2; dk <= 2; dk++) {
        const kk = this.notchK + dk;
        const w = dk === 0 ? 1 : (dk === 1 || dk === -1) ? 0.55 : 0.25;
        gs[kk] *= 1 - w * depth;
      }
    }
    if (this.howling && this.notchAtten < 0.45) {
      this.duckLocal *= 0.99;
      if (this.duckLocal < 0.7) this.duckLocal = 0.7;
    } else {
      this.duckLocal += (1 - this.duckLocal) * 0.008;
    }
  }

  frame() {
    const N = this.N;
    const H = this.H;
    const K = this.K;
    const re = this.re;
    const im = this.im;
    const win = this.win;
    for (let i = 0; i < N; i++) { re[i] = this.inBuf[i] * win[i]; im[i] = 0; }
    this.fft(false);
    const micRe = this.micRe;
    const micIm = this.micIm;
    const P = this.P;
    for (let i = 0; i < N; i++) { micRe[i] = re[i]; micIm[i] = im[i]; }
    for (let k = 0; k <= K; k++) P[k] = re[k] * re[k] + im[k] * im[k];

    this.trackNoise();
    this.spectralGains();
    this.applyEchoSpectrum();
    this.applyHowl();
    this.frames++;

    const gs = this.gs;
    for (let k = 0; k <= K; k++) {
      const g = gs[k];
      re[k] = micRe[k] * g;
      im[k] = micIm[k] * g;
    }
    for (let k = 1; k < K; k++) {
      const g = gs[k];
      re[N - k] = micRe[N - k] * g;
      im[N - k] = micIm[N - k] * g;
    }
    this.fft(true);
    const acc = this.acc;
    for (let i = 0; i < N; i++) acc[i] += re[i] * win[i];
    const q = this.q;
    const qMask = this.qMask;
    let qt = this.qt;
    for (let i = 0; i < H; i++) {
      q[qt] = acc[i];
      qt = (qt + 1) & qMask;
    }
    this.qt = qt;
    acc.copyWithin(0, H);
    acc.fill(0, N - H);
    this.inBuf.copyWithin(0, H);
    this.inFill = H;
  }

  limit(x) {
    const targetG = Math.pow(10, this.gainDb / 20) * this.duck * this.duckLocal;
    const gCoef = 1 - Math.exp(-1 / (0.03 * this.sr));
    this.linGain += (targetG - this.linGain) * gCoef;
    const ax = x < 0 ? -x : x;
    const thresh = 0.42;
    if (ax > 1e-8 && ax * this.linGain * this.autoGain > thresh) {
      const need = thresh / (ax * this.linGain + 1e-12);
      const a = 1 - Math.exp(-1 / (0.004 * this.sr));
      this.autoGain += (need - this.autoGain) * (a > 0.25 ? 0.25 : a);
    } else {
      const r = 1 - Math.exp(-1 / (0.28 * this.sr));
      this.autoGain += (1 - this.autoGain) * r;
    }
    if (this.autoGain > 1) this.autoGain = 1;
    else if (this.autoGain < 0.05) this.autoGain = 0.05;
    let y = x * this.linGain * this.autoGain;
    const ay = y < 0 ? -y : y;
    const clip = 0.52;
    if (ay > clip) {
      const mag = clip + 0.1 * Math.tanh((ay - clip) / 0.1);
      y = y < 0 ? -mag : mag;
    }
    return y;
  }

  process(inp, out, extRef, dry) {
    const qMask = this.qMask;
    const refMask = this.refMask;
    // Lag search is spread across blocks and kept off the FFT block.
    if (this.pendingLag && !this.scanning) {
      this.pendingLag = false;
      this.startScan();
    }
    if (this.scanning && this.inFill + inp.length < this.N) this.continueScan();
    for (let i = 0; i < inp.length; i++) {
      const refSample = extRef ? extRef[i] : this.prevOut;
      this.refRing[this.refW] = refSample;
      this.micRing[this.refW] = inp[i];
      this.refLatest = this.refW;
      this.refW = (this.refW + 1) & refMask;

      const raw = inp[i];
      const ar = refSample < 0 ? -refSample : refSample;
      this.refPeak = ar > this.refPeak ? ar : this.refPeak * 0.9992;

      const x = this.cancelEchoSample(raw);
      this.inBuf[this.inFill++] = x;
      if (this.inFill === this.N) this.frame();

      let dryS = 0;
      if (this.qh !== this.qt) {
        dryS = this.q[this.qh];
        this.qh = (this.qh + 1) & qMask;
      }
      const y = this.limit(dryS);
      if (out) out[i] = y;
      if (dry) dry[i] = dryS;
      this.prevOut = y;

      const am = raw < 0 ? -raw : raw;
      this.envAccM += am;
      this.envAccR += ar;
      if (++this.envN >= this.decim) {
        this.pushEnv(this.envAccM / this.decim, this.envAccR / this.decim);
        this.envAccM = 0;
        this.envAccR = 0;
        this.envN = 0;
      }
    }
  }
}

if (typeof registerProcessor !== 'undefined') {
  class NRProc extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new Enhancer(sampleRate);
      this.port.onmessage = function (e) {
        const d = e.data || {};
        if (d.strength !== undefined) this.core.strength = +d.strength;
        if (d.gainDb !== undefined) this.core.gainDb = +d.gainDb;
        if (d.duck !== undefined) this.core.duck = +d.duck;
      }.bind(this);
    }
    process(inputs, outputs) {
      const o0 = outputs[0] && outputs[0][0];
      const o1 = outputs[1] && outputs[1][0];
      const inp = inputs[0] && inputs[0][0];
      if (!o0) return true;
      if (!inp) {
        o0.fill(0);
        if (o1) o1.fill(0);
        return true;
      }
      this.core.process(inp, o0, null, o1);
      if (this.core.howlEdge) {
        this.core.howlEdge = false;
        this.port.postMessage({ howl: 1 });
      }
      return true;
    }
  }
  registerProcessor('eb-nr', NRProc);
}
if (typeof module !== 'undefined' && module.exports) module.exports = { Enhancer };
