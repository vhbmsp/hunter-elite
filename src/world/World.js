import * as THREE from 'three';
import { DEFAULT_STAND_INDEX, OUTDOOR_LIT, PLAYER, STAND, STANDS } from '../config.js';
import { THEMES, tintGroup } from '../theme.js';
import { bakeCanopyShade, createCanopyShadeUniforms } from './canopyShade.js';
import { createEnvironment } from './environment.js';
import { Grass } from './grass.js';
import { createOutdoorLitUniforms, syncOutdoorLitUniforms } from './outdoorLit.js';
import { createBridgeNetwork, railOpeningsFor } from './bridge.js';
import { createStand } from './stand.js';
import { Heightfield } from './terrain.js';

/**
 * Terrain + scenery. Exposes the ground query (getHeightAt / getSlopeAt),
 * the meshes that block bullets (`solids`), and the per-frame grass wind.
 */
export class World {
  constructor(scene) {
    this.scene = scene;
    this.heightfield = new Heightfield();
    this.terrain = this.heightfield.createMesh();
    // Shared empty canopy map; bake fills it after trees populate (Phase 2).
    this.canopyUniforms = createCanopyShadeUniforms();
    this.heightfield.setCanopyShade(this.canopyUniforms);
    // Phase 4: shared outdoor lit (bounce / sky fill / haze) for terrain + grass.
    this.outdoorUniforms = createOutdoorLitUniforms();
    this.heightfield.setOutdoorLit(this.outdoorUniforms);
    scene.add(this.terrain);
    this.themeId = 'default';
    this._foliageTintCache = new Map();
    this.treePositions = [];
    /** @type {import('three').Camera | null} Optional — drives near-blade look-ahead. */
    this.camera = null;
    this._lookDir = new THREE.Vector3();

    this.standHeight = STAND.enabled ? STAND.height : 0;
    const standSites = STANDS.map((stand) => {
      const [x, z] = stand.position;
      return { x, z };
    });
    this.stands = STANDS.map((stand, index) => {
      const [x, z] = stand.position;
      const groundY = this.heightfield.getHeightAt(x, z);
      // Aim the under-deck sign at the midpoint of the other stands for cross-tower reads.
      let faceX = 0;
      let faceZ = 0;
      let faceCount = 0;
      STANDS.forEach((other, otherIndex) => {
        if (otherIndex === index) return;
        faceX += other.position[0];
        faceZ += other.position[1];
        faceCount += 1;
      });
      if (faceCount > 0) {
        faceX /= faceCount;
        faceZ /= faceCount;
      }
      if (STAND.enabled) {
        const mesh = createStand(x, groundY, z, {
          label: stand.label,
          faceX,
          faceZ,
          openSides: railOpeningsFor(index, standSites),
        });
        mesh.name = `stand-${index + 1}`;
        scene.add(mesh);
      }
      return {
        index,
        key: stand.key,
        label: stand.label,
        x,
        z,
        groundY,
        deckY: groundY + this.standHeight,
        eye: new THREE.Vector3(x, groundY + this.standHeight + PLAYER.eyeHeight, z),
      };
    });
    this.bridges = [];
    if (STAND.enabled) {
      const network = createBridgeNetwork(this.heightfield, this.stands);
      this.bridgeGroup = network.group;
      this.bridges = network.spans;
      scene.add(network.group);
    }
    this.activeIndex = DEFAULT_STAND_INDEX;
  }

  /** Builds glTF-based scenery once models are loaded. */
  populate(assets) {
    const { group, solids, treePositions } = createEnvironment(this.heightfield, assets);
    this.environment = group;
    this.solids = solids;
    // Static instance spots for the HUD minimap (drawn once, not per frame).
    this.treePositions = treePositions;
    // Soft crown pools for terrain + grass (static — trees do not move).
    bakeCanopyShade(treePositions, this.canopyUniforms);
    this.grass = new Grass(
      this.heightfield,
      this.heightfield.noise,
      this.canopyUniforms,
      this.outdoorUniforms,
    );
    this.scene.add(group, this.grass.group);
    this.applyTheme(this.themeId);
  }

  /**
   * Snow / default ground look. Recolours terrain, tints grass + foliage.
   * Sky and lights are applied separately via applySceneTheme in Game;
   * call syncOutdoorLit after that so haze/bounce track the live fog/lights.
   */
  applyTheme(themeId = 'default') {
    const theme = THEMES[themeId] ?? THEMES.default;
    this.themeId = theme.id;
    this.heightfield.recolor(theme.terrainColors);
    this.grass?.setTint(theme.grassTint);
    tintGroup(this.environment, theme.foliageTint, this._foliageTintCache);
  }

  /**
   * Keep outdoor lit uniforms in sync with scene fog + lights (+ theme turf tint).
   * @param {import('three').Scene} scene
   * @param {{ sun?: import('three').DirectionalLight, hemisphere?: import('three').HemisphereLight }} lights
   */
  syncOutdoorLit(scene, lights) {
    const theme = THEMES[this.themeId] ?? THEMES.default;
    // Winter: softer turf break-up so snow ground stays pale, not green-flecked.
    const turfStrength =
      this.themeId === 'winter' ? OUTDOOR_LIT.turfStrength * 0.35 : OUTDOOR_LIT.turfStrength;
    syncOutdoorLitUniforms(this.outdoorUniforms, {
      scene,
      lights,
      turfTint: theme.terrainColors?.lushGrass,
      turfStrength,
    });
  }

  get eyePosition() {
    return this.stands[this.activeIndex].eye.clone();
  }

  /** Point between the other stands, dropped toward the valley floor. */
  lookTarget(index = this.activeIndex) {
    const target = new THREE.Vector3();
    let count = 0;
    this.stands.forEach((stand, i) => {
      if (i === index) return;
      target.add(stand.eye);
      count += 1;
    });
    target.multiplyScalar(1 / count);
    const ground = this.heightfield.getHeightAt(target.x, target.z);
    target.y = THREE.MathUtils.lerp(target.y, ground, STAND.aimDrop);
    return target;
  }

  getHeightAt(x, z) {
    return this.heightfield.getHeightAt(x, z);
  }

  getSlopeAt(x, z) {
    return this.heightfield.getSlopeAt(x, z);
  }

  /** Bind the player camera so near-blade grass can lead the view (HE-54). */
  bindCamera(camera) {
    this.camera = camera;
  }

  update(delta) {
    const eye = this.stands[this.activeIndex]?.eye;
    let lookDir = null;
    if (this.camera) {
      this.camera.getWorldDirection(this._lookDir);
      lookDir = this._lookDir;
    }
    this.grass?.update(delta, eye, lookDir);
  }
}
