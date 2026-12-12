import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CARRIER_INDEX, WINDOW_BINS } from '../audio/UltrasonicEngine';
import type { SonarFrame } from '../types/sonar';

interface SonarCanvasProps {
  frameRef: React.MutableRefObject<SonarFrame | null>;
  onPointerDemoMotion?: (energy: number, shiftBias: number) => void;
}

const MAX_RADIUS = 11.0;
const RINGS = 36;
const SECTORS = 96;

// 3D Waterfall ribbon trailing behind the sweeping beam
const WATERFALL_SLICES = 44;
const WATERFALL_COLS = 49; // maps Doppler bins [-48..+48] in step of 2
const WATERFALL_ARC_RAD = Math.PI * 0.78; // ~140 degrees trailing arc

const COLOR_CYAN = new THREE.Color('#00f5d4');
const COLOR_BLUE = new THREE.Color('#0ea5e9');
const COLOR_DEEP = new THREE.Color('#052030');
const COLOR_CRIMSON = new THREE.Color('#ff2a6d');

function createGlowParticleTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.28, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.6, 'rgba(0,245,212,0.28)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

export const SonarCanvas: React.FC<SonarCanvasProps> = ({
  frameRef,
  onPointerDemoMotion,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pointerCallbackRef = useRef(onPointerDemoMotion);

  useEffect(() => {
    pointerCallbackRef.current = onPointerDemoMotion;
  }, [onPointerDemoMotion]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#03060c');
    scene.fog = new THREE.FogExp2('#03060c', 0.022);

    const camera = new THREE.PerspectiveCamera(48, width / height, 0.1, 120);
    // Position adjusted cleanly for both mobile portrait and desktop wide
    const isPortrait = height > width;
    camera.position.set(
      0,
      isPortrait ? 13.5 : 10.6,
      isPortrait ? 15.8 : 13.4,
    );

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.065;
    controls.enablePan = false;
    controls.minDistance = 8.5;
    controls.maxDistance = 28;
    controls.minPolarAngle = 0.18;
    controls.maxPolarAngle = Math.PI * 0.46;
    controls.target.set(0, 0.15, isPortrait ? 0.6 : 0.3);
    controls.update();

    // -------------------------------------------------------------------------
    // 1. Static Polar Radar Grid, Concentric Rings, Graduation Ticks & Emitter
    // -------------------------------------------------------------------------
    const gridGroup = new THREE.Group();
    scene.add(gridGroup);

    const ringRadii = [2.2, 4.4, 6.6, 8.8, 11.0];
    ringRadii.forEach((radius, idx) => {
      const segs = 128;
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * radius, -0.02, Math.sin(a) * radius));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({
        color: idx === ringRadii.length - 1 ? 0x00f5d4 : 0x0b5b6b,
        transparent: true,
        opacity: idx === ringRadii.length - 1 ? 0.55 : 0.32,
      });
      gridGroup.add(new THREE.Line(geo, mat));
    });

    // Outer degree graduation bezel
    const tickPositions: number[] = [];
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const isMajor = i % 6 === 0;
      const rIn = 11.15;
      const rOut = isMajor ? 11.65 : 11.38;
      tickPositions.push(
        Math.cos(a) * rIn,
        -0.02,
        Math.sin(a) * rIn,
        Math.cos(a) * rOut,
        -0.02,
        Math.sin(a) * rOut,
      );
    }
    // 12 radial azimuth spokes
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      tickPositions.push(
        Math.cos(a) * 0.55,
        -0.02,
        Math.sin(a) * 0.55,
        Math.cos(a) * MAX_RADIUS,
        -0.02,
        Math.sin(a) * MAX_RADIUS,
      );
    }
    const tickGeo = new THREE.BufferGeometry();
    tickGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(tickPositions, 3),
    );
    gridGroup.add(
      new THREE.LineSegments(
        tickGeo,
        new THREE.LineBasicMaterial({
          color: 0x00f5d4,
          transparent: true,
          opacity: 0.25,
        }),
      ),
    );

    // Center Ultrasonic Emitter Core
    const emitterGroup = new THREE.Group();
    scene.add(emitterGroup);

    const coreGeo = new THREE.OctahedronGeometry(0.36, 0);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0x00f5d4,
      wireframe: true,
      transparent: true,
      opacity: 0.9,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    coreMesh.position.y = 0.35;
    emitterGroup.add(coreMesh);

    const coreHaloGeo = new THREE.RingGeometry(0.45, 0.56, 32);
    coreHaloGeo.rotateX(-Math.PI / 2);
    const coreHaloMat = new THREE.MeshBasicMaterial({
      color: 0x00f5d4,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
    });
    const coreHalo = new THREE.Mesh(coreHaloGeo, coreHaloMat);
    coreHalo.position.y = 0.01;
    emitterGroup.add(coreHalo);

    // -------------------------------------------------------------------------
    // 2. 3D Volumetric Sonar Radial Wave Field (Wireframe + Particles)
    // -------------------------------------------------------------------------
    const vertexCount = RINGS * SECTORS;
    const wavePositions = new Float32Array(vertexCount * 3);
    const waveColors = new Float32Array(vertexCount * 3);

    // Precompute polar lookup per vertex for fast 60fps updates
    const vertexRadius = new Float32Array(vertexCount);
    const vertexAngle = new Float32Array(vertexCount);
    const vertexCos = new Float32Array(vertexCount);
    const vertexSin = new Float32Array(vertexCount);

    for (let r = 0; r < RINGS; r++) {
      const rNorm = (r + 1) / RINGS;
      const rad = 0.55 + rNorm * (MAX_RADIUS - 0.55);
      for (let s = 0; s < SECTORS; s++) {
        const idx = r * SECTORS + s;
        const angle = (s / SECTORS) * Math.PI * 2;
        const c = Math.cos(angle);
        const sn = Math.sin(angle);
        vertexRadius[idx] = rad;
        vertexAngle[idx] = angle;
        vertexCos[idx] = c;
        vertexSin[idx] = sn;

        const v3 = idx * 3;
        wavePositions[v3] = c * rad;
        wavePositions[v3 + 1] = 0;
        wavePositions[v3 + 2] = sn * rad;

        waveColors[v3] = 0.0;
        waveColors[v3 + 1] = 0.85;
        waveColors[v3 + 2] = 0.78;
      }
    }

    // Build wireframe index buffer (radial + concentric lines)
    const wireIndices: number[] = [];
    for (let r = 0; r < RINGS; r++) {
      for (let s = 0; s < SECTORS; s++) {
        const current = r * SECTORS + s;
        const nextS = r * SECTORS + ((s + 1) % SECTORS);
        wireIndices.push(current, nextS);
        if (r < RINGS - 1) {
          const nextR = (r + 1) * SECTORS + s;
          wireIndices.push(current, nextR);
        }
      }
    }

    const waveGeo = new THREE.BufferGeometry();
    const wavePosAttr = new THREE.BufferAttribute(wavePositions, 3);
    const waveColAttr = new THREE.BufferAttribute(waveColors, 3);
    waveGeo.setAttribute('position', wavePosAttr);
    waveGeo.setAttribute('color', waveColAttr);
    waveGeo.setIndex(wireIndices);

    const waveWireMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const waveWireMesh = new THREE.LineSegments(waveGeo, waveWireMat);
    scene.add(waveWireMesh);

    const particleTex = createGlowParticleTexture();
    const wavePointsGeo = new THREE.BufferGeometry();
    wavePointsGeo.setAttribute('position', wavePosAttr);
    wavePointsGeo.setAttribute('color', waveColAttr);

    const wavePointsMat = new THREE.PointsMaterial({
      size: 0.22,
      map: particleTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const wavePoints = new THREE.Points(wavePointsGeo, wavePointsMat);
    scene.add(wavePoints);

    // -------------------------------------------------------------------------
    // 3. Sweeping Volumetric Radar Beam (Flat Sector + Vertical Light Curtain)
    // -------------------------------------------------------------------------
    const sweepGroup = new THREE.Group();
    scene.add(sweepGroup);

    const beamUniforms = {
      uAlert: { value: 0.0 },
      uActive: { value: 0.25 },
      uTime: { value: 0.0 },
    };

    const wedgeGeo = new THREE.RingGeometry(0.4, MAX_RADIUS, 48, 1, 0, Math.PI * 0.3);
    wedgeGeo.rotateX(-Math.PI / 2);

    const wedgeMat = new THREE.ShaderMaterial({
      uniforms: beamUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      vertexShader: `
        varying vec2 vPos;
        void main() {
          vPos = position.xz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uAlert;
        uniform float uActive;
        varying vec2 vPos;
        void main() {
          float r = length(vPos) / 11.0;
          float angle = atan(-vPos.y, vPos.x);
          if (angle < 0.0) angle += 6.2831853;
          float arc = 0.9424778; // 0.3 * PI
          float tail = clamp(1.0 - (angle / arc), 0.0, 1.0);
          float alpha = pow(tail, 2.4) * (1.0 - smoothstep(0.85, 1.02, r)) * (0.15 + 0.42 * uActive);
          vec3 cyan = vec3(0.0, 0.96, 0.83);
          vec3 crimson = vec3(1.0, 0.165, 0.427);
          vec3 col = mix(cyan, crimson, uAlert * 0.85);
          // Bright leading laser edge
          float edge = smoothstep(0.95, 1.0, tail) * 0.65;
          gl_FragColor = vec4(col + edge * 0.35, alpha + edge * 0.25 * uActive);
        }
      `,
    });
    const beamWedge = new THREE.Mesh(wedgeGeo, wedgeMat);
    beamWedge.position.y = 0.03;
    sweepGroup.add(beamWedge);

    // Vertical holographic beam curtain on the leading edge (+X axis of sweepGroup)
    const curtainGeo = new THREE.PlaneGeometry(MAX_RADIUS - 0.4, 2.1, 24, 1);
    curtainGeo.translate((MAX_RADIUS + 0.4) * 0.5, 1.05, 0);
    const curtainMat = new THREE.ShaderMaterial({
      uniforms: beamUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uAlert;
        uniform float uActive;
        varying vec2 vUv;
        void main() {
          float vFade = pow(1.0 - vUv.y, 1.9);
          float rFade = smoothstep(0.0, 0.1, vUv.x) * (1.0 - smoothstep(0.85, 1.0, vUv.x));
          vec3 cyan = vec3(0.0, 0.96, 0.83);
          vec3 crimson = vec3(1.0, 0.165, 0.427);
          vec3 col = mix(cyan, crimson, uAlert);
          float alpha = vFade * rFade * (0.1 + 0.36 * uActive);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    const beamCurtain = new THREE.Mesh(curtainGeo, curtainMat);
    sweepGroup.add(beamCurtain);

    // -------------------------------------------------------------------------
    // 4. 3D Waterfall Spectrogram Ribbon Trailing Behind the Radar Sweep
    // -------------------------------------------------------------------------
    const wfVertices = WATERFALL_SLICES * WATERFALL_COLS;
    const wfPositions = new Float32Array(wfVertices * 3);
    const wfColors = new Float32Array(wfVertices * 3);
    const wfHistory = new Float32Array(wfVertices); // stored heights 0..1

    const wfIndices: number[] = [];
    for (let s = 0; s < WATERFALL_SLICES - 1; s++) {
      for (let c = 0; c < WATERFALL_COLS - 1; c++) {
        const a = s * WATERFALL_COLS + c;
        const b = s * WATERFALL_COLS + (c + 1);
        const d = (s + 1) * WATERFALL_COLS + c;
        const e = (s + 1) * WATERFALL_COLS + (c + 1);
        wfIndices.push(a, d, b, b, d, e);
      }
    }

    const wfGeo = new THREE.BufferGeometry();
    const wfPosAttr = new THREE.BufferAttribute(wfPositions, 3);
    const wfColAttr = new THREE.BufferAttribute(wfColors, 3);
    wfGeo.setAttribute('position', wfPosAttr);
    wfGeo.setAttribute('color', wfColAttr);
    wfGeo.setIndex(wfIndices);

    const wfMesh = new THREE.Mesh(
      wfGeo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    scene.add(wfMesh);

    // Ridge lines across each waterfall slice for crisp cyberpunk topography
    const wfRidgeIndices: number[] = [];
    for (let s = 0; s < WATERFALL_SLICES; s += 2) {
      for (let c = 0; c < WATERFALL_COLS - 1; c++) {
        const idx = s * WATERFALL_COLS + c;
        wfRidgeIndices.push(idx, idx + 1);
      }
    }
    const wfRidgeGeo = new THREE.BufferGeometry();
    wfRidgeGeo.setAttribute('position', wfPosAttr);
    wfRidgeGeo.setAttribute('color', wfColAttr);
    wfRidgeGeo.setIndex(wfRidgeIndices);

    const wfRidgeLines = new THREE.LineSegments(
      wfRidgeGeo,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    scene.add(wfRidgeLines);

    // -------------------------------------------------------------------------
    // 5. Interactive Pointer Raycast (Demo Simulation Interaction)
    // -------------------------------------------------------------------------
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hitPoint = new THREE.Vector3();
    let pointerActive = false;
    let pointerWorldX = 0;
    let pointerWorldZ = 0;
    let lastPointerDist = 0;
    let pointerClearTimer: number | null = null;

    const handlePointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      if (raycaster.ray.intersectPlane(groundPlane, hitPoint)) {
        const dist = Math.hypot(hitPoint.x, hitPoint.z);
        if (dist <= MAX_RADIUS) {
          pointerActive = true;
          pointerWorldX = hitPoint.x;
          pointerWorldZ = hitPoint.z;
          const radialDelta = lastPointerDist - dist;
          lastPointerDist = dist;
          const shiftBias = Math.max(-1, Math.min(1, radialDelta * 2.5));
          pointerCallbackRef.current?.(0.75, shiftBias);

          if (pointerClearTimer !== null) window.clearTimeout(pointerClearTimer);
          pointerClearTimer = window.setTimeout(() => {
            pointerActive = false;
            pointerCallbackRef.current?.(0, 0);
          }, 350);
        }
      }
    };

    const handlePointerLeave = () => {
      pointerActive = false;
      pointerCallbackRef.current?.(0, 0);
    };

    renderer.domElement.addEventListener('pointermove', handlePointerMove);
    renderer.domElement.addEventListener('pointerleave', handlePointerLeave);

    // -------------------------------------------------------------------------
    // 6. Resize Observer
    // -------------------------------------------------------------------------
    const handleResize = () => {
      if (!container) return;
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(container);

    // -------------------------------------------------------------------------
    // 7. 60fps Animation Loop
    // -------------------------------------------------------------------------
    let animId = 0;
    let sweepAngle = 0;
    let lastTime = performance.now();
    let wfTick = 0;
    const rippleWaves: { birth: number; strength: number; dirBias: number }[] = [];
    let lastRippleSpawn = 0;
    const tempColor = new THREE.Color();

    const animate = (now: number) => {
      animId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, (now - lastTime) * 0.001);
      lastTime = now;
      const tSec = now * 0.001;

      const frame = frameRef.current;
      const isActive = frame?.telemetry.isActive ?? false;
      const motionEnergy = frame?.telemetry.motionEnergy ?? 0;
      const direction = frame?.telemetry.direction ?? 'STATIC';
      const excess = frame?.excess;

      // Advance radar sweep angle
      const sweepSpeed = isActive ? 1.35 + motionEnergy * 1.15 : 0.35;
      sweepAngle = (sweepAngle + dt * sweepSpeed) % (Math.PI * 2);
      sweepGroup.rotation.y = sweepAngle;

      // Update shader uniforms
      const alertTarget =
        frame?.telemetry.status === 'MOTION DETECTED'
          ? Math.min(1, 0.45 + motionEnergy * 0.75)
          : 0;
      beamUniforms.uAlert.value += (alertTarget - beamUniforms.uAlert.value) * 0.14;
      beamUniforms.uActive.value +=
        ((isActive ? 1.0 : 0.25) - beamUniforms.uActive.value) * 0.08;
      beamUniforms.uTime.value = tSec;

      // Center emitter beacon pulse
      coreMesh.rotation.y += dt * (isActive ? 1.8 : 0.5);
      coreMesh.rotation.x = Math.sin(tSec * 1.4) * 0.25;
      const coreScale = 1 + motionEnergy * 0.45 + Math.sin(tSec * 4.5) * 0.06;
      coreMesh.scale.setScalar(coreScale);
      coreMat.color.copy(COLOR_CYAN).lerp(COLOR_CRIMSON, beamUniforms.uAlert.value);
      coreHaloMat.color.copy(coreMat.color);
      coreHalo.scale.setScalar(1 + Math.sin(tSec * 3.2) * 0.12 + motionEnergy * 0.4);

      // Spawn physical echo shockwave ripples on motion spikes
      if (isActive && motionEnergy > 0.22 && now - lastRippleSpawn > 240) {
        lastRippleSpawn = now;
        const dirBias =
          direction === 'APPROACHING' ? 1 : direction === 'RECEDING' ? -1 : 0;
        rippleWaves.push({
          birth: tSec,
          strength: Math.min(1.3, 0.55 + motionEnergy * 0.9),
          dirBias,
        });
        if (rippleWaves.length > 6) rippleWaves.shift();
      }

      // Prune expired ripples
      for (let i = rippleWaves.length - 1; i >= 0; i--) {
        if (tSec - rippleWaves[i].birth > 2.4) {
          rippleWaves.splice(i, 1);
        }
      }

      // Deform 3D Radial Wave Field + Particle Terrain
      for (let r = 0; r < RINGS; r++) {
        const rNorm = r / (RINGS - 1);
        // Map ring index to FFT Doppler bin window [16..112]
        const fftIdx = Math.min(
          WINDOW_BINS - 1,
          Math.max(0, Math.round(16 + rNorm * 96)),
        );
        const binEnergy = excess ? excess[fftIdx] : 0;

        // Also sample symmetric Doppler energy for broad ring resonance
        const mirrorIdx = WINDOW_BINS - 1 - fftIdx;
        const symEnergy = excess ? Math.max(binEnergy, excess[mirrorIdx] * 0.65) : 0;

        // Calculate concentric ripple sum at this radius
        let rippleOffset = 0;
        let rippleGlow = 0;
        const worldR = 0.55 + rNorm * (MAX_RADIUS - 0.55);

        for (let w = 0; w < rippleWaves.length; w++) {
          const rw = rippleWaves[w];
          const age = tSec - rw.birth;
          const waveFront =
            rw.dirBias >= 0
              ? age * 6.5 // expanding outward
              : MAX_RADIUS - age * 6.0; // converging inward if receding
          const distToFront = worldR - waveFront;
          const env = Math.exp(-(distToFront * distToFront) / 1.45) * Math.max(0, 1 - age / 2.4);
          rippleOffset += Math.sin(distToFront * 3.1) * env * rw.strength * 1.15;
          rippleGlow += env * rw.strength;
        }

        for (let s = 0; s < SECTORS; s++) {
          const idx = r * SECTORS + s;
          const v3 = idx * 3;
          const angle = vertexAngle[idx];

          // Angular difference behind radar sweep (-angle since sweepGroup rotates +Y)
          // Note: in Three.js, rotation.y = theta places local +X at world angle -theta!
          const beamWorldAngle = (-sweepAngle % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
          let dAngle = beamWorldAngle - angle;
          if (dAngle < 0) dAngle += Math.PI * 2;
          const sweepProximity =
            dAngle < 1.1 ? Math.pow(1 - dAngle / 1.1, 2.2) : 0;

          // Subtle idle ambient breathing wave
          const ambientWave =
            Math.sin(worldR * 0.9 - tSec * 2.1 + angle * 2.0) * 0.06 +
            Math.cos(worldR * 1.5 + tSec * 1.3) * 0.04;

          // Localized pointer spike in demo mode
          let pointerBump = 0;
          if (pointerActive) {
            const px = vertexCos[idx] * worldR - pointerWorldX;
            const pz = vertexSin[idx] * worldR - pointerWorldZ;
            const pDistSq = px * px + pz * pz;
            pointerBump = Math.exp(-pDistSq / 2.6) * 1.85;
          }

          // Directional Doppler spike near carrier/sidebands
          const carrierProx = Math.exp(-Math.pow((rNorm - 0.5) * 4.5, 2));
          const spike =
            isActive
              ? symEnergy * (1.55 + sweepProximity * 1.35) +
                motionEnergy * carrierProx * (0.65 + Math.sin(angle * 6 + tSec * 7) * 0.35)
              : 0;

          const y =
            ambientWave * (isActive ? 1.2 : 0.65) +
            rippleOffset +
            spike +
            pointerBump;

          wavePositions[v3 + 1] = y;

          // Color blending: Deep -> Cyan -> Blue -> Crimson alert
          const alertMix = Math.min(
            1,
            symEnergy * 0.95 + rippleGlow * 0.7 + pointerBump * 0.5,
          );
          if (!isActive) {
            tempColor.copy(COLOR_DEEP).lerp(COLOR_CYAN, 0.28 + sweepProximity * 0.45);
          } else {
            tempColor
              .copy(COLOR_DEEP)
              .lerp(COLOR_CYAN, 0.32 + sweepProximity * 0.55 + Math.min(0.4, symEnergy))
              .lerp(COLOR_BLUE, Math.min(0.45, Math.abs(y) * 0.25))
              .lerp(COLOR_CRIMSON, alertMix);
          }

          waveColors[v3] = tempColor.r;
          waveColors[v3 + 1] = tempColor.g;
          waveColors[v3 + 2] = tempColor.b;
        }
      }

      wavePosAttr.needsUpdate = true;
      waveColAttr.needsUpdate = true;

      // -----------------------------------------------------------------------
      // Update 3D Waterfall Spectrogram Ribbon trailing behind the radar sweep
      // -----------------------------------------------------------------------
      wfTick++;
      if (wfTick % 2 === 0) {
        // Shift history backward by 1 slice
        for (let s = WATERFALL_SLICES - 1; s > 0; s--) {
          const dstOffset = s * WATERFALL_COLS;
          const srcOffset = (s - 1) * WATERFALL_COLS;
          for (let c = 0; c < WATERFALL_COLS; c++) {
            wfHistory[dstOffset + c] = wfHistory[srcOffset + c] * 0.985;
          }
        }
        // Write latest FFT Doppler spectrum into slice 0 (right at beam edge)
        for (let c = 0; c < WATERFALL_COLS; c++) {
          const fftBin = CARRIER_INDEX - 48 + c * 2;
          const val = isActive && excess ? excess[fftBin] : 0;
          wfHistory[c] = val;
        }
      }

      const beamWorldAngle =
        (-sweepAngle % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);

      for (let s = 0; s < WATERFALL_SLICES; s++) {
        const sNorm = s / (WATERFALL_SLICES - 1);
        // Trailing behind the leading sweep edge
        const sliceAngle = beamWorldAngle - 0.04 - sNorm * WATERFALL_ARC_RAD;
        const cosA = Math.cos(sliceAngle);
        const sinA = Math.sin(sliceAngle);
        const fade = Math.pow(1 - sNorm, 0.75);

        for (let c = 0; c < WATERFALL_COLS; c++) {
          const idx = s * WATERFALL_COLS + c;
          const v3 = idx * 3;
          const cNorm = c / (WATERFALL_COLS - 1);
          const rad = 1.8 + cNorm * (MAX_RADIUS - 2.1);

          const hVal = wfHistory[idx];
          const y = 0.06 + hVal * 2.55 * fade;

          wfPositions[v3] = cosA * rad;
          wfPositions[v3 + 1] = y;
          wfPositions[v3 + 2] = sinA * rad;

          tempColor
            .copy(COLOR_DEEP)
            .lerp(COLOR_CYAN, 0.25 + fade * 0.45)
            .lerp(COLOR_CRIMSON, Math.min(1, hVal * 1.25));

          wfColors[v3] = tempColor.r * fade;
          wfColors[v3 + 1] = tempColor.g * fade;
          wfColors[v3 + 2] = tempColor.b * fade;
        }
      }

      wfPosAttr.needsUpdate = true;
      wfColAttr.needsUpdate = true;

      controls.update();
      renderer.render(scene, camera);
    };

    animId = requestAnimationFrame(animate);

    return () => {
      cancelAnimationFrame(animId);
      if (pointerClearTimer !== null) window.clearTimeout(pointerClearTimer);
      renderer.domElement.removeEventListener('pointermove', handlePointerMove);
      renderer.domElement.removeEventListener('pointerleave', handlePointerLeave);
      resizeObserver.disconnect();
      controls.dispose();
      particleTex.dispose();
      gridGroup.traverse((obj) => {
        if (obj instanceof THREE.Line || obj instanceof THREE.LineSegments || obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      coreGeo.dispose();
      coreMat.dispose();
      coreHaloGeo.dispose();
      coreHaloMat.dispose();
      waveGeo.dispose();
      waveWireMat.dispose();
      wavePointsMat.dispose();
      wedgeGeo.dispose();
      wedgeMat.dispose();
      curtainGeo.dispose();
      curtainMat.dispose();
      wfGeo.dispose();
      (wfMesh.material as THREE.Material).dispose();
      (wfRidgeLines.material as THREE.Material).dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [frameRef]);

  return (
    <div
      ref={containerRef}
      className="absolute inset-0 w-full h-full touch-none cursor-grab active:cursor-grabbing"
      aria-label="3D Ultrasonic Spatial Radar Viewport"
    />
  );
};
