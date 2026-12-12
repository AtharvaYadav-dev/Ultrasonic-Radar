import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  MAX_RANGE_CM,
  MIN_RANGE_CM,
  RANGE_PROFILE_BINS,
} from '../audio/UltrasonicEngine';
import type { SonarFrame } from '../types/sonar';

interface SonarCanvasProps {
  frameRef: React.MutableRefObject<SonarFrame | null>;
  onPointerDemoMotion?: (
    energy: number,
    shiftBias: number,
    rangeCm: number | null,
  ) => void;
}

const INNER_RADIUS = 0.6;
const MAX_RADIUS = 11.0;
const RINGS = 40;
const SECTORS = 96;

// Curved vertical 3D Time-Range Waterfall Wall behind polar disc
const WALL_ROWS = 48; // time history rows scrolling upward
const WALL_COLS = RANGE_PROFILE_BINS; // 64 range/frequency columns
const WALL_RADIUS = 12.6;
const WALL_HEIGHT = 5.6;

const RANGE_RING_MARKS_CM = [25, 50, 100, 150, 200];

const COLOR_VOID = new THREE.Color('#041524');
const COLOR_CYAN = new THREE.Color('#00f5d4');
const COLOR_AMBER = new THREE.Color('#f59e0b');
const COLOR_CRIMSON = new THREE.Color('#ff2a6d');

function rangeCmToWorldRadius(cm: number): number {
  const norm = Math.max(0, Math.min(1, cm / MAX_RANGE_CM));
  return INNER_RADIUS + norm * (MAX_RADIUS - INNER_RADIUS);
}

function worldRadiusToRangeCm(rad: number): number {
  const norm = (rad - INNER_RADIUS) / (MAX_RADIUS - INNER_RADIUS);
  return Math.max(
    MIN_RANGE_CM,
    Math.min(MAX_RANGE_CM, norm * MAX_RANGE_CM),
  );
}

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

function createRangeLabelSprite(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 56;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 160, 56);
    ctx.fillStyle = 'rgba(3, 12, 22, 0.84)';
    ctx.strokeStyle = 'rgba(0, 245, 212, 0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(12, 8, 136, 40, 8);
    ctx.fill();
    ctx.stroke();

    ctx.font = '700 22px "JetBrains Mono", monospace';
    ctx.fillStyle = '#00f5d4';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 80, 29);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(1.35, 0.48, 1);
  return sprite;
}

function applyThermalColor(
  target: THREE.Color,
  heat: number,
  baseFactor = 0.25,
): THREE.Color {
  const h = Math.max(0, Math.min(1, heat));
  if (h < 0.35) {
    return target
      .copy(COLOR_VOID)
      .lerp(COLOR_CYAN, baseFactor + (h / 0.35) * (1 - baseFactor));
  }
  if (h < 0.68) {
    return target
      .copy(COLOR_CYAN)
      .lerp(COLOR_AMBER, (h - 0.35) / 0.33);
  }
  return target
    .copy(COLOR_AMBER)
    .lerp(COLOR_CRIMSON, (h - 0.68) / 0.32);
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
    scene.fog = new THREE.FogExp2('#03060c', 0.019);

    const camera = new THREE.PerspectiveCamera(48, width / height, 0.1, 140);
    const isPortrait = height > width;
    camera.position.set(
      0,
      isPortrait ? 13.8 : 11.0,
      isPortrait ? 16.5 : 14.0,
    );

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.18;
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.065;
    controls.enablePan = false;
    controls.minDistance = 8.5;
    controls.maxDistance = 30;
    controls.minPolarAngle = 0.18;
    controls.maxPolarAngle = Math.PI * 0.46;
    controls.target.set(0, 0.5, isPortrait ? 0.3 : -0.2);
    controls.update();

    // -------------------------------------------------------------------------
    // 1. Concentric Range Rings (25, 50, 100, 150, 200 cm) + Labels + Azimuth
    // -------------------------------------------------------------------------
    const gridGroup = new THREE.Group();
    scene.add(gridGroup);

    const labelAngle = Math.PI * 0.34; // front-right spoke, easy to read
    const labelSprites: THREE.Sprite[] = [];

    RANGE_RING_MARKS_CM.forEach((cm) => {
      const radius = rangeCmToWorldRadius(cm);
      const segs = 128;
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(
          new THREE.Vector3(Math.cos(a) * radius, -0.02, Math.sin(a) * radius),
        );
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const isMajor = cm === 100 || cm === 200;
      const mat = new THREE.LineBasicMaterial({
        color: isMajor ? 0x00f5d4 : 0x0e6a7c,
        transparent: true,
        opacity: isMajor ? 0.46 : 0.3,
      });
      gridGroup.add(new THREE.Line(geo, mat));

      const sprite = createRangeLabelSprite(`${cm}cm`);
      sprite.position.set(
        Math.cos(labelAngle) * radius,
        0.18,
        Math.sin(labelAngle) * radius,
      );
      gridGroup.add(sprite);
      labelSprites.push(sprite);
    });

    // Outer 250cm perimeter ring & degree ticks
    const outerPts: THREE.Vector3[] = [];
    for (let i = 0; i <= 128; i++) {
      const a = (i / 128) * Math.PI * 2;
      outerPts.push(
        new THREE.Vector3(Math.cos(a) * MAX_RADIUS, -0.02, Math.sin(a) * MAX_RADIUS),
      );
    }
    gridGroup.add(
      new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(outerPts),
        new THREE.LineBasicMaterial({
          color: 0x00f5d4,
          transparent: true,
          opacity: 0.52,
        }),
      ),
    );

    const tickPositions: number[] = [];
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const isMajor = i % 6 === 0;
      const rIn = 11.15;
      const rOut = isMajor ? 11.68 : 11.38;
      tickPositions.push(
        Math.cos(a) * rIn,
        -0.02,
        Math.sin(a) * rIn,
        Math.cos(a) * rOut,
        -0.02,
        Math.sin(a) * rOut,
      );
    }
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      tickPositions.push(
        Math.cos(a) * INNER_RADIUS,
        -0.02,
        Math.sin(a) * INNER_RADIUS,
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
          opacity: 0.24,
        }),
      ),
    );

    // Center Ultrasonic Emitter Beacon
    const emitterGroup = new THREE.Group();
    scene.add(emitterGroup);

    const coreGeo = new THREE.OctahedronGeometry(0.36, 0);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0x00f5d4,
      wireframe: true,
      transparent: true,
      opacity: 0.92,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    coreMesh.position.y = 0.35;
    emitterGroup.add(coreMesh);

    const coreHaloGeo = new THREE.RingGeometry(0.46, 0.58, 32);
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
    // 2. Persistent Phosphor Echo Trail + Thermal Heatmap Radial Mesh & Particles
    // -------------------------------------------------------------------------
    const vertexCount = RINGS * SECTORS;
    const wavePositions = new Float32Array(vertexCount * 3);
    const waveColors = new Float32Array(vertexCount * 3);
    const phosphorHeat = new Float32Array(vertexCount); // decays over ~3 seconds

    const vertexRadius = new Float32Array(vertexCount);
    const vertexAngle = new Float32Array(vertexCount);
    const vertexCos = new Float32Array(vertexCount);
    const vertexSin = new Float32Array(vertexCount);

    for (let r = 0; r < RINGS; r++) {
      const rNorm = r / (RINGS - 1);
      const rad = INNER_RADIUS + rNorm * (MAX_RADIUS - INNER_RADIUS);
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
      }
    }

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
      opacity: 0.46,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    scene.add(new THREE.LineSegments(waveGeo, waveWireMat));

    const particleTex = createGlowParticleTexture();
    const wavePointsGeo = new THREE.BufferGeometry();
    wavePointsGeo.setAttribute('position', wavePosAttr);
    wavePointsGeo.setAttribute('color', waveColAttr);

    const wavePointsMat = new THREE.PointsMaterial({
      size: 0.24,
      map: particleTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    scene.add(new THREE.Points(wavePointsGeo, wavePointsMat));

    // -------------------------------------------------------------------------
    // 3. Sweeping Volumetric Radar Beam
    // -------------------------------------------------------------------------
    const sweepGroup = new THREE.Group();
    scene.add(sweepGroup);

    const beamUniforms = {
      uAlert: { value: 0.0 },
      uActive: { value: 0.25 },
    };

    const wedgeGeo = new THREE.RingGeometry(
      INNER_RADIUS,
      MAX_RADIUS,
      48,
      1,
      0,
      Math.PI * 0.28,
    );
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
          float arc = 0.8796459; // 0.28 * PI
          float tail = clamp(1.0 - (angle / arc), 0.0, 1.0);
          float alpha = pow(tail, 2.3) * (1.0 - smoothstep(0.86, 1.02, r)) * (0.14 + 0.42 * uActive);
          vec3 cyan = vec3(0.0, 0.96, 0.83);
          vec3 crimson = vec3(1.0, 0.165, 0.427);
          vec3 col = mix(cyan, crimson, uAlert * 0.85);
          float edge = smoothstep(0.95, 1.0, tail) * 0.65;
          gl_FragColor = vec4(col + edge * 0.35, alpha + edge * 0.25 * uActive);
        }
      `,
    });
    const beamWedge = new THREE.Mesh(wedgeGeo, wedgeMat);
    beamWedge.position.y = 0.03;
    sweepGroup.add(beamWedge);

    const curtainGeo = new THREE.PlaneGeometry(
      MAX_RADIUS - INNER_RADIUS,
      1.9,
      24,
      1,
    );
    curtainGeo.translate((MAX_RADIUS + INNER_RADIUS) * 0.5, 0.95, 0);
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
          gl_FragColor = vec4(col, vFade * rFade * (0.1 + 0.34 * uActive));
        }
      `,
    });
    sweepGroup.add(new THREE.Mesh(curtainGeo, curtainMat));

    // -------------------------------------------------------------------------
    // 4. 3D Target Lock Reticle + Laser Drop-Line + Floating Distance/Vel Tag
    // -------------------------------------------------------------------------
    const targetGroup = new THREE.Group();
    targetGroup.visible = false;
    scene.add(targetGroup);

    const reticleOuterGeo = new THREE.RingGeometry(0.48, 0.6, 32);
    reticleOuterGeo.rotateX(-Math.PI / 2);
    const reticleOuterMat = new THREE.MeshBasicMaterial({
      color: 0xff2a6d,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const reticleOuter = new THREE.Mesh(reticleOuterGeo, reticleOuterMat);
    reticleOuter.position.y = 0.08;
    targetGroup.add(reticleOuter);

    const reticleInnerGeo = new THREE.RingGeometry(0.18, 0.28, 4);
    reticleInnerGeo.rotateX(-Math.PI / 2);
    const reticleInnerMat = new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const reticleInner = new THREE.Mesh(reticleInnerGeo, reticleInnerMat);
    reticleInner.position.y = 0.09;
    targetGroup.add(reticleInner);

    const laserLineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.08, 0),
      new THREE.Vector3(0, 2.35, 0),
    ]);
    const laserLineMat = new THREE.LineBasicMaterial({
      color: 0xff2a6d,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
    });
    const laserDropLine = new THREE.Line(laserLineGeo, laserLineMat);
    targetGroup.add(laserDropLine);

    const beaconOrb = new THREE.Mesh(
      new THREE.SphereGeometry(0.13, 12, 12),
      new THREE.MeshBasicMaterial({ color: 0xff2a6d }),
    );
    beaconOrb.position.y = 2.35;
    targetGroup.add(beaconOrb);

    // Floating target tag canvas sprite
    const tagCanvas = document.createElement('canvas');
    tagCanvas.width = 360;
    tagCanvas.height = 76;
    const tagCtx = tagCanvas.getContext('2d');
    const tagTex = new THREE.CanvasTexture(tagCanvas);
    const tagSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: tagTex,
        transparent: true,
        depthWrite: false,
      }),
    );
    tagSprite.position.y = 2.95;
    tagSprite.scale.set(3.4, 0.72, 1);
    targetGroup.add(tagSprite);

    let lastTagText = '';
    const updateTargetTag = (text: string, isAlertTag: boolean) => {
      if (!tagCtx || text === lastTagText) return;
      lastTagText = text;
      tagCtx.clearRect(0, 0, 360, 76);
      tagCtx.fillStyle = 'rgba(12, 6, 18, 0.88)';
      tagCtx.strokeStyle = isAlertTag
        ? 'rgba(255, 42, 109, 0.9)'
        : 'rgba(245, 158, 11, 0.85)';
      tagCtx.lineWidth = 2.5;
      tagCtx.beginPath();
      tagCtx.roundRect(8, 8, 344, 60, 12);
      tagCtx.fill();
      tagCtx.stroke();

      tagCtx.font = '700 24px "JetBrains Mono", monospace';
      tagCtx.fillStyle = '#ffffff';
      tagCtx.textAlign = 'center';
      tagCtx.textBaseline = 'middle';
      tagCtx.fillText(text, 180, 39);
      tagTex.needsUpdate = true;
    };

    // -------------------------------------------------------------------------
    // 5. Curved Vertical 3D Time-Range Waterfall Wall Behind Polar Radar Disc
    // -------------------------------------------------------------------------
    const wallVerts = WALL_ROWS * WALL_COLS;
    const wallPositions = new Float32Array(wallVerts * 3);
    const wallColors = new Float32Array(wallVerts * 3);
    const wallHistory = new Float32Array(wallVerts);

    const wallAngleStart = -Math.PI * 0.88; // left rear
    const wallAngleEnd = -Math.PI * 0.12; // right rear

    const wallIndices: number[] = [];
    for (let r = 0; r < WALL_ROWS - 1; r++) {
      for (let c = 0; c < WALL_COLS - 1; c++) {
        const a = r * WALL_COLS + c;
        const b = r * WALL_COLS + (c + 1);
        const d = (r + 1) * WALL_COLS + c;
        const e = (r + 1) * WALL_COLS + (c + 1);
        wallIndices.push(a, d, b, b, d, e);
      }
    }

    const wallGeo = new THREE.BufferGeometry();
    const wallPosAttr = new THREE.BufferAttribute(wallPositions, 3);
    const wallColAttr = new THREE.BufferAttribute(wallColors, 3);
    wallGeo.setAttribute('position', wallPosAttr);
    wallGeo.setAttribute('color', wallColAttr);
    wallGeo.setIndex(wallIndices);

    const wallMesh = new THREE.Mesh(
      wallGeo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.45,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    scene.add(wallMesh);

    const wallLineIndices: number[] = [];
    for (let r = 0; r < WALL_ROWS; r += 2) {
      for (let c = 0; c < WALL_COLS - 1; c++) {
        const idx = r * WALL_COLS + c;
        wallLineIndices.push(idx, idx + 1);
      }
    }
    const wallLineGeo = new THREE.BufferGeometry();
    wallLineGeo.setAttribute('position', wallPosAttr);
    wallLineGeo.setAttribute('color', wallColAttr);
    wallLineGeo.setIndex(wallLineIndices);

    const wallLines = new THREE.LineSegments(
      wallLineGeo,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    scene.add(wallLines);

    // -------------------------------------------------------------------------
    // 6. Interactive Pointer Raycast (Demo Simulation Range & Motion Control)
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
          const rangeCm = worldRadiusToRangeCm(dist);
          pointerCallbackRef.current?.(0.8, shiftBias, rangeCm);

          if (pointerClearTimer !== null) window.clearTimeout(pointerClearTimer);
          pointerClearTimer = window.setTimeout(() => {
            pointerActive = false;
            pointerCallbackRef.current?.(0, 0, null);
          }, 420);
        }
      }
    };

    const handlePointerLeave = () => {
      pointerActive = false;
      pointerCallbackRef.current?.(0, 0, null);
    };

    renderer.domElement.addEventListener('pointermove', handlePointerMove);
    renderer.domElement.addEventListener('pointerleave', handlePointerLeave);

    // -------------------------------------------------------------------------
    // 7. Resize Observer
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
    // 8. 60fps Animation Loop
    // -------------------------------------------------------------------------
    let animId = 0;
    let sweepAngle = 0;
    let lastTime = performance.now();
    let wallTick = 0;
    let targetAzimuth = Math.PI * 0.5;
    let smoothTargetRadius = rangeCmToWorldRadius(80);
    const tempColor = new THREE.Color();

    const animate = (now: number) => {
      animId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, (now - lastTime) * 0.001);
      lastTime = now;
      const tSec = now * 0.001;

      const frame = frameRef.current;
      const tel = frame?.telemetry;
      const isActive = tel?.isActive ?? false;
      const motionEnergy = tel?.motionEnergy ?? 0;
      const rangeProfile = frame?.rangeProfile;

      // Advance radar sweep
      const sweepSpeed = isActive ? 1.45 + motionEnergy * 1.1 : 0.38;
      sweepAngle = (sweepAngle + dt * sweepSpeed) % (Math.PI * 2);
      sweepGroup.rotation.y = sweepAngle;
      const beamWorldAngle =
        (-sweepAngle % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);

      const alertTarget =
        tel?.status === 'MOTION DETECTED'
          ? Math.min(1, 0.45 + motionEnergy * 0.75)
          : 0;
      beamUniforms.uAlert.value += (alertTarget - beamUniforms.uAlert.value) * 0.14;
      beamUniforms.uActive.value +=
        ((isActive ? 1.0 : 0.25) - beamUniforms.uActive.value) * 0.08;

      // Center emitter beacon pulse
      coreMesh.rotation.y += dt * (isActive ? 1.9 : 0.5);
      coreMesh.rotation.x = Math.sin(tSec * 1.4) * 0.22;
      coreMesh.scale.setScalar(
        1 + motionEnergy * 0.42 + Math.sin(tSec * 4.5) * 0.05,
      );
      coreMat.color
        .copy(COLOR_CYAN)
        .lerp(COLOR_CRIMSON, beamUniforms.uAlert.value);
      coreHaloMat.color.copy(coreMat.color);
      coreHalo.scale.setScalar(
        1 + Math.sin(tSec * 3.2) * 0.1 + motionEnergy * 0.35,
      );

      // Update 3D Target Lock Reticle
      const hasRangeTarget =
        isActive &&
        tel?.distanceCm !== null &&
        tel?.distanceCm !== undefined &&
        (tel?.targetConfidence ?? 0) > 0.14;
      const hasCwTarget =
        isActive && tel?.mode === 'CW_DOPPLER' && motionEnergy > 0.2;

      if (hasRangeTarget || hasCwTarget) {
        targetGroup.visible = true;
        const desiredRadius =
          hasRangeTarget && tel?.distanceCm != null
            ? rangeCmToWorldRadius(tel.distanceCm)
            : rangeCmToWorldRadius(40 + (1 - Math.min(1, motionEnergy)) * 130);
        smoothTargetRadius += (desiredRadius - smoothTargetRadius) * 0.22;

        // Track target gently along front-facing sector or pointer azimuth
        if (pointerActive) {
          targetAzimuth = Math.atan2(pointerWorldZ, pointerWorldX);
        } else {
          // Gentle slow arc scan in front hemisphere (+Z) so target motion path paints cleanly across the radar
          targetAzimuth = Math.PI * 0.5 + Math.sin(tSec * 0.65) * 0.75;
        }

        const tx = Math.cos(targetAzimuth) * smoothTargetRadius;
        const tz = Math.sin(targetAzimuth) * smoothTargetRadius;
        targetGroup.position.set(tx, 0, tz);

        reticleOuter.rotation.z = tSec * 1.8;
        reticleInner.rotation.z = -tSec * 2.6;
        const pulse = 1 + Math.sin(tSec * 7.5) * 0.14;
        reticleOuter.scale.setScalar(pulse);

        const velMps = (tel?.velocityCms ?? 0) / 100;
        const sign = velMps >= 0 ? '+' : '';
        const labelText =
          tel?.mode === 'FMCW_CHIRP' && tel.distanceCm !== null
            ? `${tel.distanceCm.toFixed(1)} cm | ${sign}${velMps.toFixed(2)} m/s`
            : `LOCK | ${sign}${velMps.toFixed(2)} m/s`;
        updateTargetTag(labelText, tel?.status === 'MOTION DETECTED');
      } else {
        targetGroup.visible = false;
      }

      // Exponential 3-second phosphor persistence decay factor
      const decayFactor = Math.exp(-dt / 1.05);

      // Update Persistent Phosphor Echo Trail + Thermal Heatmap Radial Terrain
      for (let r = 0; r < RINGS; r++) {
        const rNorm = r / (RINGS - 1);
        const worldR = INNER_RADIUS + rNorm * (MAX_RADIUS - INNER_RADIUS);
        const profIdx = Math.min(
          RANGE_PROFILE_BINS - 1,
          Math.round(rNorm * (RANGE_PROFILE_BINS - 1)),
        );
        const binEnergy = isActive && rangeProfile ? rangeProfile[profIdx] : 0;

        // Gaussian target ring boost when locked
        const targetRingDist = targetGroup.visible
          ? Math.abs(worldR - smoothTargetRadius)
          : 99;
        const targetRingBoost =
          targetGroup.visible && targetRingDist < 1.15
            ? Math.exp(-(targetRingDist * targetRingDist) / 0.36) * 0.75
            : 0;

        for (let s = 0; s < SECTORS; s++) {
          const idx = r * SECTORS + s;
          const v3 = idx * 3;
          const angle = vertexAngle[idx];

          let dAngle = beamWorldAngle - angle;
          if (dAngle < 0) dAngle += Math.PI * 2;
          const sweepHit = dAngle < 0.35 ? Math.pow(1 - dAngle / 0.35, 1.5) : 0;
          const sweepProximity =
            dAngle < 1.1 ? Math.pow(1 - dAngle / 1.1, 2.2) : 0;

          // Decay existing phosphor heat (~3s persistence)
          let heat = phosphorHeat[idx] * decayFactor;

          // Inject new reflection heat when sweep passes or around live target lock
          if (isActive) {
            const sweepInjection = binEnergy * (0.28 + sweepHit * 0.95);
            let targetInjection = 0;
            if (targetGroup.visible && targetRingBoost > 0.05) {
              let td = Math.abs(angle - targetAzimuth);
              if (td > Math.PI) td = Math.PI * 2 - td;
              if (td < 0.38) {
                targetInjection =
                  targetRingBoost * Math.exp(-(td * td) / 0.045) * 0.9;
              }
            }
            heat = Math.min(1.0, Math.max(heat, sweepInjection, targetInjection));
          }

          let pointerBump = 0;
          if (pointerActive) {
            const px = vertexCos[idx] * worldR - pointerWorldX;
            const pz = vertexSin[idx] * worldR - pointerWorldZ;
            const pDistSq = px * px + pz * pz;
            pointerBump = Math.exp(-pDistSq / 2.2);
            heat = Math.min(1.0, Math.max(heat, pointerBump * 0.95));
          }

          phosphorHeat[idx] = heat;

          const ambientWave =
            Math.sin(worldR * 0.85 - tSec * 2.0 + angle * 2.0) * 0.055 +
            Math.cos(worldR * 1.4 + tSec * 1.2) * 0.035;

          const elevation =
            ambientWave * (isActive ? 1.15 : 0.65) +
            heat * 1.75 +
            binEnergy * sweepProximity * 0.85 +
            pointerBump * 1.1;

          wavePositions[v3 + 1] = elevation;

          if (!isActive) {
            tempColor
              .copy(COLOR_VOID)
              .lerp(COLOR_CYAN, 0.22 + sweepProximity * 0.42);
          } else {
            applyThermalColor(
              tempColor,
              Math.max(heat, binEnergy * 0.7),
              0.24 + sweepProximity * 0.4,
            );
          }

          waveColors[v3] = tempColor.r;
          waveColors[v3 + 1] = tempColor.g;
          waveColors[v3 + 2] = tempColor.b;
        }
      }

      wavePosAttr.needsUpdate = true;
      waveColAttr.needsUpdate = true;

      // -----------------------------------------------------------------------
      // Update Curved Vertical 3D Time-Range Waterfall Wall Behind Radar Disc
      // -----------------------------------------------------------------------
      wallTick++;
      if (wallTick % 2 === 0) {
        // Scroll time rows upward (row 0 = newest, row WALL_ROWS-1 = oldest)
        for (let r = WALL_ROWS - 1; r > 0; r--) {
          const dst = r * WALL_COLS;
          const src = (r - 1) * WALL_COLS;
          for (let c = 0; c < WALL_COLS; c++) {
            wallHistory[dst + c] = wallHistory[src + c] * 0.985;
          }
        }
        for (let c = 0; c < WALL_COLS; c++) {
          wallHistory[c] = isActive && rangeProfile ? rangeProfile[c] : 0;
        }
      }

      for (let r = 0; r < WALL_ROWS; r++) {
        const rNorm = r / (WALL_ROWS - 1);
        const y = 0.2 + rNorm * WALL_HEIGHT;
        const fade = Math.pow(1 - rNorm * 0.72, 1.1);

        for (let c = 0; c < WALL_COLS; c++) {
          const idx = r * WALL_COLS + c;
          const v3 = idx * 3;
          const cNorm = c / (WALL_COLS - 1);
          const angle =
            wallAngleStart + cNorm * (wallAngleEnd - wallAngleStart);
          const val = wallHistory[idx];

          // Protrude forward toward radar center on strong reflections
          const rad = WALL_RADIUS - val * 1.45;
          wallPositions[v3] = Math.cos(angle) * rad;
          wallPositions[v3 + 1] = y;
          wallPositions[v3 + 2] = Math.sin(angle) * rad;

          applyThermalColor(tempColor, val, isActive ? 0.25 : 0.14);
          wallColors[v3] = tempColor.r * fade;
          wallColors[v3 + 1] = tempColor.g * fade;
          wallColors[v3 + 2] = tempColor.b * fade;
        }
      }

      wallPosAttr.needsUpdate = true;
      wallColAttr.needsUpdate = true;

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
      tagTex.dispose();
      (tagSprite.material as THREE.Material).dispose();
      labelSprites.forEach((sp) => {
        sp.material.map?.dispose();
        sp.material.dispose();
      });
      gridGroup.traverse((obj) => {
        if (obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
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
      reticleOuterGeo.dispose();
      reticleOuterMat.dispose();
      reticleInnerGeo.dispose();
      reticleInnerMat.dispose();
      laserLineGeo.dispose();
      laserLineMat.dispose();
      beaconOrb.geometry.dispose();
      (beaconOrb.material as THREE.Material).dispose();
      wallGeo.dispose();
      (wallMesh.material as THREE.Material).dispose();
      (wallLines.material as THREE.Material).dispose();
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
