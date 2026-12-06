import * as THREE from 'three';
import {
  AppearanceMode,
  RenderMode,
  VFXParticles,
  vfxStore,
  type EmitCallbackSettings,
} from 'wawa-vfx-vanilla';

/**
 * The two particle effects the race uses.
 *
 * `wawa-vfx-vanilla` supplies the instanced billboard renderer and the fixed
 * particle pools. Impact sparks are additive streaks stretched along their
 * velocity. Tyre smoke is a soft, normally blended billboard that grows and
 * fades, so it reads as a drifting cloud rather than a glow. They need separate
 * pools because blending and render mode are per-material.
 */

/** Hard cap on live sparks. A hard hit peaks well below this. */
const MAX_SPARKS = 420;
/** Hard cap on live smoke puffs. A long drift peaks well below this. */
const MAX_SMOKE = 220;

const SPARK_GRAVITY = -5.2;
/** Smoke rises as it spreads, so positive gravity lifts it. */
const SMOKE_GRAVITY = 0.7;

/** Hot core through orange to a dull ember, with a matching tail colour. */
const IMPACT_COLORS = [
  { start: '#fff4d6', end: '#ffb347' },
  { start: '#ffd27a', end: '#ff7a1a' },
  { start: '#ff9a3c', end: '#ff3b0a' },
] as const;

/** Light grey that cools to a darker shade as the puff fades out. */
const SMOKE_COLORS = [
  { start: '#f4f6f8', end: '#c4cad0' },
  { start: '#e6eaee', end: '#aeb5bc' },
] as const;

const random = Math.random;
const IMPACT_SPEED: readonly [number, number] = [1.6, 5];
const SMOKE_SPEED: readonly [number, number] = [0.5, 1.5];

let systemCount = 0;

/** Deterministic value noise, so the built smoke texture is always the same. */
function valueNoise(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const hash = (px: number, py: number): number => {
    const value = Math.sin(px * 127.1 + py * 311.7) * 43758.5453;
    return value - Math.floor(value);
  };
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

function makeTexture(
  size: number,
  alpha: (x: number, y: number) => number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4;
      data[offset] = 255;
      data[offset + 1] = 255;
      data[offset + 2] = 255;
      data[offset + 3] = Math.round(Math.min(1, Math.max(0, alpha(x, y))) * 255);
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

/** A soft round point sprite, stretched into a streak by the spark renderer. */
function glowTexture(): THREE.DataTexture {
  const size = 32;
  return makeTexture(size, (x, y) => {
    const dx = (x + 0.5) / size - 0.5;
    const dy = (y + 0.5) / size - 0.5;
    const distance = Math.min(1, Math.hypot(dx, dy) * 2);
    return (1 - distance) ** 2;
  });
}

/**
 * A torn, cloudy disc for smoke. Layered value noise breaks up the round edge
 * so a puff reads as vapour instead of a bubble.
 */
function puffTexture(): THREE.DataTexture {
  const size = 64;
  return makeTexture(size, (x, y) => {
    const u = (x + 0.5) / size;
    const v = (y + 0.5) / size;
    const dx = u - 0.5;
    const dy = v - 0.5;
    const distance = Math.min(1, Math.hypot(dx, dy) * 2);
    const noise =
      0.5 * valueNoise(u * 3, v * 3) +
      0.3 * valueNoise(u * 6 + 11, v * 6 + 7) +
      0.2 * valueNoise(u * 12 + 23, v * 12 + 31);
    return (1 - distance) ** 2 * (0.4 + 1.05 * noise);
  });
}

export interface VfxSystem {
  /** Throw `count` sparks from an impact, biased away from `normal`. */
  burst: (position: THREE.Vector3, normal: THREE.Vector3, count: number) => void;
  /** Puff smoke from a tyre sliding along the deck. */
  smoke: (position: THREE.Vector3, direction: THREE.Vector3, count: number) => void;
  /** Advance every live particle. */
  update: (delta: number) => void;
  /** Forget every particle, for a restart or a circuit swap. */
  clear: () => void;
  dispose: () => void;
  /** Live particle count across both pools, used by tests. */
  readonly live: number;
}

export function createVfxSystem(scene: THREE.Scene): VfxSystem {
  const id = (systemCount += 1);
  const sparkTexture = glowTexture();
  const smokeTexture = puffTexture();

  const sparkName = `sparks-${id}`;
  const sparks = new VFXParticles(
    sparkName,
    {
      nbParticles: MAX_SPARKS,
      gravity: [0, SPARK_GRAVITY, 0],
      renderMode: RenderMode.StretchBillboard,
      stretchScale: 0.1,
      intensity: 1.8,
      appearance: AppearanceMode.Circular,
      easeFunction: 'easeLinear',
      fadeAlpha: [0.01, 0.78],
      fadeSize: [0.01, 0.9],
      blendingMode: THREE.AdditiveBlending,
      depthTest: true,
      frustumCulled: false,
      side: THREE.DoubleSide,
    },
    undefined,
    sparkTexture,
  );
  const sparkMesh = sparks.getMesh();
  sparkMesh.name = 'sparks';
  scene.add(sparkMesh);

  const smokeName = `smoke-${id}`;
  const smoke = new VFXParticles(
    smokeName,
    {
      nbParticles: MAX_SMOKE,
      gravity: [0, SMOKE_GRAVITY, 0],
      renderMode: RenderMode.Billboard,
      intensity: 1,
      appearance: AppearanceMode.Circular,
      easeFunction: 'easeLinear',
      // Fade in quickly, then out over the last third of the puff's life.
      fadeAlpha: [0.1, 0.75],
      // Grow from nothing over the first third, then shrink away at the end.
      fadeSize: [0.4, 0.95],
      blendingMode: THREE.NormalBlending,
      depthTest: true,
      frustumCulled: false,
      side: THREE.DoubleSide,
    },
    undefined,
    smokeTexture,
  );
  const smokeMesh = smoke.getMesh();
  smokeMesh.name = 'tyre-smoke';
  scene.add(smokeMesh);

  let elapsed = 0;

  const lifetimeAttribute = (
    mesh: THREE.InstancedMesh,
  ): THREE.InstancedBufferAttribute =>
    mesh.geometry.getAttribute(
      'instanceLifetime',
    ) as THREE.InstancedBufferAttribute;
  const sparkLifetimeAttribute = lifetimeAttribute(sparkMesh);
  const smokeLifetimeAttribute = lifetimeAttribute(smokeMesh);
  const sparkLifetimes = sparkLifetimeAttribute.array as Float32Array;
  const smokeLifetimes = smokeLifetimeAttribute.array as Float32Array;

  const emit = (
    name: string,
    count: number,
    make: () => EmitCallbackSettings,
  ): void => {
    if (count <= 0) {
      return;
    }
    // Read the store at emit time: each pool registers its emitter at
    // construction, and the latest state holds both.
    vfxStore.getState().emit(name, count, make);
  };

  const burst = (
    position: THREE.Vector3,
    normal: THREE.Vector3,
    count: number,
  ): void => {
    emit(sparkName, count, () => {
      // A random direction in the hemisphere the surface throws sparks into.
      let dx = normal.x + (random() - 0.5) * 1.8;
      let dy = normal.y + (random() - 0.5) * 1.4 + 0.6;
      let dz = normal.z + (random() - 0.5) * 1.8;
      const length = Math.hypot(dx, dy, dz) || 1;
      dx /= length;
      dy /= length;
      dz /= length;
      const speed =
        IMPACT_SPEED[0] + random() * (IMPACT_SPEED[1] - IMPACT_SPEED[0]);
      const size = 0.26 + random() * 0.26;
      const color = IMPACT_COLORS[Math.floor(random() * IMPACT_COLORS.length)]!;
      return {
        position: [
          position.x + (random() - 0.5) * 0.12,
          position.y + (random() - 0.5) * 0.12,
          position.z + (random() - 0.5) * 0.12,
        ],
        direction: [dx, dy, dz],
        scale: [size, size, size],
        rotation: [0, 0, 0],
        rotationSpeed: [0, 0, 0],
        lifetime: [elapsed, 0.22 + random() * 0.36],
        colorStart: color.start,
        colorEnd: color.end,
        speed: [speed],
      };
    });
  };

  const puff = (
    position: THREE.Vector3,
    direction: THREE.Vector3,
    count: number,
  ): void => {
    emit(smokeName, count, () => {
      // Smoke leaves the tyre sideways and lifts as it slows.
      const dx = direction.x + (random() - 0.5) * 1.1;
      const dy = direction.y + random() * 0.7 + 0.3;
      const dz = direction.z + (random() - 0.5) * 1.1;
      const length = Math.hypot(dx, dy, dz) || 1;
      const speed =
        SMOKE_SPEED[0] + random() * (SMOKE_SPEED[1] - SMOKE_SPEED[0]);
      // Start small; the pool grows each puff toward its full size.
      const size = 1.8 + random() * 1.5;
      const color =
        SMOKE_COLORS[Math.floor(random() * SMOKE_COLORS.length)]!;
      return {
        position: [
          position.x - direction.x * 0.1 + (random() - 0.5) * 0.16,
          position.y + 0.1 + random() * 0.12,
          position.z - direction.z * 0.1 + (random() - 0.5) * 0.16,
        ],
        direction: [dx / length, dy / length, dz / length],
        scale: [size, size, size],
        rotation: [0, 0, random() * Math.PI * 2],
        rotationSpeed: [0, 0, (random() - 0.5) * 1.6],
        lifetime: [elapsed, 0.9 + random() * 0.5],
        colorStart: color.start,
        colorEnd: color.end,
        speed: [speed],
      };
    });
  };

  const update = (delta: number): void => {
    if (delta <= 0) {
      return;
    }
    elapsed += delta;
    sparks.update(elapsed);
    smoke.update(elapsed);
  };

  const retire = (values: Float32Array, capacity: number): void => {
    // Retire every slot beyond the current clock, so the shader discards it.
    for (let index = 0; index < capacity; index += 1) {
      values[index * 2] = elapsed + 1000;
      values[index * 2 + 1] = 0;
    }
  };

  const clear = (): void => {
    retire(sparkLifetimes, MAX_SPARKS);
    retire(smokeLifetimes, MAX_SMOKE);
    sparkLifetimeAttribute.needsUpdate = true;
    smokeLifetimeAttribute.needsUpdate = true;
  };

  const dispose = (): void => {
    scene.remove(sparkMesh);
    scene.remove(smokeMesh);
    sparks.dispose();
    smoke.dispose();
    sparkTexture.dispose();
    smokeTexture.dispose();
  };

  const countLive = (values: Float32Array, capacity: number): number => {
    let alive = 0;
    for (let index = 0; index < capacity; index += 1) {
      const start = values[index * 2]!;
      const duration = values[index * 2 + 1]!;
      if (duration > 1e-6 && start + duration > elapsed) {
        alive += 1;
      }
    }
    return alive;
  };

  return {
    burst,
    smoke: puff,
    update,
    clear,
    dispose,
    get live() {
      return (
        countLive(sparkLifetimes, MAX_SPARKS) +
        countLive(smokeLifetimes, MAX_SMOKE)
      );
    },
  };
}
