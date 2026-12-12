export type SonarStatus =
  | 'STANDBY'
  | 'CALIBRATING'
  | 'ACTIVE SONAR'
  | 'MOTION DETECTED';

export type DopplerDirection = 'STATIC' | 'APPROACHING' | 'RECEDING';

export interface SonarTelemetry {
  status: SonarStatus;
  isActive: boolean;
  demoMode: boolean;
  carrierHz: number;
  sensitivity: number;
  snrDb: number;
  peakDbfs: number;
  echoDeltaDb: number;
  dopplerShiftHz: number;
  velocityCms: number;
  direction: DopplerDirection;
  motionEnergy: number; // 0..1 normalized
  leftEnergy: number; // receding energy 0..1
  rightEnergy: number; // approaching energy 0..1
  isCalibrated: boolean;
  calibrationProgress: number; // 0..1
  hardwareAttenuationWarning: boolean;
  sampleRate: number;
  fftSize: number;
  binHz: number;
  errorMessage: string | null;
}

export interface SonarFrame {
  telemetry: SonarTelemetry;
  /** dBFS bins centered on carrier: length = WINDOW_BINS (129), index 64 = carrier */
  spectrum: Float32Array;
  /** Baseline noise floor dBFS bins: length = WINDOW_BINS (129) */
  baseline: Float32Array;
  /** Normalized excess energy per bin (0..1): length = WINDOW_BINS (129) */
  excess: Float32Array;
}

export type DemoPulseType = 'approach' | 'recede' | 'burst';
