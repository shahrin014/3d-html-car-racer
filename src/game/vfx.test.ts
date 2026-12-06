import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createVfxSystem } from './vfx';

describe('vfx', () => {
  it('adds an impact burst and ages every spark out', () => {
    const scene = new THREE.Scene();
    const vfx = createVfxSystem(scene);
    vfx.burst(new THREE.Vector3(), new THREE.Vector3(0, 1, 0), 24);
    expect(vfx.live).toBe(24);
    vfx.update(1);
    expect(vfx.live).toBe(0);
    vfx.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it('caps each pool instead of growing without bound', () => {
    const scene = new THREE.Scene();
    const vfx = createVfxSystem(scene);
    vfx.burst(new THREE.Vector3(), new THREE.Vector3(0, 1, 0), 2000);
    vfx.smoke(new THREE.Vector3(), new THREE.Vector3(0, 0, -1), 2000);
    expect(vfx.live).toBe(420 + 220);
    vfx.dispose();
  });

  it('puffs smoke from a tyre and clears both pools on a restart', () => {
    const scene = new THREE.Scene();
    const vfx = createVfxSystem(scene);
    vfx.burst(new THREE.Vector3(), new THREE.Vector3(0, 1, 0), 6);
    vfx.smoke(new THREE.Vector3(0, 0.05, 0), new THREE.Vector3(0, 0, -1), 8);
    expect(vfx.live).toBe(14);
    vfx.clear();
    expect(vfx.live).toBe(0);
    vfx.dispose();
  });
});
