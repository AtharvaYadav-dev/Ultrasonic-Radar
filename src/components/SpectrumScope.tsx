import React, { useEffect, useRef } from 'react';
import {
  CARRIER_INDEX,
  MAX_RANGE_CM,
  MIN_RANGE_CM,
  WINDOW_BINS,
} from '../audio/UltrasonicEngine';
import type { SonarFrame, SonarMode } from '../types/sonar';

interface SpectrumScopeProps {
  frameRef: React.MutableRefObject<SonarFrame | null>;
  carrierHz: number;
  mode: SonarMode;
  isActive: boolean;
}

const MIN_DB = -105;
const MAX_DB = -15;

export const SpectrumScope: React.FC<SpectrumScopeProps> = ({
  frameRef,
  carrierHz,
  mode,
  isActive,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animId = 0;

    const renderScope = () => {
      animId = requestAnimationFrame(renderScope);

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || 300;
      const cssH = canvas.clientHeight || 86;
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      ctx.fillStyle = 'rgba(3, 10, 18, 0.72)';
      ctx.fillRect(0, 0, cssW, cssH);

      ctx.strokeStyle = 'rgba(0, 245, 212, 0.08)';
      ctx.lineWidth = 1;
      for (let g = 1; g < 4; g++) {
        const y = (cssH / 4) * g;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(cssW, y);
        ctx.stroke();
      }
      for (let g = 1; g < 6; g++) {
        const x = (cssW / 6) * g;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, cssH);
        ctx.stroke();
      }

      // Center or range reticle
      if (mode === 'CW_DOPPLER') {
        const centerX = cssW * 0.5;
        ctx.strokeStyle = 'rgba(0, 245, 212, 0.25)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(centerX, 0);
        ctx.lineTo(centerX, cssH);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      const frame = frameRef.current;
      if (!frame) return;

      const { spectrum, baseline, excess, telemetry } = frame;
      const dbToY = (db: number) => {
        const norm = (db - MIN_DB) / (MAX_DB - MIN_DB);
        return cssH - 4 - Math.max(0, Math.min(1, norm)) * (cssH - 14);
      };

      // Baseline static profile
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.38)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      for (let i = 0; i < WINDOW_BINS; i++) {
        const x = (i / (WINDOW_BINS - 1)) * cssW;
        const y = dbToY(baseline[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Highlight excess reflection energy bars
      if (telemetry.isActive) {
        for (let i = 0; i < WINDOW_BINS; i++) {
          const ex = excess[i];
          const skipCenter =
            mode === 'CW_DOPPLER' && Math.abs(i - CARRIER_INDEX) <= 3;
          if (ex > 0.08 && !skipCenter) {
            const x = (i / (WINDOW_BINS - 1)) * cssW;
            const yTop = dbToY(spectrum[i]);
            const yBase = dbToY(baseline[i]);
            ctx.fillStyle = `rgba(255, 42, 109, ${Math.min(0.68, ex * 0.78)})`;
            ctx.fillRect(x - 1.2, yTop, 2.4, Math.max(2, yBase - yTop));
          }
        }
      }

      // Live curve
      ctx.beginPath();
      for (let i = 0; i < WINDOW_BINS; i++) {
        const x = (i / (WINDOW_BINS - 1)) * cssW;
        const y = dbToY(spectrum[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }

      const strokeCol =
        telemetry.status === 'MOTION DETECTED'
          ? '#ff2a6d'
          : telemetry.isActive
            ? '#00f5d4'
            : 'rgba(0, 245, 212, 0.45)';
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1.65;
      ctx.stroke();

      ctx.lineTo(cssW, cssH);
      ctx.lineTo(0, cssH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, cssH);
      if (telemetry.status === 'MOTION DETECTED') {
        grad.addColorStop(0, 'rgba(255, 42, 109, 0.3)');
        grad.addColorStop(1, 'rgba(0, 245, 212, 0.02)');
      } else {
        grad.addColorStop(0, 'rgba(0, 245, 212, 0.24)');
        grad.addColorStop(1, 'rgba(0, 245, 212, 0.01)');
      }
      ctx.fillStyle = grad;
      ctx.fill();

      // Target Lock Marker in FMCW mode
      if (
        mode === 'FMCW_CHIRP' &&
        telemetry.isActive &&
        telemetry.distanceCm !== null
      ) {
        const normX =
          (telemetry.distanceCm - MIN_RANGE_CM) /
          (MAX_RANGE_CM - MIN_RANGE_CM);
        const markerX = Math.max(4, Math.min(cssW - 4, normX * cssW));
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(markerX, 14);
        ctx.lineTo(markerX, cssH);
        ctx.stroke();

        ctx.fillStyle = '#ff2a6d';
        ctx.beginPath();
        ctx.arc(markerX, 16, 3, 0, Math.PI * 2);
        ctx.fill();
      }

      // Axis labels
      ctx.font = '600 9px "JetBrains Mono", monospace';
      if (mode === 'CW_DOPPLER') {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
        ctx.textAlign = 'left';
        ctx.fillText('RECEDE (-Δf)', 5, 11);
        ctx.textAlign = 'right';
        ctx.fillText('APPROACH (+Δf)', cssW - 5, 11);
        ctx.textAlign = 'center';
        ctx.fillStyle = isActive ? '#00f5d4' : 'rgba(0, 245, 212, 0.55)';
        ctx.fillText(`${(carrierHz / 1000).toFixed(2)}kHz`, cssW * 0.5, 11);
      } else {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
        ctx.textAlign = 'left';
        ctx.fillText('10cm', 5, 11);
        ctx.textAlign = 'center';
        ctx.fillStyle = isActive ? '#00f5d4' : 'rgba(0, 245, 212, 0.55)';
        ctx.fillText('130cm ECHO PROFILE', cssW * 0.5, 11);
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
        ctx.fillText('250cm', cssW - 5, 11);
      }
    };

    animId = requestAnimationFrame(renderScope);
    return () => cancelAnimationFrame(animId);
  }, [frameRef, carrierHz, mode, isActive]);

  return (
    <div className="relative w-full h-[78px] sm:h-[88px] rounded-lg overflow-hidden border border-[#00f5d4]/25 bg-[#030a12]/80">
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};
