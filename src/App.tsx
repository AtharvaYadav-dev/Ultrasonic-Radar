import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Eye,
  Power,
  Radio,
  ShieldAlert,
  Sliders,
  Sparkles,
  Video,
  Volume2,
  Waves,
} from 'lucide-react';
import {
  CW_FFT_SIZE,
  FMCW_FFT_SIZE,
  UltrasonicEngine,
} from './audio/UltrasonicEngine';
import { SonarCanvas } from './components/SonarCanvas';
import { SpectrumScope } from './components/SpectrumScope';
import type { SonarFrame, SonarMode, SonarTelemetry } from './types/sonar';

const DEFAULT_CARRIER_HZ = 19200;
const MIN_CARRIER_HZ = 17000;
const MAX_CARRIER_HZ = 21000;

const INITIAL_TELEMETRY: SonarTelemetry = {
  mode: 'FMCW_CHIRP',
  status: 'STANDBY',
  isActive: false,
  demoMode: false,
  workletActive: false,
  carrierHz: DEFAULT_CARRIER_HZ,
  lockedCarrierHz: null,
  sensitivity: 1.8,
  snrDb: 0,
  targetSnrDb: 0,
  phaseLocked: false,
  clutterFrozen: false,
  peakDbfs: -94,
  echoDeltaDb: 0,
  distanceCm: null,
  phaseDisplacementMm: 0,
  targetConfidence: 0,
  dopplerShiftHz: 0,
  velocityCms: 0,
  direction: 'STATIC',
  motionEnergy: 0,
  leftEnergy: 0,
  rightEnergy: 0,
  isCalibrated: false,
  calibrationStage: 'IDLE',
  calibrationProgress: 0,
  hardwareAttenuationWarning: false,
  sampleRate: 48000,
  fftSize: FMCW_FFT_SIZE,
  binHz: 48000 / CW_FFT_SIZE,
  errorMessage: null,
};

export function App() {
  const engineRef = useRef<UltrasonicEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new UltrasonicEngine();
  }

  const frameRef = useRef<SonarFrame | null>(null);

  const [mode, setMode] = useState<SonarMode>('FMCW_CHIRP');
  const [carrierHz, setCarrierHz] = useState<number>(DEFAULT_CARRIER_HZ);
  const [sensitivity, setSensitivity] = useState<number>(1.8);
  const [demoMode, setDemoMode] = useState<boolean>(false);
  const [isInitializing, setIsInitializing] = useState<boolean>(false);
  const [dockCollapsed, setDockCollapsed] = useState<boolean>(false);
  const [cinematicView, setCinematicView] = useState<boolean>(false);
  const [telemetry, setTelemetry] = useState<SonarTelemetry>(INITIAL_TELEMETRY);

  useEffect(() => {
    const engine = engineRef.current!;
    let animId = 0;
    let lastHudUpdate = 0;

    const tick = (now: number) => {
      animId = requestAnimationFrame(tick);
      const frame = engine.sampleFrame(now);
      frameRef.current = frame;

      if (now - lastHudUpdate >= 55) {
        lastHudUpdate = now;
        setTelemetry(frame.telemetry);
        // Sync slider if Auto-Sweep Calibration locked a new optimal carrier frequency
        if (
          frame.telemetry.calibrationStage === 'DONE' &&
          frame.telemetry.lockedCarrierHz !== null
        ) {
          setCarrierHz((prev) =>
            prev !== frame.telemetry.carrierHz ? frame.telemetry.carrierHz : prev,
          );
        }
      }
    };

    animId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(animId);
      engine.shutdown();
    };
  }, []);

  const handleToggleSonar = useCallback(async () => {
    const engine = engineRef.current!;
    if (telemetry.isActive) {
      engine.shutdown();
      return;
    }

    setIsInitializing(true);
    const ok = await engine.initialize(carrierHz, demoMode, mode);
    setIsInitializing(false);
    if (!ok) {
      const latest = engine.sampleFrame(performance.now());
      frameRef.current = latest;
      setTelemetry(latest.telemetry);
    }
  }, [carrierHz, demoMode, mode, telemetry.isActive]);

  const handleModeChange = useCallback((nextMode: SonarMode) => {
    setMode(nextMode);
    engineRef.current?.setMode(nextMode);
  }, []);

  const handleCarrierChange = useCallback((nextHz: number) => {
    setCarrierHz(nextHz);
    engineRef.current?.setCarrierFrequency(nextHz);
  }, []);

  const handleSensitivityChange = useCallback((nextGain: number) => {
    setSensitivity(nextGain);
    engineRef.current?.setSensitivity(nextGain);
  }, []);

  const handleToggleDemoMode = useCallback(
    async (nextDemo: boolean) => {
      setDemoMode(nextDemo);
      const engine = engineRef.current!;
      engine.clearError();
      if (telemetry.isActive || nextDemo) {
        setIsInitializing(true);
        await engine.initialize(carrierHz, nextDemo, mode);
        setIsInitializing(false);
      }
    },
    [carrierHz, mode, telemetry.isActive],
  );

  const handleCalibrate = useCallback(() => {
    engineRef.current?.startCalibration();
  }, []);

  const handleSwitchToDemoFromError = useCallback(async () => {
    setDemoMode(true);
    const engine = engineRef.current!;
    engine.clearError();
    setIsInitializing(true);
    await engine.initialize(carrierHz, true, mode);
    setIsInitializing(false);
  }, [carrierHz, mode]);

  const handleLowerCarrierCompat = useCallback(() => {
    handleCarrierChange(17800);
  }, [handleCarrierChange]);

  const handlePointerDemoMotion = useCallback(
    (energy: number, shiftBias: number, rangeCm: number | null) => {
      if (demoMode && telemetry.isActive) {
        engineRef.current?.setDemoPointerMotion(energy, shiftBias, rangeCm);
      }
    },
    [demoMode, telemetry.isActive],
  );

  const isAlert = telemetry.status === 'MOTION DETECTED';
  const isCalibrating = telemetry.status === 'CALIBRATING';

  const statusColors = {
    STANDBY: 'border-slate-500/40 bg-slate-900/70 text-slate-300',
    CALIBRATING:
      'border-amber-400/60 bg-amber-500/15 text-amber-300 shadow-[0_0_16px_rgba(251,191,36,0.28)]',
    'ACTIVE SONAR':
      'border-[#00f5d4]/60 bg-[#00f5d4]/12 text-[#00f5d4] shadow-[0_0_18px_rgba(0,245,212,0.28)]',
    'MOTION DETECTED':
      'border-[#ff2a6d]/80 bg-[#ff2a6d]/20 text-[#ff2a6d] animate-alert-glow',
  }[telemetry.status];

  const directionColor =
    telemetry.direction === 'APPROACHING'
      ? 'text-[#ff2a6d] border-[#ff2a6d]/50 bg-[#ff2a6d]/12'
      : telemetry.direction === 'RECEDING'
        ? 'text-sky-400 border-sky-400/50 bg-sky-500/12'
        : 'text-slate-400 border-slate-600/40 bg-slate-900/60';

  return (
    <div className="relative w-full h-[100dvh] overflow-hidden bg-[#03060c] text-slate-100 select-none">
      {/* 3D WebGL Spatial Radar Viewport */}
      <SonarCanvas
        frameRef={frameRef}
        onPointerDemoMotion={handlePointerDemoMotion}
      />

      {/* Subtle Cyberpunk Scanlines & Vignette */}
      <div className="pointer-events-none fixed inset-0 cyber-scanlines opacity-65" />
      <div className="pointer-events-none fixed inset-0 cyber-vignette" />

      {/* ===================================================================
          TOP TACTICAL HUD BAR
      =================================================================== */}
      <header className="pointer-events-none fixed top-0 inset-x-0 z-20 p-2.5 sm:p-4">
        <div className="pointer-events-auto mx-auto max-w-7xl rounded-xl border border-[#00f5d4]/25 bg-[#050d17]/78 backdrop-blur-md px-3 py-2.5 sm:px-4 sm:py-3 shadow-[0_8px_32px_rgba(0,0,0,0.65)]">
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            {/* Brand & Live Status */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${
                    isAlert
                      ? 'border-[#ff2a6d]/70 bg-[#ff2a6d]/15 text-[#ff2a6d]'
                      : 'border-[#00f5d4]/50 bg-[#00f5d4]/10 text-[#00f5d4]'
                  }`}
                >
                  <Radio className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="font-display text-sm sm:text-base font-bold tracking-[0.14em] text-white truncate">
                      ETHER-SONAR
                    </h1>
                    <span className="hidden sm:inline-block rounded border border-[#00f5d4]/30 bg-[#00f5d4]/10 px-1.5 py-0.5 font-mono-tech text-[9px] text-[#00f5d4]">
                      {mode === 'FMCW_CHIRP' ? 'FMCW CHIRP' : 'CW 32K FFT'}
                    </span>
                  </div>
                  <p className="font-mono-tech text-[10px] sm:text-[11px] tracking-[0.12em] text-[#00f5d4]/80 truncate">
                    // 3D ULTRASONIC SPATIAL RADAR
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {/* Cinematic Record View Toggle (visible in Top HUD on desktop & mobile) */}
                <button
                  type="button"
                  onClick={() => setCinematicView((v) => !v)}
                  title="Toggle Cinematic Record View"
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-display font-semibold tracking-wider transition cursor-pointer ${
                    cinematicView
                      ? 'border-[#ff2a6d]/75 bg-[#ff2a6d]/20 text-[#ff2a6d]'
                      : 'border-[#00f5d4]/35 bg-[#04101c]/80 text-[#00f5d4]/90 hover:bg-[#00f5d4]/15'
                  }`}
                >
                  {cinematicView ? (
                    <>
                      <Eye className="h-3 w-3" />
                      <span className="hidden sm:inline">SHOW DECK</span>
                    </>
                  ) : (
                    <>
                      <Video className="h-3 w-3" />
                      <span className="hidden sm:inline">REC VIEW</span>
                    </>
                  )}
                </button>

                {/* System Status Pill */}
                <div
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] sm:text-xs font-display font-semibold tracking-wider transition-all ${statusColors}`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      isAlert
                        ? 'bg-[#ff2a6d] animate-ping'
                        : isCalibrating
                          ? 'bg-amber-400 animate-pulse'
                          : telemetry.isActive
                            ? 'bg-[#00f5d4] animate-pulse'
                            : 'bg-slate-500'
                    }`}
                  />
                  <span>{telemetry.status}</span>
                </div>
              </div>
            </div>

            {/* Live Telemetry Readouts: CARRIER | SIGNAL SNR | DISTANCE (CM) | DOPPLER */}
            <div className="grid grid-cols-4 gap-1.5 sm:gap-2.5 lg:flex lg:items-center">
              {/* Carrier Frequency */}
              <div className="rounded-lg border border-[#00f5d4]/20 bg-[#040a12]/80 px-2 py-1.5 sm:px-3">
                <div className="flex items-center justify-between gap-1 text-[8px] sm:text-[10px] uppercase tracking-widest text-slate-400">
                  <span>Carrier</span>
                  {telemetry.lockedCarrierHz && mode === 'CW_DOPPLER' && (
                    <span className="hidden sm:inline text-[#00f5d4] text-[8px]">
                      LOCK
                    </span>
                  )}
                </div>
                <div className="font-mono-tech text-[11px] sm:text-sm font-semibold text-[#00f5d4] truncate">
                  {mode === 'FMCW_CHIRP' && !isCalibrating
                    ? '16.5-20.5k'
                    : `${telemetry.carrierHz.toLocaleString()} Hz`}
                </div>
              </div>

              {/* SNR Readout */}
              <div className="rounded-lg border border-[#00f5d4]/20 bg-[#040a12]/80 px-2 py-1.5 sm:px-3">
                <div className="text-[8px] sm:text-[10px] uppercase tracking-widest text-slate-400">
                  Signal SNR
                </div>
                <div className="font-mono-tech text-[11px] sm:text-sm font-semibold text-white truncate">
                  {telemetry.isActive ? `+${telemetry.snrDb.toFixed(1)}` : '--'}{' '}
                  <span className="text-[9px] text-slate-400">dB</span>
                </div>
              </div>

              {/* DISTANCE (CM) Readout */}
              <div
                className={`rounded-lg border px-2 py-1.5 sm:px-3 transition-colors ${
                  telemetry.distanceCm !== null && telemetry.isActive
                    ? 'border-amber-400/50 bg-amber-500/10 text-amber-300'
                    : 'border-[#00f5d4]/20 bg-[#040a12]/80 text-slate-200'
                }`}
              >
                <div className="text-[8px] sm:text-[10px] uppercase tracking-widest text-slate-400">
                  Distance
                </div>
                <div className="font-mono-tech text-[11px] sm:text-sm font-bold truncate">
                  {telemetry.isActive && telemetry.distanceCm !== null ? (
                    <>
                      {telemetry.distanceCm.toFixed(1)}{' '}
                      <span className="text-[9px] font-normal opacity-80">cm</span>
                    </>
                  ) : (
                    <span className="text-slate-500">
                      {mode === 'CW_DOPPLER' ? 'CW' : '--'}
                    </span>
                  )}
                </div>
              </div>

              {/* Doppler Velocity Indicator */}
              <div
                className={`rounded-lg border px-2 py-1.5 sm:px-3 transition-colors ${directionColor}`}
              >
                <div className="flex items-center justify-between gap-1 text-[8px] sm:text-[10px] uppercase tracking-widest opacity-85">
                  <span>Doppler</span>
                  {telemetry.isActive && telemetry.direction !== 'STATIC' && (
                    <span className="font-mono-tech hidden md:inline">
                      {(telemetry.velocityCms / 100) >= 0 ? '+' : ''}
                      {(telemetry.velocityCms / 100).toFixed(2)} m/s
                    </span>
                  )}
                </div>
                <div className="font-mono-tech text-[10px] sm:text-sm font-bold tracking-wide truncate">
                  {telemetry.direction === 'APPROACHING'
                    ? 'APPROACH'
                    : telemetry.direction === 'RECEDING'
                      ? 'RECEDE'
                      : 'STATIC'}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Diagnostic Banners (Mic Error / Hardware Attenuation >18kHz) */}
        <div className="mx-auto max-w-2xl mt-2 space-y-2">
          {telemetry.errorMessage && (
            <div className="pointer-events-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-[#ff2a6d]/60 bg-[#180711]/90 backdrop-blur-md px-3.5 py-2.5 text-xs text-rose-100 shadow-lg">
              <div className="flex items-start gap-2">
                <ShieldAlert className="h-4 w-4 text-[#ff2a6d] shrink-0 mt-0.5" />
                <span>{telemetry.errorMessage}</span>
              </div>
              <button
                type="button"
                onClick={handleSwitchToDemoFromError}
                className="shrink-0 rounded-lg border border-[#00f5d4]/60 bg-[#00f5d4]/15 px-3 py-1.5 font-display text-[10px] font-semibold tracking-wider text-[#00f5d4] hover:bg-[#00f5d4]/25 transition cursor-pointer"
              >
                USE DEMO SIMULATION
              </button>
            </div>
          )}

          {telemetry.hardwareAttenuationWarning && !telemetry.demoMode && (
            <div className="pointer-events-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-amber-400/60 bg-amber-950/85 backdrop-blur-md px-3.5 py-2.5 text-xs text-amber-100 shadow-lg">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                <span>
                  Speaker/mic attenuates above 18 kHz. Run{' '}
                  <strong className="text-amber-300">CALIBRATE</strong> for
                  auto-frequency lock or drop to 17.8 kHz.
                </span>
              </div>
              <button
                type="button"
                onClick={handleLowerCarrierCompat}
                className="shrink-0 rounded-lg border border-amber-400/70 bg-amber-400/20 px-3 py-1.5 font-display text-[10px] font-semibold tracking-wider text-amber-200 hover:bg-amber-400/30 transition cursor-pointer"
              >
                DROP TO 17.8 kHz
              </button>
            </div>
          )}
        </div>
      </header>

      {/* ===================================================================
          CENTER STANDBY HINT PILL
      =================================================================== */}
      {!telemetry.isActive && !telemetry.errorMessage && !cinematicView && (
        <div className="pointer-events-none fixed inset-x-0 top-1/2 -translate-y-1/2 z-10 flex justify-center px-4">
          <div className="rounded-full border border-[#00f5d4]/30 bg-[#040b14]/75 backdrop-blur-md px-4 py-1.5 text-[11px] sm:text-xs font-mono-tech text-[#00f5d4]/90 tracking-wider shadow-[0_0_24px_rgba(0,245,212,0.12)]">
            PRESS <span className="font-bold text-white">INITIALIZE SONAR</span> OR
            ENABLE DEMO MODE
          </div>
        </div>
      )}

      {/* ===================================================================
          MINIMAL CORNER PILL WHEN IN CINEMATIC RECORD VIEW
      =================================================================== */}
      {cinematicView ? (
        <div className="pointer-events-auto fixed bottom-4 right-4 z-20 flex items-center gap-2">
          {!telemetry.isActive && (
            <button
              type="button"
              onClick={handleToggleSonar}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#00f5d4]/70 bg-[#050d17]/85 backdrop-blur-md px-3.5 py-2 font-display text-[10px] font-bold tracking-wider text-[#00f5d4] shadow-lg cursor-pointer"
            >
              <Power className="h-3.5 w-3.5" />
              START
            </button>
          )}
          <button
            type="button"
            onClick={() => setCinematicView(false)}
            className="inline-flex items-center gap-1.5 rounded-full border border-[#00f5d4]/45 bg-[#050d17]/80 backdrop-blur-md px-3.5 py-2 font-display text-[10px] font-semibold tracking-wider text-slate-200 hover:text-[#00f5d4] shadow-lg transition cursor-pointer"
          >
            <Eye className="h-3.5 w-3.5 text-[#00f5d4]" />
            EXIT RECORD VIEW
          </button>
        </div>
      ) : (
        /* ===================================================================
            BOTTOM / SIDE GLASSMORPHIC CONTROL DOCK
        =================================================================== */
        <aside className="pointer-events-none fixed bottom-2.5 inset-x-2.5 sm:bottom-4 sm:left-4 sm:right-auto sm:w-[392px] z-20">
          <div className="pointer-events-auto rounded-2xl border border-[#00f5d4]/28 bg-[#050d17]/84 backdrop-blur-xl shadow-[0_12px_40px_rgba(0,0,0,0.75)] overflow-hidden">
            {/* Dock Header */}
            <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-[#00f5d4]/15">
              <div className="flex items-center gap-2">
                <Sliders className="h-3.5 w-3.5 text-[#00f5d4]" />
                <span className="font-display text-[11px] font-semibold tracking-[0.16em] text-slate-200">
                  SONAR CONTROL DECK
                </span>
                {telemetry.demoMode && (
                  <span className="rounded bg-purple-500/20 border border-purple-400/50 px-1.5 py-0.5 font-mono-tech text-[9px] text-purple-200">
                    SIM
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <span className="font-mono-tech text-[10px] text-slate-400">
                  {telemetry.workletActive
                    ? `WORKLET ${(telemetry.sampleRate / 1000).toFixed(0)}k`
                    : mode === 'CW_DOPPLER'
                      ? `32K • ${telemetry.binHz.toFixed(1)}Hz`
                      : `2K I/Q • 25ms`}
                </span>
                <button
                  type="button"
                  onClick={() => setDockCollapsed((c) => !c)}
                  className="sm:hidden rounded-md border border-[#00f5d4]/25 p-1 text-[#00f5d4] hover:bg-[#00f5d4]/10 cursor-pointer"
                  aria-label={
                    dockCollapsed ? 'Expand controls' : 'Collapse controls'
                  }
                >
                  {dockCollapsed ? (
                    <ChevronUp className="h-4 w-4" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>

            <div className="p-3 sm:p-3.5 space-y-2.5">
              {/* Dual-Mode Switcher */}
              <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-[#00f5d4]/20 bg-[#030911]/85 p-1">
                <button
                  type="button"
                  onClick={() => handleModeChange('CW_DOPPLER')}
                  className={`rounded-lg py-1.5 px-2 font-display text-[10px] font-semibold tracking-wider transition cursor-pointer ${
                    mode === 'CW_DOPPLER'
                      ? 'bg-[#00f5d4]/20 text-[#00f5d4] border border-[#00f5d4]/60 shadow-[0_0_12px_rgba(0,245,212,0.2)]'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  CW DOPPLER
                </button>
                <button
                  type="button"
                  onClick={() => handleModeChange('FMCW_CHIRP')}
                  className={`rounded-lg py-1.5 px-2 font-display text-[10px] font-semibold tracking-wider transition cursor-pointer ${
                    mode === 'FMCW_CHIRP'
                      ? 'bg-[#00f5d4]/20 text-[#00f5d4] border border-[#00f5d4]/60 shadow-[0_0_12px_rgba(0,245,212,0.2)]'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  FMCW CHIRP RANGING
                </button>
              </div>

              {/* Primary Action Row: Initialize Sonar + Auto-Sweep Calibrate */}
              <div className="grid grid-cols-5 gap-2">
                <button
                  type="button"
                  onClick={handleToggleSonar}
                  disabled={isInitializing}
                  className={`col-span-3 flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 font-display text-xs font-bold tracking-wider transition cursor-pointer ${
                    telemetry.isActive
                      ? 'border-[#ff2a6d]/70 bg-[#ff2a6d]/20 text-[#ff2a6d] hover:bg-[#ff2a6d]/30 shadow-[0_0_20px_rgba(255,42,109,0.25)]'
                      : 'border-[#00f5d4]/80 bg-[#00f5d4]/18 text-[#00f5d4] hover:bg-[#00f5d4]/28 shadow-[0_0_20px_rgba(0,245,212,0.22)]'
                  } disabled:opacity-50`}
                >
                  <Power className="h-4 w-4" />
                  <span>
                    {isInitializing
                      ? 'INIT...'
                      : telemetry.isActive
                        ? 'STOP SONAR'
                        : 'INITIALIZE SONAR'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleCalibrate}
                  disabled={!telemetry.isActive || isCalibrating}
                  className="relative col-span-2 overflow-hidden flex items-center justify-center gap-1.5 rounded-xl border border-cyan-400/40 bg-cyan-950/40 px-2 py-2.5 font-display text-[10px] font-semibold tracking-wider text-cyan-200 hover:bg-cyan-900/50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                >
                  {isCalibrating && (
                    <span
                      className="absolute inset-y-0 left-0 bg-amber-400/25 transition-all"
                      style={{
                        width: `${Math.round(telemetry.calibrationProgress * 100)}%`,
                      }}
                    />
                  )}
                  <Crosshair className="relative h-3.5 w-3.5 text-[#00f5d4]" />
                  <span className="relative truncate">
                    {isCalibrating
                      ? telemetry.calibrationStage === 'SWEEP'
                        ? `SWEEP ${Math.round(telemetry.calibrationProgress * 100)}%`
                        : 'BASELINE...'
                      : telemetry.isCalibrated
                        ? 'RE-CALIB'
                        : 'CALIBRATE'}
                  </span>
                </button>
              </div>

              {/* Collapsible Body on Mobile */}
              <div
                className={`${dockCollapsed ? 'hidden sm:block' : 'block'} space-y-2.5`}
              >
                {/* Live Oscilloscope (CW FFT or FMCW Range Impulse Profile) */}
                <div>
                  <div className="mb-1 flex items-center justify-between gap-1 text-[10px] font-mono-tech text-slate-400">
                    <span className="flex items-center gap-1 truncate">
                      <Activity className="h-3 w-3 text-[#00f5d4] shrink-0" />
                      {mode === 'CW_DOPPLER'
                        ? '32K DOPPLER FFT'
                        : 'FMCW RANGE ECHO'}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {telemetry.phaseLocked && telemetry.isActive ? (
                        <span className="rounded border border-[#00f5d4]/70 bg-[#00f5d4]/15 px-1.5 py-0.2 text-[9px] font-bold text-[#00f5d4] shadow-[0_0_10px_rgba(0,245,212,0.3)]">
                          PHASE LOCKED // ±0.2cm
                        </span>
                      ) : (
                        <span>
                          ΔECHO:{' '}
                          <strong className="text-slate-200">
                            {telemetry.isActive
                              ? `${telemetry.echoDeltaDb >= 0 ? '+' : ''}${telemetry.echoDeltaDb.toFixed(1)} dB`
                              : '--'}
                          </strong>
                        </span>
                      )}
                    </div>
                  </div>
                  <SpectrumScope
                    frameRef={frameRef}
                    carrierHz={carrierHz}
                    mode={mode}
                    isActive={telemetry.isActive}
                  />
                </div>

                {/* Carrier Frequency Slider (used in CW mode & Auto-Lock target) */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-300 font-medium">
                      <Volume2 className="h-3.5 w-3.5 text-[#00f5d4]" />
                      {mode === 'CW_DOPPLER'
                        ? 'CW Carrier Frequency'
                        : 'Locked Sweep Center'}
                    </span>
                    <span className="font-mono-tech text-xs font-semibold text-[#00f5d4]">
                      {(carrierHz / 1000).toFixed(2)} kHz
                    </span>
                  </div>
                  <input
                    type="range"
                    min={MIN_CARRIER_HZ}
                    max={MAX_CARRIER_HZ}
                    step={50}
                    value={carrierHz}
                    onChange={(e) => handleCarrierChange(Number(e.target.value))}
                    className="sonar-slider"
                    aria-label="Carrier Frequency"
                  />
                  <div className="flex justify-between font-mono-tech text-[9px] text-slate-500">
                    <span>17.0k</span>
                    <span>18.5k</span>
                    <span>19.2k</span>
                    <span>21.0k</span>
                  </div>
                </div>

                {/* Doppler / Echo Sensitivity Slider */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-300 font-medium">
                      <Waves className="h-3.5 w-3.5 text-[#00f5d4]" />
                      Echo Gain / Sensitivity
                    </span>
                    <span className="font-mono-tech text-xs font-semibold text-[#00f5d4]">
                      {sensitivity.toFixed(1)}x
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={4.5}
                    step={0.1}
                    value={sensitivity}
                    onChange={(e) =>
                      handleSensitivityChange(Number(e.target.value))
                    }
                    className="sonar-slider"
                    aria-label="Echo Gain Sensitivity"
                  />
                </div>

                {/* Demo Simulation Mode Toggle + Quick Pulse Button */}
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#00f5d4]/15">
                  <label className="flex items-center gap-2.5 cursor-pointer">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={demoMode}
                      onClick={() => void handleToggleDemoMode(!demoMode)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                        demoMode
                          ? 'border-[#00f5d4] bg-[#00f5d4]/35'
                          : 'border-slate-600 bg-slate-800'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full transition-transform ${
                          demoMode
                            ? 'translate-x-4.5 bg-[#00f5d4] shadow-[0_0_8px_#00f5d4]'
                            : 'translate-x-0.5 bg-slate-400'
                        }`}
                      />
                    </button>
                    <span className="text-xs font-medium text-slate-200">
                      Demo Simulation Mode
                    </span>
                  </label>

                  {demoMode && telemetry.isActive && (
                    <button
                      type="button"
                      onClick={() =>
                        engineRef.current?.triggerDemoPulse(
                          Math.random() > 0.45 ? 'approach' : 'recede',
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-[#ff2a6d]/60 bg-[#ff2a6d]/15 px-2.5 py-1 font-display text-[10px] font-semibold tracking-wider text-[#ff2a6d] hover:bg-[#ff2a6d]/25 transition cursor-pointer"
                    >
                      <Sparkles className="h-3 w-3" />
                      PULSE ECHO
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}

export default App;
