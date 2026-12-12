import type {
  CalibrationStage,
  DemoPulseType,
  DopplerDirection,
  SonarFrame,
  SonarMode,
  SonarStatus,
  SonarTelemetry,
} from '../types/sonar';
import { KalmanFilter1D, parabolicPeakOffset, Radix2FFT } from './dsp';

export const CW_FFT_SIZE = 32768; // 32,768-point zero-padded FFT
export const ANALYSER_TIME_SIZE = 8192; // Live time-domain window + FMCW correlation block
export const HALF_WINDOW = 64;
export const WINDOW_BINS = HALF_WINDOW * 2 + 1; // 129 display bins
export const CARRIER_INDEX = HALF_WINDOW; // index 64
export const RANGE_PROFILE_BINS = 64; // 64 spatial range bins (10cm..250cm)

export const MIN_RANGE_CM = 10;
export const MAX_RANGE_CM = 250;
const SPEED_OF_SOUND_CMS = 34300; // 343 m/s

// Auto-Sweep Calibration constants (1.5s stepped sweep 17kHz -> 21kHz + 0.55s static room baseline)
const SWEEP_FREQS_HZ = Array.from({ length: 16 }, (_, i) =>
  Math.round(17000 + (i / 15) * 4000),
);
const SWEEP_DURATION_MS = 1500;
const BASELINE_DURATION_MS = 550;

// FMCW Chirp constants: 20ms linear chirp 17.5kHz -> 20.5kHz every 60ms
const CHIRP_START_HZ = 17500;
const CHIRP_END_HZ = 20500;
const CHIRP_DURATION_SEC = 0.02;
const CHIRP_PERIOD_SEC = 0.06;

interface ManualPulse {
  startTime: number;
  durationMs: number;
  type: DemoPulseType;
  targetCm: number;
}

export class UltrasonicEngine {
  private audioCtx: AudioContext | null = null;
  private oscillator: OscillatorNode | null = null;
  private oscGain: GainNode | null = null;
  private chirpSource: AudioBufferSourceNode | null = null;
  private chirpGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;

  // DSP Engines
  private readonly fft32k = new Radix2FFT(CW_FFT_SIZE);
  private readonly fft8k = new Radix2FFT(ANALYSER_TIME_SIZE);
  private readonly fft32Re = new Float32Array(CW_FFT_SIZE);
  private readonly fft32Im = new Float32Array(CW_FFT_SIZE);
  private readonly cwMagDb = new Float32Array(CW_FFT_SIZE >> 1);

  private readonly timeDomainBuf = new Float32Array(ANALYSER_TIME_SIZE);
  private readonly corrRe = new Float32Array(ANALYSER_TIME_SIZE);
  private readonly corrIm = new Float32Array(ANALYSER_TIME_SIZE);
  private readonly refAnalyticSpecRe = new Float32Array(ANALYSER_TIME_SIZE);
  private readonly refAnalyticSpecIm = new Float32Array(ANALYSER_TIME_SIZE);
  private readonly corrEnvelope = new Float32Array(ANALYSER_TIME_SIZE);

  // Output Windows
  private readonly spectrumWindow = new Float32Array(WINDOW_BINS);
  private readonly baselineWindow = new Float32Array(WINDOW_BINS);
  private readonly excessWindow = new Float32Array(WINDOW_BINS);
  private readonly rangeProfile = new Float32Array(RANGE_PROFILE_BINS);
  private readonly baselineSum = new Float64Array(WINDOW_BINS);

  // Kalman Filters
  private readonly distanceKalman = new KalmanFilter1D(0.85, 5.5);
  private readonly velocityKalman = new KalmanFilter1D(0.65, 6.0);

  // Engine State
  private mode: SonarMode = 'FMCW_CHIRP';
  private isActive = false;
  private demoMode = false;
  private carrierHz = 19200;
  private lockedCarrierHz: number | null = null;
  private sensitivity = 1.8;
  private sampleRate = 48000;

  // Calibration State
  private calibrationStage: CalibrationStage = 'IDLE';
  private isCalibrated = false;
  private calibrationStartMs = 0;
  private currentSweepStep = -1;
  private sweepStepSnrSum = new Float64Array(SWEEP_FREQS_HZ.length);
  private sweepStepCounts = new Int32Array(SWEEP_FREQS_HZ.length);
  private baselineFrames = 0;
  private calibratedCarrierPeak = -38;
  private calibratedNoiseFloor = -88;
  private adaptiveNoiseStd = 1.6;

  // Diagnostics
  private activeStartMs = 0;
  private attenuationCheckCounter = 0;
  private hardwareAttenuationWarning = false;
  private errorMessage: string | null = null;

  // Smoothed Outputs
  private smoothMotionEnergy = 0;
  private smoothLeftEnergy = 0;
  private smoothRightEnergy = 0;
  private smoothDopplerShift = 0;
  private smoothSnrDb = 0;
  private smoothEchoDelta = 0;
  private currentDistanceCm: number | null = null;
  private lastDistanceSampleCm: number | null = null;
  private lastDistanceSampleMs = 0;
  private smoothVelocityCms = 0;
  private targetConfidence = 0;
  private holdMotionUntilMs = 0;
  private holdTargetUntilMs = 0;

  // Demo Simulation State
  private demoHoverEnergy = 0;
  private demoHoverShift = 0;
  private demoHoverRangeCm: number | null = null;
  private manualPulses: ManualPulse[] = [];

  constructor() {
    this.resetBaselineDefaults();
    this.buildFmcwReference(48000);
  }

  private resetBaselineDefaults(): void {
    for (let i = 0; i < WINDOW_BINS; i++) {
      if (this.mode === 'CW_DOPPLER') {
        const dist = Math.abs(i - CARRIER_INDEX);
        const carrierShape = Math.exp(-(dist * dist) / 2.2) * 44;
        this.baselineWindow[i] = -88 + carrierShape;
      } else {
        // FMCW static room baseline decays gently with distance
        const t = i / (WINDOW_BINS - 1);
        this.baselineWindow[i] = -72 - t * 14;
      }
      this.spectrumWindow[i] = this.baselineWindow[i];
      this.excessWindow[i] = 0;
    }
    this.rangeProfile.fill(0);
    this.calibratedCarrierPeak = -42;
    this.calibratedNoiseFloor = -88;
    this.adaptiveNoiseStd = 1.6;
  }

  /**
   * Precompute analytic spectrum of the 20ms linear chirp (17.5kHz -> 20.5kHz)
   * at the device's actual hardware sample rate (44.1kHz, 48kHz, etc.).
   */
  private buildFmcwReference(sr: number): void {
    const chirpSamples = Math.min(
      ANALYSER_TIME_SIZE >> 1,
      Math.round(CHIRP_DURATION_SEC * sr),
    );
    const taperSamples = Math.max(8, Math.round(0.0015 * sr));
    const re = new Float32Array(ANALYSER_TIME_SIZE);
    const im = new Float32Array(ANALYSER_TIME_SIZE);

    const kRate = (CHIRP_END_HZ - CHIRP_START_HZ) / CHIRP_DURATION_SEC;
    let energy = 0;

    for (let n = 0; n < chirpSamples; n++) {
      const t = n / sr;
      const phase = 2 * Math.PI * (CHIRP_START_HZ * t + 0.5 * kRate * t * t);
      let env = 1.0;
      if (n < taperSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * n) / taperSamples));
      } else if (n > chirpSamples - taperSamples) {
        const rem = chirpSamples - 1 - n;
        env = 0.5 * (1 - Math.cos((Math.PI * rem) / taperSamples));
      }
      const val = Math.sin(phase) * env;
      re[n] = val;
      energy += val * val;
    }

    // Normalize reference energy for consistent matched-filter dB scaling
    const norm = 1 / Math.max(1e-6, Math.sqrt(energy));
    for (let n = 0; n < chirpSamples; n++) {
      re[n] *= norm;
    }

    this.fft8k.transform(re, im, false);

    // Convert real reference spectrum into analytic (one-sided) spectrum
    const half = ANALYSER_TIME_SIZE >> 1;
    this.refAnalyticSpecRe[0] = re[0];
    this.refAnalyticSpecIm[0] = im[0];
    for (let k = 1; k < half; k++) {
      this.refAnalyticSpecRe[k] = re[k] * 2;
      this.refAnalyticSpecIm[k] = im[k] * 2;
    }
    this.refAnalyticSpecRe[half] = re[half];
    this.refAnalyticSpecIm[half] = im[half];
    for (let k = half + 1; k < ANALYSER_TIME_SIZE; k++) {
      this.refAnalyticSpecRe[k] = 0;
      this.refAnalyticSpecIm[k] = 0;
    }
  }

  /**
   * Synthesize a seamless 60ms looping AudioBuffer containing the 20ms chirp + 40ms guard tail.
   */
  private createChirpLoopBuffer(ctx: AudioContext): AudioBuffer {
    const sr = ctx.sampleRate;
    const periodSamples = Math.round(CHIRP_PERIOD_SEC * sr);
    const chirpSamples = Math.min(
      periodSamples - 16,
      Math.round(CHIRP_DURATION_SEC * sr),
    );
    const taperSamples = Math.max(8, Math.round(0.0015 * sr));

    const buffer = ctx.createBuffer(1, periodSamples, sr);
    const data = buffer.getChannelData(0);
    const kRate = (CHIRP_END_HZ - CHIRP_START_HZ) / CHIRP_DURATION_SEC;

    for (let n = 0; n < chirpSamples; n++) {
      const t = n / sr;
      const phase = 2 * Math.PI * (CHIRP_START_HZ * t + 0.5 * kRate * t * t);
      let env = 1.0;
      if (n < taperSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * n) / taperSamples));
      } else if (n > chirpSamples - taperSamples) {
        const rem = chirpSamples - 1 - n;
        env = 0.5 * (1 - Math.cos((Math.PI * rem) / taperSamples));
      }
      data[n] = Math.sin(phase) * env * 0.9;
    }
    return buffer;
  }

  public async initialize(
    carrierHz: number,
    demoMode: boolean,
    mode: SonarMode = this.mode,
  ): Promise<boolean> {
    this.carrierHz = carrierHz;
    this.demoMode = demoMode;
    this.mode = mode;
    this.errorMessage = null;
    this.hardwareAttenuationWarning = false;
    this.attenuationCheckCounter = 0;
    this.activeStartMs = performance.now();
    this.distanceKalman.reset(80);
    this.velocityKalman.reset(0);
    this.currentDistanceCm = null;
    this.lastDistanceSampleCm = null;
    this.targetConfidence = 0;

    if (demoMode) {
      this.cleanupAudioNodes();
      this.isActive = true;
      this.sampleRate = 48000;
      this.buildFmcwReference(48000);
      this.isCalibrated = false;
      this.calibrationStage = 'IDLE';
      this.resetBaselineDefaults();
      return true;
    }

    if (
      typeof window === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      this.errorMessage =
        'Microphone API unavailable (requires HTTPS or localhost). Switch to Demo Simulation Mode to test.';
      this.isActive = false;
      return false;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;

    if (!AudioCtx) {
      this.errorMessage = 'Web Audio API is not supported by this browser.';
      this.isActive = false;
      return false;
    }

    try {
      this.cleanupAudioNodes();

      // Create & resume AudioContext directly inside user gesture for Mobile Safari & Chrome
      this.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      this.sampleRate = this.audioCtx.sampleRate;
      this.buildFmcwReference(this.sampleRate);

      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }

      // Receiver chain: Mic -> Analyser (never wired to destination)
      this.micSource = this.audioCtx.createMediaStreamSource(this.micStream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = ANALYSER_TIME_SIZE;
      this.analyser.smoothingTimeConstant = 0;
      this.micSource.connect(this.analyser);

      // Emitter chain: prepare both CW oscillator & FMCW chirp source cleanly
      this.startActiveEmitter();

      this.isActive = true;
      this.isCalibrated = false;
      this.calibrationStage = 'IDLE';
      this.resetBaselineDefaults();
      return true;
    } catch (err) {
      this.cleanupAudioNodes();
      this.isActive = false;
      this.errorMessage = this.formatMicError(err);
      return false;
    }
  }

  private startActiveEmitter(): void {
    if (!this.audioCtx) return;
    this.stopEmitters();

    const now = this.audioCtx.currentTime;

    if (this.mode === 'CW_DOPPLER' || this.calibrationStage === 'SWEEP') {
      this.oscillator = this.audioCtx.createOscillator();
      this.oscillator.type = 'sine';
      this.oscillator.frequency.setValueAtTime(this.carrierHz, now);

      this.oscGain = this.audioCtx.createGain();
      this.oscGain.gain.setValueAtTime(0.0001, now);
      this.oscGain.gain.linearRampToValueAtTime(0.28, now + 0.04);

      this.oscillator.connect(this.oscGain);
      this.oscGain.connect(this.audioCtx.destination);
      this.oscillator.start(now);
    } else {
      // FMCW_CHIRP emitter
      const chirpBuffer = this.createChirpLoopBuffer(this.audioCtx);
      this.chirpSource = this.audioCtx.createBufferSource();
      this.chirpSource.buffer = chirpBuffer;
      this.chirpSource.loop = true;

      this.chirpGain = this.audioCtx.createGain();
      this.chirpGain.gain.setValueAtTime(0.0001, now);
      this.chirpGain.gain.linearRampToValueAtTime(0.32, now + 0.04);

      this.chirpSource.connect(this.chirpGain);
      this.chirpGain.connect(this.audioCtx.destination);
      this.chirpSource.start(now);
    }
  }

  private stopEmitters(): void {
    const now = this.audioCtx ? this.audioCtx.currentTime : 0;

    if (this.oscGain && this.audioCtx) {
      try {
        this.oscGain.gain.cancelScheduledValues(now);
        this.oscGain.gain.setTargetAtTime(0.0001, now, 0.01);
      } catch {
        // ignore
      }
    }
    if (this.oscillator) {
      try {
        this.oscillator.stop(now + 0.03);
      } catch {
        // ignore
      }
      this.oscillator.disconnect();
      this.oscillator = null;
    }
    if (this.oscGain) {
      this.oscGain.disconnect();
      this.oscGain = null;
    }

    if (this.chirpGain && this.audioCtx) {
      try {
        this.chirpGain.gain.cancelScheduledValues(now);
        this.chirpGain.gain.setTargetAtTime(0.0001, now, 0.01);
      } catch {
        // ignore
      }
    }
    if (this.chirpSource) {
      try {
        this.chirpSource.stop(now + 0.03);
      } catch {
        // ignore
      }
      this.chirpSource.disconnect();
      this.chirpSource = null;
    }
    if (this.chirpGain) {
      this.chirpGain.disconnect();
      this.chirpGain = null;
    }
  }

  private formatMicError(err: unknown): string {
    if (err instanceof DOMException) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        return 'Microphone permission denied. Grant mic access for live ultrasonic sonar or switch to Demo Simulation Mode.';
      }
      if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        return 'No microphone input device detected. Switch to Demo Simulation Mode to explore the 3D radar.';
      }
      if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
        return 'Microphone is busy in another application. Close other audio apps or use Demo Simulation Mode.';
      }
      return `Audio initialization error (${err.name}): ${err.message}`;
    }
    return 'Unable to initialize microphone audio stream.';
  }

  public shutdown(): void {
    this.isActive = false;
    this.calibrationStage = 'IDLE';
    this.hardwareAttenuationWarning = false;
    this.smoothMotionEnergy = 0;
    this.smoothLeftEnergy = 0;
    this.smoothRightEnergy = 0;
    this.smoothDopplerShift = 0;
    this.smoothSnrDb = 0;
    this.smoothEchoDelta = 0;
    this.currentDistanceCm = null;
    this.smoothVelocityCms = 0;
    this.targetConfidence = 0;
    this.cleanupAudioNodes();
  }

  private cleanupAudioNodes(): void {
    this.stopEmitters();

    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.analyser) {
      this.analyser.disconnect();
      this.analyser = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  public setMode(nextMode: SonarMode): void {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    this.isCalibrated = false;
    this.calibrationStage = 'IDLE';
    this.distanceKalman.reset(80);
    this.velocityKalman.reset(0);
    this.currentDistanceCm = null;
    this.lastDistanceSampleCm = null;
    this.smoothMotionEnergy = 0;
    this.resetBaselineDefaults();

    if (this.isActive && !this.demoMode) {
      this.startActiveEmitter();
    }
  }

  public setCarrierFrequency(hz: number): void {
    this.carrierHz = hz;
    if (this.oscillator && this.audioCtx) {
      this.oscillator.frequency.setTargetAtTime(
        hz,
        this.audioCtx.currentTime,
        0.02,
      );
    }
    this.isCalibrated = false;
    this.hardwareAttenuationWarning = false;
    this.attenuationCheckCounter = 0;
    this.activeStartMs = performance.now();
  }

  public setSensitivity(gain: number): void {
    this.sensitivity = gain;
  }

  public clearError(): void {
    this.errorMessage = null;
  }

  /**
   * Start 1.5s Auto-Sweep Hardware Frequency Lock (17kHz -> 21kHz)
   * followed by 0.55s static room reflection baseline subtraction.
   */
  public startCalibration(): void {
    if (!this.isActive) return;
    this.calibrationStage = 'SWEEP';
    this.isCalibrated = false;
    this.calibrationStartMs = performance.now();
    this.currentSweepStep = -1;
    this.sweepStepSnrSum.fill(0);
    this.sweepStepCounts.fill(0);
    this.baselineSum.fill(0);
    this.baselineFrames = 0;

    if (!this.demoMode && this.audioCtx) {
      // Ensure sine oscillator is running for the 17-21kHz sweep
      this.startActiveEmitter();
    }
  }

  public triggerDemoPulse(type: DemoPulseType = 'approach'): void {
    this.manualPulses.push({
      startTime: performance.now(),
      durationMs: 2200,
      type,
      targetCm: type === 'approach' ? 38 : type === 'recede' ? 165 : 75,
    });
  }

  public setDemoPointerMotion(
    energy: number,
    shiftBias: number,
    rangeCm: number | null = null,
  ): void {
    this.demoHoverEnergy = energy;
    this.demoHoverShift = shiftBias;
    this.demoHoverRangeCm = rangeCm;
  }

  public sampleFrame(nowMs: number): SonarFrame {
    const cwBinHz = this.sampleRate / CW_FFT_SIZE;

    if (!this.isActive) {
      for (let i = 0; i < WINDOW_BINS; i++) {
        this.spectrumWindow[i] = -94 + Math.sin(nowMs * 0.002 + i * 0.25) * 1.3;
        this.baselineWindow[i] = -94;
        this.excessWindow[i] = 0;
      }
      this.rangeProfile.fill(0);

      return {
        telemetry: this.buildTelemetry('STANDBY', cwBinHz, -94, 0),
        spectrum: this.spectrumWindow,
        baseline: this.baselineWindow,
        excess: this.excessWindow,
        rangeProfile: this.rangeProfile,
      };
    }

    // Handle 1.5s Auto-Sweep Calibration -> 0.55s Static Room Baseline
    let calibrationProgress = this.isCalibrated ? 1 : 0;
    if (this.calibrationStage === 'SWEEP') {
      const elapsed = nowMs - this.calibrationStartMs;
      const totalDur = SWEEP_DURATION_MS + BASELINE_DURATION_MS;
      calibrationProgress = Math.min(0.99, elapsed / totalDur);

      const stepIdx = Math.min(
        SWEEP_FREQS_HZ.length - 1,
        Math.floor((elapsed / SWEEP_DURATION_MS) * SWEEP_FREQS_HZ.length),
      );
      const stepFreq = SWEEP_FREQS_HZ[stepIdx];

      if (stepIdx !== this.currentSweepStep) {
        this.currentSweepStep = stepIdx;
        this.carrierHz = stepFreq;
        if (!this.demoMode && this.oscillator && this.audioCtx) {
          this.oscillator.frequency.setValueAtTime(
            stepFreq,
            this.audioCtx.currentTime,
          );
        }
      }

      // Compute 32K FFT for current sweep frequency step & measure SNR
      const stepElapsed =
        elapsed - (stepIdx / SWEEP_FREQS_HZ.length) * SWEEP_DURATION_MS;
      if (stepElapsed > 25) {
        // Wait 25ms for acoustic settle
        const stepSnr = this.measureSweepStepSnr(stepFreq, cwBinHz, nowMs);
        this.sweepStepSnrSum[stepIdx] += stepSnr;
        this.sweepStepCounts[stepIdx] += 1;
      }

      if (elapsed >= SWEEP_DURATION_MS) {
        // Find peak hardware frequency
        let bestIdx = 6; // fallback ~18.6kHz
        let bestSnr = -999;
        for (let i = 0; i < SWEEP_FREQS_HZ.length; i++) {
          const cnt = this.sweepStepCounts[i];
          const avg = cnt > 0 ? this.sweepStepSnrSum[i] / cnt : -999;
          if (avg > bestSnr) {
            bestSnr = avg;
            bestIdx = i;
          }
        }
        const optimalHz = SWEEP_FREQS_HZ[bestIdx];
        this.carrierHz = optimalHz;
        this.lockedCarrierHz = optimalHz;
        this.calibrationStage = 'BASELINE';
        this.baselineSum.fill(0);
        this.baselineFrames = 0;

        if (!this.demoMode) {
          this.startActiveEmitter();
        }
      }

      return {
        telemetry: this.buildTelemetry(
          'CALIBRATING',
          cwBinHz,
          -40,
          calibrationProgress,
        ),
        spectrum: this.spectrumWindow,
        baseline: this.baselineWindow,
        excess: this.excessWindow,
        rangeProfile: this.rangeProfile,
      };
    }

    // Populate live or simulated spectrum depending on active mode
    let carrierPeakDb = -40;
    if (this.mode === 'CW_DOPPLER') {
      carrierPeakDb = this.processCwDoppler(nowMs, cwBinHz);
    } else {
      carrierPeakDb = this.processFmcwRanging(nowMs);
    }

    // Static Room Reflection Baseline Capture (Stage 2 of Calibration)
    if (this.calibrationStage === 'BASELINE') {
      const elapsed = nowMs - this.calibrationStartMs;
      const totalDur = SWEEP_DURATION_MS + BASELINE_DURATION_MS;
      calibrationProgress = Math.min(1, elapsed / totalDur);

      for (let i = 0; i < WINDOW_BINS; i++) {
        this.baselineSum[i] += this.spectrumWindow[i];
      }
      this.baselineFrames += 1;

      if (elapsed >= totalDur && this.baselineFrames > 0) {
        let floorSum = 0;
        let floorCnt = 0;
        for (let i = 0; i < WINDOW_BINS; i++) {
          const avg = this.baselineSum[i] / this.baselineFrames;
          this.baselineWindow[i] = avg;
          if (this.mode === 'FMCW_CHIRP' || Math.abs(i - CARRIER_INDEX) >= 44) {
            floorSum += avg;
            floorCnt++;
          }
        }
        this.calibratedNoiseFloor = floorCnt > 0 ? floorSum / floorCnt : -86;
        this.calibratedCarrierPeak = this.baselineWindow[CARRIER_INDEX];
        this.calibrationStage = 'DONE';
        this.isCalibrated = true;
        calibrationProgress = 1;
      }
    }

    // Hardware >18kHz attenuation check in live CW mode
    if (
      !this.demoMode &&
      this.calibrationStage !== 'BASELINE' &&
      nowMs - this.activeStartMs > 1600
    ) {
      if (
        this.mode === 'CW_DOPPLER' &&
        this.carrierHz >= 18000 &&
        (carrierPeakDb < -76 || this.smoothSnrDb < 6.0)
      ) {
        this.attenuationCheckCounter++;
        if (this.attenuationCheckCounter > 25) {
          this.hardwareAttenuationWarning = true;
        }
      } else if (this.smoothSnrDb >= 7.5 || this.carrierHz < 18000) {
        this.attenuationCheckCounter = Math.max(
          0,
          this.attenuationCheckCounter - 2,
        );
        if (this.attenuationCheckCounter === 0) {
          this.hardwareAttenuationWarning = false;
        }
      }
    }

    if (this.smoothMotionEnergy > 0.16) {
      this.holdMotionUntilMs = nowMs + 340;
    }

    let status: SonarStatus = 'ACTIVE SONAR';
    if (this.calibrationStage === 'BASELINE') {
      status = 'CALIBRATING';
    } else if (
      this.smoothMotionEnergy > 0.16 ||
      nowMs < this.holdMotionUntilMs
    ) {
      status = 'MOTION DETECTED';
    }

    return {
      telemetry: this.buildTelemetry(
        status,
        cwBinHz,
        carrierPeakDb,
        calibrationProgress,
      ),
      spectrum: this.spectrumWindow,
      baseline: this.baselineWindow,
      excess: this.excessWindow,
      rangeProfile: this.rangeProfile,
    };
  }

  private measureSweepStepSnr(
    freqHz: number,
    binHz: number,
    nowMs: number,
  ): number {
    if (this.demoMode) {
      // Realistic speaker+mic transfer curve peaking around ~18.9 kHz
      const peakResponse = Math.exp(-Math.pow((freqHz - 18900) / 1450, 2));
      const snr = 12 + peakResponse * 28 + Math.sin(nowMs * 0.03) * 1.2;
      for (let i = 0; i < WINDOW_BINS; i++) {
        const d = Math.abs(i - CARRIER_INDEX);
        this.spectrumWindow[i] =
          -88 + Math.exp(-(d * d) / 2.1) * (snr + 6);
      }
      return snr;
    }

    if (!this.analyser) return 0;
    this.analyser.getFloatTimeDomainData(this.timeDomainBuf);
    this.fft32k.computeZeroPaddedMagnitudeDb(
      this.timeDomainBuf,
      ANALYSER_TIME_SIZE,
      this.fft32Re,
      this.fft32Im,
      this.cwMagDb,
    );

    const cBin = Math.round(freqHz / binHz);
    const maxBin = this.cwMagDb.length - 1;
    let peak = -115;
    for (let o = -3; o <= 3; o++) {
      const b = cBin + o;
      if (b >= 0 && b <= maxBin && this.cwMagDb[b] > peak) {
        peak = this.cwMagDb[b];
      }
    }

    let noiseSum = 0;
    let noiseCnt = 0;
    for (let o = -64; o <= 64; o++) {
      const b = cBin + o;
      if (b >= 0 && b <= maxBin) {
        this.spectrumWindow[CARRIER_INDEX + o] = this.cwMagDb[b];
        if (Math.abs(o) >= 40) {
          noiseSum += this.cwMagDb[b];
          noiseCnt++;
        }
      }
    }
    const floor = noiseCnt > 0 ? noiseSum / noiseCnt : -95;
    return peak - floor;
  }

  // ===========================================================================
  // MODE 1: CW DOPPLER (32,768-point Zero-Padded FFT + Parabolic Sub-Hz Interp)
  // ===========================================================================
  private processCwDoppler(nowMs: number, binHz: number): number {
    if (this.demoMode) {
      this.populateDemoCwSpectrum(nowMs, binHz);
    } else if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.timeDomainBuf);
      this.fft32k.computeZeroPaddedMagnitudeDb(
        this.timeDomainBuf,
        ANALYSER_TIME_SIZE,
        this.fft32Re,
        this.fft32Im,
        this.cwMagDb,
      );

      const centerBin = Math.round(this.carrierHz / binHz);
      const maxBin = this.cwMagDb.length - 1;
      for (let i = 0; i < WINDOW_BINS; i++) {
        const bin = centerBin + (i - CARRIER_INDEX);
        this.spectrumWindow[i] =
          bin >= 0 && bin <= maxBin ? this.cwMagDb[bin] : -112;
      }
    }

    // Adaptive baseline when not formally calibrated
    if (!this.isCalibrated && this.calibrationStage !== 'BASELINE') {
      let outerSum = 0;
      let outerCnt = 0;
      for (let i = 0; i < WINDOW_BINS; i++) {
        if (Math.abs(i - CARRIER_INDEX) >= 48) {
          outerSum += this.spectrumWindow[i];
          outerCnt++;
        }
      }
      const floorEst = outerCnt > 0 ? outerSum / outerCnt : -88;
      this.calibratedNoiseFloor =
        this.calibratedNoiseFloor * 0.92 + floorEst * 0.08;
      for (let i = 0; i < WINDOW_BINS; i++) {
        const d = Math.abs(i - CARRIER_INDEX);
        if (d <= 3) {
          this.baselineWindow[i] =
            this.baselineWindow[i] * 0.94 + this.spectrumWindow[i] * 0.06;
        } else {
          const skirt =
            this.calibratedNoiseFloor + Math.exp(-(d * d) / 10.5) * 18;
          this.baselineWindow[i] = this.baselineWindow[i] * 0.9 + skirt * 0.1;
        }
      }
      this.calibratedCarrierPeak = this.baselineWindow[CARRIER_INDEX];
    }

    // Carrier peak & adaptive noise variance estimation (prevents fan/AC false triggers)
    let carrierPeak = -115;
    for (let o = -3; o <= 3; o++) {
      const v = this.spectrumWindow[CARRIER_INDEX + o];
      if (v > carrierPeak) carrierPeak = v;
    }

    let skirtMean = 0;
    let skirtCount = 0;
    for (let i = 0; i < 14; i++) {
      skirtMean += this.spectrumWindow[i];
      skirtMean += this.spectrumWindow[WINDOW_BINS - 1 - i];
      skirtCount += 2;
    }
    skirtMean /= skirtCount;

    let skirtVar = 0;
    for (let i = 0; i < 14; i++) {
      const d1 = this.spectrumWindow[i] - skirtMean;
      const d2 = this.spectrumWindow[WINDOW_BINS - 1 - i] - skirtMean;
      skirtVar += d1 * d1 + d2 * d2;
    }
    const instStd = Math.sqrt(skirtVar / skirtCount);
    this.adaptiveNoiseStd = this.adaptiveNoiseStd * 0.9 + instStd * 0.1;

    const rawSnrDb = Math.max(0, carrierPeak - skirtMean);
    this.smoothSnrDb = this.smoothSnrDb * 0.84 + rawSnrDb * 0.16;
    const rawEchoDelta = carrierPeak - this.calibratedCarrierPeak;
    this.smoothEchoDelta = this.smoothEchoDelta * 0.82 + rawEchoDelta * 0.18;

    // Adaptive noise gate suppresses steady fan/AC clutter
    const adaptiveGateDb =
      (this.isCalibrated ? 3.5 : 4.8) + Math.min(5.0, this.adaptiveNoiseStd * 1.45);

    let leftSum = 0;
    let rightSum = 0;
    let maxSidePeak = -999;
    let maxSideIdx = CARRIER_INDEX;

    this.excessWindow.fill(0);

    for (let offset = -56; offset <= 56; offset++) {
      const idx = CARRIER_INDEX + offset;
      const val = this.spectrumWindow[idx];
      const base = this.baselineWindow[idx];
      const deltaDb = val - (base + adaptiveGateDb);

      if (Math.abs(offset) <= 3) {
        this.excessWindow[idx] = Math.min(
          1,
          (Math.max(0, val - base) * this.sensitivity) / 26,
        );
        continue;
      }

      if (deltaDb > 0) {
        const energy = Math.min(1.5, (deltaDb * this.sensitivity) / 34);
        this.excessWindow[idx] = Math.min(1, energy);
        if (offset < 0) leftSum += energy;
        else rightSum += energy;

        if (deltaDb > maxSidePeak) {
          maxSidePeak = deltaDb;
          maxSideIdx = idx;
        }
      }
    }

    // Parabolic sub-bin interpolation on peak Doppler lobe for sub-Hz velocity precision
    let exactShiftHz = 0;
    if (maxSidePeak > 0 && maxSideIdx > 1 && maxSideIdx < WINDOW_BINS - 2) {
      const subOff = parabolicPeakOffset(
        this.spectrumWindow[maxSideIdx - 1] - this.baselineWindow[maxSideIdx - 1],
        this.spectrumWindow[maxSideIdx] - this.baselineWindow[maxSideIdx],
        this.spectrumWindow[maxSideIdx + 1] - this.baselineWindow[maxSideIdx + 1],
      );
      exactShiftHz = (maxSideIdx - CARRIER_INDEX + subOff) * binHz;
    }

    const normLeft = Math.min(1, leftSum / 5.2);
    const normRight = Math.min(1, rightSum / 5.2);
    const rawMotion = Math.min(1, (leftSum + rightSum) / 5.5);

    this.smoothLeftEnergy = this.smoothLeftEnergy * 0.72 + normLeft * 0.28;
    this.smoothRightEnergy = this.smoothRightEnergy * 0.72 + normRight * 0.28;
    this.smoothMotionEnergy = this.smoothMotionEnergy * 0.72 + rawMotion * 0.28;
    this.smoothDopplerShift =
      this.smoothDopplerShift * 0.7 + exactShiftHz * 0.3;

    // Kalman-smoothed velocity from Doppler shift
    const instantVelCms =
      this.smoothMotionEnergy > 0.16
        ? (this.smoothDopplerShift * SPEED_OF_SOUND_CMS) /
          (2 * Math.max(1000, this.carrierHz))
        : 0;
    this.smoothVelocityCms = this.velocityKalman.update(
      instantVelCms,
      Math.max(0.25, this.smoothMotionEnergy * 1.4),
    );
    if (this.smoothMotionEnergy <= 0.16 && Math.abs(this.smoothVelocityCms) < 2) {
      this.smoothVelocityCms = 0;
    }

    // In CW mode, distance cannot be resolved unambiguously; keep null
    this.currentDistanceCm = null;
    this.targetConfidence = this.smoothMotionEnergy;

    // Map symmetric excess energy into 64-bin rangeProfile for 3D wave terrain
    for (let r = 0; r < RANGE_PROFILE_BINS; r++) {
      const bin = Math.round(8 + (r / (RANGE_PROFILE_BINS - 1)) * 112);
      this.rangeProfile[r] = this.excessWindow[bin];
    }

    return carrierPeak;
  }

  // ===========================================================================
  // MODE 2: FMCW CHIRP RANGING (Matched-Filter Cross-Correlation 10..250 cm)
  // ===========================================================================
  private processFmcwRanging(nowMs: number): number {
    if (this.demoMode) {
      return this.populateDemoFmcwProfile(nowMs);
    }

    if (!this.analyser) return -95;

    this.analyser.getFloatTimeDomainData(this.timeDomainBuf);

    // Copy mic samples into corrRe/Im for FFT cross-correlation
    this.corrRe.set(this.timeDomainBuf);
    this.corrIm.fill(0);
    this.fft8k.transform(this.corrRe, this.corrIm, false);

    // Multiply MicSpec * conj(RefAnalyticSpec)
    for (let k = 0; k < ANALYSER_TIME_SIZE; k++) {
      const mr = this.corrRe[k];
      const mi = this.corrIm[k];
      const rr = this.refAnalyticSpecRe[k];
      const ri = this.refAnalyticSpecIm[k];
      this.corrRe[k] = mr * rr + mi * ri;
      this.corrIm[k] = mi * rr - mr * ri;
    }

    this.fft8k.transform(this.corrRe, this.corrIm, true);

    for (let n = 0; n < ANALYSER_TIME_SIZE; n++) {
      this.corrEnvelope[n] = Math.hypot(this.corrRe[n], this.corrIm[n]);
    }

    // Find direct-path speaker->mic coupling peak inside the first period window
    const periodSamples = Math.round(CHIRP_PERIOD_SEC * this.sampleRate);
    const maxLagSamples = Math.ceil(
      ((2 * (MAX_RANGE_CM + 20)) / SPEED_OF_SOUND_CMS) * this.sampleRate,
    );
    const searchLimit = Math.min(
      periodSamples,
      ANALYSER_TIME_SIZE - maxLagSamples - 4,
    );

    let directPeakIdx = 0;
    let directPeakAmp = 0;
    for (let i = 0; i < searchLimit; i++) {
      if (this.corrEnvelope[i] > directPeakAmp) {
        directPeakAmp = this.corrEnvelope[i];
        directPeakIdx = i;
      }
    }

    // Sample 129 display bins linearly across 10cm..250cm past the direct-path peak
    for (let i = 0; i < WINDOW_BINS; i++) {
      const distCm =
        MIN_RANGE_CM + (i / (WINDOW_BINS - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);
      const lagSamples = ((2 * distCm) / SPEED_OF_SOUND_CMS) * this.sampleRate;
      const samplePos = directPeakIdx + lagSamples;
      const i0 = Math.floor(samplePos);
      const frac = samplePos - i0;
      const a0 = this.corrEnvelope[Math.min(ANALYSER_TIME_SIZE - 1, i0)];
      const a1 = this.corrEnvelope[Math.min(ANALYSER_TIME_SIZE - 1, i0 + 1)];
      const amp = a0 + (a1 - a0) * frac;
      const db = 20 * Math.log10(Math.max(amp, 1e-6));
      this.spectrumWindow[i] = Math.max(-110, Math.min(0, db));
    }

    const directPeakDb = 20 * Math.log10(Math.max(directPeakAmp, 1e-6));
    return this.evaluateRangeEchoProfile(nowMs, directPeakDb);
  }

  private evaluateRangeEchoProfile(
    nowMs: number,
    directPeakDb: number,
  ): number {
    // Rolling background profile if user hasn't clicked CALIBRATE yet
    if (!this.isCalibrated && this.calibrationStage !== 'BASELINE') {
      for (let i = 0; i < WINDOW_BINS; i++) {
        // Slow adaptation captures static walls/desk while letting moving hands pop out
        this.baselineWindow[i] =
          this.baselineWindow[i] * 0.985 + this.spectrumWindow[i] * 0.015;
      }
    }

    // Estimate ambient range noise floor & std from quietest 30% of bins
    let floorSum = 0;
    let floorCnt = 0;
    for (let i = Math.floor(WINDOW_BINS * 0.72); i < WINDOW_BINS; i++) {
      floorSum += this.spectrumWindow[i];
      floorCnt++;
    }
    const noiseFloor = floorCnt > 0 ? floorSum / floorCnt : -88;
    const rawSnrDb = Math.max(0, directPeakDb - noiseFloor);
    this.smoothSnrDb = this.smoothSnrDb * 0.85 + rawSnrDb * 0.15;

    let stdSum = 0;
    for (let i = Math.floor(WINDOW_BINS * 0.72); i < WINDOW_BINS; i++) {
      const diff = this.spectrumWindow[i] - noiseFloor;
      stdSum += diff * diff;
    }
    const instStd = Math.sqrt(stdSum / Math.max(1, floorCnt));
    this.adaptiveNoiseStd = this.adaptiveNoiseStd * 0.9 + instStd * 0.1;

    const adaptiveGateDb =
      (this.isCalibrated ? 3.2 : 4.2) + Math.min(5.0, this.adaptiveNoiseStd * 1.35);

    this.excessWindow.fill(0);
    let peakExcess = 0;
    let peakIdx = -1;
    let totalExcessEnergy = 0;

    for (let i = 0; i < WINDOW_BINS; i++) {
      const deltaDb =
        this.spectrumWindow[i] - (this.baselineWindow[i] + adaptiveGateDb);
      if (deltaDb > 0) {
        const e = Math.min(1.35, (deltaDb * this.sensitivity) / 28);
        this.excessWindow[i] = Math.min(1, e);
        totalExcessEnergy += e;
        if (deltaDb > peakExcess) {
          peakExcess = deltaDb;
          peakIdx = i;
        }
      }
    }

    // Populate 64-bin rangeProfile
    for (let r = 0; r < RANGE_PROFILE_BINS; r++) {
      const srcIdx = Math.round((r / (RANGE_PROFILE_BINS - 1)) * (WINDOW_BINS - 1));
      this.rangeProfile[r] = this.excessWindow[srcIdx];
    }

    const rawMotion = Math.min(1, totalExcessEnergy / 6.5);
    this.smoothMotionEnergy = this.smoothMotionEnergy * 0.7 + rawMotion * 0.3;
    this.smoothEchoDelta = this.smoothEchoDelta * 0.8 + peakExcess * 0.2;

    if (peakIdx >= 0 && peakExcess > 1.2) {
      const subOff =
        peakIdx > 0 && peakIdx < WINDOW_BINS - 1
          ? parabolicPeakOffset(
              this.spectrumWindow[peakIdx - 1] - this.baselineWindow[peakIdx - 1],
              this.spectrumWindow[peakIdx] - this.baselineWindow[peakIdx],
              this.spectrumWindow[peakIdx + 1] - this.baselineWindow[peakIdx + 1],
            )
          : 0;
      const rawDistCm =
        MIN_RANGE_CM +
        ((peakIdx + subOff) / (WINDOW_BINS - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);
      const clampedDist = Math.max(MIN_RANGE_CM, Math.min(MAX_RANGE_CM, rawDistCm));
      const conf = Math.min(1.5, 0.35 + (peakExcess * this.sensitivity) / 22);
      const filteredDist = this.distanceKalman.update(clampedDist, conf);

      // Compute radial velocity (negative distance change = approaching, positive = receding)
      if (
        this.lastDistanceSampleCm !== null &&
        nowMs - this.lastDistanceSampleMs > 25
      ) {
        const dtSec = Math.max(0.016, (nowMs - this.lastDistanceSampleMs) / 1000);
        // Positive velocity = APPROACHING (distance decreasing)
        const rawVelCms = -(filteredDist - this.lastDistanceSampleCm) / dtSec;
        const clampedVel = Math.max(-350, Math.min(350, rawVelCms));
        this.smoothVelocityCms = this.velocityKalman.update(clampedVel, conf);
      }
      this.lastDistanceSampleCm = filteredDist;
      this.lastDistanceSampleMs = nowMs;

      this.currentDistanceCm = filteredDist;
      this.targetConfidence = Math.min(1, 0.35 + rawMotion * 0.85);
      this.holdTargetUntilMs = nowMs + 600;

      // Equivalent Doppler shift readout at 19kHz for consistent HUD display
      this.smoothDopplerShift =
        (this.smoothVelocityCms * 2 * this.carrierHz) / SPEED_OF_SOUND_CMS;
      this.smoothRightEnergy = this.smoothVelocityCms > 6 ? this.smoothMotionEnergy : 0;
      this.smoothLeftEnergy = this.smoothVelocityCms < -6 ? this.smoothMotionEnergy : 0;
    } else {
      if (nowMs > this.holdTargetUntilMs) {
        this.targetConfidence *= 0.88;
        this.smoothVelocityCms = this.velocityKalman.update(0, 0.4);
        if (Math.abs(this.smoothVelocityCms) < 2) this.smoothVelocityCms = 0;
        if (this.targetConfidence < 0.08) {
          this.currentDistanceCm = null;
        }
      }
    }

    return directPeakDb;
  }

  // ===========================================================================
  // DEMO SIMULATION GENERATORS (CW & FMCW)
  // ===========================================================================
  private populateDemoCwSpectrum(nowMs: number, binHz: number): void {
    const t = nowMs * 0.001;
    this.manualPulses = this.manualPulses.filter(
      (p) => nowMs - p.startTime < p.durationMs,
    );

    const cycle = t % 9.0;
    let simShiftBins = 0;
    let simEnergy = 0;

    if (this.calibrationStage === 'IDLE' || this.calibrationStage === 'DONE') {
      if (cycle < 2.8) {
        const env = Math.sin((cycle / 2.8) * Math.PI);
        simShiftBins = 26 + Math.sin(t * 4.2) * 8;
        simEnergy = env * 0.85;
      } else if (cycle >= 3.4 && cycle < 6.2) {
        const env = Math.sin(((cycle - 3.4) / 2.8) * Math.PI);
        simShiftBins = -(28 + Math.cos(t * 3.6) * 7);
        simEnergy = env * 0.8;
      } else if (cycle >= 6.8 && cycle < 8.2) {
        const env = Math.sin(((cycle - 6.8) / 1.4) * Math.PI);
        simShiftBins = 38;
        simEnergy = env * 0.92;
      }
    }

    if (this.demoHoverEnergy > 0.05) {
      simEnergy = Math.max(simEnergy, this.demoHoverEnergy);
      simShiftBins = this.demoHoverShift * 38;
    }

    const carrierJitter = Math.sin(t * 2.1) * 0.9;
    for (let i = 0; i < WINDOW_BINS; i++) {
      const offset = i - CARRIER_INDEX;
      const dist = Math.abs(offset);
      const noise =
        Math.sin(i * 12.9898 + t * 41.3) * 1.3 +
        Math.cos(i * 7.233 - t * 27.9) * 0.9;
      let val = -88 + noise;
      val += Math.exp(-(dist * dist) / 2.2) * (44 + carrierJitter);

      if (simEnergy > 0.02) {
        const ld = offset - simShiftBins;
        val += Math.exp(-(ld * ld) / 48) * (25 * simEnergy);
      }

      for (const pulse of this.manualPulses) {
        const p = (nowMs - pulse.startTime) / pulse.durationMs;
        const env = Math.sin(p * Math.PI);
        const dir = pulse.type === 'recede' ? -30 : 30;
        const d = offset - dir;
        val += Math.exp(-(d * d) / 40) * 28 * env;
      }

      const freqAtBin = this.carrierHz + offset * binHz;
      if (freqAtBin > 20200) {
        val -= (freqAtBin - 20200) * 0.008;
      }
      this.spectrumWindow[i] = Math.max(-110, Math.min(-12, val));
    }
  }

  private populateDemoFmcwProfile(nowMs: number): number {
    const t = nowMs * 0.001;
    this.manualPulses = this.manualPulses.filter(
      (p) => nowMs - p.startTime < p.durationMs,
    );

    // Smooth organic hand trajectory sweeping between 32cm and 185cm
    let targetCm = 95 + Math.sin(t * 0.85) * 62 + Math.sin(t * 1.9) * 18;
    let strength = 22 + Math.sin(t * 1.7) * 4;

    if (this.demoHoverRangeCm !== null && this.demoHoverEnergy > 0.05) {
      targetCm = this.demoHoverRangeCm;
      strength = 28;
    }

    for (const pulse of this.manualPulses) {
      const p = (nowMs - pulse.startTime) / pulse.durationMs;
      const env = Math.sin(p * Math.PI);
      targetCm =
        pulse.type === 'approach'
          ? 145 - p * 110
          : pulse.type === 'recede'
            ? 35 + p * 145
            : 65;
      strength = Math.max(strength, 28 * env);
    }

    const staticWallCm = 212;

    for (let i = 0; i < WINDOW_BINS; i++) {
      const distCm =
        MIN_RANGE_CM + (i / (WINDOW_BINS - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);
      const noise =
        Math.sin(i * 11.7 + t * 37.2) * 1.2 +
        Math.cos(i * 5.9 - t * 22.1) * 0.8;

      // Room acoustic decay + stationary wall reflection at 212cm (subtracted when calibrated!)
      const wallLobe = Math.exp(-Math.pow((distCm - staticWallCm) / 9.5, 2)) * 13;
      let db = -72 - (distCm / MAX_RANGE_CM) * 14 + wallLobe + noise;

      // Dynamic moving target echo lobe
      if (this.calibrationStage !== 'BASELINE') {
        const targetLobe =
          Math.exp(-Math.pow((distCm - targetCm) / 8.5, 2)) * strength;
        db += targetLobe;
      }

      this.spectrumWindow[i] = Math.max(-108, Math.min(-16, db));
    }

    return this.evaluateRangeEchoProfile(nowMs, -28);
  }

  private buildTelemetry(
    status: SonarStatus,
    binHz: number,
    peakDbfs: number,
    calibrationProgress: number,
  ): SonarTelemetry {
    let direction: DopplerDirection = 'STATIC';
    if (this.isActive && this.smoothMotionEnergy > 0.14) {
      if (this.mode === 'FMCW_CHIRP') {
        if (this.smoothVelocityCms > 5.5) direction = 'APPROACHING';
        else if (this.smoothVelocityCms < -5.5) direction = 'RECEDING';
      } else {
        if (
          this.smoothRightEnergy > this.smoothLeftEnergy * 1.12 ||
          this.smoothDopplerShift > 3.5
        ) {
          direction = 'APPROACHING';
        } else if (
          this.smoothLeftEnergy > this.smoothRightEnergy * 1.12 ||
          this.smoothDopplerShift < -3.5
        ) {
          direction = 'RECEDING';
        }
      }
    }

    return {
      mode: this.mode,
      status,
      isActive: this.isActive,
      demoMode: this.demoMode,
      carrierHz: this.carrierHz,
      lockedCarrierHz: this.lockedCarrierHz,
      sensitivity: this.sensitivity,
      snrDb: this.isActive ? this.smoothSnrDb : 0,
      peakDbfs,
      echoDeltaDb: this.isActive ? this.smoothEchoDelta : 0,
      distanceCm: this.isActive ? this.currentDistanceCm : null,
      targetConfidence: this.isActive ? this.targetConfidence : 0,
      dopplerShiftHz: direction === 'STATIC' ? 0 : this.smoothDopplerShift,
      velocityCms: this.isActive ? this.smoothVelocityCms : 0,
      direction,
      motionEnergy: this.isActive ? this.smoothMotionEnergy : 0,
      leftEnergy: this.isActive ? this.smoothLeftEnergy : 0,
      rightEnergy: this.isActive ? this.smoothRightEnergy : 0,
      isCalibrated: this.isCalibrated,
      calibrationStage: this.calibrationStage,
      calibrationProgress,
      hardwareAttenuationWarning: this.hardwareAttenuationWarning,
      sampleRate: this.sampleRate,
      fftSize: this.mode === 'CW_DOPPLER' ? CW_FFT_SIZE : ANALYSER_TIME_SIZE,
      binHz,
      errorMessage: this.errorMessage,
    };
  }
}
