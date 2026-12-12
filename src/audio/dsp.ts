/**
 * Precision DSP utilities for ETHER-SONAR:
 * - Zero-allocation radix-2 Cooley-Tukey FFT (supports 2048, 8192, and 32768 points)
 * - 1D Kalman Filter for CW Doppler velocity smoothing
 * - Alpha-Beta-Gamma Kinematic Tracker with outlier rejection (> 40 cm jump rejection)
 * - Parabolic sub-bin interpolation for 0.1 cm / sub-Hz precision
 */

export class Radix2FFT {
  public readonly size: number;
  private readonly bitRev: Uint32Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0) {
      throw new Error(`FFT size must be a power of 2, got ${size}`);
    }
    this.size = size;
    this.bitRev = new Uint32Array(size);
    const half = size >> 1;
    this.cosTable = new Float32Array(half);
    this.sinTable = new Float32Array(half);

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
      const angle = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }
  }

  public transform(
    re: Float32Array,
    im: Float32Array,
    inverse = false,
  ): void {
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

    const cosT = this.cosTable;
    const sinT = this.sinTable;
    const invSign = inverse ? -1 : 1;

    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < halfLen; k++) {
          const tIdx = k * step;
          const wr = cosT[tIdx];
          const wi = sinT[tIdx] * invSign;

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

    if (inverse) {
      const invN = 1 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  public computeZeroPaddedMagnitudeDb(
    timeData: Float32Array,
    inputLen: number,
    reBuf: Float32Array,
    imBuf: Float32Array,
    outDb: Float32Array,
  ): void {
    const n = this.size;
    const len = Math.min(inputLen, n);

    reBuf.fill(0);
    imBuf.fill(0);

    const invDenom = len > 1 ? (2 * Math.PI) / (len - 1) : 0;
    const normFactor = 2.0 / Math.max(1, len * 0.5);

    for (let i = 0; i < len; i++) {
      const w = 0.5 * (1 - Math.cos(invDenom * i));
      reBuf[i] = timeData[i] * w;
    }

    this.transform(reBuf, imBuf, false);

    const half = n >> 1;
    for (let k = 0; k < half; k++) {
      const mag = Math.hypot(reBuf[k], imBuf[k]) * normFactor;
      const db = 20 * Math.log10(Math.max(mag, 1e-6));
      outDb[k] = Math.max(-115, Math.min(0, db));
    }
  }
}

export function parabolicPeakOffset(
  yLeft: number,
  yCenter: number,
  yRight: number,
): number {
  const denom = yLeft - 2 * yCenter + yRight;
  if (Math.abs(denom) < 1e-9) return 0;
  const delta = (0.5 * (yLeft - yRight)) / denom;
  return Math.max(-0.5, Math.min(0.5, delta));
}

export class KalmanFilter1D {
  private x = 0;
  private p = 1;
  private initialized = false;
  private readonly q: number;
  private readonly rBase: number;

  constructor(processNoiseQ = 0.35, measurementNoiseR = 4.5) {
    this.q = processNoiseQ;
    this.rBase = measurementNoiseR;
  }

  public reset(initialValue = 0): void {
    this.x = initialValue;
    this.p = 1;
    this.initialized = false;
  }

  public update(measurement: number, confidence = 1.0): number {
    if (!Number.isFinite(measurement)) return this.x;
    if (!this.initialized) {
      this.x = measurement;
      this.p = 1.0;
      this.initialized = true;
      return this.x;
    }
    const r = this.rBase / Math.max(0.15, Math.min(2.0, confidence));
    const pPred = this.p + this.q;
    const k = pPred / (pPred + r);
    this.x = this.x + k * (measurement - this.x);
    this.p = (1 - k) * pPred;
    return this.x;
  }

  public get value(): number {
    return this.x;
  }
}

/**
 * Alpha-Beta-Gamma Kinematic Tracker with outlier rejection (> 40 cm jump in 60 ms).
 * Fuses coarse parabolic range measurements with millimeter-level LLAP carrier phase deltas.
 */
export class AlphaBetaGammaFilter {
  private x = 0;
  private v = 0;
  private a = 0;
  private initialized = false;
  private consecutiveOutliers = 0;

  private readonly alpha: number;
  private readonly beta: number;
  private readonly gamma: number;
  private readonly maxJumpCm: number;

  constructor(
    alpha = 0.42,
    beta = 0.14,
    gamma = 0.018,
    maxJumpCm = 40,
  ) {
    this.alpha = alpha;
    this.beta = beta;
    this.gamma = gamma;
    this.maxJumpCm = maxJumpCm;
  }

  public reset(initialPos = 0): void {
    this.x = initialPos;
    this.v = 0;
    this.a = 0;
    this.initialized = false;
    this.consecutiveOutliers = 0;
  }

  public update(
    measuredDistCm: number,
    phaseDeltaCm: number,
    dtSec = 0.06,
    phaseLocked = false,
  ): { positionCm: number; velocityCms: number } {
    if (!Number.isFinite(measuredDistCm)) {
      return { positionCm: this.x, velocityCms: this.v };
    }

    if (!this.initialized) {
      this.x = measuredDistCm;
      this.v = 0;
      this.a = 0;
      this.initialized = true;
      this.consecutiveOutliers = 0;
      return { positionCm: this.x, velocityCms: this.v };
    }

    const dt = Math.max(0.016, Math.min(0.18, dtSec));

    // Predict next state
    const xPred = this.x + this.v * dt + 0.5 * this.a * dt * dt;
    const vPred = this.v + this.a * dt;

    // Fuse LLAP millimeter phase tracking when SNR > 12 dB (phaseLocked)
    // Phase displacement nudges the predicted position smoothly while coarse range anchors drift
    const phaseGuidedMeas = phaseLocked
      ? (this.x + phaseDeltaCm) * 0.65 + measuredDistCm * 0.35
      : measuredDistCm;

    const residual = phaseGuidedMeas - xPred;

    // Outlier rejection: discard sudden > 40cm single-frame spikes unless sustained >= 3 frames
    if (Math.abs(residual) > this.maxJumpCm) {
      this.consecutiveOutliers++;
      if (this.consecutiveOutliers < 3) {
        // Coast smoothly on kinematic prediction
        this.x = xPred;
        this.v = vPred * 0.92;
        this.a *= 0.85;
        return { positionCm: this.x, velocityCms: this.v };
      }
      // Genuine target switch after 3 consecutive frames
      this.x = measuredDistCm;
      this.v = 0;
      this.a = 0;
      this.consecutiveOutliers = 0;
      return { positionCm: this.x, velocityCms: this.v };
    }

    this.consecutiveOutliers = 0;

    this.x = xPred + this.alpha * residual;
    this.v = vPred + (this.beta / dt) * residual;
    this.a = this.a + ((2 * this.gamma) / (dt * dt)) * residual;

    // Clamp kinematic bounds safely
    this.v = Math.max(-350, Math.min(350, this.v));
    this.a = Math.max(-1200, Math.min(1200, this.a));

    return { positionCm: this.x, velocityCms: this.v };
  }

  public get position(): number {
    return this.x;
  }

  public get velocity(): number {
    return this.v;
  }
}
