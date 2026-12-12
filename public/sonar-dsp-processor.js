/**
 * ETHER-SONAR Sample-Accurate AudioWorkletProcessor
 * Runs directly on the Web Audio rendering thread at native sampleRate (e.g. 48,000 Hz):
 *  - Generates Hann-windowed Linear FMCW Chirps (16.5kHz -> 20.5kHz, 25ms duration, 60ms interval)
 *    or continuous phase-coherent CW tones (for CW Doppler & 1.5s Auto-Sweep Calibration)
 *  - Captures mic stream in the exact same 128-sample process() block (0-sample timing drift)
 *  - Performs automatic direct-path lag lock + 1.2ms blast blanking + NLMS echo cancellation
 *  - Performs complex baseband I/Q de-chirping + low-pass filtering + 2048-pt FFT pulse compression
 *  - Computes target bin parabolic sub-bin range + unwrapped I/Q carrier phase (LLAP)
 */

const FMCW_START_HZ = 16500;
const FMCW_END_HZ = 20500;
const FMCW_BW_HZ = FMCW_END_HZ - FMCW_START_HZ; // 4000 Hz
const CHIRP_DURATION_SEC = 0.025; // 25 ms
const CHIRP_PERIOD_SEC = 0.060; // 60 ms
const FMCW_FFT_SIZE = 2048;
const CW_BLOCK_SIZE = 8192;
const SPEED_OF_SOUND_CMS = 34300;
const MIN_RANGE_CM = 8;
const MAX_RANGE_CM = 250;

class WorkletFFT {
  constructor(size) {
    this.size = size;
    this.bitRev = new Uint32Array(size);
    const half = size >> 1;
    this.cosT = new Float32Array(half);
    this.sinT = new Float32Array(half);
    const bits = Math.round(Math.log2(size));

    for (let i = 0; i < size; i++) {
      let rev = 0;
      let x = i;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
    }
    for (let i = 0; i < half; i++) {
      const a = (-2 * Math.PI * i) / size;
      this.cosT[i] = Math.cos(a);
      this.sinT[i] = Math.sin(a);
    }
  }

  transform(re, im) {
    const n = this.size;
    const bitRev = this.bitRev;
    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (i < j) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    const cosT = this.cosT;
    const sinT = this.sinT;
    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < halfLen; k++) {
          const tIdx = k * step;
          const wr = cosT[tIdx];
          const wi = sinT[tIdx];
          const evenIdx = i + k;
          const oddIdx = evenIdx + halfLen;
          const or = re[oddIdx];
          const oi = im[oddIdx];
          const tr = wr * or - wi * oi;
          const ti = wr * oi + wi * or;
          re[oddIdx] = re[evenIdx] - tr;
          im[oddIdx] = im[evenIdx] - ti;
          re[evenIdx] += tr;
          im[evenIdx] += ti;
        }
      }
    }
  }
}

class SonarDspProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.sr = sampleRate;
    this.mode = opts.mode || 'FMCW_CHIRP'; // 'FMCW_CHIRP' | 'CW_DOPPLER'
    this.cwFreqHz = opts.carrierHz || 19200;
    this.txGain = 0.28;
    this.isActive = false;
    this.isCalibrating = false;

    // Monotonic sample clock for 0-drift alignment
    this.sampleClock = 0;
    this.cwPhase = 0;

    // FMCW Chirp Geometry
    this.chirpSamples = Math.min(
      FMCW_FFT_SIZE,
      Math.round(CHIRP_DURATION_SEC * this.sr),
    );
    this.periodSamples = Math.round(CHIRP_PERIOD_SEC * this.sr);
    this.blankSamples = Math.round(0.0012 * this.sr); // 1.2ms direct blast window

    // Precompute Hann-windowed transmit chirp & conjugate I/Q reference tables
    this.txChirp = new Float32Array(this.chirpSamples);
    this.refI = new Float32Array(this.chirpSamples);
    this.refQ = new Float32Array(this.chirpSamples);
    this.hannWin = new Float32Array(this.chirpSamples);

    const kSlope = FMCW_BW_HZ / CHIRP_DURATION_SEC;
    for (let n = 0; n < this.chirpSamples; n++) {
      const t = n / this.sr;
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (this.chirpSamples - 1)));
      this.hannWin[n] = w;
      const phase = 2 * Math.PI * (FMCW_START_HZ * t + 0.5 * kSlope * t * t);
      const c = Math.cos(phase);
      const s = Math.sin(phase);
      this.txChirp[n] = w * c;
      // Positive complex chirp exp(+j * phase) * Hann window puts beat frequency (+S*tau) in positive FFT bins
      this.refI[n] = w * c;
      this.refQ[n] = w * s;
    }

    // Ring buffers spanning 2 full chirp periods for zero-copy alignment
    this.ringLen = this.periodSamples * 2;
    this.rxRing = new Float32Array(this.ringLen);
    this.txRing = new Float32Array(this.ringLen);
    this.ringWriteIdx = 0;
    this.periodPos = 0;
    this.txStartSample = 0;

    // Direct-path alignment & Adaptive NLMS Echo Canceler (~0.65ms core direct blast)
    this.nlmsTaps = Math.max(16, Math.round(0.00065 * this.sr));
    this.nlmsWeights = new Float32Array(this.nlmsTaps);
    this.nlmsMu = 0.12;
    this.nlmsEps = 1e-4;
    this.directLagOffset = 0; // auto-detected hardware round-trip sample lag inside period
    this.lagLocked = false;
    this.txEnergy = 0;
    for (let n = 0; n < this.chirpSamples; n++) {
      this.txEnergy += this.txChirp[n] * this.txChirp[n];
    }
    this.directTemplate = new Float32Array(this.chirpSamples);
    this.hasDirectTemplate = false;
    this.captureTemplateNext = false;
    this.templateAccum = new Float32Array(this.chirpSamples);
    this.templateCount = 0;

    // 2048-point Complex Baseband FFT
    this.fft2048 = new WorkletFFT(FMCW_FFT_SIZE);
    this.fftRe = new Float32Array(FMCW_FFT_SIZE);
    this.fftIm = new Float32Array(FMCW_FFT_SIZE);
    this.rangeBinsCount = 129; // covers 8cm .. 250cm
    this.workletClutterMag = new Float32Array(FMCW_FFT_SIZE >> 1);
    this.hasClutterInit = false;

    // Low-pass filter coefficient for baseband I/Q demodulation (fc = 3400 Hz)
    const rc = 1 / (2 * Math.PI * 3400);
    const dt = 1 / this.sr;
    this.lpfAlpha = dt / (rc + dt);

    // Phase tracking (LLAP) state
    this.prevTargetPhase = null;
    this.prevTargetBin = -1;

    // CW Time-Domain capture buffer (8192 samples)
    this.cwBuffer = new Float32Array(CW_BLOCK_SIZE);
    this.cwWriteIdx = 0;
    this.cwSamplesSincePost = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      switch (msg.type) {
        case 'SET_ACTIVE':
          this.isActive = Boolean(msg.active);
          if (this.isActive) {
            this.resetChirpState();
          }
          break;
        case 'SET_MODE':
          this.mode = msg.mode;
          this.resetChirpState();
          break;
        case 'SET_CARRIER':
          this.cwFreqHz = msg.carrierHz;
          break;
        case 'SET_CALIBRATING':
          this.isCalibrating = Boolean(msg.calibrating);
          if (msg.captureDirectTemplate) {
            this.captureTemplateNext = true;
            this.templateAccum.fill(0);
            this.templateCount = 0;
            this.lagLocked = false;
          }
          break;
        case 'RESET_TRACKER':
          this.prevTargetPhase = null;
          this.prevTargetBin = -1;
          break;
      }
    };
  }

  resetChirpState() {
    this.periodPos = 0;
    this.cwWriteIdx = 0;
    this.cwSamplesSincePost = 0;
    this.prevTargetPhase = null;
    this.prevTargetBin = -1;
    this.lagLocked = false;
    this.hasClutterInit = false;
    this.nlmsWeights.fill(0);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const outChan = output && output[0];
    const inChan = input && input[0];
    const frameCount = outChan ? outChan.length : 128;

    for (let i = 0; i < frameCount; i++) {
      let txVal = 0;

      if (this.isActive) {
        if (this.mode === 'CW_DOPPLER' || this.isCalibrating) {
          this.cwPhase += (2 * Math.PI * this.cwFreqHz) / this.sr;
          if (this.cwPhase > Math.PI * 2) {
            this.cwPhase -= Math.PI * 2;
          }
          txVal = Math.sin(this.cwPhase) * this.txGain;
        } else {
          // FMCW_CHIRP: 25ms chirp inside 60ms repetition period
          if (this.periodPos === 0) {
            this.txStartSample = this.sampleClock;
          }
          if (this.periodPos < this.chirpSamples) {
            txVal = this.txChirp[this.periodPos] * this.txGain;
          }
        }
      }

      if (outChan) {
        outChan[i] = txVal;
      }

      const rxVal = inChan ? inChan[i] : 0;

      // Write synchronized TX & RX into ring buffers
      this.txRing[this.ringWriteIdx] = txVal;
      this.rxRing[this.ringWriteIdx] = rxVal;
      this.ringWriteIdx = (this.ringWriteIdx + 1) % this.ringLen;

      if (this.isActive) {
        if (this.mode === 'CW_DOPPLER' || this.isCalibrating) {
          this.cwBuffer[this.cwWriteIdx] = rxVal;
          this.cwWriteIdx = (this.cwWriteIdx + 1) % CW_BLOCK_SIZE;
          this.cwSamplesSincePost++;
          if (this.cwSamplesSincePost >= 1024) {
            this.cwSamplesSincePost = 0;
            this.postCwBlock();
          }
        } else {
          this.periodPos++;
          if (this.periodPos >= this.periodSamples) {
            this.periodPos = 0;
            this.processFmcwChirpCycle();
          }
        }
      }

      this.sampleClock++;
    }

    return true;
  }

  postCwBlock() {
    const ordered = new Float32Array(CW_BLOCK_SIZE);
    const tail = CW_BLOCK_SIZE - this.cwWriteIdx;
    ordered.set(this.cwBuffer.subarray(this.cwWriteIdx), 0);
    ordered.set(this.cwBuffer.subarray(0, this.cwWriteIdx), tail);
    this.port.postMessage(
      {
        type: 'CW_BLOCK',
        samples: ordered,
        sampleRate: this.sr,
        sampleClock: this.sampleClock,
      },
      [ordered.buffer],
    );
  }

  /**
   * Aligns direct speaker->mic round-trip lag, runs NLMS echo cancellation +
   * 1.2ms blast blanking + direct template subtraction, then performs complex
   * baseband I/Q downconversion + 2048-pt FFT + parabolic & LLAP phase extraction.
   */
  processFmcwChirpCycle() {
    // Current period sits in the most recent `periodSamples` of rxRing
    const periodStartRingIdx =
      (this.ringWriteIdx - this.periodSamples + this.ringLen) % this.ringLen;

    // 1. Estimate exact direct speaker-to-mic hardware round-trip offset
    // by correlating received envelope against full Hann-weighted TX chirp envelope
    if (!this.lagLocked) {
      let bestOffset = 0;
      let bestCorr = -1;
      const maxSearch = this.periodSamples - this.chirpSamples;
      for (let off = 0; off <= maxSearch; off += 4) {
        let corr = 0;
        for (let k = 0; k < this.chirpSamples; k += 8) {
          const rIdx = (periodStartRingIdx + off + k) % this.ringLen;
          const rv = this.rxRing[rIdx];
          const tv = this.txChirp[k];
          corr += rv * rv * tv * tv;
        }
        if (corr > bestCorr) {
          bestCorr = corr;
          bestOffset = off;
        }
      }
      // Fine +-4 sample alignment using direct signed cross-correlation
      let fineOffset = bestOffset;
      let finePeak = -1;
      for (
        let off = Math.max(0, bestOffset - 4);
        off <= Math.min(maxSearch, bestOffset + 4);
        off++
      ) {
        let sc = 0;
        for (let k = 0; k < this.chirpSamples; k += 4) {
          const rIdx = (periodStartRingIdx + off + k) % this.ringLen;
          sc += this.rxRing[rIdx] * this.txChirp[k];
        }
        const absSc = Math.abs(sc);
        if (absSc > finePeak) {
          finePeak = absSc;
          fineOffset = off;
        }
      }
      this.directLagOffset = fineOffset;
      if (bestCorr > 1e-9) {
        this.lagLocked = true;
      }
    }

    const alignedStart =
      (periodStartRingIdx + this.directLagOffset) % this.ringLen;

    // Orthogonal direct-path amplitude projection (cancels 0-lag speaker blast cleanly)
    let dotDirect = 0;
    for (let n = 0; n < this.chirpSamples; n++) {
      const rIdx = (alignedStart + n) % this.ringLen;
      dotDirect += this.rxRing[rIdx] * this.txChirp[n];
    }
    const gDirect = dotDirect / Math.max(1e-6, this.txEnergy);

    // Capture direct-path template over ~6 chirps when requested
    if (this.captureTemplateNext) {
      for (let n = 0; n < this.chirpSamples; n++) {
        const rIdx = (alignedStart + n) % this.ringLen;
        this.templateAccum[n] += this.rxRing[rIdx];
      }
      this.templateCount++;
      if (this.templateCount >= 6) {
        const inv = 1 / this.templateCount;
        for (let n = 0; n < this.chirpSamples; n++) {
          this.directTemplate[n] = this.templateAccum[n] * inv;
        }
        this.hasDirectTemplate = true;
        this.captureTemplateNext = false;
      }
    }

    // 2. NLMS Adaptive Echo Canceler + Direct Template Subtraction + 1.2ms Blanking
    // + Complex Baseband Downconversion (I/Q) + Low-Pass Filter
    this.fftRe.fill(0);
    this.fftIm.fill(0);

    let lpfI = 0;
    let lpfQ = 0;
    const alpha = this.lpfAlpha;
    const taps = this.nlmsTaps;
    const weights = this.nlmsWeights;
    const blankN = this.blankSamples;

    for (let n = 0; n < this.chirpSamples; n++) {
      const rxIdx = (alignedStart + n) % this.ringLen;
      let rx = this.rxRing[rxIdx] - gDirect * this.txChirp[n];

      // Subtract calibrated static direct-path blast template if available
      if (this.hasDirectTemplate) {
        rx -= this.directTemplate[n];
      }

      // NLMS adaptive prediction using aligned TX chirp reference
      let yHat = 0;
      let normSq = this.nlmsEps;
      const usableTaps = Math.min(taps, n + 1);
      for (let k = 0; k < usableTaps; k++) {
        const xk = this.txChirp[n - k];
        yHat += weights[k] * xk;
        normSq += xk * xk;
      }

      let clean = rx - yHat;

      // Adapt NLMS weights only inside the 1.2ms direct blast window so far echoes never corrupt weights
      if (n < blankN && !this.captureTemplateNext) {
        const step = (this.nlmsMu * clean) / normSq;
        for (let k = 0; k < usableTaps; k++) {
          weights[k] += step * this.txChirp[n - k];
        }
      }

      // Direct Speaker-to-Mic Blast Blanking over first 1.2 ms:
      // Zeroes the core 0..0.38ms speaker-crosstalk spike and tapers smoothly
      // through 1.2ms so reflections >= 8cm (~0.47ms) remain intact.
      if (n < blankN) {
        const coreZero = Math.round(blankN * 0.32);
        if (n < coreZero) {
          clean = 0;
        } else {
          const u = (n - coreZero) / Math.max(1, blankN - coreZero);
          const taper = 0.5 * (1 - Math.cos(Math.PI * u));
          clean *= taper;
        }
      }

      // Baseband I/Q Demodulation: multiply by conjugate complex chirp
      const mixI = clean * this.refI[n];
      const mixQ = clean * this.refQ[n];

      // Single-pole Low-Pass Filter (fc = 3.4 kHz)
      lpfI += alpha * (mixI - lpfI);
      lpfQ += alpha * (mixQ - lpfQ);

      this.fftRe[n] = lpfI;
      this.fftIm[n] = lpfQ;
    }

    // 3. 2048-point Complex FFT Pulse Compression
    this.fft2048.transform(this.fftRe, this.fftIm);

    const binHz = this.sr / FMCW_FFT_SIZE;
    const slope = FMCW_BW_HZ / CHIRP_DURATION_SEC; // Hz/s
    // Range mapping: d = (f_beat * c) / (2 * slope)
    const cmPerBin = (binHz * SPEED_OF_SOUND_CMS) / (2 * slope);

    const minBin = Math.max(2, Math.floor(MIN_RANGE_CM / cmPerBin));
    const maxBin = Math.min(
      (FMCW_FFT_SIZE >> 1) - 2,
      Math.ceil(MAX_RANGE_CM / cmPerBin),
    );

    // Build 129-bin spectrum & select peak bin using clutter-aware excess magnitude
    const rangeDb = new Float32Array(this.rangeBinsCount);
    let peakExcessRatio = 0;
    let peakBin = minBin;

    if (!this.hasClutterInit) {
      for (let b = minBin; b <= maxBin; b++) {
        this.workletClutterMag[b] = Math.hypot(this.fftRe[b], this.fftIm[b]);
      }
      this.hasClutterInit = true;
    }

    for (let b = minBin; b <= maxBin; b++) {
      const mag = Math.hypot(this.fftRe[b], this.fftIm[b]);
      const bg = Math.max(1e-5, this.workletClutterMag[b]);
      const excessRatio = mag / bg;
      if (excessRatio > peakExcessRatio) {
        peakExcessRatio = excessRatio;
        peakBin = b;
      }
      // Slow static clutter adaptation only when no strong target surge
      if (excessRatio < 1.8) {
        this.workletClutterMag[b] = bg * 0.98 + mag * 0.02;
      }
    }

    // Interpolate 129 output bins linearly over [8cm .. 250cm]
    for (let i = 0; i < this.rangeBinsCount; i++) {
      const distCm =
        MIN_RANGE_CM +
        (i / (this.rangeBinsCount - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);
      const exactBin = distCm / cmPerBin;
      const b0 = Math.max(1, Math.min((FMCW_FFT_SIZE >> 1) - 2, Math.floor(exactBin)));
      const frac = exactBin - b0;
      const m0 = Math.hypot(this.fftRe[b0], this.fftIm[b0]);
      const m1 = Math.hypot(this.fftRe[b0 + 1], this.fftIm[b0 + 1]);
      const m = m0 + (m1 - m0) * frac;
      const db = 20 * Math.log10(Math.max(m / this.chirpSamples, 1e-6));
      rangeDb[i] = Math.max(-110, Math.min(0, db));
    }

    // Compute raw 3-point parabolic sub-bin distance + unwrapped LLAP phase delta
    const mL = Math.hypot(this.fftRe[peakBin - 1], this.fftIm[peakBin - 1]);
    const mC = Math.hypot(this.fftRe[peakBin], this.fftIm[peakBin]);
    const mR = Math.hypot(this.fftRe[peakBin + 1], this.fftIm[peakBin + 1]);
    const denom = mL - 2 * mC + mR;
    const subBin =
      Math.abs(denom) > 1e-9
        ? Math.max(-0.5, Math.min(0.5, (0.5 * (mL - mR)) / denom))
        : 0;
    const rawDistanceCm = (peakBin + subBin) * cmPerBin;

    // Extract unwrapped I/Q carrier phase angle at peak bin (LLAP)
    const phaseBin =
      this.prevTargetBin >= minBin &&
      this.prevTargetBin <= maxBin &&
      Math.abs(this.prevTargetBin - peakBin) <= 1
        ? this.prevTargetBin
        : peakBin;
    const curPhase = Math.atan2(this.fftIm[phaseBin], this.fftRe[phaseBin]);
    let deltaPhase = 0;
    if (this.prevTargetPhase !== null) {
      deltaPhase = curPhase - this.prevTargetPhase;
      while (deltaPhase > Math.PI) deltaPhase -= Math.PI * 2;
      while (deltaPhase < -Math.PI) deltaPhase += Math.PI * 2;
    }
    this.prevTargetPhase = curPhase;
    this.prevTargetBin = peakBin;

    // Center wavelength lambda at 18.5 kHz (~1.85 cm) / 19.2 kHz (~1.78 cm)
    const centerFreqHz = (FMCW_START_HZ + FMCW_END_HZ) * 0.5;
    const lambdaCm = SPEED_OF_SOUND_CMS / centerFreqHz;
    // LLAP displacement: delta_d = (lambda * delta_phi) / (4 * pi)
    const phaseDeltaCm = (lambdaCm * deltaPhase) / (4 * Math.PI);

    this.port.postMessage(
      {
        type: 'FMCW_FRAME',
        rangeDb,
        rawDistanceCm,
        phaseDeltaCm,
        deltaPhaseRad: deltaPhase,
        peakBin,
        cmPerBin,
        txStartSample: this.txStartSample,
        sampleRate: this.sr,
      },
      [rangeDb.buffer],
    );
  }
}

registerProcessor('sonar-dsp-processor', SonarDspProcessor);
