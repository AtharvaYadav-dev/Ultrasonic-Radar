import React, { useEffect, useRef } from 'react';
import { CARRIER_INDEX, WINDOW_BINS } from '../audio/UltrasonicEngine';
import type { SonarFrame } from '../types/sonar';

interface SpectrumScopeProps {
  frameRef: React.MutableRefObject<SonarFrame | null>;
  carrierHz: number;
  isActive: boolean;
}

const MIN_DB = -105;
const MAX_DB = -15;

export const SpectrumScope: React.FC<SpectrumScopeProps> = ({
  frameRef,
  carrierHz,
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

      // Background grid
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

      // Center carrier crosshair
      const centerX = cssW * 0.5;
      ctx.strokeStyle = 'rgba(0, 245, 212, 0.25)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(centerX, 0);
      ctx.lineTo(centerX, cssH);
      ctx.stroke();
      ctx.setLineDash([]);

      const frame = frameRef.current;
      if (!frame) return;

      const { spectrum, baseline, excess, telemetry } = frame;
      const dbToY = (db: number) => {
        const norm = (db - MIN_DB) / (MAX_DB - MIN_DB);
        return cssH - 4 - Math.max(0, Math.min(1, norm)) * (cssH - 12);
      };

      // Draw calibrated baseline curve
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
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

      // Highlight active Doppler sideband excess bars in crimson
      if (telemetry.isActive) {
        for (let i = 0; i < WINDOW_BINS; i++) {
          const ex = excess[i];
          if (ex > 0.08 && Math.abs(i - CARRIER_INDEX) > 2) {
            const x = (i / (WINDOW_BINS - 1)) * cssW;
            const yTop = dbToY(spectrum[i]);
            const yBase = dbToY(baseline[i]);
            ctx.fillStyle = `rgba(255, 42, 109, ${Math.min(0.65, ex * 0.75)})`;
            ctx.fillRect(x - 1.2, yTop, 2.4, Math.max(2, yBase - yTop));
          }
        }
      }

      // Draw live FFT curve with subtle cyan area fill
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
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Subtle fill beneath FFT curve
      ctx.lineTo(cssW, cssH);
      ctx.lineTo(0, cssH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, cssH);
      if (telemetry.status === 'MOTION DETECTED') {
        grad.addColorStop(0, 'rgba(255, 42, 109, 0.28)');
        grad.addColorStop(1, 'rgba(0, 245, 212, 0.02)');
      } else {
        grad.addColorStop(0, 'rgba(0, 245, 212, 0.22)');
        grad.addColorStop(1, 'rgba(0, 245, 212, 0.01)');
      }
      ctx.fillStyle = grad;
      ctx.fill();

      // Labels
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
      ctx.textAlign = 'left';
      ctx.fillText('RECEDE (-Δf)', 5, 11);
      ctx.textAlign = 'right';
      ctx.fillText('APPROACH (+Δf)', cssW - 5, 11);

      ctx.textAlign = 'center';
      ctx.fillStyle = isActive ? '#00f5d4' : 'rgba(0, 245, 212, 0.55)';
      ctx.fillText(`${(carrierHz / 1000).toFixed(2)}kHz`, centerX, 11);
    };

    animId = requestAnimationFrame(renderScope);
    return () => cancelAnimationFrame(animId);
  }, [frameRef, carrierHz, isActive]);

  return (
    <div className="relative w-full h-[78px] sm:h-[88px] rounded-lg overflow-hidden border border-[#00f5d4]/25 bg-[#030a12]/80">
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};
