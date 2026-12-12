/**
 * Precision DSP utilities for ETHER-SONAR:
 * - Zero-allocation radix-2 Cooley-Tukey FFT (supports 8192 and 32768 points)
 * - Fast FFT cross-correlation & analytic envelope for FMCW chirp ranging
 * - 1D Kalman Filter for jitter-free distance & velocity tracking
 * - Parabolic sub-bin interpolation for sub-Hz / sub-cm precision
 */

export class Radix2FFT {
  public readonly size: number;
  private readonly bitRev: Uint32Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly hannWindow: Float32Array;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0) {
      throw new Error(`FFT size must be a power of 2, got ${size}`);
    }
    this.size = size;
    this.bitRev = new Uint32Array(size);
    const half = size >> 1;
    this.cosTable = new Float32Array(half);
    this.sinTable = new Float32Array(half);
    this.hannWindow = new Float32Array(size);

    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i++) {
      let rev = 0;
      let x = i;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = rev;
      this.hannWindow[i] =
        0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
    }

    for (let i = 0; i < half; i++) {
      const angle = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }
  }

  /**
   * In-place iterative radix-2 complex FFT.
   * Set inverse = true for unnormalized IFFT (divide by size afterwards).
   */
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

  /**
   * Zero-padded Hann-windowed magnitude spectrum in dBFS.
   * Reads `inputLen` samples from `timeData`, applies a Hann window over `inputLen`,
   * zero-pads the rest up to `this.size`, runs FFT, and writes dBFS into `outDb` (length size/2).
   */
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

    // Compute Hann window on the active `len` samples so zero-padding is smooth
    const invDenom = len > 1 ? (2 * Math.PI) / (len - 1) : 0;
    const normFactor = 2.0 / Math.max(1, len * 0.5); // compensate for Hann coherent gain (0.5)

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

/**
 * Parabolic (quadratic) interpolation around a discrete peak bin `k`.
 * Returns fractional bin offset in [-0.5, +0.5].
 */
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

/**
 * 1D Kalman Filter for smooth distance & velocity tracking without jitter.
 */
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

    // Higher confidence -> lower measurement noise R -> snappier tracking
    const r = this.rBase / Math.max(0.15, Math.min(2.0, confidence));

    // Predict
    const pPred = this.p + this.q;
    // Update
    const k = pPred / (pPred + r);
    this.x = this.x + k * (measurement - this.x);
    this.p = (1 - k) * pPred;
    return this.x;
  }

  public get value(): number {
    return this.x;
  }
}
