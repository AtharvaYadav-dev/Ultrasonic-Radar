export type SonarMode = 'CW_DOPPLER' | 'FMCW_CHIRP';

export type SonarStatus =
  | 'STANDBY'
  | 'CALIBRATING'
  | 'ACTIVE SONAR'
  | 'MOTION DETECTED';

export type DopplerDirection = 'STATIC' | 'APPROACHING' | 'RECEDING';

export type CalibrationStage = 'IDLE' | 'SWEEP' | 'BASELINE' | 'DONE';

export interface SonarTelemetry {
  mode: SonarMode;
  status: SonarStatus;
  isActive: boolean;
  demoMode: boolean;
  workletActive: boolean;
  carrierHz: number;
  lockedCarrierHz: number | null;
  sensitivity: number;
  snrDb: number;
  targetSnrDb: number;
  phaseLocked: boolean; // true when target exceeds SNR > 12 dB
  clutterFrozen: boolean;
  peakDbfs: number;
  echoDeltaDb: number;
  distanceCm: number | null;
  phaseDisplacementMm: number;
  targetConfidence: number; // 0..1
  dopplerShiftHz: number;
  velocityCms: number;
  direction: DopplerDirection;
  motionEnergy: number; // 0..1 normalized
  leftEnergy: number; // receding energy 0..1
  rightEnergy: number; // approaching energy 0..1
  isCalibrated: boolean;
  calibrationStage: CalibrationStage;
  calibrationProgress: number; // 0..1
  hardwareAttenuationWarning: boolean;
  sampleRate: number;
  fftSize: number;
  binHz: number;
  errorMessage: string | null;
}

export interface SonarFrame {
  telemetry: SonarTelemetry;
  /** CW mode: dBFS around carrier (129 bins). FMCW mode: dB clutter-subtracted echo curve 8..250cm (129 bins). */
  spectrum: Float32Array;
  /** Calibrated static background clutter baseline (129 bins). */
  baseline: Float32Array;
  /** Adaptive detection threshold curve in dB (129 bins) for oscilloscope overlay. */
  threshold: Float32Array;
  /** Normalized excess reflection energy per bin 0..1 (129 bins). */
  excess: Float32Array;
  /** Normalized 64-bin range echo profile from 8cm to 250cm (0..1) for 3D spatial terrain & waterfall. */
  rangeProfile: Float32Array;
}

export type DemoPulseType = 'approach' | 'recede' | 'burst';
