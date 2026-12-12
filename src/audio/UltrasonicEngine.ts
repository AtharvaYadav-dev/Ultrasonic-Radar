import type {
  CalibrationStage,
  DemoPulseType,
  DopplerDirection,
  SonarFrame,
  SonarMode,
  SonarStatus,
  SonarTelemetry,
} from '../types/sonar';
import {
  AlphaBetaGammaFilter,
  KalmanFilter1D,
  parabolicPeakOffset,
  Radix2FFT,
} from './dsp';

export const CW_FFT_SIZE = 32768; // 32,768-point zero-padded FFT
export const CW_BLOCK_SIZE = 8192;
export const FMCW_FFT_SIZE = 2048;
export const HALF_WINDOW = 64;
export const WINDOW_BINS = HALF_WINDOW * 2 + 1; // 129 display bins
export const CARRIER_INDEX = HALF_WINDOW; // index 64
export const RANGE_PROFILE_BINS = 64; // 64 spatial range bins (8cm..250cm)

export const MIN_RANGE_CM = 8;
export const MAX_RANGE_CM = 250;
const SPEED_OF_SOUND_CMS = 34300;
const FMCW_PERIOD_SEC = 0.06;

// Auto-Sweep Calibration constants (1.5s stepped sweep 17kHz -> 21kHz + 0.55s static baseline)
const SWEEP_FREQS_HZ = Array.from({ length: 16 }, (_, i) =>
  Math.round(17000 + (i / 15) * 4000),
);
const SWEEP_DURATION_MS = 1500;
const BASELINE_DURATION_MS = 550;

interface ManualPulse {
  startTime: number;
  durationMs: number;
  type: DemoPulseType;
}

export class UltrasonicEngine {
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private silentSink: GainNode | null = null;

  // Main-thread 32K FFT for CW Doppler & Auto-Sweep Calibration
  private readonly fft32k = new Radix2FFT(CW_FFT_SIZE);
  private readonly fft32Re = new Float32Array(CW_FFT_SIZE);
  private readonly fft32Im = new Float32Array(CW_FFT_SIZE);
  private readonly cwMagDb = new Float32Array(CW_FFT_SIZE >> 1);
  private latestCwBlock: Float32Array = new Float32Array(CW_BLOCK_SIZE);
  private hasNewCwBlock = false;

  // Latest worklet FMCW packet
  private latestFmcwRangeDb: Float32Array | null = null;
  private latestRawDistCm = 80;
  private latestPhaseDeltaCm = 0;
  private lastFmcwPacketMs = 0;
  private hasNewFmcwPacket = false;

  // Output Windows
  private readonly spectrumWindow = new Float32Array(WINDOW_BINS);
  private readonly rawRangeDbWindow = new Float32Array(WINDOW_BINS);
  private readonly baselineWindow = new Float32Array(WINDOW_BINS);
  private readonly thresholdWindow = new Float32Array(WINDOW_BINS);
  private readonly excessWindow = new Float32Array(WINDOW_BINS);
  private readonly rangeProfile = new Float32Array(RANGE_PROFILE_BINS);
  private readonly baselineSum = new Float64Array(WINDOW_BINS);

  // Trackers
  private readonly abgTracker = new AlphaBetaGammaFilter(0.42, 0.14, 0.018, 40);
  private readonly cwVelocityKalman = new KalmanFilter1D(0.65, 6.0);

  // Engine State
  private mode: SonarMode = 'FMCW_CHIRP';
  private isActive = false;
  private demoMode = false;
  private workletActive = false;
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
  private adaptiveNoiseStd = 1.4;

  // Diagnostics
  private activeStartMs = 0;
  private attenuationCheckCounter = 0;
  private hardwareAttenuationWarning = false;
  private errorMessage: string | null = null;

  // Smoothed Telemetry
  private smoothMotionEnergy = 0;
  private smoothLeftEnergy = 0;
  private smoothRightEnergy = 0;
  private smoothDopplerShift = 0;
  private smoothSnrDb = 0;
  private smoothTargetSnrDb = 0;
  private phaseLocked = false;
  private clutterFrozen = false;
  private smoothEchoDelta = 0;
  private currentDistanceCm: number | null = null;
  private phaseDisplacementMm = 0;
  private smoothVelocityCms = 0;
  private targetConfidence = 0;
  private holdMotionUntilMs = 0;
  private holdTargetUntilMs = 0;

  // Demo Simulation State
  private demoHoverEnergy = 0;
  private demoHoverShift = 0;
  private demoHoverRangeCm: number | null = null;
  private prevDemoTargetCm: number | null = null;
  private manualPulses: ManualPulse[] = [];

  constructor() {
    this.resetBaselineDefaults();
  }

  private resetBaselineDefaults(): void {
    for (let i = 0; i < WINDOW_BINS; i++) {
      if (this.mode === 'CW_DOPPLER') {
        const dist = Math.abs(i - CARRIER_INDEX);
        const carrierShape = Math.exp(-(dist * dist) / 2.2) * 44;
        this.baselineWindow[i] = -88 + carrierShape;
        this.spectrumWindow[i] = this.baselineWindow[i];
        this.thresholdWindow[i] = this.baselineWindow[i] + 5.5;
      } else {
        const t = i / (WINDOW_BINS - 1);
        this.baselineWindow[i] = -74 - t * 12;
        this.rawRangeDbWindow[i] = this.baselineWindow[i];
        this.spectrumWindow[i] = 0; // clutter-subtracted echo (dB above background)
        this.thresholdWindow[i] = 5.5; // adaptive detection threshold (dB above clutter)
      }
      this.excessWindow[i] = 0;
    }
    this.rangeProfile.fill(0);
    this.calibratedCarrierPeak = -42;
    this.calibratedNoiseFloor = -88;
    this.adaptiveNoiseStd = 1.4;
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
    this.abgTracker.reset(80);
    this.cwVelocityKalman.reset(0);
    this.currentDistanceCm = null;
    this.prevDemoTargetCm = null;
    this.phaseDisplacementMm = 0;
    this.phaseLocked = false;
    this.clutterFrozen = false;
    this.targetConfidence = 0;
    this.hasNewFmcwPacket = false;
    this.hasNewCwBlock = false;

    if (demoMode) {
      this.cleanupAudioNodes();
      this.workletActive = false;
      this.isActive = true;
      this.sampleRate = 48000;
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

    if (
      !AudioCtx ||
      !('audioWorklet' in AudioCtx.prototype) ||
      typeof AudioWorkletNode === 'undefined'
    ) {
      this.errorMessage =
        'AudioWorklet is not supported in this browser. Switch to Demo Simulation Mode.';
      this.isActive = false;
      return false;
    }

    try {
      this.cleanupAudioNodes();

      // Resume AudioContext synchronously inside user gesture for Mobile Safari & Chrome
      this.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
      if (!this.audioCtx.audioWorklet) {
        throw new Error('AudioWorklet is unavailable on this AudioContext (requires HTTPS or localhost).');
      }
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      this.sampleRate = this.audioCtx.sampleRate;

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

      const workletUrl = `${import.meta.env.BASE_URL || '/'}sonar-dsp-processor.js`;
      await this.audioCtx.audioWorklet.addModule(workletUrl);

      this.micSource = this.audioCtx.createMediaStreamSource(this.micStream);
      this.workletNode = new AudioWorkletNode(
        this.audioCtx,
        'sonar-dsp-processor',
        {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            mode: this.mode,
            carrierHz: this.carrierHz,
          },
        },
      );

      this.workletNode.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'FMCW_FRAME') {
          this.latestFmcwRangeDb = msg.rangeDb;
          this.latestRawDistCm = msg.rawDistanceCm;
          this.latestPhaseDeltaCm = msg.phaseDeltaCm;
          this.lastFmcwPacketMs = performance.now();
          this.hasNewFmcwPacket = true;
        } else if (msg.type === 'CW_BLOCK') {
          this.latestCwBlock = msg.samples;
          this.hasNewCwBlock = true;
        }
      };

      // Wire deterministic audio rendering loop:
      // Mic -> AudioWorklet -> Destination (worklet outputs TX tone/chirp only, never raw mic!)
      this.micSource.connect(this.workletNode);
      this.workletNode.connect(this.audioCtx.destination);

      this.workletNode.port.postMessage({ type: 'SET_ACTIVE', active: true });

      this.workletActive = true;
      this.isActive = true;
      this.isCalibrated = false;
      this.calibrationStage = 'IDLE';
      this.resetBaselineDefaults();
      return true;
    } catch (err) {
      this.cleanupAudioNodes();
      this.workletActive = false;
      this.isActive = false;
      this.errorMessage = this.formatMicError(err);
      return false;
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
    return 'Unable to initialize AudioWorklet ultrasonic pipeline.';
  }

  public shutdown(): void {
    this.isActive = false;
    this.workletActive = false;
    this.calibrationStage = 'IDLE';
    this.hardwareAttenuationWarning = false;
    this.smoothMotionEnergy = 0;
    this.smoothLeftEnergy = 0;
    this.smoothRightEnergy = 0;
    this.smoothDopplerShift = 0;
    this.smoothSnrDb = 0;
    this.smoothTargetSnrDb = 0;
    this.phaseLocked = false;
    this.clutterFrozen = false;
    this.smoothEchoDelta = 0;
    this.currentDistanceCm = null;
    this.phaseDisplacementMm = 0;
    this.smoothVelocityCms = 0;
    this.targetConfidence = 0;
    this.cleanupAudioNodes();
  }

  private cleanupAudioNodes(): void {
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'SET_ACTIVE', active: false });
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.silentSink) {
      this.silentSink.disconnect();
      this.silentSink = null;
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
    this.abgTracker.reset(80);
    this.cwVelocityKalman.reset(0);
    this.currentDistanceCm = null;
    this.phaseLocked = false;
    this.smoothMotionEnergy = 0;
    this.resetBaselineDefaults();

    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'SET_MODE', mode: nextMode });
    }
  }

  public setCarrierFrequency(hz: number): void {
    this.carrierHz = hz;
    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'SET_CARRIER',
        carrierHz: hz,
      });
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
   * 1.5s Auto-Sweep Hardware Frequency Lock (17kHz -> 21kHz)
   * followed by 0.55s static room clutter + direct-path template capture.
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

    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'SET_CALIBRATING',
        calibrating: true,
        captureDirectTemplate: false,
      });
    }
  }

  public triggerDemoPulse(type: DemoPulseType = 'approach'): void {
    this.manualPulses.push({
      startTime: performance.now(),
      durationMs: 2200,
      type,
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
        this.spectrumWindow[i] =
          this.mode === 'FMCW_CHIRP'
            ? 0
            : -94 + Math.sin(nowMs * 0.002 + i * 0.25) * 1.2;
        this.baselineWindow[i] = this.mode === 'FMCW_CHIRP' ? 0 : -94;
        this.thresholdWindow[i] = this.mode === 'FMCW_CHIRP' ? 5.5 : -88.5;
        this.excessWindow[i] = 0;
      }
      this.rangeProfile.fill(0);

      return {
        telemetry: this.buildTelemetry('STANDBY', cwBinHz, -94, 0),
        spectrum: this.spectrumWindow,
        baseline: this.baselineWindow,
        threshold: this.thresholdWindow,
        excess: this.excessWindow,
        rangeProfile: this.rangeProfile,
      };
    }

    // Stage 1 Calibration: 1.5s Stepped Auto-Sweep (17kHz -> 21kHz)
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
        if (this.workletNode) {
          this.workletNode.port.postMessage({
            type: 'SET_CARRIER',
            carrierHz: stepFreq,
          });
        }
      }

      const stepElapsed =
        elapsed - (stepIdx / SWEEP_FREQS_HZ.length) * SWEEP_DURATION_MS;
      if (stepElapsed > 25) {
        const stepSnr = this.measureSweepStepSnr(stepFreq, cwBinHz, nowMs);
        this.sweepStepSnrSum[stepIdx] += stepSnr;
        this.sweepStepCounts[stepIdx] += 1;
      }

      if (elapsed >= SWEEP_DURATION_MS) {
        let bestIdx = 6;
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

        if (this.workletNode) {
          this.workletNode.port.postMessage({
            type: 'SET_CARRIER',
            carrierHz: optimalHz,
          });
          this.workletNode.port.postMessage({
            type: 'SET_CALIBRATING',
            calibrating: false,
            captureDirectTemplate: this.mode === 'FMCW_CHIRP',
          });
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
        threshold: this.thresholdWindow,
        excess: this.excessWindow,
        rangeProfile: this.rangeProfile,
      };
    }

    // Active Signal Processing
    let carrierPeakDb = -40;
    if (this.mode === 'CW_DOPPLER') {
      carrierPeakDb = this.processCwDoppler(nowMs, cwBinHz);
    } else {
      carrierPeakDb = this.processFmcwRanging(nowMs);
    }

    // Stage 2 Calibration: Static Room Clutter Baseline Capture
    if (this.calibrationStage === 'BASELINE') {
      const elapsed = nowMs - this.calibrationStartMs;
      const totalDur = SWEEP_DURATION_MS + BASELINE_DURATION_MS;
      calibrationProgress = Math.min(1, elapsed / totalDur);

      const srcBuf =
        this.mode === 'FMCW_CHIRP' ? this.rawRangeDbWindow : this.spectrumWindow;
      for (let i = 0; i < WINDOW_BINS; i++) {
        this.baselineSum[i] += srcBuf[i];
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
      threshold: this.thresholdWindow,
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
      const peakResponse = Math.exp(-Math.pow((freqHz - 18900) / 1450, 2));
      const snr = 12 + peakResponse * 28 + Math.sin(nowMs * 0.03) * 1.2;
      for (let i = 0; i < WINDOW_BINS; i++) {
        const d = Math.abs(i - CARRIER_INDEX);
        this.spectrumWindow[i] =
          -88 + Math.exp(-(d * d) / 2.1) * (snr + 6);
      }
      return snr;
    }

    if (!this.hasNewCwBlock) return 0;
    this.hasNewCwBlock = false;
    this.fft32k.computeZeroPaddedMagnitudeDb(
      this.latestCwBlock,
      CW_BLOCK_SIZE,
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
  // MODE 1: CW DOPPLER (AudioWorklet 8K capture -> 32,768-pt Zero-Padded FFT)
  // ===========================================================================
  private processCwDoppler(nowMs: number, binHz: number): number {
    if (this.demoMode) {
      this.populateDemoCwSpectrum(nowMs, binHz);
    } else if (this.hasNewCwBlock) {
      this.hasNewCwBlock = false;
      this.fft32k.computeZeroPaddedMagnitudeDb(
        this.latestCwBlock,
        CW_BLOCK_SIZE,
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

    const adaptiveGateDb =
      (this.isCalibrated ? 3.5 : 4.8) +
      Math.min(5.0, this.adaptiveNoiseStd * 1.45);

    for (let i = 0; i < WINDOW_BINS; i++) {
      this.thresholdWindow[i] = this.baselineWindow[i] + adaptiveGateDb;
    }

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

    const instantVelCms =
      this.smoothMotionEnergy > 0.16
        ? (this.smoothDopplerShift * SPEED_OF_SOUND_CMS) /
          (2 * Math.max(1000, this.carrierHz))
        : 0;
    this.smoothVelocityCms = this.cwVelocityKalman.update(
      instantVelCms,
      Math.max(0.25, this.smoothMotionEnergy * 1.4),
    );
    if (this.smoothMotionEnergy <= 0.16 && Math.abs(this.smoothVelocityCms) < 2) {
      this.smoothVelocityCms = 0;
    }

    this.currentDistanceCm = null;
    this.phaseLocked = this.smoothSnrDb > 12 && this.smoothMotionEnergy > 0.16;
    this.smoothTargetSnrDb = maxSidePeak > 0 ? maxSidePeak + adaptiveGateDb : 0;
    this.clutterFrozen = this.smoothMotionEnergy > 0.16;
    this.targetConfidence = this.smoothMotionEnergy;

    for (let r = 0; r < RANGE_PROFILE_BINS; r++) {
      const bin = Math.round(8 + (r / (RANGE_PROFILE_BINS - 1)) * 112);
      this.rangeProfile[r] = this.excessWindow[bin];
    }

    return carrierPeak;
  }

  // ===========================================================================
  // MODE 2: FMCW CHIRP RANGING (AudioWorklet I/Q + Clutter Sub + ABG + LLAP)
  // ===========================================================================
  private processFmcwRanging(nowMs: number): number {
    let rawDistCm = this.latestRawDistCm;
    let phaseDeltaCm = this.latestPhaseDeltaCm;
    let packetReady = false;

    if (this.demoMode) {
      const sim = this.populateDemoFmcwProfile(nowMs);
      rawDistCm = sim.rawDistCm;
      phaseDeltaCm = sim.phaseDeltaCm;
      packetReady = true;
    } else if (this.latestFmcwRangeDb) {
      this.rawRangeDbWindow.set(this.latestFmcwRangeDb);
      if (this.hasNewFmcwPacket) {
        this.hasNewFmcwPacket = false;
        packetReady = true;
      }
    }

    // 1. Estimate local noise floor & variance from outer tail bins
    let floorSum = 0;
    let floorCnt = 0;
    for (let i = Math.floor(WINDOW_BINS * 0.72); i < WINDOW_BINS; i++) {
      floorSum += this.rawRangeDbWindow[i];
      floorCnt++;
    }
    const instNoiseFloor = floorCnt > 0 ? floorSum / floorCnt : -86;

    let stdSum = 0;
    for (let i = Math.floor(WINDOW_BINS * 0.72); i < WINDOW_BINS; i++) {
      const d = this.rawRangeDbWindow[i] - instNoiseFloor;
      stdSum += d * d;
    }
    const instStd = Math.sqrt(stdSum / Math.max(1, floorCnt));
    this.adaptiveNoiseStd = this.adaptiveNoiseStd * 0.88 + instStd * 0.12;

    // 2. Exponential Background Clutter Subtraction:
    // alpha = 0.02 when static; frozen during active motion so slow hands aren't erased!
    const freezeClutter =
      this.calibrationStage === 'BASELINE' || this.smoothMotionEnergy > 0.14;
    this.clutterFrozen = freezeClutter;

    if (!freezeClutter && packetReady) {
      const alphaBg = this.isCalibrated ? 0.02 : 0.06;
      for (let i = 0; i < WINDOW_BINS; i++) {
        this.baselineWindow[i] =
          this.baselineWindow[i] * (1 - alphaBg) +
          this.rawRangeDbWindow[i] * alphaBg;
      }
    }

    // 3. Compute clutter-subtracted echo curve (spectrumWindow, in dB above clutter)
    // and adaptive detection threshold line (thresholdWindow, in dB above clutter)
    const baseGateDb = (this.isCalibrated ? 3.8 : 4.8) / Math.sqrt(this.sensitivity * 0.55);
    const adaptiveOffsetDb = Math.max(
      2.6,
      baseGateDb + Math.min(6.0, this.adaptiveNoiseStd * 1.45),
    );

    let peakClutterSubDb = 0;
    let peakIdx = -1;
    let totalExcessEnergy = 0;
    this.excessWindow.fill(0);

    for (let i = 0; i < WINDOW_BINS; i++) {
      const clutterSubDb = Math.max(
        -6,
        this.rawRangeDbWindow[i] - this.baselineWindow[i],
      );
      this.spectrumWindow[i] = clutterSubDb;

      // Slight near-field threshold boost in first 25cm to guard residual direct blast
      const nearFieldGuard = i < 12 ? (12 - i) * 0.28 : 0;
      const binThreshDb = adaptiveOffsetDb + nearFieldGuard;
      this.thresholdWindow[i] = binThreshDb;

      const excessDb = clutterSubDb - binThreshDb;
      if (excessDb > 0) {
        const normE = Math.min(1.4, (excessDb * this.sensitivity) / 26);
        this.excessWindow[i] = Math.min(1, normE);
        totalExcessEnergy += normE;
        if (clutterSubDb > peakClutterSubDb) {
          peakClutterSubDb = clutterSubDb;
          peakIdx = i;
        }
      }
    }

    // Populate 64-bin rangeProfile for 3D terrain + waterfall wall
    for (let r = 0; r < RANGE_PROFILE_BINS; r++) {
      const srcIdx = Math.round(
        (r / (RANGE_PROFILE_BINS - 1)) * (WINDOW_BINS - 1),
      );
      this.rangeProfile[r] = this.excessWindow[srcIdx];
    }

    // Estimate overall SNR (dB)
    let rawPeakAbs = -110;
    for (let i = 0; i < WINDOW_BINS; i++) {
      if (this.rawRangeDbWindow[i] > rawPeakAbs) {
        rawPeakAbs = this.rawRangeDbWindow[i];
      }
    }
    const rawSnr = Math.max(0, rawPeakAbs - instNoiseFloor);
    this.smoothSnrDb = this.smoothSnrDb * 0.85 + rawSnr * 0.15;

    const rawMotion = Math.min(1, totalExcessEnergy / 6.0);
    this.smoothMotionEnergy = this.smoothMotionEnergy * 0.72 + rawMotion * 0.28;
    this.smoothEchoDelta =
      this.smoothEchoDelta * 0.8 + peakClutterSubDb * 0.2;

    // 4. Target Lock + Parabolic Refinement + LLAP Phase Tracking + Alpha-Beta-Gamma Tracker
    if (peakIdx >= 0 && peakClutterSubDb > this.thresholdWindow[peakIdx]) {
      // Refine coarse distance from 129-bin parabolic peak if demo or worklet peak matches
      const subOff =
        peakIdx > 0 && peakIdx < WINDOW_BINS - 1
          ? parabolicPeakOffset(
              this.spectrumWindow[peakIdx - 1],
              this.spectrumWindow[peakIdx],
              this.spectrumWindow[peakIdx + 1],
            )
          : 0;
      const binDistCm =
        MIN_RANGE_CM +
        ((peakIdx + subOff) / (WINDOW_BINS - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);

      // Blend worklet's sub-bin FFT peak with clutter-subtracted peak
      const measuredDistCm = this.demoMode
        ? rawDistCm
        : Math.abs(rawDistCm - binDistCm) < 18
          ? rawDistCm
          : binDistCm;

      const targetSnr = peakClutterSubDb;
      this.smoothTargetSnrDb = this.smoothTargetSnrDb * 0.75 + targetSnr * 0.25;
      this.phaseLocked = this.smoothTargetSnrDb > 12.0;

      if (packetReady) {
        const dtSec =
          this.lastFmcwPacketMs > 0 ? FMCW_PERIOD_SEC : 0.06;
        const tracked = this.abgTracker.update(
          measuredDistCm,
          phaseDeltaCm,
          dtSec,
          this.phaseLocked,
        );
        this.currentDistanceCm = Math.max(
          MIN_RANGE_CM,
          Math.min(MAX_RANGE_CM, tracked.positionCm),
        );
        // Positive velocity = APPROACHING (distance decreasing)
        this.smoothVelocityCms = -tracked.velocityCms;
        this.phaseDisplacementMm = phaseDeltaCm * 10;
      } else if (this.currentDistanceCm === null) {
        this.currentDistanceCm = measuredDistCm;
      }

      this.targetConfidence = Math.min(1, 0.38 + rawMotion * 0.85);
      this.holdTargetUntilMs = nowMs + 650;

      this.smoothDopplerShift =
        (this.smoothVelocityCms * 2 * this.carrierHz) / SPEED_OF_SOUND_CMS;
      this.smoothRightEnergy =
        this.smoothVelocityCms > 4 ? this.smoothMotionEnergy : 0;
      this.smoothLeftEnergy =
        this.smoothVelocityCms < -4 ? this.smoothMotionEnergy : 0;
    } else {
      this.smoothTargetSnrDb *= 0.86;
      this.phaseLocked = this.smoothTargetSnrDb > 12.0;
      if (nowMs > this.holdTargetUntilMs) {
        this.targetConfidence *= 0.88;
        this.smoothVelocityCms *= 0.85;
        this.phaseDisplacementMm *= 0.8;
        if (Math.abs(this.smoothVelocityCms) < 1.5) this.smoothVelocityCms = 0;
        if (this.targetConfidence < 0.08) {
          this.currentDistanceCm = null;
        }
      }
    }

    return rawPeakAbs;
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
        Math.sin(i * 12.9898 + t * 41.3) * 1.2 +
        Math.cos(i * 7.233 - t * 27.9) * 0.85;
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

  private populateDemoFmcwProfile(nowMs: number): {
    rawDistCm: number;
    phaseDeltaCm: number;
  } {
    const t = nowMs * 0.001;
    this.manualPulses = this.manualPulses.filter(
      (p) => nowMs - p.startTime < p.durationMs,
    );

    // Smooth organic hand trajectory sweeping between 18cm and 178cm
    let targetCm = 86 + Math.sin(t * 0.85) * 62 + Math.sin(t * 1.9) * 14;
    let strength = 21 + Math.sin(t * 1.7) * 4;

    if (this.demoHoverRangeCm !== null && this.demoHoverEnergy > 0.05) {
      targetCm = this.demoHoverRangeCm;
      strength = 26;
    }

    for (const pulse of this.manualPulses) {
      const p = (nowMs - pulse.startTime) / pulse.durationMs;
      const env = Math.sin(p * Math.PI);
      targetCm =
        pulse.type === 'approach'
          ? 145 - p * 120
          : pulse.type === 'recede'
            ? 24 + p * 155
            : 58;
      strength = Math.max(strength, 27 * env);
    }

    const staticWallCm = 210;
    const clampedTarget = Math.max(
      MIN_RANGE_CM,
      Math.min(MAX_RANGE_CM, targetCm),
    );
    const phaseDeltaCm =
      this.prevDemoTargetCm !== null ? clampedTarget - this.prevDemoTargetCm : 0;
    this.prevDemoTargetCm = clampedTarget;

    for (let i = 0; i < WINDOW_BINS; i++) {
      const distCm =
        MIN_RANGE_CM + (i / (WINDOW_BINS - 1)) * (MAX_RANGE_CM - MIN_RANGE_CM);
      const noise =
        Math.sin(i * 11.7 + t * 37.2) * 1.05 +
        Math.cos(i * 5.9 - t * 22.1) * 0.75;

      // Static room clutter at 210cm (suppressed by exponential background subtraction)
      const wallLobe = Math.exp(-Math.pow((distCm - staticWallCm) / 9.0, 2)) * 14;
      let db = -74 - (distCm / MAX_RANGE_CM) * 12 + wallLobe + noise;

      if (this.calibrationStage !== 'BASELINE') {
        const targetLobe =
          Math.exp(-Math.pow((distCm - clampedTarget) / 7.5, 2)) * strength;
        db += targetLobe;
      }

      this.rawRangeDbWindow[i] = Math.max(-108, Math.min(-14, db));
    }

    return {
      rawDistCm: clampedTarget,
      phaseDeltaCm,
    };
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
        if (this.smoothVelocityCms > 4.5) direction = 'APPROACHING';
        else if (this.smoothVelocityCms < -4.5) direction = 'RECEDING';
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
      workletActive: this.workletActive,
      carrierHz: this.carrierHz,
      lockedCarrierHz: this.lockedCarrierHz,
      sensitivity: this.sensitivity,
      snrDb: this.isActive ? this.smoothSnrDb : 0,
      targetSnrDb: this.isActive ? this.smoothTargetSnrDb : 0,
      phaseLocked: this.isActive && this.phaseLocked,
      clutterFrozen: this.isActive && this.clutterFrozen,
      peakDbfs,
      echoDeltaDb: this.isActive ? this.smoothEchoDelta : 0,
      distanceCm: this.isActive ? this.currentDistanceCm : null,
      phaseDisplacementMm: this.isActive ? this.phaseDisplacementMm : 0,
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
      fftSize: this.mode === 'CW_DOPPLER' ? CW_FFT_SIZE : FMCW_FFT_SIZE,
      binHz,
      errorMessage: this.errorMessage,
    };
  }
}
