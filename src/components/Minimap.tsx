import React, { useEffect, useRef } from 'react';
import { GameEngine } from '../game/GameEngine';
import { Landmark } from '../types';

interface MinimapProps {
  engine: GameEngine | null;
  landmarks: Landmark[];
  visible: boolean;
  activeMission?: { id: string; title: string } | null;
}

const RADAR_SIZE = 176;
const RADAR_RANGE_METERS = 160; // Radius covered by radar (160m around player)

export const Minimap: React.FC<MinimapProps> = ({ engine, landmarks, visible }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const landmarksRef = useRef<Landmark[]>(landmarks);

  useEffect(() => {
    landmarksRef.current = landmarks;
  }, [landmarks]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !engine || !visible) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = RADAR_SIZE * dpr;
    canvas.height = RADAR_SIZE * dpr;

    let timerId = 0;
    let disposed = false;

    const drawRadar = () => {
      if (disposed || !engine) return;

      const playerPos = engine.getPlayerPos();
      const playerRot = engine.getPlayerRotation();
      const vehicles = engine.getSpawnedVehicles();
      const activeLandmarks = landmarksRef.current;

      const half = RADAR_SIZE / 2;
      const scale = half / RADAR_RANGE_METERS;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, RADAR_SIZE, RADAR_SIZE);

      // Clip to radar disc
      ctx.beginPath();
      ctx.arc(half, half, half - 1, 0, Math.PI * 2);
      ctx.clip();

      // Solid dark tactical background
      ctx.fillStyle = '#090b10';
      ctx.fillRect(0, 0, RADAR_SIZE, RADAR_SIZE);

      // Distance rings (50m, 100m, 150m)
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.14)';
      ctx.lineWidth = 1;
      for (const rMeters of [50, 100, 150]) {
        ctx.beginPath();
        ctx.arc(half, half, rMeters * scale, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Crosshairs
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.beginPath();
      ctx.moveTo(half, 0);
      ctx.lineTo(half, RADAR_SIZE);
      ctx.moveTo(0, half);
      ctx.lineTo(RADAR_SIZE, half);
      ctx.stroke();

      // Nearby GIS road segments if available
      const roadLines = engine.getNearbyMinimapRoads?.(playerPos.x, playerPos.z, RADAR_RANGE_METERS);
      if (roadLines && roadLines.length > 0) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.42)';
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        for (let i = 0; i < roadLines.length; i++) {
          const seg = roadLines[i];
          const sx = half + (seg.x1 - playerPos.x) * scale;
          const sy = half + (seg.z1 - playerPos.z) * scale;
          const ex = half + (seg.x2 - playerPos.x) * scale;
          const ey = half + (seg.z2 - playerPos.z) * scale;
          ctx.moveTo(sx, sy);
          ctx.lineTo(ex, ey);
        }
        ctx.stroke();
      }

      // Landmarks / POIs
      for (let i = 0; i < activeLandmarks.length; i++) {
        const lm = activeLandmarks[i];
        const dx = (lm.position.x - playerPos.x) * scale;
        const dz = (lm.position.z - playerPos.z) * scale;
        if (dx * dx + dz * dz > (half - 6) * (half - 6)) continue;

        ctx.fillStyle = lm.type === 'fuel' ? '#34d399' : lm.type === 'mosque' ? '#38bdf8' : '#fbbf24';
        ctx.beginPath();
        ctx.arc(half + dx, half + dz, 3, 0, Math.PI * 2);
        ctx.fill();
      }

      // Drivable vehicles
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i];
        const dx = (v.pos.x - playerPos.x) * scale;
        const dz = (v.pos.z - playerPos.z) * scale;
        if (dx * dx + dz * dz > (half - 6) * (half - 6)) continue;

        ctx.fillStyle = v.ownerId && v.ownerId !== 'player' ? '#cbd5e1' : '#f59e0b';
        ctx.fillRect(half + dx - 2.5, half + dz - 2.5, 5, 5);
      }

      // Player heading arrow (In world space: forward = (sin(rot), cos(rot)))
      ctx.save();
      ctx.translate(half, half);
      // Canvas +Y points South (+Z), +X points East (+X)
      const fx = Math.sin(playerRot);
      const fz = Math.cos(playerRot);
      const headingCanvasAngle = Math.atan2(fz, fx) + Math.PI / 2;
      ctx.rotate(headingCanvasAngle);

      ctx.fillStyle = '#22c55e';
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(5, 6);
      ctx.lineTo(0, 3);
      ctx.lineTo(-5, 6);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      ctx.restore();
    };

    drawRadar();
    // 15 Hz lightweight 2D canvas update (zero WebGL overhead)
    timerId = window.setInterval(drawRadar, 66);

    return () => {
      disposed = true;
      window.clearInterval(timerId);
    };
  }, [engine, visible]);

  if (!visible) return null;

  return (
    <div
      className="absolute bottom-3 right-3 w-28 h-28 sm:bottom-5 sm:right-5 sm:w-44 sm:h-44 [@media(max-height:460px)]:w-24 [@media(max-height:460px)]:h-24 [@media(max-height:460px)]:bottom-2.5 [@media(max-height:460px)]:right-3 rounded-full border-2 border-amber-500/40 overflow-hidden shadow-2xl bg-[#090b10] z-40 pointer-events-none select-none"
      aria-label="Radar Minimap"
    >
      <canvas ref={canvasRef} className="w-full h-full block" />

      {/* Cardinal letters */}
      <span className="absolute top-1.5 left-1/2 -translate-x-1/2 text-[9px] font-mono font-bold text-amber-400">
        N
      </span>
      <span className="absolute bottom-1.5 left-1/2 -translate-x-1/2 text-[9px] font-mono font-bold text-white/50">
        S
      </span>
      <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[9px] font-mono font-bold text-white/50">
        W
      </span>
      <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[9px] font-mono font-bold text-white/50">
        E
      </span>
    </div>
  );
};
