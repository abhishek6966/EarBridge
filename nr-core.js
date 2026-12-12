// EarBridge live enhancer.
// Neural speech isolation when the RNNoise module is attached, with this
// DSP path as the fallback. Earbud-leak echo control and a limiter that only
// turns peaks down. Browser echo cancellation stays off on purpose: turning
// it on puts a phone into call mode, which often grabs the earbud mic (the
// wrong ear) and drops Bluetooth to a narrowband call link.
//
// A high boost used to pendulum about once a second: the echo coefficient
// slammed between signs, the limiter released, and the leaked noise burst
// returned. Gain cuts now latch. They do not ramp straight back into the loop.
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

    this.resPower = 0;
    this.inPower = 0;
    this.lagLock = 0;
    this.lagCand = 0;
    this.lagCandN = 0;
    this.diverged = 0;
    this.loopCap = 1;
    this.loopHold = 0;
    this.cutCool = 0;
    this.feedback = false;
    this.flatness = 1;
    this.hotRun = 0;
    this.speechRun = 0;
    this.outEnv = 0;
    this.outSlow = 0;
    this.steady = 0;
    this.envCoef = 1 - Math.exp(-1 / (0.04 * sr));
    this.duckHold = 0;
    this.notchHold = 0;
    this.btMic = false;
    this.neuralOn = false;
    this.vad = 0;
    this.vadSmooth = 0;
    this.nn = null;
    this.nnState = 0;
    this.nnPtr = 0;
    this.nnIn = null;
    this.nnFill = 0;
    this.nnNeed = 480;
    this.nnFrame = null;
    this.nnQueue = null;
    this.nnR = 0;
    this.nnW = 0;
    this.nnMask = 4095;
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
      this.echoConf *= 0.97;
      if (this.echoConf < 0.12) this.echoMu *= 0.995;
      return;
    }
    const coarse = this.scanBestL * this.decim;
    const refined = this.refineLag(coarse);
    const samp = refined.lag;
    const score = Math.max(best, refined.corr);
    // Once a delay is locked, ignore a single spurious peak. Jumping the lag
    // makes the canceller subtract the wrong sample and the level bursts.
    if (this.lag > 0 && this.lagLock > 0.45 && Math.abs(samp - this.lag) > this.sr * 0.025) {
      if (Math.abs(samp - this.lagCand) < this.sr * 0.012) this.lagCandN++;
      else { this.lagCand = samp; this.lagCandN = 1; }
      if (this.lagCandN < 3 || score < this.lagLock + 0.08) return;
    }
    if (this.lag === 0 || this.echoConf < 0.3) this.lag = samp;
    else if (Math.abs(samp - this.lag) < this.sr * 0.02) this.lag = Math.round(this.lag * 0.7 + samp * 0.3);
    else this.lag = samp;
    this.echoConf = this.echoConf * 0.75 + score * 0.25;
    this.lagLock = this.echoConf;
    this.lagCandN = 0;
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
    if (this.echoOn && !this.scanning && this.envCount > this.maxLagE + 80) {
      const every = this.echoConf > 0.55 ? this.envEvery * 8 : this.envEvery;
      if (this.envCount % every === 0) this.pendingLag = true;
    }
  }

  cancelEchoSample(x) {
    if (!this.echoOn || !(this.echoConf > 0.42) || this.lag < this.minLagSamp) return x;
    const rs = this.refRing[(this.refLatest - this.lag) & this.refMask];
    const rs2 = rs * rs;
    this.refPower = this.refPower * 0.998 + rs2 * 0.002;
    const ax = x < 0 ? -x : x;
    let mu = this.echoMu;
    if (mu < 0) mu = 0;
    const y = x - mu * rs;
    const ay = y < 0 ? -y : y;
    this.inPower = this.inPower * 0.997 + ax * ax * 0.003;
    this.resPower = this.resPower * 0.997 + ay * ay * 0.003;
    // A negative coefficient, or a step that makes the residual grow, adds the
    // playback back into the mic and the level bursts. Drop the step instead.
    if (this.inPower > 1e-8 && this.resPower > this.inPower * 1.2) {
      this.echoMu *= 0.97;
      if (this.echoMu < 0) this.echoMu = 0;
      this.diverged = 12;
      return x;
    }
    if (this.diverged > 0) this.diverged--;
    const freeze = this.refPeak > 1e-4 && ax > this.refPeak * 4;
    if (!freeze && rs2 + this.refPower > 1e-8) {
      const norm = this.refPower + rs2 + 1e-4;
      this.echoMu += (0.08 * y * rs) / norm;
      if (this.echoMu > 1.25) this.echoMu = 1.25;
      else if (this.echoMu < 0) this.echoMu = 0;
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
      if (this.feedback) {
        // Hold the floor while a leak is latched. Letting it chase the burst
        // and then fall a second later is the loud-then-quiet pump.
      } else if (isSpeech) {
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
    const hangFrames = Math.max(1, (0.22 * this.sr / this.H) | 0);
    // Flat broadband energy is noise or a leak, not a voice. Do not open the
    // gate for it: that open/close is what turned room noise into pulses.
    const speechLike = this.flatness < 0.36 || this.vadSmooth > 0.55;
    let target;
    if (this.feedback && !speechLike) {
      this.hang = 0;
      target = Math.max(0.2, 0.42 - s * 0.02);
    } else if (sppWide > 0.5 && speechLike) { this.hang = hangFrames; target = 1; }
    else if (this.hang > 0 && speechLike) { this.hang--; target = 1; }
    else target = Math.max(0.22, 0.5 - s * 0.022);
    const gCoef = target > this.gate ? 0.45 : 0.12;
    this.gate += (target - this.gate) * gCoef;
    if (this.gate < 0.999) {
      const gate = this.gate;
      for (let k = 0; k <= K; k++) gs[k] *= gate;
    }
  }

  applyEchoSpectrum() {
    if (!this.echoOn || this.diverged > 0 || !(this.echoConf > 0.55) || this.lag < this.minLagSamp) return;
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
        else if (ge < 0.35) ge = 0.35;
        gs[k] *= ge;
      }
    }
  }

  applyHowl() {
    if (!this.howlOn) return;
    // A live voice is a harmonic stack. Notching it makes speech dull and,
    // as the notch releases, the level pumps. Only a non-voice tone is a squeal.
    if (this.vadSmooth > 0.55 && !this.howling && this.notchHold <= 0) return;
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
      this.notchAtten *= 0.55;
      if (this.notchAtten < 0.08) this.notchAtten = 0.08;
      this.howling = true;
      // Hold the notch. Releasing it as soon as the tone dips lets the squeal rebuild.
      this.notchHold = Math.max(this.notchHold, Math.round((2.5 * this.sr) / this.H));
      if (!this.howlLatched) { this.howlLatched = true; this.howlEdge = true; }
      this.duckLocal = Math.min(this.duckLocal, 0.75);
      this.duckHold = Math.max(this.duckHold, Math.round((3 * this.sr) / this.H));
    } else if (this.notchHold > 0) {
      this.notchHold--;
      if (this.notchAtten < 0.35) this.notchAtten += (0.35 - this.notchAtten) * 0.04;
    } else {
      this.notchAtten += (1 - this.notchAtten) * 0.02;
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
    if (this.duckHold > 0) this.duckHold--;
    else if (this.duckLocal < 1) this.duckLocal += (1 - this.duckLocal) * 0.0015;
  }

  measureFlatness() {
    const P = this.P;
    const lo = Math.max(1, (300 / this.hzPerBin) | 0);
    const hi = Math.min(this.K - 1, (4000 / this.hzPerBin) | 0);
    let logSum = 0;
    let arith = 0;
    let n = 0;
    for (let k = lo; k <= hi; k += 2) {
      const p = P[k] + 1e-12;
      arith += p;
      logSum += Math.log(p);
      n++;
    }
    const flat = n && arith > 0 ? Math.exp(logSum / n) / (arith / n) : 1;
    this.flatness += (flat - this.flatness) * 0.35;
    if (this.flatness < 0.28 || this.vadSmooth > 0.6) this.speechRun++;
    else this.speechRun = Math.max(0, this.speechRun - 1);
  }

  // Move a sustained loud, noise-like overload into a held gain cap.
  // The old limiter released in about a third of a second and the burst returned.
  noteLoopCap() {
    const noiseLike = this.gainDb >= 10 && this.outEnv > 0.1 && this.flatness > 0.38 && this.vadSmooth < 0.5 && this.speechRun < 4;
    if (noiseLike) this.hotRun++;
    else this.hotRun = Math.max(0, this.hotRun - 1);
    // High boost with no detected voice: a level that stays up is a leak.
    // Speech at ordinary boost is left to the limiter. A neural VAD above
    // this threshold means a person is talking, so the cap stays open.
    this.outSlow += (this.outEnv - this.outSlow) * 0.12;
    const armed = this.btMic || this.gainDb >= 18;
    if (armed && this.outSlow > 0.055 && this.vadSmooth < 0.45) this.steady = (this.steady || 0) + 1;
    else this.steady = Math.max(0, (this.steady || 0) - 2);
    if (this.cutCool > 0) this.cutCool--;
    const overload = (this.hotRun >= 6) || ((this.steady || 0) >= 18);
    if (overload && this.cutCool <= 0 && this.loopCap > 0.18) {
      this.loopCap = Math.max(0.18, this.loopCap * 0.62);
      const requested = Math.pow(10, this.gainDb / 20) * this.duck * this.duckLocal;
      this.linGain = requested * this.loopCap;
      this.autoGain = 1;
      this.feedback = true;
      this.loopHold = Math.round((5 * this.sr) / this.H);
      this.hotRun = 0;
      this.steady = 0;
      this.cutCool = 14;
      return;
    }
    if (this.loopHold > 0) this.loopHold--;
    else if (this.feedback) {
      const speech = this.vadSmooth > 0.62 && this.flatness < 0.3;
      const quiet = this.outEnv < 0.035;
      if (speech || quiet) {
        const per = Math.pow(10, 0.35 / 20 / (this.sr / this.H));
        this.loopCap = Math.min(1, this.loopCap * per);
        if (this.loopCap > 0.98) { this.loopCap = 1; this.feedback = false; }
      }
    }
  }

  attachNeural(mod) {
    if (!mod || typeof mod._rnnoise_create !== 'function' || typeof mod._rnnoise_process_frame !== 'function') return false;
    try {
      const state = mod._rnnoise_create();
      const ptr = mod._malloc(480 * 4);
      if (!state || !ptr) return false;
      this.nn = mod;
      this.nnState = state;
      this.nnPtr = ptr;
      this.nnIn = new Float32Array(1024);
      this.nnFrame = new Float32Array(480);
      this.nnBack = new Float32Array(1024);
      this.nnFill = 0;
      this.nnNeed = Math.max(1, Math.round(480 * this.sr / 48000));
      this.nnQueue = new Float32Array(4096);
      this.nnR = 0;
      this.nnW = 0;
      this.neuralOn = true;
      return true;
    } catch (e) {
      this.neuralOn = false;
      return false;
    }
  }

  resampleLinear(src, srcN, dst, dstN) {
    if (srcN === dstN) {
      for (let i = 0; i < dstN; i++) dst[i] = src[i];
      return;
    }
    const scale = (srcN - 1) / Math.max(1, dstN - 1);
    for (let i = 0; i < dstN; i++) {
      const p = i * scale;
      const j = p | 0;
      const f = p - j;
      const a = src[j] || 0;
      const b = src[Math.min(srcN - 1, j + 1)] || 0;
      dst[i] = a + (b - a) * f;
    }
  }

  // RNNoise frame is 480 samples at 48 kHz. Returns one sample of the
  // denoised stream, delayed by one neural frame once the buffer fills.
  neuralSample(x) {
    if (!this.neuralOn || !(this.strength > 0)) return x;
    const need = this.nnNeed;
    this.nnIn[this.nnFill++] = x;
    if (this.nnFill >= need) {
      const mod = this.nn;
      const frame = this.nnFrame;
      try {
        this.resampleLinear(this.nnIn, need, frame, 480);
        let heap = mod.HEAPF32;
        const i0 = this.nnPtr >> 2;
        if (!heap || i0 + 480 > heap.length) throw new Error('heap');
        for (let i = 0; i < 480; i++) heap[i0 + i] = frame[i] * 32768;
        let vad = mod._rnnoise_process_frame(this.nnState, this.nnPtr, this.nnPtr);
        if (!(vad >= 0)) vad = 0;
        else if (vad > 1) vad = 1;
        this.vad = vad;
        this.vadSmooth += (vad - this.vadSmooth) * 0.3;
        heap = mod.HEAPF32;
        const mix = Math.min(1, this.strength / 5);
        const back = this.nnBack;
        for (let i = 0; i < 480; i++) frame[i] = heap[i0 + i] / 32768;
        this.resampleLinear(frame, 480, back, need);
        for (let i = 0; i < need; i++) {
          const den = back[i];
          const y = (Number.isFinite(den) ? den : this.nnIn[i]) * mix + this.nnIn[i] * (1 - mix);
          this.nnQueue[this.nnW] = y;
          this.nnW = (this.nnW + 1) & this.nnMask;
        }
      } catch (e) {
        this.neuralOn = false;
        this.nnFill = 0;
        return x;
      }
      this.nnFill = 0;
    }
    if (this.nnR === this.nnW) return 0;
    const y = this.nnQueue[this.nnR];
    this.nnR = (this.nnR + 1) & this.nnMask;
    return y;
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
    this.measureFlatness();
    if (this.neuralOn && this.strength > 0) {
      const KK = this.K;
      const gsU = this.gs;
      const gSmU = this.gSm;
      const sppU = this.spp;
      const prevGU = this.prevG;
      const prevPU = this.prevP;
      const PU = this.P;
      for (let k = 0; k <= KK; k++) {
        gsU[k] = 1;
        gSmU[k] = 1;
        sppU[k] = this.vadSmooth;
        prevGU[k] = 1;
        prevPU[k] = PU[k];
      }
      this.gate = 1;
      this.hang = 0;
    } else this.spectralGains();
    if (!(this.neuralOn && this.strength > 0)) this.applyEchoSpectrum();
    this.applyHowl();
    this.noteLoopCap();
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
    let cap = this.loopCap;
    if (cap > 1) cap = 1;
    if (this.btMic) {
      const maxLin = Math.pow(10, 14 / 20);
      const req = Math.pow(10, this.gainDb / 20);
      if (req > maxLin) cap = Math.min(cap, maxLin / req);
    }
    const targetG = Math.pow(10, this.gainDb / 20) * this.duck * this.duckLocal * cap;
    const gCoef = 1 - Math.exp(-1 / (0.03 * this.sr));
    this.linGain += (targetG - this.linGain) * gCoef;
    const ax = x < 0 ? -x : x;
    const thresh = 0.42;
    if (ax > 1e-8 && ax * this.linGain * this.autoGain > thresh) {
      const need = thresh / (ax * this.linGain + 1e-12);
      const a = 1 - Math.exp(-1 / (0.004 * this.sr));
      this.autoGain += (need - this.autoGain) * (a > 0.25 ? 0.25 : a);
    } else {
      // While a leak cap is held, do not spring the makeup gain back.
      // Speech peaks still release quickly so voices stay loud.
      const speechLike = this.vadSmooth > 0.55 || this.speechRun > 6;
      const releaseSec = this.feedback ? 2.4 : (speechLike ? 0.18 : 0.7);
      const r = 1 - Math.exp(-1 / (releaseSec * this.sr));
      if (this.autoGain < 1) this.autoGain += (1 - this.autoGain) * r;
    }
    if (this.autoGain > 1) this.autoGain = 1;
    else if (this.autoGain < 0.08) this.autoGain = 0.08;
    let y = x * this.linGain * this.autoGain;
    const ay = y < 0 ? -y : y;
    const clip = 0.52;
    if (ay > clip) {
      const mag = clip + 0.1 * Math.tanh((ay - clip) / 0.1);
      y = y < 0 ? -mag : mag;
    }
    const level = y < 0 ? -y : y;
    this.outEnv += (level - this.outEnv) * this.envCoef;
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

      const x = this.neuralSample(this.cancelEchoSample(raw));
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
        if (d.wasm && !this.core.neuralOn) {
          const factory = typeof globalThis.createRNNWasmModule === 'function' ? globalThis.createRNNWasmModule : null;
          if (factory) {
            try {
              const mod = factory({ wasmBinary: d.wasm });
              const ok = this.core.attachNeural(mod);
              this.port.postMessage({ neural: ok ? 1 : 0 });
            } catch (err) {
              this.port.postMessage({ neural: 0 });
            }
          } else this.port.postMessage({ neural: 0 });
        }
        if (d.strength !== undefined) this.core.strength = +d.strength;
        if (d.gainDb !== undefined) this.core.gainDb = +d.gainDb;
        if (d.duck !== undefined) this.core.duck = +d.duck;
        if (d.btMic !== undefined) this.core.btMic = !!d.btMic;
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
// Output-level backstop used by the page. A cut is held. It does not walk
// back up on a one-second clock and re-enter the leak.
function createGainGuard() {
  return { duck: 1, hot: 0, holdUntil: 0, howls: [] };
}

function updateGainGuard(g, outRms, nowMs, dtSec) {
  if (!g) return 1;
  const dt = dtSec > 0 ? dtSec : 0;
  if (outRms > 0.22) g.hot += dt;
  else g.hot = Math.max(0, g.hot - dt * 2);
  if (g.hot > 0.35) {
    g.duck = Math.max(0.4, g.duck * 0.72);
    g.hot = 0;
    g.holdUntil = nowMs + 6000;
  } else if (nowMs > g.holdUntil && outRms < 0.08) {
    g.duck = Math.min(1, g.duck + dt * 0.012);
  }
  if (outRms > 0.16 && g.duck < 0.98) g.holdUntil = Math.max(g.holdUntil, nowMs + 2500);
  if (g.duck > 1) g.duck = 1;
  else if (g.duck < 0.4) g.duck = 0.4;
  return g.duck;
}

function noteGainHowl(g, nowMs) {
  if (!g) return 1;
  if (!g.howls) g.howls = [];
  g.howls.push(nowMs);
  let i = 0;
  while (i < g.howls.length && nowMs - g.howls[i] > 3000) i++;
  if (i) g.howls.splice(0, i);
  if (g.howls.length >= 2) {
    g.duck = Math.max(0.45, g.duck * 0.8);
    g.holdUntil = nowMs + 6000;
    g.howls.length = 0;
  }
  return g.duck;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Enhancer, createGainGuard, updateGainGuard, noteGainHowl };
}
