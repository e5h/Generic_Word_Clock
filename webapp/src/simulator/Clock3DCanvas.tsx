import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { computeCellCenterMm } from "../openscad/scadGenerator";
import type { CommittedLedFrame } from "../types/clockHost";
import type { ConfirmedClockDesign, FaceGeometryMetrics } from "../types/studio";
import { ensureStencilFontLoaded } from "./fontLoader";

export type ClockMeshViewMode = "fast_stencil" | "openscad_stl";

export interface Clock3DCanvasProps {
  design: ConfirmedClockDesign;
  ledFrame: CommittedLedFrame;
  roomAmbientPct: number;
  meshMode: ClockMeshViewMode;
  resetCameraNonce: number;
}

export const STENCIL_TEX_SIZE = 2048;

export function computeStencilTextureDimensions(
  geometry: Pick<FaceGeometryMetrics, "bodyWidthXMm" | "bodyHeightZMm">,
  maxTexSize = STENCIL_TEX_SIZE,
): { widthPx: number; heightPx: number; pxPerMm: number } {
  const maxBodyMm = Math.max(geometry.bodyWidthXMm, geometry.bodyHeightZMm);
  const widthPx = Math.max(
    256,
    Math.round(maxTexSize * (geometry.bodyWidthXMm / maxBodyMm)),
  );
  const heightPx = Math.max(
    256,
    Math.round(maxTexSize * (geometry.bodyHeightZMm / maxBodyMm)),
  );
  const pxPerMm = widthPx / geometry.bodyWidthXMm;
  return { widthPx, heightPx, pxPerMm };
}

/**
 * Computes Three.js world-space `(x, y, z)` coordinates for 1-based `(row1, col1)`
 * after applying `clockRoot.rotation.x = -Math.PI / 2` to OpenSCAD millimeter coordinates.
 */
export function computeThreeWorldCellCenter(
  geometry: FaceGeometryMetrics,
  row1: number,
  col1: number,
  depthYMm = 2.2,
): THREE.Vector3 {
  const scad = computeCellCenterMm(geometry, row1, col1, depthYMm);
  const root = new THREE.Group();
  root.rotation.x = -Math.PI / 2;
  root.updateMatrixWorld(true);
  return new THREE.Vector3(scad.xMm, scad.yMm, scad.zMm).applyMatrix4(root.matrixWorld);
}

function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.map) std.map.dispose();
        if (std.alphaMap) std.alphaMap.dispose();
        m.dispose();
      }
    }
  });
}

function buildStencilFaceplateCanvas(
  design: ConfirmedClockDesign,
  resolvedFontFamily: string,
): HTMLCanvasElement {
  const { layout, geometry, font } = design;
  const { widthPx, heightPx, pxPerMm } = computeStencilTextureDimensions(geometry);
  const pxPerMmY = heightPx / geometry.bodyHeightZMm;

  const canvas = document.createElement("canvas");
  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return canvas;
  }

  // Matte dark charcoal PLA front surface
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "#171c24";
  ctx.fillRect(0, 0, widthPx, heightPx);

  // Subtle 3D-printed top-layer diagonal extrusion sheen texture
  ctx.strokeStyle = "rgba(255, 255, 255, 0.018)";
  ctx.lineWidth = 1.5;
  const spanPx = Math.max(widthPx, heightPx);
  for (let d = -spanPx; d < spanPx * 2; d += 14) {
    ctx.beginPath();
    ctx.moveTo(d, 0);
    ctx.lineTo(d + heightPx, heightPx);
    ctx.stroke();
  }

  // Alpha-punch every character cutout aligned 1:1 with `computeCellCenterMm` using uniform `pxPerMm`
  const effectiveGlyphMm = Math.min(font.fontSizeMm, geometry.charBoundBoxMm - 2.0);
  // OpenSCAD `text(size=S)` specifies cap height; CSS font-size em-box is ~1.28x cap height.
  const glyphPx = Math.round(effectiveGlyphMm * 1.28 * pxPerMm);
  const cavityW = geometry.charBoundBoxMm * pxPerMm;
  const cavityH = geometry.charBoundBoxMm * pxPerMm;

  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${glyphPx}px "${resolvedFontFamily}", "Secrets Stencil", monospace`;

  for (let r0 = 0; r0 < layout.height; r0++) {
    const rowStr = layout.rows[r0] ?? "";
    for (let c0 = 0; c0 < layout.width; c0++) {
      const ch = rowStr[c0] ?? " ";
      if (!ch || ch === " ") continue;
      const center = computeCellCenterMm(geometry, r0 + 1, c0 + 1, 0);
      const cx = (center.xMm + geometry.bodyWidthXMm / 2) * pxPerMm;
      const cy = (geometry.bodyHeightZMm / 2 - center.zMm) * pxPerMmY;

      ctx.save();
      ctx.beginPath();
      ctx.rect(cx - cavityW * 0.48, cy - cavityH * 0.48, cavityW * 0.96, cavityH * 0.96);
      ctx.clip();
      ctx.fillText(ch, cx, cy + glyphPx * 0.03);
      ctx.restore();
    }
  }

  ctx.globalCompositeOperation = "source-over";
  return canvas;
}

function buildFastStencilBodyGroup(
  design: ConfirmedClockDesign,
  faceTexture: THREE.CanvasTexture,
  plaMaterial: THREE.MeshStandardMaterial,
): THREE.Group {
  const { geometry } = design;
  const group = new THREE.Group();

  const W = geometry.bodyWidthXMm;
  const H = geometry.bodyHeightZMm;
  const D = geometry.bodyThicknessYMm;
  const DW = geometry.dividerWidthXMm;
  const DH = geometry.dividerHeightZMm;
  const wallT = geometry.dividerWallThicknessMm;
  const bezelX = Math.max(2.0, (W - DW) / 2);
  const bezelZ = Math.max(2.0, (H - DH) / 2);

  // 1. Alpha-punched front stencil faceplate at Y = 0 (facing -Y in OpenSCAD space -> +Z in Three.js)
  const frontMat = new THREE.MeshStandardMaterial({
    map: faceTexture,
    transparent: true,
    alphaTest: 0.35,
    roughness: 0.72,
    metalness: 0.08,
    side: THREE.DoubleSide,
  });
  const frontGeo = new THREE.PlaneGeometry(W, H);
  // Rotate PlaneGeometry into OpenSCAD X-Z plane facing -Y (`rotation.x = +Math.PI / 2`)
  frontGeo.rotateX(Math.PI / 2);
  const frontPlate = new THREE.Mesh(frontGeo, frontMat);
  frontPlate.position.set(0, 0.05, 0);
  group.add(frontPlate);

  // Second inner stencil layer at Y = 1.6 mm to give visible 2 mm stencil thickness when orbiting!
  const innerStencilMat = new THREE.MeshStandardMaterial({
    map: faceTexture,
    color: new THREE.Color(0x0c0f15),
    transparent: true,
    alphaTest: 0.35,
    roughness: 0.88,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  const innerPlate = new THREE.Mesh(frontGeo.clone(), innerStencilMat);
  innerPlate.position.set(0, 1.35, 0);
  group.add(innerPlate);

  // 2. Solid 3D outer bezel enclosure blocks around the divider perimeter (Y = 0.06 .. D)
  const sideDepth = D - 0.06;
  const midY = 0.06 + sideDepth / 2;

  const leftBezel = new THREE.Mesh(new THREE.BoxGeometry(bezelX, sideDepth, H), plaMaterial);
  leftBezel.position.set(-W / 2 + bezelX / 2, midY, 0);
  group.add(leftBezel);

  const rightBezel = new THREE.Mesh(new THREE.BoxGeometry(bezelX, sideDepth, H), plaMaterial);
  rightBezel.position.set(W / 2 - bezelX / 2, midY, 0);
  group.add(rightBezel);

  const topBezel = new THREE.Mesh(
    new THREE.BoxGeometry(W - 2 * bezelX, sideDepth, bezelZ),
    plaMaterial,
  );
  topBezel.position.set(0, midY, H / 2 - bezelZ / 2);
  group.add(topBezel);

  const bottomBezel = new THREE.Mesh(
    new THREE.BoxGeometry(W - 2 * bezelX, sideDepth, bezelZ),
    plaMaterial,
  );
  bottomBezel.position.set(0, midY, -H / 2 + bezelZ / 2);
  group.add(bottomBezel);

  // Rear backplate behind LED PCB at Y = D - 0.8 mm
  const backPlate = new THREE.Mesh(new THREE.BoxGeometry(W, 1.2, H), plaMaterial);
  backPlate.position.set(0, D - 0.6, 0);
  group.add(backPlate);

  // 3. Internal 2.0 mm light-isolation baffle grid walls (Y = 0.2 .. D - 1.2)
  const baffleDepth = D - 1.5;
  const baffleMidY = 0.2 + baffleDepth / 2;
  const baffleMat = new THREE.MeshStandardMaterial({
    color: 0x0d1118,
    roughness: 0.9,
    metalness: 0.04,
  });

  const vWallGeo = new THREE.BoxGeometry(wallT, baffleDepth, DH);
  for (let c = 0; c <= geometry.widthCells; c++) {
    const wallX = -DW / 2 + c * geometry.charSpacingMm + wallT / 2;
    const wall = new THREE.Mesh(vWallGeo, baffleMat);
    wall.position.set(wallX, baffleMidY, 0);
    group.add(wall);
  }

  const hWallGeo = new THREE.BoxGeometry(DW, baffleDepth, wallT);
  for (let r = 0; r <= geometry.heightCells; r++) {
    const wallZ = -DH / 2 + r * geometry.charSpacingMm + wallT / 2;
    const wall = new THREE.Mesh(hWallGeo, baffleMat);
    wall.position.set(0, baffleMidY, wallZ);
    group.add(wall);
  }

  return group;
}

interface SceneHandles {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  clockRoot: THREE.Group;
  bodyHolder: THREE.Group;
  ledsHolder: THREE.Group;
  ambientLight: THREE.AmbientLight;
  keyLight: THREE.DirectionalLight;
  rimLight: THREE.DirectionalLight;
  ledMaterials: Map<number, THREE.MeshBasicMaterial>;
  renderOnce: () => void;
}

export function computeThreeLinearChannelFromHardwarePwm(pwm: number, raw: number): number {
  return pwm <= 0 ? 0 : Math.min(1, Math.max((raw / 255) * 0.025, pwm / 255));
}

function applyFrameColorsToMaterials(
  ledMaterials: Map<number, THREE.MeshBasicMaterial>,
  frame: CommittedLedFrame,
  roomAmbientPct: number,
): void {
  // Subtle frosted inner well visibility under daylight when an LED is unlit.
  const ambientNorm = (Math.max(10, Math.min(100, roomAmbientPct)) - 10) / 90;
  const unlitShade = 0.045 + ambientNorm * 0.065;

  for (const [pixelIdx, mat] of ledMaterials.entries()) {
    if (pixelIdx < 0 || pixelIdx >= frame.ledCount) {
      mat.color.setRGB(unlitShade, unlitShade * 1.03, unlitShade * 1.08);
      continue;
    }

    const base = pixelIdx * 3;
    const rawR = frame.rawRgb[base] ?? 0;
    const rawG = frame.rawRgb[base + 1] ?? 0;
    const rawB = frame.rawRgb[base + 2] ?? 0;
    const gammaR = frame.gammaRgb[base] ?? 0;
    const gammaG = frame.gammaRgb[base + 1] ?? 0;
    const gammaB = frame.gammaRgb[base + 2] ?? 0;
    const effPct = frame.effectivePct[pixelIdx] ?? 0;

    const isLit =
      effPct > 0 &&
      (rawR > 0 || rawG > 0 || rawB > 0) &&
      (gammaR > 0 || gammaG > 0 || gammaB > 0);

    if (!isLit) {
      mat.color.setRGB(unlitShade, unlitShade * 1.03, unlitShade * 1.08);
      continue;
    }

    // Drive Three.js linear RGB directly from rgb_rmt.c gamma=2.0 PWM output (0..255)
    // so SRGBColorSpace (lin^(1/2.2)) renders true WS2812B brightness steps and hues.
    const lin = computeThreeLinearChannelFromHardwarePwm;
    mat.color.setRGB(lin(gammaR, rawR), lin(gammaG, rawG), lin(gammaB, rawB));
  }
}

export function Clock3DCanvas({
  design,
  ledFrame,
  roomAmbientPct,
  meshMode,
  resetCameraNonce,
}: Clock3DCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const handlesRef = useRef<SceneHandles | null>(null);
  const latestFrameRef = useRef<CommittedLedFrame>(ledFrame);
  latestFrameRef.current = ledFrame;
  const latestAmbientRef = useRef<number>(roomAmbientPct);
  latestAmbientRef.current = roomAmbientPct;

  // 1. Initialize WebGLRenderer, Camera, Lights, and OrbitControls once on mount.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = Math.max(320, container.clientWidth || 640);
    const height = Math.max(320, container.clientHeight || 460);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x070b13, 1);

    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, width / height, 5, 2500);
    camera.position.set(0, 8, 345);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 120;
    controls.maxDistance = 850;
    controls.target.set(0, 0, -5);
    controls.update();

    const ambientLight = new THREE.AmbientLight(0xdbeafe, 0.85);
    scene.add(ambientLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    keyLight.position.set(140, 210, 280);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
    rimLight.position.set(-190, -120, 140);
    scene.add(rimLight);

    // OpenSCAD -> Three.js orientation:
    // `rotation.x = -Math.PI / 2` maps:
    //   X_scad (-W/2..+W/2) -> +X_three (left-to-right columns)
    //   Z_scad (+H/2..-H/2) -> +Y_three (top-to-bottom rows)
    //   Y_scad (0..15 mm)   -> -Z_three (front stencil plate at Z=0 facing camera!)
    const clockRoot = new THREE.Group();
    clockRoot.rotation.x = -Math.PI / 2;
    scene.add(clockRoot);

    const bodyHolder = new THREE.Group();
    const ledsHolder = new THREE.Group();
    clockRoot.add(bodyHolder);
    clockRoot.add(ledsHolder);

    let animPending = false;
    let rafId = 0;
    let disposed = false;
    const renderOnce = () => {
      if (disposed || animPending) return;
      animPending = true;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        animPending = false;
        if (disposed) return;
        controls.update();
        renderer.render(scene, camera);
      });
    };

    controls.addEventListener("change", renderOnce);

    const resizeObserver = new ResizeObserver((entries) => {
      if (disposed) return;
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width < 20 || rect.height < 20) return;
      camera.aspect = rect.width / rect.height;
      camera.updateProjectionMatrix();
      renderer.setSize(rect.width, rect.height);
      renderOnce();
    });
    resizeObserver.observe(container);

    handlesRef.current = {
      renderer,
      scene,
      camera,
      controls,
      clockRoot,
      bodyHolder,
      ledsHolder,
      ambientLight,
      keyLight,
      rimLight,
      ledMaterials: new Map(),
      renderOnce,
    };

    renderOnce();

    return () => {
      disposed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      resizeObserver.disconnect();
      controls.removeEventListener("change", renderOnce);
      controls.dispose();
      disposeObject3D(clockRoot);
      renderer.dispose();
      handlesRef.current = null;
    };
  }, []);

  // 2. Reset camera framing when requested or when clock outer dimensions scale significantly.
  useEffect(() => {
    const h = handlesRef.current;
    if (!h) return;
    const maxSpan = Math.max(design.geometry.bodyWidthXMm, design.geometry.bodyHeightZMm);
    const idealDist = Math.max(280, maxSpan * 1.78);
    h.camera.position.set(0, 6, idealDist);
    h.controls.target.set(0, 0, -6);
    h.controls.update();
    h.renderOnce();
  }, [resetCameraNonce, design.geometry.bodyWidthXMm, design.geometry.bodyHeightZMm]);

  // 3. Rebuild 3D clock body & per-cell LED diffuser tiles when design or meshMode changes.
  useEffect(() => {
    const h = handlesRef.current;
    if (!h) return;

    let cancelled = false;

    const rebuildGeometry = async () => {
      const resolvedFont = await ensureStencilFontLoaded(design.font);
      if (cancelled || !handlesRef.current) return;

      disposeObject3D(h.bodyHolder);
      h.bodyHolder.clear();
      disposeObject3D(h.ledsHolder);
      h.ledsHolder.clear();
      h.ledMaterials.clear();

      const plaMaterial = new THREE.MeshStandardMaterial({
        color: 0x161b23,
        roughness: 0.74,
        metalness: 0.09,
      });

      const useStl =
        meshMode === "openscad_stl" &&
        design.customBodyStlBytes !== null &&
        design.customBodyStlBytes.byteLength > 84;

      if (useStl && design.customBodyStlBytes) {
        const loader = new STLLoader();
        const copy = new Uint8Array(design.customBodyStlBytes.byteLength);
        copy.set(design.customBodyStlBytes);
        const stlGeo = loader.parse(copy.buffer);
        stlGeo.computeVertexNormals();
        const stlMesh = new THREE.Mesh(stlGeo, plaMaterial);
        h.bodyHolder.add(stlMesh);

        // Rear backplate behind the open rear baffle wells so light does not leak backward
        const backPlate = new THREE.Mesh(
          new THREE.BoxGeometry(
            design.geometry.bodyWidthXMm - 2,
            1.0,
            design.geometry.bodyHeightZMm - 2,
          ),
          plaMaterial,
        );
        backPlate.position.set(0, design.geometry.bodyThicknessYMm - 0.5, 0);
        h.bodyHolder.add(backPlate);
      } else {
        const stencilCanvas = buildStencilFaceplateCanvas(design, resolvedFont);
        const faceTex = new THREE.CanvasTexture(stencilCanvas);
        faceTex.colorSpace = THREE.SRGBColorSpace;
        faceTex.anisotropy = Math.min(
          8,
          h.renderer.capabilities.getMaxAnisotropy(),
        );
        faceTex.needsUpdate = true;

        const fastBody = buildFastStencilBodyGroup(design, faceTex, plaMaterial);
        h.bodyHolder.add(fastBody);
      }

      // Build individual glowing diffuser tiles inside each baffle cavity at Y = 2.4 mm
      // (directly behind the 2.0 mm stencil front plate in both Fast Stencil and Custom_Body.stl!).
      const tileSize = design.geometry.charBoundBoxMm - 0.25;
      const tileDepthY = useStl ? 2.45 : 2.2;
      const sharedTileGeo = new THREE.PlaneGeometry(tileSize, tileSize);
      sharedTileGeo.rotateX(Math.PI / 2);

      for (let r1 = 1; r1 <= design.layout.height; r1++) {
        for (let c1 = 1; c1 <= design.layout.width; c1++) {
          const pixelIdx = design.pixelMap.gridToPixel0[r1 - 1]?.[c1 - 1] ?? -1;
          const mat = new THREE.MeshBasicMaterial({
            color: 0x10151e,
            side: THREE.DoubleSide,
          });
          const tile = new THREE.Mesh(sharedTileGeo, mat);
          const center = computeCellCenterMm(design.geometry, r1, c1, tileDepthY);
          tile.position.set(center.xMm, center.yMm, center.zMm);
          h.ledsHolder.add(tile);
          if (pixelIdx >= 0) {
            h.ledMaterials.set(pixelIdx, mat);
          }
        }
      }

      applyFrameColorsToMaterials(
        h.ledMaterials,
        latestFrameRef.current,
        latestAmbientRef.current,
      );
      h.renderOnce();
    };

    void rebuildGeometry();

    return () => {
      cancelled = true;
    };
  }, [design, meshMode]);

  // 4. Update room illumination & LED glow on roomAmbientPct or ledFrame updates.
  useEffect(() => {
    const h = handlesRef.current;
    if (!h) return;

    const norm = (Math.max(10, Math.min(100, roomAmbientPct)) - 10) / 90;
    h.ambientLight.intensity = 0.22 + norm * 1.05;
    h.keyLight.intensity = 0.35 + norm * 1.65;
    h.rimLight.intensity = 0.2 + norm * 0.45;

    const bgR = Math.round(5 + norm * 12);
    const bgG = Math.round(8 + norm * 17);
    const bgB = Math.round(15 + norm * 28);
    h.renderer.setClearColor((bgR << 16) | (bgG << 8) | bgB, 1);

    applyFrameColorsToMaterials(h.ledMaterials, ledFrame, roomAmbientPct);
    h.renderOnce();
  }, [ledFrame, roomAmbientPct]);

  return (
    <div
      ref={containerRef}
      className="clock-3d-viewport"
      data-testid="clock-3d-viewport"
      aria-label="Interactive 3D Lit Word Clock Preview"
    />
  );
}
