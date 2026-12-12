import type {
  DemoPulseType,
  DopplerDirection,
  SonarFrame,
  SonarStatus,
  SonarTelemetry,
} from '../types/sonar';

export const FFT_SIZE = 16384;
export const HALF_WINDOW = 64;
export const WINDOW_BINS = HALF_WINDOW * 2 + 1; // 129 bins centered on carrier
export const CARRIER_INDEX = HALF_WINDOW; // index 64
export const CALIBRATION_DURATION_MS = 2000;
const SPEED_OF_SOUND_CMS = 34300; // 343 m/s in cm/s

interface ManualPulse {
  startTime: number;
  durationMs: number;
  type: DemoPulseType;
  intensity: number;
}

export class UltrasonicEngine {
  private audioCtx: AudioContext | null = null;
  private oscillator: OscillatorNode | null = null;
  private oscGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;

  private rawFftData: Float32Array<ArrayBuffer> = new Float32Array(FFT_SIZE / 2);
  private spectrumWindow = new Float32Array(WINDOW_BINS);
  private baselineWindow = new Float32Array(WINDOW_BINS);
  private excessWindow = new Float32Array(WINDOW_BINS);
  private calibrationSum = new Float64Array(WINDOW_BINS);

  private isActive = false;
  private demoMode = false;
  private carrierHz = 19200;
  private sensitivity = 1.8;
  private sampleRate = 48000;

  private isCalibrating = false;
  private isCalibrated = false;
  private calibrationStartMs = 0;
  private calibrationFrames = 0;
  private calibratedCarrierPeak = -38;
  private calibratedNoiseFloor = -86;

  private activeStartMs = 0;
  private attenuationCheckCounter = 0;
  private hardwareAttenuationWarning = false;
  private errorMessage: string | null = null;

  // Smoothed outputs for fluid 60fps HUD & 3D telemetry
  private smoothMotionEnergy = 0;
  private smoothLeftEnergy = 0;
  private smoothRightEnergy = 0;
  private smoothDopplerShift = 0;
  private smoothSnrDb = 0;
  private smoothEchoDelta = 0;
  private holdMotionUntilMs = 0;

  // Interactive demo simulation state
  private demoHoverEnergy = 0;
  private demoHoverShift = 0;
  private manualPulses: ManualPulse[] = [];

  constructor() {
    this.resetBaselineDefaults();
  }

  private resetBaselineDefaults(): void {
    for (let i = 0; i < WINDOW_BINS; i++) {
      const dist = Math.abs(i - CARRIER_INDEX);
      // Nominal baseline shape: carrier peak at center, flat noise floor on sidebands
      const carrierShape = Math.exp(-(dist * dist) / 1.8) * 44;
      this.baselineWindow[i] = -86 + carrierShape;
      this.spectrumWindow[i] = this.baselineWindow[i];
      this.excessWindow[i] = 0;
    }
    this.calibratedCarrierPeak = -42;
    this.calibratedNoiseFloor = -86;
  }

  public getStateSummary(): {
    isActive: boolean;
    demoMode: boolean;
    carrierHz: number;
    sensitivity: number;
  } {
    return {
      isActive: this.isActive,
      demoMode: this.demoMode,
      carrierHz: this.carrierHz,
      sensitivity: this.sensitivity,
    };
  }

  public async initialize(carrierHz: number, demoMode: boolean): Promise<boolean> {
    this.carrierHz = carrierHz;
    this.demoMode = demoMode;
    this.errorMessage = null;
    this.hardwareAttenuationWarning = false;
    this.attenuationCheckCounter = 0;
    this.activeStartMs = performance.now();

    if (demoMode) {
      this.cleanupAudioNodes();
      this.isActive = true;
      this.sampleRate = 48000;
      this.resetBaselineDefaults();
      this.isCalibrated = false;
      this.isCalibrating = false;
      return true;
    }

    // Live Web Audio API Mode
    if (
      typeof window === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      this.errorMessage =
        'Microphone API unavailable (requires HTTPS or localhost). Enable Demo Simulation Mode to test without mic permissions.';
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

      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      this.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
      this.sampleRate = this.audioCtx.sampleRate;

      // Emitter chain: Oscillator -> Gain -> Destination
      this.oscillator = this.audioCtx.createOscillator();
      this.oscillator.type = 'sine';
      this.oscillator.frequency.setValueAtTime(
        this.carrierHz,
        this.audioCtx.currentTime,
      );

      this.oscGain = this.audioCtx.createGain();
      this.oscGain.gain.setValueAtTime(0.0001, this.audioCtx.currentTime);
      this.oscGain.gain.linearRampToValueAtTime(
        0.26,
        this.audioCtx.currentTime + 0.08,
      );

      this.oscillator.connect(this.oscGain);
      this.oscGain.connect(this.audioCtx.destination);
      this.oscillator.start();

      // Receiver chain: Mic -> Analyser (never connected to destination to avoid feedback)
      this.micSource = this.audioCtx.createMediaStreamSource(this.micStream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = FFT_SIZE;
      this.analyser.smoothingTimeConstant = 0.28;
      this.analyser.minDecibels = -110;
      this.analyser.maxDecibels = -10;

      this.rawFftData = new Float32Array(this.analyser.frequencyBinCount);
      this.micSource.connect(this.analyser);

      this.isActive = true;
      this.isCalibrated = false;
      this.isCalibrating = false;
      this.resetBaselineDefaults();
      return true;
    } catch (err) {
      this.cleanupAudioNodes();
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
        return 'Microphone is currently busy in another application. Close other audio apps or use Demo Simulation Mode.';
      }
      return `Audio initialization error (${err.name}): ${err.message}`;
    }
    return 'Unable to initialize microphone audio stream.';
  }

  public shutdown(): void {
    this.isActive = false;
    this.isCalibrating = false;
    this.hardwareAttenuationWarning = false;
    this.smoothMotionEnergy = 0;
    this.smoothLeftEnergy = 0;
    this.smoothRightEnergy = 0;
    this.smoothDopplerShift = 0;
    this.smoothSnrDb = 0;
    this.smoothEchoDelta = 0;
    this.cleanupAudioNodes();
  }

  private cleanupAudioNodes(): void {
    if (this.oscGain && this.audioCtx) {
      try {
        const now = this.audioCtx.currentTime;
        this.oscGain.gain.cancelScheduledValues(now);
        this.oscGain.gain.setTargetAtTime(0.0001, now, 0.015);
      } catch {
        // Ignore if context already closing
      }
    }

    if (this.oscillator) {
      try {
        this.oscillator.stop(
          this.audioCtx ? this.audioCtx.currentTime + 0.04 : 0,
        );
      } catch {
        // Ignore already stopped
      }
      this.oscillator.disconnect();
      this.oscillator = null;
    }

    if (this.oscGain) {
      this.oscGain.disconnect();
      this.oscGain = null;
    }

    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }

    if (this.analyser) {
      this.analyser.disconnect();
      this.analyser = null;
    }

    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => track.stop());
      this.micStream = null;
    }

    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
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
    // Reset calibration if frequency shifts significantly so noise floor matches new carrier bin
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

  public startCalibration(): void {
    if (!this.isActive) return;
    this.isCalibrating = true;
    this.isCalibrated = false;
    this.calibrationStartMs = performance.now();
    this.calibrationFrames = 0;
    this.calibrationSum.fill(0);
  }

  public triggerDemoPulse(type: DemoPulseType = 'approach'): void {
    this.manualPulses.push({
      startTime: performance.now(),
      durationMs: 1800,
      type,
      intensity: 1.0,
    });
  }

  public setDemoPointerMotion(energy: number, shiftBias: number): void {
    this.demoHoverEnergy = energy;
    this.demoHoverShift = shiftBias;
  }

  public sampleFrame(nowMs: number): SonarFrame {
    const binHz = this.sampleRate / FFT_SIZE;

    if (!this.isActive) {
      // Idle gentle decay to baseline
      for (let i = 0; i < WINDOW_BINS; i++) {
        this.spectrumWindow[i] = -94 + Math.sin(nowMs * 0.002 + i * 0.25) * 1.4;
        this.baselineWindow[i] = -94;
        this.excessWindow[i] = 0;
      }

      return {
        telemetry: this.buildTelemetry('STANDBY', binHz, -94, 0),
        spectrum: this.spectrumWindow,
        baseline: this.baselineWindow,
        excess: this.excessWindow,
      };
    }

    if (this.demoMode) {
      this.populateDemoSpectrum(nowMs, binHz);
    } else if (this.analyser) {
      this.populateLiveSpectrum(binHz);
    }

    // Handle 2-second calibration accumulation
    let calibrationProgress = this.isCalibrated ? 1 : 0;
    if (this.isCalibrating) {
      const elapsed = nowMs - this.calibrationStartMs;
      calibrationProgress = Math.min(1, elapsed / CALIBRATION_DURATION_MS);

      for (let i = 0; i < WINDOW_BINS; i++) {
        this.calibrationSum[i] += this.spectrumWindow[i];
      }
      this.calibrationFrames += 1;

      if (elapsed >= CALIBRATION_DURATION_MS && this.calibrationFrames > 0) {
        let noiseSum = 0;
        let noiseCount = 0;
        for (let i = 0; i < WINDOW_BINS; i++) {
          const avg = this.calibrationSum[i] / this.calibrationFrames;
          this.baselineWindow[i] = avg;
          const dist = Math.abs(i - CARRIER_INDEX);
          if (dist >= 46) {
            noiseSum += avg;
            noiseCount++;
          }
        }
        this.calibratedNoiseFloor =
          noiseCount > 0 ? noiseSum / noiseCount : -86;
        this.calibratedCarrierPeak = this.baselineWindow[CARRIER_INDEX];
        this.isCalibrating = false;
        this.isCalibrated = true;
        calibrationProgress = 1;
      }
    } else if (!this.isCalibrated) {
      // Adaptive pre-calibration baseline using rolling skirt noise floor
      let outerNoise = 0;
      let outerCount = 0;
      for (let i = 0; i < WINDOW_BINS; i++) {
        if (Math.abs(i - CARRIER_INDEX) >= 50) {
          outerNoise += this.spectrumWindow[i];
          outerCount++;
        }
      }
      const floorEst = outerCount > 0 ? outerNoise / outerCount : -86;
      this.calibratedNoiseFloor =
        this.calibratedNoiseFloor * 0.92 + floorEst * 0.08;
      for (let i = 0; i < WINDOW_BINS; i++) {
        const dist = Math.abs(i - CARRIER_INDEX);
        if (dist <= 2) {
          this.baselineWindow[i] =
            this.baselineWindow[i] * 0.95 + this.spectrumWindow[i] * 0.05;
        } else {
          const skirt =
            this.calibratedNoiseFloor + Math.exp(-(dist * dist) / 7.5) * 18;
          this.baselineWindow[i] =
            this.baselineWindow[i] * 0.9 + skirt * 0.1;
        }
      }
      this.calibratedCarrierPeak = this.baselineWindow[CARRIER_INDEX];
    }

    // Measure carrier peak, SNR, echo delta, and left/right Doppler sidebands
    let carrierPeak = -110;
    for (let offset = -2; offset <= 2; offset++) {
      const val = this.spectrumWindow[CARRIER_INDEX + offset];
      if (val > carrierPeak) carrierPeak = val;
    }

    // Live noise floor from outer edge bins
    let skirtSum = 0;
    let skirtCount = 0;
    for (let i = 0; i < 12; i++) {
      skirtSum += this.spectrumWindow[i];
      skirtSum += this.spectrumWindow[WINDOW_BINS - 1 - i];
      skirtCount += 2;
    }
    const instantNoiseFloor = skirtCount > 0 ? skirtSum / skirtCount : -90;
    const refFloor = this.isCalibrated
      ? Math.min(this.calibratedNoiseFloor, instantNoiseFloor + 2)
      : instantNoiseFloor;

    const rawSnrDb = Math.max(0, carrierPeak - refFloor);
    this.smoothSnrDb = this.smoothSnrDb * 0.85 + rawSnrDb * 0.15;

    const rawEchoDelta = carrierPeak - this.calibratedCarrierPeak;
    this.smoothEchoDelta = this.smoothEchoDelta * 0.82 + rawEchoDelta * 0.18;

    // Hardware >18kHz attenuation detection (live mic mode only)
    if (!this.demoMode && !this.isCalibrating && nowMs - this.activeStartMs > 1500) {
      if (this.carrierHz >= 18000 && (carrierPeak < -76 || rawSnrDb < 6.0)) {
        this.attenuationCheckCounter++;
        if (this.attenuationCheckCounter > 25) {
          this.hardwareAttenuationWarning = true;
        }
      } else if (rawSnrDb >= 7.5 || this.carrierHz < 18000) {
        this.attenuationCheckCounter = Math.max(0, this.attenuationCheckCounter - 2);
        if (this.attenuationCheckCounter === 0) {
          this.hardwareAttenuationWarning = false;
        }
      }
    }

    // Doppler sideband integration
    // Left sideband [-48..-3] => negative freq shift => RECEDING
    // Right sideband [+3..+48] => positive freq shift => APPROACHING
    const noiseGateDb = this.isCalibrated ? 3.2 : 4.5;
    let leftEnergySum = 0;
    let rightEnergySum = 0;
    let weightedShiftSum = 0;
    let totalWeight = 0;

    this.excessWindow.fill(0);

    for (let offset = -48; offset <= 48; offset++) {
      const idx = CARRIER_INDEX + offset;
      const val = this.spectrumWindow[idx];
      const base = this.baselineWindow[idx];
      const deltaDb = val - (base + noiseGateDb);

      if (Math.abs(offset) <= 2) {
        // Carrier bin echo intensity for visualization
        const carrierDelta = Math.max(0, val - base);
        this.excessWindow[idx] = Math.min(
          1,
          (carrierDelta * this.sensitivity) / 28,
        );
        continue;
      }

      if (deltaDb > 0) {
        const energy = Math.min(1.5, (deltaDb * this.sensitivity) / 36);
        this.excessWindow[idx] = Math.min(1, energy);

        // Weight slightly stronger for clean Doppler shift bins [4..42]
        const weight = energy * (1 + Math.min(1, Math.abs(offset) / 24) * 0.35);
        if (offset < 0) {
          leftEnergySum += weight;
        } else {
          rightEnergySum += weight;
        }
        weightedShiftSum += offset * binHz * weight;
        totalWeight += weight;
      }
    }

    const normLeft = Math.min(1, leftEnergySum / 4.2);
    const normRight = Math.min(1, rightEnergySum / 4.2);
    const rawMotion = Math.min(1, (leftEnergySum + rightEnergySum) / 4.5);

    this.smoothLeftEnergy = this.smoothLeftEnergy * 0.72 + normLeft * 0.28;
    this.smoothRightEnergy = this.smoothRightEnergy * 0.72 + normRight * 0.28;
    this.smoothMotionEnergy = this.smoothMotionEnergy * 0.72 + rawMotion * 0.28;

    const rawShiftHz = totalWeight > 0.08 ? weightedShiftSum / totalWeight : 0;
    this.smoothDopplerShift =
      this.smoothDopplerShift * 0.72 + rawShiftHz * 0.28;

    if (this.smoothMotionEnergy > 0.14) {
      this.holdMotionUntilMs = nowMs + 320;
    }

    let status: SonarStatus = 'ACTIVE SONAR';
    if (this.isCalibrating) {
      status = 'CALIBRATING';
    } else if (
      this.smoothMotionEnergy > 0.14 ||
      nowMs < this.holdMotionUntilMs
    ) {
      status = 'MOTION DETECTED';
    }

    return {
      telemetry: this.buildTelemetry(
        status,
        binHz,
        carrierPeak,
        calibrationProgress,
      ),
      spectrum: this.spectrumWindow,
      baseline: this.baselineWindow,
      excess: this.excessWindow,
    };
  }

  private populateLiveSpectrum(binHz: number): void {
    if (!this.analyser) return;
    this.analyser.getFloatFrequencyData(this.rawFftData);

    const centerBin = Math.round(this.carrierHz / binHz);
    const maxBin = this.rawFftData.length - 1;

    for (let i = 0; i < WINDOW_BINS; i++) {
      const bin = centerBin + (i - CARRIER_INDEX);
      if (bin >= 0 && bin <= maxBin) {
        const val = this.rawFftData[bin];
        this.spectrumWindow[i] = Number.isFinite(val) ? Math.max(-110, val) : -110;
      } else {
        this.spectrumWindow[i] = -110;
      }
    }
  }

  private populateDemoSpectrum(nowMs: number, binHz: number): void {
    const t = nowMs * 0.001;

    // Clean expired manual pulses
    this.manualPulses = this.manualPulses.filter(
      (p) => nowMs - p.startTime < p.durationMs,
    );

    // Autonomous organic motion cycle: sweeps from Approaching -> Hover -> Receding -> Quiet
    const cycle = t % 9.5;
    let simShiftBins = 0;
    let simEnergy = 0;

    if (!this.isCalibrating) {
      if (cycle < 2.6) {
        // Approaching hand wave
        const env = Math.sin((cycle / 2.6) * Math.PI);
        simShiftBins = 14 + Math.sin(t * 4.5) * 6;
        simEnergy = env * 0.85;
      } else if (cycle >= 3.4 && cycle < 6.0) {
        // Receding motion
        const env = Math.sin(((cycle - 3.4) / 2.6) * Math.PI);
        simShiftBins = -(15 + Math.cos(t * 3.8) * 5);
        simEnergy = env * 0.78;
      } else if (cycle >= 6.8 && cycle < 8.1) {
        // Quick close double-reflection burst
        const env = Math.sin(((cycle - 6.8) / 1.3) * Math.PI);
        simShiftBins = 24;
        simEnergy = env * 0.92;
      }
    }

    // Add interactive pointer hover energy if user moves over radar
    if (this.demoHoverEnergy > 0.05) {
      simEnergy = Math.max(simEnergy, this.demoHoverEnergy);
      simShiftBins =
        simEnergy > 0.1
          ? this.demoHoverShift * 26 + simShiftBins * 0.25
          : simShiftBins;
    }

    // Carrier peak with subtle acoustic shimmer
    const carrierJitter = Math.sin(t * 2.1) * 1.1 + Math.cos(t * 5.7) * 0.4;
    const echoBoost = simEnergy * 4.5;

    for (let i = 0; i < WINDOW_BINS; i++) {
      const offset = i - CARRIER_INDEX;
      const dist = Math.abs(offset);

      // Base noise floor with fine thermal noise
      const pseudoNoise =
        Math.sin(i * 12.9898 + t * 43.1) * 1.6 +
        Math.cos(i * 7.233 - t * 29.7) * 1.1;
      let val = -86 + pseudoNoise;

      // Narrow carrier peak
      val += Math.exp(-(dist * dist) / 1.75) * (44 + carrierJitter + echoBoost);

      // Autonomous Doppler lobe
      if (simEnergy > 0.02) {
        const lobeDist = offset - simShiftBins;
        const lobeWidth = 34 + simEnergy * 24;
        val += Math.exp(-(lobeDist * lobeDist) / lobeWidth) * (24 * simEnergy);
        // Secondary harmonic scatter closer to carrier
        const innerLobe = offset - simShiftBins * 0.45;
        val += Math.exp(-(innerLobe * innerLobe) / 22) * (13 * simEnergy);
      }

      // Manual triggered pulses
      for (const pulse of this.manualPulses) {
        const pProgress = (nowMs - pulse.startTime) / pulse.durationMs;
        const env = Math.sin(pProgress * Math.PI);
        if (pulse.type === 'approach') {
          const d = offset - (18 + Math.sin(pProgress * 8) * 5);
          val += Math.exp(-(d * d) / 38) * 28 * env;
        } else if (pulse.type === 'recede') {
          const d = offset + (18 + Math.sin(pProgress * 8) * 5);
          val += Math.exp(-(d * d) / 38) * 28 * env;
        } else {
          const d1 = offset - 20;
          const d2 = offset + 16;
          val +=
            (Math.exp(-(d1 * d1) / 30) + Math.exp(-(d2 * d2) / 30)) *
            24 *
            env;
        }
      }

      // Slight hardware-realistic roll-off near 20.5 kHz
      const freqAtBin = this.carrierHz + offset * binHz;
      if (freqAtBin > 20200) {
        val -= (freqAtBin - 20200) * 0.008;
      }

      this.spectrumWindow[i] = Math.max(-108, Math.min(-12, val));
    }
  }

  private buildTelemetry(
    status: SonarStatus,
    binHz: number,
    peakDbfs: number,
    calibrationProgress: number,
  ): SonarTelemetry {
    let direction: DopplerDirection = 'STATIC';
    if (this.isActive && this.smoothMotionEnergy > 0.14) {
      if (
        this.smoothRightEnergy > this.smoothLeftEnergy * 1.12 ||
        this.smoothDopplerShift > 4
      ) {
        direction = 'APPROACHING';
      } else if (
        this.smoothLeftEnergy > this.smoothRightEnergy * 1.12 ||
        this.smoothDopplerShift < -4
      ) {
        direction = 'RECEDING';
      }
    }

    const velocityCms =
      direction === 'STATIC'
        ? 0
        : (this.smoothDopplerShift * SPEED_OF_SOUND_CMS) /
          (2 * Math.max(1000, this.carrierHz));

    return {
      status,
      isActive: this.isActive,
      demoMode: this.demoMode,
      carrierHz: this.carrierHz,
      sensitivity: this.sensitivity,
      snrDb: this.isActive ? this.smoothSnrDb : 0,
      peakDbfs,
      echoDeltaDb: this.isActive ? this.smoothEchoDelta : 0,
      dopplerShiftHz: direction === 'STATIC' ? 0 : this.smoothDopplerShift,
      velocityCms,
      direction,
      motionEnergy: this.isActive ? this.smoothMotionEnergy : 0,
      leftEnergy: this.isActive ? this.smoothLeftEnergy : 0,
      rightEnergy: this.isActive ? this.smoothRightEnergy : 0,
      isCalibrated: this.isCalibrated,
      calibrationProgress,
      hardwareAttenuationWarning: this.hardwareAttenuationWarning,
      sampleRate: this.sampleRate,
      fftSize: FFT_SIZE,
      binHz,
      errorMessage: this.errorMessage,
    };
  }
}
