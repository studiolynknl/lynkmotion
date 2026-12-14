import * as THREE from 'three';
import type { Project, ThreeClip } from '@lynkmotion/core';
import { BUILTIN_SCENE_FACTORIES } from './scenes/index.ts';
import type { RenderNode } from '@lynkmotion/core';

export interface SceneInstance {
  scene: THREE.Scene;
  camera: THREE.Camera;
  update?: (t: number) => void;
  dispose?: () => void;
}

export type SceneFactory = (ctx: { THREE: typeof THREE; width: number; height: number; params: Record<string, unknown> }) => SceneInstance | Promise<SceneInstance>;

export interface ThreeHostOptions {
  /** Load a project scene module (e.g. "scenes/logo.js") and return its default export. */
  loadModule?: (path: string, version: string) => Promise<SceneFactory>;
  /** Version of a project scene file (e.g. its mtime). A new version reloads the module. */
  version?: (path: string) => string | number | undefined;
  /** Throw when a scene fails to load or build (export, stills) instead of leaving it out (preview). */
  strict?: boolean;
}

/** Renders Three.js clips into an offscreen WebGL canvas that the compositor draws. */
export class ThreeHost {
  private renderer: THREE.WebGLRenderer | null = null;
  private instances = new Map<string, SceneInstance>();
  private factories = new Map<string, SceneFactory>();
  private failed = new Set<string>();

  constructor(private opts: ThreeHostOptions = {}) {}

  private sceneRef(scene: string) {
    return scene.startsWith('builtin:') ? scene : `${scene}@${this.opts.version?.(scene) ?? ''}`;
  }

  private key(clip: ThreeClip) {
    return `${clip.id}|${this.sceneRef(clip.scene)}|${JSON.stringify(clip.params)}`;
  }

  /** Load modules and build scenes for every three node (call before render). */
  async prepare(project: Project, nodes: RenderNode[]) {
    for (const node of nodes) {
      if (node.clip.type !== 'three') continue;
      const clip = node.clip;
      const key = this.key(clip);
      if (this.instances.has(key) || this.failed.has(key)) continue;
      try {
        const ref = this.sceneRef(clip.scene);
        let factory = this.factories.get(ref);
        if (!factory) {
          if (clip.scene.startsWith('builtin:')) factory = BUILTIN_SCENE_FACTORIES[clip.scene];
          else if (this.opts.loadModule) factory = await this.opts.loadModule(clip.scene, String(this.opts.version?.(clip.scene) ?? Date.now()));
          if (typeof factory !== 'function') throw new Error(`Unknown scene ${clip.scene}, or its file has no default export function`);
          this.factories.set(ref, factory);
        }
        // A new version of this clip's scene replaces the old instance.
        for (const [k, old] of this.instances) {
          if (k.startsWith(`${clip.id}|`) && k !== key) { old.dispose?.(); this.instances.delete(k); }
        }
        const inst = await factory({ THREE, width: project.settings.width, height: project.settings.height, params: clip.params ?? {} });
        this.instances.set(key, inst);
      } catch (e) {
        if (this.opts.strict) throw new Error(`Scene ${clip.scene} (clip ${clip.id}) failed: ${(e as Error)?.message ?? e}`);
        console.warn(`[lynk] three scene ${clip.scene} failed:`, e);
        this.failed.add(key);
      }
    }
  }

  render(node: RenderNode, project: Project, scale: number): HTMLCanvasElement | null {
    if (node.clip.type !== 'three') return null;
    const inst = this.instances.get(this.key(node.clip));
    if (!inst) return null;
    const w = Math.max(1, Math.round(project.settings.width * scale));
    const h = Math.max(1, Math.round(project.settings.height * scale));
    if (!this.renderer) {
      this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false });
      this.renderer.setPixelRatio(1);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    }
    const size = this.renderer.getSize(new THREE.Vector2());
    if (size.x !== w || size.y !== h) this.renderer.setSize(w, h, false);
    inst.update?.(node.localTime);
    this.renderer.clear();
    this.renderer.render(inst.scene, inst.camera);
    return this.renderer.domElement;
  }

  dispose() {
    for (const i of this.instances.values()) i.dispose?.();
    this.instances.clear();
    this.renderer?.dispose();
    this.renderer = null;
  }
}
