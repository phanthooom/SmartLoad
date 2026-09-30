import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { stepCoupledTrailer, trailerLayout, trailerAxleZ, trailerKingpinZ, poseTrailerOnHitch, trailerHitchLength } from './trailer-hitch.js';

function meshNameKey(name) {
  return String(name).toUpperCase().replace(/[\s._-]/g, '');
}

let cachedTruckGeometry = null;
let cachedTrailerWheelGeometry = null;
let cachedFrontWheelGeometry = null;
let cachedCarGLTF = null;
let cachedCooperGLTF = null;
let cachedForkliftGLTF = null;

export class CargoScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf0f2f5); // light gray background
    this.scene.fog = new THREE.Fog(0xf0f2f5, 15, 80);

    const gridHelper = new THREE.GridHelper(200, 200, 0xffffff, 0xffffff);
    gridHelper.position.y = -1.0;
    this.scene.add(gridHelper);
    
    const w = canvas.clientWidth || 800;
    const h = canvas.clientHeight || 600;
    
    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 1000);
    this.camera.position.set(8, 5, 8);
    
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.05;
    this.controls.addEventListener('change', () => this.requestRender());

    this.setupLighting();
    
    this.cargoGroup = new THREE.Group();
    this.cargoGroup.position.set(0, 0.25, 0); // Raised to match container floor Y=0.25
    this.scene.add(this.cargoGroup);
    
    this.containerGroup = new THREE.Group();
    this.containerGroup.rotation.order = 'YXZ';
    this.containerGroup.position.set(0, 0.25, 0); // Raised to match game physics height
    this.scene.add(this.containerGroup);
    
    this.skidMarkGroup = new THREE.Group();
    this.scene.add(this.skidMarkGroup);
    this.skidMarkSegments = [];

    // Tire smoke (drift particles). Sprite-based fading.
    this.tireSmokeGroup = new THREE.Group();
    this.scene.add(this.tireSmokeGroup);
    this.tireSmokeParticles = [];
    this._tireSmokeMax = 180;
    this._tireSmokeTex = this._createTireSmokeTexture();
    this._tireSmokeBaseMat = new THREE.SpriteMaterial({
      map: this._tireSmokeTex,
      transparent: true,
      depthWrite: false,
      opacity: 1
    });

    // WebAudio (engine + tire squeal)
    this._audio = null;
    this._tireSqueal = 0;

    this.raycaster = new THREE.Raycaster();
    this.mouse = new THREE.Vector2();
    this.pointer = new THREE.Vector2();
    this.selectedMesh = null;
    this.hoveredMesh = null;
    this.hoverHelper = null;
    this.forkTargetMesh = null;
    this.forkTargetHelper = null;
    this.draggedMesh = null;
    this.dragPlane = null;
    this.dragOffset = null;
    
    // Performance: caches and render-on-demand
    this._geoCache = {};
    this._matCache = {};
    this._texCache = {};
    this._renderScheduled = false;
    this.currentToolMode = 'translate';
    this.isGameMode = false;
    this.keys = { w: false, a: false, s: false, d: false, q: false, e: false, shift: false, space: false };
    
    // Playback state for 3D step-by-step loading animation
    this.playbackState = {
      placedItems: [],
      pallets: [],
      stagedItems: [],
      currentStep: 0,
      totalSteps: 0,
      isPlaying: false,
      speed: 2,
      timerId: null
    };
    this.onStepChangeCallback = null;
    
    this.currentVehicle = 'truck'; // 'truck', 'mini', or 'forklift'
    this.miniCooper = null;
    this.forklift = null;
    this.attachedCargoMeshes = [];
    this.attachedCargoMesh = null;

    window.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.code === 'Backquote') {
            if (e.repeat) return;
            if (this.draggedMesh) return;
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
            const sceneView = document.getElementById('view-scene');
            if (!this.isGameMode && !sceneView?.classList.contains('active')) return;
            e.preventDefault();
            this.toggleGameMode();
            return;
        }
        if (this.isGameMode) {
            if (e.code === 'KeyV') {
                this.switchActiveVehicle();
                e.preventDefault();
            } else if (e.code === 'KeyF') {
                this.handleForkliftCargoPickupToggle();
                e.preventDefault();
            } else if (e.code === 'KeyX') {
                this._dropAllForkliftCargo();
                this.requestRender();
                e.preventDefault();
            } else if (e.code === 'Space') {
                this.keys.space = true;
                e.preventDefault();
            } else if (e.code === 'KeyG') {
                this.handleTrailerCouplingToggling();
                e.preventDefault();
            } else {
                const keyMap = { 'KeyW': 'w', 'KeyA': 'a', 'KeyS': 's', 'KeyD': 'd', 'KeyQ': 'q', 'KeyE': 'e' };
                const mappedKey = keyMap[e.code];
                if (mappedKey) {
                    this.keys[mappedKey] = true;
                    e.preventDefault();
                }
            }
        }
    });
    
    window.addEventListener('keyup', (e) => {
        if (this.isGameMode) {
            if (e.code === 'Space') {
                this.keys.space = false;
                e.preventDefault();
            } else {
                const keyMap = { 'KeyW': 'w', 'KeyA': 'a', 'KeyS': 's', 'KeyD': 'd', 'KeyQ': 'q', 'KeyE': 'e' };
                const mappedKey = keyMap[e.code];
                if (mappedKey) {
                    this.keys[mappedKey] = false;
                }
            }
        }
    });

    // Prevent stuck gas/brake/handbrake when tab loses focus
    window.addEventListener('blur', () => {
      this.keys = { w: false, a: false, s: false, d: false, q: false, e: false, shift: false, space: false };
    });

    // Instructions UI
    this.instructionsEl = document.createElement('div');
    this.instructionsEl.style.position = 'absolute';
    this.instructionsEl.style.top = '75px';
    this.instructionsEl.style.left = '50%';
    this.instructionsEl.style.transform = 'translateX(-50%)';
    this.instructionsEl.style.color = '#ffffff';
    this.instructionsEl.style.backgroundColor = 'rgba(15,23,42,0.85)';
    this.instructionsEl.style.backdropFilter = 'blur(8px)';
    this.instructionsEl.style.padding = '10px 20px';
    this.instructionsEl.style.borderRadius = '12px';
    this.instructionsEl.style.fontFamily = 'sans-serif';
    this.instructionsEl.style.fontSize = '13px';
    this.instructionsEl.style.fontWeight = 'bold';
    this.instructionsEl.style.textAlign = 'center';
    this.instructionsEl.style.pointerEvents = 'auto';
    this.instructionsEl.style.display = 'none';
    this.instructionsEl.style.zIndex = '30';
    this.instructionsEl.innerHTML = `
      <div style="font-size:12px; opacity:0.9; margin-bottom:4px;">🎮 ИГРОВОЙ РЕЖИМ ВОЖДЕНИЯ И ПОГРУЗКИ</div>
      <div id="vehicle-switch-pill" style="cursor: pointer; display: inline-block; background: #2563eb; padding: 4px 14px; border-radius: 8px; font-weight: bold; margin-bottom: 6px; user-select: none; transition: all 0.2s ease;">
        🚚 Тягач MAN [Клик / Нажмите V]
      </div>
      <div style="font-size: 11px; opacity: 0.95;">
        [W/A/S/D] Вождение | [Space] Ручник | [V] Тягач/вилы | [G] Сцепка | [Q/E] Вилы | [F] Сброс груза | [Ctrl+\`] Выход
      </div>
    `;
    document.body.appendChild(this.instructionsEl);


    
    // Watch sidebar class changes to trigger render
    const appEl = document.getElementById('app');
    if (appEl) {
      new MutationObserver(() => this.requestRender()).observe(appEl, { attributes: true, attributeFilter: ['class'] });
    }
    
    window.addEventListener('resize', this.onWindowResize.bind(this));
    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown.bind(this), true);
    this.renderer.domElement.addEventListener('pointermove', this.onPointerMove.bind(this));
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp.bind(this));
    this.renderer.domElement.addEventListener('pointercancel', this.onPointerUp.bind(this));


    // Use ResizeObserver for responsive canvas updates during CSS transitions
    const resizeObserver = new ResizeObserver(() => {
      this.onWindowResize();
    });
    resizeObserver.observe(this.canvas.parentElement);
    this.currentViewOffset = this._calcSidebarViewOffset(true);
    this.controls.minDistance = 0.5;
    this.controls.maxDistance = 100;

    // Custom trackpad panning logic
    this.renderer.domElement.addEventListener('wheel', (e) => {
      // Heuristic to detect standard physical mouse wheel vs smooth trackpad scroll
      const isMouseWheel = Math.abs(e.deltaY) >= 50 && e.deltaX === 0 && Number.isInteger(e.deltaY);
      
      // If it's a physical mouse wheel or a pinch-to-zoom (ctrlKey), let OrbitControls handle zoom
      if (isMouseWheel || e.ctrlKey) {
        return;
      }
      
      // It's a trackpad two-finger swipe - intercept and PAN
      e.stopPropagation();
      e.preventDefault();
      
      const distance = this.camera.position.distanceTo(this.controls.target);
      const fov = this.camera.fov * Math.PI / 180;
      const height = this.renderer.domElement.clientHeight;
      // Calculate scale to perfectly match pixel movement to world coordinates
      const scale = (2 * Math.tan(fov / 2) * distance) / height;
      
      const panX = e.deltaX * scale;
      const panY = e.deltaY * scale;
      
      const te = this.camera.matrixWorld.elements;
      const cameraRight = new THREE.Vector3(te[0], te[1], te[2]);
      const cameraUp = new THREE.Vector3(te[4], te[5], te[6]);
      
      const offset = new THREE.Vector3();
      offset.copy(cameraRight).multiplyScalar(panX);
      offset.add(cameraUp.multiplyScalar(-panY)); // scroll down moves camera up, so scene moves down
      
      this.camera.position.add(offset);
      this.controls.target.add(offset);
      this.controls.update();
    }, { passive: false, capture: true });

    this.transformControl = new TransformControls(this.camera, this.renderer.domElement);
    this.transformControl.addEventListener('change', () => this.requestRender());
    this.transformControl.addEventListener('dragging-changed', (event) => {
      this.controls.enabled = !event.value;
      if (!event.value && this.selectedMesh && !this.draggedMesh) {
        this._commitCargoDrop(this.selectedMesh);
      }
    });
    this.scene.add(this.transformControl.getHelper());
    this.transformControl.addEventListener('change', () => {
      const debug = document.getElementById('debug-overlay');
      if (this.selectedMesh) {
        // Prevent NaN or extreme positions if TransformControls bugs out
        const posX = this.selectedMesh.position.x;
        const posY = this.selectedMesh.position.y;
        const posZ = this.selectedMesh.position.z;
        
        const p = this.selectedMesh.userData;
        const w = p.w / 100;
        const h = p.h / 100;
        const l = p.l / 100;

        if (isNaN(posX) || isNaN(posY) || isNaN(posZ) || Math.abs(posX) > 1000 || Math.abs(posY) > 1000 || Math.abs(posZ) > 1000) {
          if (debug) debug.innerText = `ERROR: Invalid Pos: ${posX}, ${posY}, ${posZ}`;
          this.selectedMesh.position.set(p.x/100 + w/2, p.y/100 + h/2, p.z/100 + l/2);
          return;
        }

        const isOutside = (
          posX - w/2 < -0.1 || posX + w/2 > (this.containerW / 100) + 0.1 ||
          posZ - l/2 < -0.1 || posZ + l/2 > (this.containerL / 100) + 0.1
        );

        if (isOutside) {
          this.selectedMesh.userData.isStaged = true;
          this.selectedMesh.userData.isManual = false;
          this.selectedMesh.userData.packed = false;
        } else {
          this.selectedMesh.userData.isStaged = false;
          this.selectedMesh.userData.isManual = true;
          this.selectedMesh.userData.packed = true;
        }
        
        p.x = (this.selectedMesh.position.x - w/2) * 100;
        p.y = (this.selectedMesh.position.y - h/2) * 100;
        p.z = (this.selectedMesh.position.z - l/2) * 100;
        
        if (debug) debug.innerText = `Pos: ${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)} [Staged: ${p.isStaged}]`;
      }
    });

    // Keyboard shortcuts for TransformControls
    window.addEventListener('keydown', (event) => {
      const debug = document.getElementById('debug-overlay');
      if (debug) debug.innerText = `Keydown: ${event.key}`;
      if (!this.selectedMesh) {
        if (debug) debug.innerText += `\nNo mesh selected`;
        return;
      }
      switch(event.key.toLowerCase()) {
        case 't': 
          if(this.onToolChange) this.onToolChange('translate');
          else this.setToolMode('translate'); 
          break;
        case 'r': 
          if(this.onToolChange) this.onToolChange('rotate');
          else this.setToolMode('rotate'); 
          break;
        case 'c': 
          if (this.onCargoClone) this.onCargoClone(this.selectedMesh.userData);
          break;
        case 'escape':
          this.clearSelection({ resetCamera: false });
          if (this.onToolChange) this.onToolChange('select');
          else this.setToolMode('select');
          break;
        case 'delete':
        case 'backspace':
          this.deleteSelected();
          break;
      }
    });

    this.renderer.domElement.addEventListener('dblclick', this.onDoubleClick.bind(this));

    this.requestRender(); // Initial render
  }

  setToolMode(mode) {
    this.currentToolMode = mode;
    if (mode === 'translate' || mode === 'rotate') {
      this.transformControl.setMode(mode);
      if (this.selectedMesh) {
        try {
          this.transformControl.attach(this.selectedMesh);
        } catch(e) {}
      }
    } else {
      this.transformControl.detach();
    }
  }

  clearSelection({ resetCamera = true } = {}) {
    if (this.selectedMesh && Array.isArray(this.selectedMesh.material)) {
      this.selectedMesh.material.forEach((m) => m.emissive.setHex(0x000000));
    }
    this.selectedMesh = null;
    this.transformControl.detach();
    this.setFocusMode(false);
    if (resetCamera) this.resetCameraTarget();
    if (this.onCargoSelect) this.onCargoSelect(null);
    this.requestRender();
  }

  deleteSelected() {
    if (!this.selectedMesh) return;
    const data = this.selectedMesh.userData ? { ...this.selectedMesh.userData } : null;
    this.transformControl.detach();
    this.cargoGroup.remove(this.selectedMesh);
    this.selectedMesh = null;
    this.draggedMesh = null;
    this.setFocusMode(false);
    this.resetCameraTarget();
    if (this.onCargoSelect) this.onCargoSelect(null);
    if (data && this.onCargoDelete) this.onCargoDelete(data);
    this.requestRender();
  }

  rotateSelected90() {
    const mesh = this.selectedMesh;
    if (!mesh?.userData?.w) return;
    const p = mesh.userData;
    const cx = mesh.position.x;
    const cz = mesh.position.z;
    const tmp = p.w;
    p.w = p.l;
    p.l = tmp;
    const w = p.w / 100;
    const h = p.h / 100;
    const l = p.l / 100;
    const geoKey = `${w}_${h}_${l}`;
    if (!this._geoCache[geoKey]) {
      this._geoCache[geoKey] = new THREE.BoxGeometry(w, h, l);
    }
    mesh.geometry = this._geoCache[geoKey];
    mesh.position.x = cx;
    mesh.position.z = cz;
    this._syncCargoUserData(mesh);
    this._cargoNeedsPhys = true;
    this.requestRender();
  }

  _syncCargoUserData(mesh) {
    const p = mesh.userData;
    if (!p?.w) return;
    const w = p.w / 100;
    const h = p.h / 100;
    const l = p.l / 100;
    p.x = (mesh.position.x - w / 2) * 100;
    p.z = (mesh.position.z - l / 2) * 100;
    p.y = (mesh.position.y - h / 2) * 100;
  }

  getCargoPlacements() {
    const out = [];
    for (const mesh of this.cargoGroup.children) {
      if (!mesh.isMesh || !mesh.userData?.w) continue;
      this._syncCargoUserData(mesh);
      const p = mesh.userData;
      out.push({
        id: String(p.id),
        name: p.name,
        w: p.w, h: p.h, l: p.l,
        weight: p.weight,
        rotatable: !!p.rotatable,
        color: p.color,
        x: Number(p.x) || 0,
        y: Number(p.y) || 0,
        z: Number(p.z) || 0,
        isStaged: !!p.isStaged,
        isManual: !!p.isManual,
        packed: !!p.packed,
      });
    }
    return out;
  }

  _createCargoMesh(p) {
    const w = p.w / 100;
    const h = p.h / 100;
    const l = p.l / 100;
    const geoKey = `${w}_${h}_${l}`;
    if (!this._geoCache[geoKey]) {
      this._geoCache[geoKey] = new THREE.BoxGeometry(w, h, l);
    }
    const matKey = `${p.name}_${p.color}`;
    if (!this._matCache[matKey]) {
      const texKey = `${p.name}_${p.color}`;
      if (!this._texCache[texKey]) {
        this._texCache[texKey] = this.createTextTexture(p.name, p.color);
      }
      const labelMat = new THREE.MeshLambertMaterial({ map: this._texCache[texKey] });
      const plainMat = new THREE.MeshLambertMaterial({ color: p.color });
      this._matCache[matKey] = [plainMat, plainMat, plainMat, plainMat, labelMat, plainMat];
    }
    const mesh = new THREE.Mesh(this._geoCache[geoKey], this._matCache[matKey].map((m) => m.clone()));
    mesh.userData = { ...p };
    const x = (p.x || 0) / 100;
    const y = (p.y || 0) / 100;
    const z = (p.z || 0) / 100;
    mesh.position.set(x + w / 2, y + h / 2, z + l / 2);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  onDoubleClick(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const intersects = this.raycaster.intersectObjects(this.cargoGroup.children, true);

    if (intersects.length > 0) {
      const mesh = intersects[0].object;
      
      if (this.zoomedMesh === mesh) {
        // Кликнули на ту же коробку — зум аут (возврат)
        this.targetCameraPos = new THREE.Vector3(8, 5, 8);
        this.targetControlsCenter = new THREE.Vector3(0, 0, 0);
        this.zoomedMesh = null;
      } else {
        // Кликнули на новую коробку — зум ин
        const targetPos = new THREE.Vector3();
        mesh.getWorldPosition(targetPos);
        
        const offset = new THREE.Vector3(2, 2, 2); 
        this.targetCameraPos = targetPos.clone().add(offset);
        this.targetControlsCenter = targetPos.clone();
        this.zoomedMesh = mesh;
      }
    } else {
      // Кликнули в пустоту — зум аут
      this.targetCameraPos = new THREE.Vector3(8, 5, 8);
      this.targetControlsCenter = new THREE.Vector3(0, 0, 0);
      this.zoomedMesh = null;
    }
    this.requestRender();
  }

  _setPointerFromEvent(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  _cargoMeshFromObject(obj) {
    let o = obj;
    while (o && o !== this.cargoGroup) {
      if (o.isMesh && o.userData?.w) return o;
      o = o.parent;
    }
    return null;
  }

  _pickCargoAtPointer() {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.cargoGroup.children, true);
    for (const hit of hits) {
      const mesh = this._cargoMeshFromObject(hit.object);
      if (mesh && !this._isForkliftAttachedCargo(mesh)) return mesh;
    }
    return null;
  }

  _hitsTransformGizmo() {
    if (!this.transformControl?.object) return false;
    try {
      const helper = this.transformControl.getHelper?.() || this.transformControl;
      this.raycaster.setFromCamera(this.pointer, this.camera);
      return this.raycaster.intersectObject(helper, true).length > 0;
    } catch (_) {
      return false;
    }
  }

  _setBoxHelper(kind, mesh, color) {
    const key = kind === 'fork' ? 'forkTargetHelper' : 'hoverHelper';
    let helper = this[key];
    if (!mesh) {
      if (helper) helper.visible = false;
      return;
    }
    if (!helper) {
      helper = new THREE.BoxHelper(mesh, color);
      helper.raycast = () => {};
      this.scene.add(helper);
      this[key] = helper;
    } else {
      helper.material.color.setHex(color);
      helper.setFromObject(mesh);
    }
    helper.visible = true;
    helper.update();
  }

  _setHoverMesh(mesh) {
    if (this.hoveredMesh === mesh) {
      if (mesh) this._setBoxHelper('hover', mesh, 0x38bdf8);
      this.renderer.domElement.style.cursor = mesh || this.draggedMesh ? (this.draggedMesh ? 'grabbing' : 'grab') : '';
      return;
    }
    this.hoveredMesh = mesh || null;
    this._setBoxHelper('hover', mesh, 0x38bdf8);
    this.renderer.domElement.style.cursor = this.draggedMesh ? 'grabbing' : (mesh ? 'grab' : '');
    this.requestRender();
  }

  _setForkTargetMesh(mesh) {
    if (this.forkTargetMesh === mesh) {
      if (mesh) this._setBoxHelper('fork', mesh, 0x22c55e);
      return;
    }
    this.forkTargetMesh = mesh || null;
    this._setBoxHelper('fork', mesh, 0x22c55e);
  }

  _cargoHalf(mesh) {
    return {
      w: (mesh.userData?.w || 50) / 200,
      h: (mesh.userData?.h || 50) / 200,
      l: (mesh.userData?.l || 50) / 200,
    };
  }

  _isCargoInsideTrailer(mesh) {
    if (!this.containerW || !this.containerL) return false;
    const sx = this.containerW / 100;
    const sz = this.containerL / 100;
    const x = mesh.position.x;
    const z = mesh.position.z;
    return x >= 0 && x <= sx && z >= 0 && z <= sz;
  }

  _findStackSupport(mesh, pos = mesh.position) {
    let best = null;
    let bestTop = -Infinity;
    const hw = (mesh.userData?.w || 50) / 200;
    const hl = (mesh.userData?.l || 50) / 200;
    const footprint = (hw * 2) * (hl * 2);
    for (const other of this.cargoGroup.children) {
      if (other === mesh || !other.isMesh || !other.userData?.w) continue;
      if (this._isForkliftAttachedCargo(other)) continue;
      const ow = other.userData.w / 200;
      const ol = other.userData.l / 200;
      const oh = other.userData.h / 200;
      const ox = Math.max(0, Math.min(pos.x + hw, other.position.x + ow) - Math.max(pos.x - hw, other.position.x - ow));
      const oz = Math.max(0, Math.min(pos.z + hl, other.position.z + ol) - Math.max(pos.z - hl, other.position.z - ol));
      const overlap = ox * oz;
      const base = Math.min(footprint, (ow * 2) * (ol * 2));
      if (base <= 0 || overlap / base < 0.4) continue;
      const top = other.position.y + oh;
      if (top >= bestTop) {
        bestTop = top;
        best = other;
      }
    }
    return best;
  }

  _stackDropY(mesh, support, pos = mesh.position) {
    if (!support) return null;
    const h = (mesh.userData?.h || 50) / 100;
    const oh = (support.userData?.h || 50) / 100;
    const y = support.position.y + oh / 2 + h / 2 + 0.004;
    if (!this.containerH) return y;
    const sx = this.containerW / 100;
    const sy = this.containerH / 100;
    const sz = this.containerL / 100;
    const inside = pos.x >= 0 && pos.x <= sx && pos.z >= 0 && pos.z <= sz;
    if (inside && y + h / 2 > (this.trailerFloorY ?? 0) + sy - 0.01) return null;
    return y;
  }

  _floorDropY(mesh, inside) {
    const h = (mesh.userData?.h || 50) / 100;
    if (inside) return (this.trailerFloorY ?? 0) + h / 2;
    return -1 + h / 2;
  }

  _constrainCargoDrag(mesh, newPos, prevPos) {
    if (!this.containerW || !this.containerH || !this.containerL) return;
    const sx = this.containerW / 100;
    const sy = this.containerH / 100;
    const sz = this.containerL / 100;
    const floorY = this.trailerFloorY ?? 0;
    const h = (mesh.userData?.h || 50) / 100;
    const { w: halfW, l: halfL } = this._cargoHalf(mesh);
    const groundY = -1 + h / 2;
    const bedY = floorY + h / 2;

    const inDoorX = (x) => x >= halfW && x <= sx - halfW;
    const wasInside = prevPos.z > 0 && prevPos.x >= -0.05 && prevPos.x <= sx + 0.05;

    if (wasInside) {
      newPos.x = THREE.MathUtils.clamp(newPos.x, halfW, sx - halfW);
      newPos.z = Math.min(newPos.z, sz - halfL);
      newPos.y = THREE.MathUtils.clamp(bedY, floorY + h / 2, floorY + sy - h / 2);
      if (newPos.z < 0 && !inDoorX(newPos.x)) {
        newPos.z = halfL;
      }
    } else {
      newPos.y = groundY;
      const overlapsX = newPos.x > -halfW && newPos.x < sx + halfW;
      const overlapsZ = (newPos.z + halfL) > 0 && (newPos.z - halfL) < sz;
      if (overlapsX && overlapsZ) {
        const fromRear = prevPos.z <= 0;
        if (fromRear && inDoorX(newPos.x)) {
          if (newPos.z > 0) newPos.y = bedY;
          newPos.x = THREE.MathUtils.clamp(newPos.x, halfW, sx - halfW);
          newPos.z = Math.min(newPos.z, sz - halfL);
        } else if (fromRear) {
          newPos.z = Math.min(newPos.z, -halfL);
        } else if (newPos.x < sx / 2) {
          newPos.x = Math.min(newPos.x, -halfW - 0.05);
        } else {
          newPos.x = Math.max(newPos.x, sx + halfW + 0.05);
        }
      }
    }

    const support = this._findStackSupport(mesh, newPos);
    const stackY = this._stackDropY(mesh, support, newPos);
    if (stackY != null) newPos.y = stackY;
  }

  _separateCargoAabb(mesh, iterations = 4) {
    const { w: hw, h: hh, l: hl } = this._cargoHalf(mesh);
    for (let n = 0; n < iterations; n++) {
      for (const other of this.cargoGroup.children) {
        if (other === mesh || !other.isMesh || !other.userData?.w) continue;
        if (this._isForkliftAttachedCargo(other)) continue;
        const ow = other.userData.w / 200;
        const ol = other.userData.l / 200;
        const oh = other.userData.h / 200;
        if (Math.abs(mesh.position.y - other.position.y) > hh + oh) continue;
        const dx = mesh.position.x - other.position.x;
        const dz = mesh.position.z - other.position.z;
        const ox = hw + ow - Math.abs(dx);
        const oz = hl + ol - Math.abs(dz);
        if (ox <= 0 || oz <= 0) continue;
        if (ox < oz) mesh.position.x += Math.sign(dx || 1) * (ox + 0.012);
        else mesh.position.z += Math.sign(dz || 1) * (oz + 0.012);
      }
    }
    if (this._isCargoInsideTrailer(mesh) && this.containerW && this.containerL) {
      const sx = this.containerW / 100;
      const sz = this.containerL / 100;
      mesh.position.x = THREE.MathUtils.clamp(mesh.position.x, hw, sx - hw);
      mesh.position.z = THREE.MathUtils.clamp(mesh.position.z, hl, sz - hl);
    }
  }

  _applyDropY(mesh) {
    const inside = this._isCargoInsideTrailer(mesh);
    const stackY = this._stackDropY(mesh, this._findStackSupport(mesh));
    mesh.position.y = stackY ?? this._floorDropY(mesh, inside);
    return inside;
  }

  _commitCargoDrop(mesh) {
    if (!mesh?.userData?.w) return;
    const inside = this._isCargoInsideTrailer(mesh);
    mesh.userData.isStaged = !inside;
    mesh.userData.isManual = !!inside;
    mesh.userData.packed = !!inside;
    mesh.userData._forkLocal = null;
    if (mesh.userData._physVy == null) mesh.userData._physVy = 0;
    this._separateCargoAabb(mesh);
    this._syncCargoUserData(mesh);
    this._cargoNeedsPhys = true;
    if (this.onCargoPlaced) this.onCargoPlaced(mesh.userData);
    this.requestRender();
  }

  onPointerDown(event) {
    if (this.isGameMode) return;
    if (event.button !== 0) return;
    if (this.transformControl.dragging) return;

    this._setPointerFromEvent(event);
    this.raycaster.setFromCamera(this.pointer, this.camera);

    if (this._hitsTransformGizmo()) return;

    const cargo = this._pickCargoAtPointer();
    if (cargo) {
      event.stopPropagation();
      this.draggedMesh = cargo;
      this.controls.enabled = false;
      this.renderer.domElement.style.cursor = 'grabbing';
      try { this.renderer.domElement.setPointerCapture(event.pointerId); } catch (_) {}

      this.dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -cargo.position.y);
      const intersectPoint = new THREE.Vector3();
      this.raycaster.ray.intersectPlane(this.dragPlane, intersectPoint);
      this.dragOffset = new THREE.Vector3().copy(cargo.position).sub(intersectPoint);

      this.selectCargoById(cargo.userData.id, false, false);
      this.transformControl.detach();
      this._setHoverMesh(cargo);
      return;
    }

    if (this.selectedMesh) {
      this.clearSelection();
    }
  }

  onPointerMove(event) {
    this._setPointerFromEvent(event);

    if (this.draggedMesh && this.dragPlane) {
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const intersectPoint = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.dragPlane, intersectPoint)) {
        const newPos = intersectPoint.clone().add(this.dragOffset);
        const prevPos = this.draggedMesh.position.clone();
        this._constrainCargoDrag(this.draggedMesh, newPos, prevPos);
        this.draggedMesh.position.copy(newPos);
        this._setBoxHelper('hover', this.draggedMesh, 0x38bdf8);
        this.requestRender();
      }
      return;
    }

    if (this.isGameMode) return;
    if (this.transformControl?.dragging) return;
    this._setHoverMesh(this._pickCargoAtPointer());
  }

  onPointerUp(event) {
    if (this.draggedMesh) {
      this._commitCargoDrop(this.draggedMesh);
      this.draggedMesh = null;
      this.dragPlane = null;
      this.dragOffset = null;
      this.controls.enabled = true;
      this.transformControl.detach();
      this.setFocusMode(false);
      try { this.renderer.domElement.releasePointerCapture(event.pointerId); } catch (_) {}
      this.renderer.domElement.style.cursor = this.hoveredMesh ? 'grab' : '';
      this.requestRender();
    }
  }

  resetCameraTarget() {
    if (this.containerW && this.containerH && this.containerL) {
      const targetPos = new THREE.Vector3(
        this.containerW / 200,
        this.containerH / 200,
        this.containerL / 200
      );
      
      const startTarget = this.controls.target.clone();
      let progress = 0;
      const animateReset = () => {
        progress += 0.05;
        if (progress <= 1) {
          const ease = 1 - Math.pow(1 - progress, 3);
          this.controls.target.lerpVectors(startTarget, targetPos, ease);
          this.controls.update();
          requestAnimationFrame(animateReset);
        } else {
          this.controls.target.copy(targetPos);
          this.controls.update();
        }
      };
      animateReset();
    }
  }

  selectCargoById(id, moveCamera = true, focus = true) {
    let targetMesh = null;
    for (const mesh of this.cargoGroup.children) {
      if (mesh.userData && mesh.userData.id === id) {
        targetMesh = mesh;
        break; // Select the first one found
      }
    }

    if (targetMesh) {
      if (this.selectedMesh !== targetMesh) {
        if (this.selectedMesh && Array.isArray(this.selectedMesh.material)) {
          this.selectedMesh.material.forEach(m => m.emissive.setHex(0x000000));
        }
        
        this.selectedMesh = targetMesh;
        if (Array.isArray(this.selectedMesh.material)) {
          this.selectedMesh.material.forEach(m => m.emissive.setHex(0x444444));
        }
        
        if (this.currentToolMode === 'translate' || this.currentToolMode === 'rotate') {
          try {
            this.transformControl.attach(this.selectedMesh);
          } catch(e) {
            console.error("Attach error", e);
          }
        }
        
        if (focus) this.setFocusMode(true);
      }
      
      if (focus) this.zoomToMesh(this.selectedMesh, moveCamera);
      else if (this.onCargoSelect) this.onCargoSelect(this.selectedMesh.userData);
    }
  }

  zoomToMesh(mesh, moveCamera = true) {
    const targetPos = new THREE.Vector3();
    mesh.getWorldPosition(targetPos);
    
    // Smart distance calculation based on object size
    mesh.geometry.computeBoundingBox();
    const bbox = mesh.geometry.boundingBox;
    const size = new THREE.Vector3();
    bbox.getSize(size);
    const maxDim = Math.max(size.x, size.y, size.z);
    
    // Calculate a comfortable distance (at least 1.5m away for context)
    const dist = Math.max(maxDim * 3, 1.5); 
    
    // Approach from current camera direction
    const currentDir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target).normalize();
    if (currentDir.lengthSq() < 0.01) {
      currentDir.set(1, 1, 1).normalize();
    }
    
    const targetCamPos = targetPos.clone().add(currentDir.multiplyScalar(dist));
    
    const startCamPos = this.camera.position.clone();
    const startTarget = this.controls.target.clone();
    
    let progress = 0;
    const animateZoom = () => {
      progress += 0.05; // 20 frames animation
      if (progress <= 1) {
        // Easing function (easeOutCubic)
        const ease = 1 - Math.pow(1 - progress, 3);
        
        if (moveCamera) {
          this.camera.position.lerpVectors(startCamPos, targetCamPos, ease);
        }
        this.controls.target.lerpVectors(startTarget, targetPos, ease);
        this.controls.update();
        
        requestAnimationFrame(animateZoom);
      } else {
        // Ensure final position is exact
        if (moveCamera) {
          this.camera.position.copy(targetCamPos);
        }
        this.controls.target.copy(targetPos);
        this.controls.update();
      }
    };
    
    animateZoom();
  }


  toggleGameMode() {
    this.isGameMode = !this.isGameMode;
    
    if (this.isGameMode) {
        this.instructionsEl.style.display = 'block';
        const gameOverlay = document.getElementById('game-mode-overlay');
        if (gameOverlay) gameOverlay.style.display = 'none';
        this._setHoverMesh(null);
        this.renderer.domElement.style.cursor = '';

        // Init audio on user interaction
        this._ensureVehicleAudio();
        this._tireSqueal = 0;

        if (!this.forklift) {
          this.forklift = this._createForkliftMesh();
          this.scene.add(this.forklift);
        }
        if (!this.miniCooper) {
          this.miniCooper = this._createMiniCooperMesh();
          this.scene.add(this.miniCooper);
        }

        const pill = document.getElementById('vehicle-switch-pill');
        if (pill) {
          pill.onclick = (e) => {
            e.stopPropagation();
            this.switchActiveVehicle();
          };
        }
        
        // Attach cargoGroup to containerGroup so it drives along with the trailer, and reset its local transform
        this.containerGroup.add(this.cargoGroup);
        this.cargoGroup.position.set(0, 0, 0);
        this.cargoGroup.rotation.set(0, 0, 0);

        if (this.truckCabin) {
            const worldPos = new THREE.Vector3();
            const worldQuat = new THREE.Quaternion();
            this.truckCabin.getWorldPosition(worldPos);
            this.truckCabin.getWorldQuaternion(worldQuat);
            
            this.scene.add(this.truckCabin);
            this.truckCabin.position.copy(worldPos);
            this.truckCabin.quaternion.copy(worldQuat);
            const yawEuler = new THREE.Euler().setFromQuaternion(worldQuat, 'YXZ');
            this.vehicleAngle = yawEuler.y;
            this.vehicleVelocity = new THREE.Vector2(0, 0);
            this.steeringAngle = 0;
            this._truckVelIsMs = true;
            
            // Suspension spring-damper initial states
            this.rollPos = 0;
            this.rollVel = 0;
            this.pitchPos = 0;
            this.pitchVel = 0;
            
            this.trailerAxlesWorldPos = null;
            this._prevHitchPos = null;
            this.isTrailerCoupled = true;
        }
        
        // Move camera to active vehicle & update vehicle visibilities
        this.switchActiveVehicle(this.currentVehicle || 'truck');
        this.requestRender();
    } else {
        if (this.miniCooper) this.miniCooper.visible = false;
        if (this.forklift) this.forklift.visible = false;
        this.instructionsEl.style.display = 'none';
        const gameOverlay = document.getElementById('game-mode-overlay');
        if (gameOverlay) gameOverlay.style.display = '';
        this._setForkTargetMesh(null);
        this._dropAllForkliftCargo();
        this.keys = { w: false, a: false, s: false, d: false, q: false, e: false, shift: false, space: false };
        this._tireSqueal = 0;

        // Stop sounds when leaving game mode
        if (this._audio && this._audio.ctx) {
            try {
                const t = this._audio.ctx.currentTime;
                if (this._audio.engineGain) this._audio.engineGain.gain.setTargetAtTime(0, t, 0.02);
                if (this._audio.squealGain) this._audio.squealGain.gain.setTargetAtTime(0, t, 0.02);
            } catch (_) {}
            try { this._audio.ctx.suspend(); } catch (_) {}
        }
        this.miniPrevWheelPositions = null;
        this.prevWheelPositions = null;
        
        // Re-attach cargoGroup to scene and reset its transform to Editor Mode height Y = 0.25
        this.scene.add(this.cargoGroup);
        this.cargoGroup.position.set(0, 0.25, 0);
        this.cargoGroup.rotation.set(0, 0, 0);

        // Re-attach truck cabin to containerGroup
        if (this.truckCabin && this.containerW) {
            this.containerGroup.add(this.truckCabin);
            const sx = this.containerW / 100;
            const sz = this.containerL / 100;
            this.truckCabin.position.set(sx/2, -1.25, trailerKingpinZ(this, sz) + 1.5);
            this.truckCabin.rotation.set(0, 0, 0);
            
            // Reset body roll/pitch
            const cabinMesh = this.truckCabin.children[0];
            if (cabinMesh) {
                cabinMesh.rotation.set(0, 0, 0);
            }
        }
        
        // Reset containerGroup to Editor Mode height Y = 0.25
        this.containerGroup.position.set(0, 0.25, 0);
        this.containerGroup.rotation.set(0, 0, 0);
        this.trailerAxlesWorldPos = null;
        this._prevHitchPos = null;
        this.trailerVelocity2D = new THREE.Vector2(0, 0);
        this.vehicleVelocity = new THREE.Vector2(0, 0);
        this.vehicleAngle = 0;
        this.steeringAngle = 0;
        this.isTrailerCoupled = true;
        this.isDrifting = false;
        this._uncoupleGrace = 0;
        
        // Clear skid marks
        if (this.skidMarkGroup) {
            while (this.skidMarkGroup.children.length > 0) {
                const child = this.skidMarkGroup.children[0];
                this.skidMarkGroup.remove(child);
                child.geometry.dispose();
                child.material.dispose();
            }
            this.skidMarkSegments = [];
        }

        // Clear tire smoke
        if (this.tireSmokeParticles && this.tireSmokeGroup) {
            while (this.tireSmokeParticles.length) {
                const p = this.tireSmokeParticles.shift();
                this.tireSmokeGroup.remove(p);
                if (p.material) p.material.dispose();
            }
        }
        this.miniPrevWheelPositions = null;
        this.prevWheelPositions = null;

        this.resetCameraTarget();
    }
  }
  setFocusMode(active) {
    this.cargoGroup.children.forEach(mesh => {
      const isSelected = (mesh === this.selectedMesh);
      const targetOpacity = (active && !isSelected) ? 0.2 : 1.0;
      const isTransparent = (active && !isSelected);
      
      const updateMat = (m) => {
        m.transparent = isTransparent;
        m.opacity = targetOpacity;
        m.needsUpdate = true;
      };

      if (mesh.material) {
        if (Array.isArray(mesh.material)) {
          mesh.material.forEach(updateMat);
        } else {
          updateMat(mesh.material);
        }
      }
      
      // Update edges (LineSegments)
      mesh.children.forEach(child => {
        if (child.isLineSegments && child.material) {
          child.material.transparent = isTransparent;
          child.material.opacity = (active && !isSelected) ? 0.1 : 1.0;
          child.material.needsUpdate = true;
        }
      });
    });
    this.requestRender();
  }

  setupLighting() {
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
    this.scene.add(ambientLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(10, 20, 10);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.width = 1024;
    dirLight.shadow.mapSize.height = 1024;
    dirLight.shadow.camera.near = 0.1;
    dirLight.shadow.camera.far = 50;
    dirLight.shadow.camera.left = -10;
    dirLight.shadow.camera.right = 10;
    dirLight.shadow.camera.top = 10;
    dirLight.shadow.camera.bottom = -10;
    this.scene.add(dirLight);
  }

  createWoodTexture(baseColor = '#8B5A2B') {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = baseColor;
    ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 200; i++) {
      ctx.fillStyle = `rgba(0,0,0,${Math.random() * 0.1})`;
      ctx.fillRect(0, Math.random() * 512, 512, 2);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(4, 10);
    return texture;
  }

  updateFloorColor(colorHex) {
    this.floorColor = colorHex;
    const floor = this.containerGroup.children.find(c => c.geometry && c.geometry.type === 'BoxGeometry' && c.position.y < 0);
    if (floor && floor.material) {
      if (floor.material.map) floor.material.map.dispose();
      floor.material.map = this.createWoodTexture(this.floorColor);
      floor.material.needsUpdate = true;
    }
  }

  createCorrugatedTextures(colorHex) {
    const diffCanvas = document.createElement('canvas');
    diffCanvas.width = 512;
    diffCanvas.height = 512;
    const diffCtx = diffCanvas.getContext('2d');
    
    diffCtx.fillStyle = colorHex;
    diffCtx.fillRect(0, 0, 512, 512);
    
    const normCanvas = document.createElement('canvas');
    normCanvas.width = 512;
    normCanvas.height = 512;
    const normCtx = normCanvas.getContext('2d');
    
    for (let x = 0; x < 512; x++) {
      const wave = Math.sin((x / 512) * Math.PI * 2 * 14);
      if (wave > 0) diffCtx.fillStyle = `rgba(255,255,255,${wave * 0.15})`;
      else diffCtx.fillStyle = `rgba(0,0,0,${-wave * 0.25})`;
      diffCtx.fillRect(x, 0, 1, 512);

      const dx = Math.cos((x / 512) * Math.PI * 2 * 14);
      const r = Math.floor((dx + 1) * 127.5);
      normCtx.fillStyle = `rgb(${r}, 128, 255)`;
      normCtx.fillRect(x, 0, 1, 512);
    }
    
    const diffTex = new THREE.CanvasTexture(diffCanvas);
    diffTex.wrapS = THREE.RepeatWrapping;
    diffTex.wrapT = THREE.RepeatWrapping;
    
    const normTex = new THREE.CanvasTexture(normCanvas);
    normTex.wrapS = THREE.RepeatWrapping;
    normTex.wrapT = THREE.RepeatWrapping;
    
    return { diffuse: diffTex, normal: normTex };
  }

  disposeGroup(group) {
    while (group.children.length > 0) {
      const child = group.children[0];
      group.remove(child);
      
      // Recurse into children (e.g., edges on cargo meshes)
      if (child.children && child.children.length > 0) {
        this.disposeGroup(child);
      }
      
      // Skip cached geometries — they'll be reused
      if (child.geometry && !this._isCachedGeo(child.geometry)) {
        child.geometry.dispose();
      }
      
      // Skip cached materials — they'll be reused
      if (child.material) {
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.forEach(mat => {
          if (this._isCachedMat(mat)) return;
          if (mat.map && !this._isCachedTex(mat.map)) mat.map.dispose();
          if (mat.normalMap) mat.normalMap.dispose();
          mat.dispose();
        });
      }
    }
  }
  
  _isCachedGeo(geo) {
    if (geo === cachedTruckGeometry) return true;
    if (cachedTrailerWheelGeometry) {
        let isCached = false;
        cachedTrailerWheelGeometry.traverse(child => {
            if (child.geometry === geo) isCached = true;
        });
        if (isCached) return true;
    }
    if (cachedFrontWheelGeometry) {
        let isCached = false;
        cachedFrontWheelGeometry.traverse(child => {
            if (child.geometry === geo) isCached = true;
        });
        if (isCached) return true;
    }
    for (const key in this._geoCache) {
      if (this._geoCache[key] === geo) return true;
    }
    return false;
  }
  
  _isCachedMat(mat) {
    for (const key in this._matCache) {
      const cached = this._matCache[key];
      if (Array.isArray(cached)) {
        if (cached.includes(mat)) return true;
      } else if (cached === mat) return true;
    }
    if (this._palletMat === mat) return true;
    return false;
  }
  
  _isCachedTex(tex) {
    for (const key in this._texCache) {
      if (this._texCache[key] === tex) return true;
    }
    return false;
  }

  createContainer(w, h, l, type = '', kind = null) {

    // После игрового режима группа может стоять далеко в мире — сначала вернуть в редактор.
    if (this.isGameMode) {
      this.toggleGameMode();
    }

    // Кабина в игре живёт на scene; dispose containerGroup её не трогает.
    if (this.truckCabin && this.truckCabin.parent && this.truckCabin.parent !== this.containerGroup) {
      this.truckCabin.parent.remove(this.truckCabin);
      this.disposeGroup(this.truckCabin);
      this.truckCabin = null;
    }
    this.frontLeftWheel = null;
    this.frontRightWheel = null;
    this.truckRearWheels = null;
    this.spinWheels = [];
    this._trailerBuildId = (this._trailerBuildId || 0) + 1;
    this._cabinBuildId = (this._cabinBuildId || 0) + 1;
    const trailerBuildId = this._trailerBuildId;

    this.containerW = w;
    this.containerH = h;
    this.containerL = l;
    this.transportKey = type || null;
    this.transportKind = kind || null;

    this.disposeGroup(this.containerGroup);
    this.truckCabin = null;
    this.containerGroup.position.set(0, 0.25, 0);
    this.containerGroup.rotation.set(0, 0, 0);
    this.trailerAxlesWorldPos = null;
    this._prevHitchPos = null;
    this.trailerVelocity2D = new THREE.Vector2(0, 0);
    this.vehicleVelocity = new THREE.Vector2(0, 0);
    this.vehicleAngle = 0;
    this.steeringAngle = 0;
    this.isTrailerCoupled = true;
    this.isDrifting = false;
    this.isBraking = false;
    this._uncoupleGrace = 0;
    
    if (!w || !h || !l) {
      console.warn("createContainer aborting: w, h, or l is 0 or undefined");
      this.trailerAxleCenterZ = null;
      this.trailerLayoutData = null;
      this.requestRender();
      return;
    }
    
    const sx = w / 100;
    const sy = h / 100;
    const sz = l / 100;
    const layout = trailerLayout(sz);
    this.trailerAxleCenterZ = layout.axleCenterZ;
    this.trailerLayoutData = layout;

    // прицеп (прозрачный белый бокс как в ДжетЛоадер)
    const trailerGeo = new THREE.BoxGeometry(sx, sy, sz);
    const trailerMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.1, side: THREE.DoubleSide
    });
    const floorMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: false, side: THREE.DoubleSide
    });
    const invisibleMat = new THREE.MeshBasicMaterial({ visible: false });
    // Materials: +x, -x, +y, -y, +z (front), -z (back)
    const trailerMaterials = [
      trailerMat, trailerMat, trailerMat, floorMat, trailerMat, invisibleMat
    ];
    const trailer = new THREE.Mesh(trailerGeo, trailerMaterials);
    trailer.position.set(sx/2, sy/2, sz/2);
    trailer.raycast = () => {};
    this.containerGroup.add(trailer);

    // Добавляем чуть приоткрытые двери сзади (Z=0)
    const doorGeoL = new THREE.PlaneGeometry(sx/2, sy);
    doorGeoL.translate(sx/4, 0, 0); // hinge at X=0
    const doorL = new THREE.Mesh(doorGeoL, trailerMat);
    doorL.position.set(0, sy/2, 0);
    doorL.rotation.y = Math.PI / 16; // slightly open outwards
    
    const doorGeoR = new THREE.PlaneGeometry(sx/2, sy);
    doorGeoR.translate(-sx/4, 0, 0); // hinge at X=sx
    const doorR = new THREE.Mesh(doorGeoR, trailerMat);
    doorR.position.set(sx, sy/2, 0);
    doorR.rotation.y = -Math.PI / 16;
    
    const doorEdgesMat = new THREE.LineBasicMaterial({ color: 0x000000 });
    doorL.add(new THREE.LineSegments(new THREE.EdgesGeometry(doorGeoL), doorEdgesMat));
    doorR.add(new THREE.LineSegments(new THREE.EdgesGeometry(doorGeoR), doorEdgesMat));
    
    this.containerGroup.add(doorL);
    this.containerGroup.add(doorR);

    // Колеса прицепа (Сдвоенные, в стиле STL тягача)
    const wheelMat = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xcccccc });
    const wEdgeMat = new THREE.LineBasicMaterial({ color: 0x666666 });

    const wheelsGroup = new THREE.Group();
    wheelsGroup.name = "trailerWheels";
    this.containerGroup.add(wheelsGroup);

    this.spinWheels = [];

    // Добавление красивых сдвоенных колес, извлеченных из оригинальной модели тягача
    const addWheelsToContainer = (modelTemplate) => {
        if (trailerBuildId !== this._trailerBuildId) return;
        if (wheelsGroup.parent !== this.containerGroup) return;
        const bbox = new THREE.Box3().setFromObject(modelTemplate);
        const size = new THREE.Vector3();
        bbox.getSize(size);

        const targetDiameter = 1.0;
        const scale = targetDiameter / size.y;
        const wheelY = -1.25 - (bbox.min.y * scale);

        for (const zPos of layout.axleZs) {

            // Левая сторона (сдвоенное колесо)
            const lo = modelTemplate.clone();
            lo.scale.set(scale, scale, scale);
            lo.rotation.y = Math.PI;
            lo.position.set(0.22, wheelY, zPos);
            lo.userData = { isLeft: true };
            wheelsGroup.add(lo);
            this.spinWheels.push(lo);

            // Правая сторона (сдвоенное колесо)
            const ro = modelTemplate.clone();
            ro.scale.set(scale, scale, scale);
            ro.position.set(sx - 0.22, wheelY, zPos);
            ro.userData = { isLeft: false };
            wheelsGroup.add(ro);
            this.spinWheels.push(ro);
        }
        this.requestRender();
    };

    if (cachedTrailerWheelGeometry) {
        addWheelsToContainer(cachedTrailerWheelGeometry);
    } else {
        const loader = new GLTFLoader();
        loader.load('/models/TIRES_01.glb', (gltf) => {
            if (trailerBuildId !== this._trailerBuildId) return;
            let wheelGroup = new THREE.Group();
            let frontWheelGroup = new THREE.Group();
            gltf.scene.traverse((child) => {
                if (meshNameKey(child.name) === 'WHEELBIG005' && child.isMesh) {
                    const mesh = child.clone();
                    mesh.geometry.computeBoundingBox();
                    const center = new THREE.Vector3();
                    mesh.geometry.boundingBox.getCenter(center);
                    mesh.geometry.translate(-center.x, -center.y, -center.z);
                    mesh.position.set(0, 0, 0);
                    mesh.material = wheelMat;
                    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 15), wEdgeMat));
                    wheelGroup.add(mesh);
                }
                if (meshNameKey(child.name) === 'WHEELFRONT001' && child.isMesh) {
                    const mesh = child.clone();
                    mesh.geometry.computeBoundingBox();
                    const center = new THREE.Vector3();
                    mesh.geometry.boundingBox.getCenter(center);
                    mesh.geometry.translate(-center.x, -center.y, -center.z);
                    mesh.position.set(0, 0, 0);
                    mesh.material = wheelMat;
                    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 15), wEdgeMat));
                    frontWheelGroup.add(mesh);
                }
            });
            cachedTrailerWheelGeometry = wheelGroup;
            cachedFrontWheelGeometry = frontWheelGroup;
            if (wheelsGroup.parent === this.containerGroup) {
                addWheelsToContainer(wheelGroup);
            }
        });
    }
    // Добавляем красивую раму шасси, крылья и брызговики
    this.containerGroup.add(this._createTrailerChassis(sx, sy, sz));

    // тонкие грани прицепа
    const edgesGeo = new THREE.EdgesGeometry(trailerGeo);
    const edgesMat = new THREE.LineBasicMaterial({ color: 0x000000 });
    const edges = new THREE.LineSegments(edgesGeo, edgesMat);
    edges.position.set(sx/2, sy/2, sz/2);
    edges.raycast = () => {};
    this.containerGroup.add(edges);

    // Тягач: полуприцепы и контейнеры (игровой режим). Без kind — по ключу, если не пустой.
    const spawnCabin =
      kind === 'truck' ||
      kind === 'container' ||
      (!kind && type && type !== 'none' && type !== '');
    if (spawnCabin) {
      this.containerGroup.add(this._createTruckCabin(sx, sy, sz));
    }
    
    // Add Dimensions
    this.containerGroup.add(this.drawDimensions(sx, sy, sz));

    // Set camera to look from the front-left diagonally
    this.camera.position.set(-sx * 1.5, sy * 3, sz * 1.3);
    this.controls.target.set(sx/2, sy/2, sz/2);
    this.controls.update();

    const appEl = document.getElementById('app');
    const sidebarOpen = !(appEl && appEl.classList.contains('sidebar-closed'));
    this.applySidebarViewOffset(sidebarOpen, true);

    this.renderer.render(this.scene, this.camera);
    this.requestRender();
  }

  drawStagingZone(sx, sz) {
    const zoneW = 4; // 4 meters wide
    const zoneL = sz + 2; // slightly longer than container
    
    // Create a dashed border or a subtle plane
    const zoneGeo = new THREE.PlaneGeometry(zoneW, zoneL);
    
    // Create a custom striped/hatched texture programmatically
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgba(253, 224, 71, 0.1)'; // faint yellow
    ctx.fillRect(0, 0, 128, 128);
    ctx.lineWidth = 10;
    ctx.strokeStyle = 'rgba(253, 224, 71, 0.4)'; // stronger yellow stripes
    for (let i = -128; i < 256; i += 32) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 128, 128);
      ctx.stroke();
    }
    
    const zoneTex = new THREE.CanvasTexture(canvas);
    zoneTex.wrapS = THREE.RepeatWrapping;
    zoneTex.wrapT = THREE.RepeatWrapping;
    zoneTex.repeat.set(zoneW, zoneL);
    
    const zoneMat = new THREE.MeshBasicMaterial({ 
      map: zoneTex, 
      transparent: true, 
      side: THREE.DoubleSide,
      depthWrite: false 
    });
    
    const stagingZone = new THREE.Mesh(zoneGeo, zoneMat);
    stagingZone.rotation.x = -Math.PI / 2;
    // Position it to the left of the container (negative X)
    stagingZone.position.set(-zoneW/2 - 0.5, 0.01, sz/2);
    stagingZone.raycast = () => {}; // non-interactive
    
    this.containerGroup.add(stagingZone);
  }

  createTextTexture(text, bgColor) {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, 256, 256);
    
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 36px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    
    // Simple text wrapping
    const words = text.split(' ');
    let lines = [];
    let line = '';
    for(let i=0; i<words.length; i++) {
      let testLine = line + words[i] + ' ';
      if (ctx.measureText(testLine).width > 230 && i > 0) {
        lines.push(line);
        line = words[i] + ' ';
      } else {
        line = testLine;
      }
    }
    lines.push(line);
    
    let startY = 128 - (lines.length - 1) * 20;
    for(let i=0; i<lines.length; i++) {
      ctx.fillText(lines[i], 128, startY + i*40);
    }
    
    // Draw box outline
    ctx.strokeStyle = 'rgba(0,0,0,0.2)';
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, 246, 246);

    return new THREE.CanvasTexture(canvas);
  }

  _createTireSmokeTexture() {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');

    const r = canvas.width / 2;
    const grad = ctx.createRadialGradient(r, r, 0, r, r, r);
    grad.addColorStop(0.0, 'rgba(200,200,200,0.55)');
    grad.addColorStop(0.25, 'rgba(140,140,140,0.28)');
    grad.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const tex = new THREE.CanvasTexture(canvas);
    tex.minFilter = THREE.LinearFilter;
    return tex;
  }

  createDimensionLabel(text) {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    
    ctx.clearRect(0, 0, 128, 32);
    
    ctx.fillStyle = '#000000';
    ctx.font = '600 18px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 64, 16);
    
    const tex = new THREE.CanvasTexture(canvas);
    tex.minFilter = THREE.LinearFilter;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(0.8, 0.2, 1);
    return sprite;
  }

  drawDimensions(sx, sy, sz) {
    const group = new THREE.Group();
    const lineMat = new THREE.LineBasicMaterial({ color: 0x000000 });
    
    const offset = 0.6; // Offset lines by 0.6 meters from the truck
    const tickLen = 0.15; // Length of the tick marks
    
    const points = [];
    
    // --- Z-axis ruler (Length) ---
    points.push(new THREE.Vector3(-offset, 0, -0.2), new THREE.Vector3(-offset, 0, sz + 0.2));
    
    const stepZ = 2; // Ticks every 2 meters
    for (let z = 0; z <= sz; z += stepZ) {
        points.push(new THREE.Vector3(-offset - tickLen/2, 0, z), new THREE.Vector3(-offset + tickLen/2, 0, z));
        if (z > 0) {
            const label = this.createDimensionLabel(`${(z*1000).toFixed(0)}`);
            label.position.set(-offset - 0.3, 0.05, z);
            group.add(label);
        }
    }
    if (sz % stepZ !== 0) {
        points.push(new THREE.Vector3(-offset - tickLen/2, 0, sz), new THREE.Vector3(-offset + tickLen/2, 0, sz));
        const label = this.createDimensionLabel(`${(sz*1000).toFixed(0)}`);
        label.position.set(-offset - 0.3, 0.05, sz);
        group.add(label);
    }
    
    // --- X-axis ruler (Width) ---
    points.push(new THREE.Vector3(-0.2, 0, -offset), new THREE.Vector3(sx + 0.2, 0, -offset));
    
    const stepX = 1; // Ticks every 1 meter
    for (let x = 0; x <= sx; x += stepX) {
        points.push(new THREE.Vector3(x, 0, -offset - tickLen/2), new THREE.Vector3(x, 0, -offset + tickLen/2));
        if (x > 0) {
            const label = this.createDimensionLabel(`${(x*1000).toFixed(0)}`);
            label.position.set(x, 0.05, -offset - 0.2);
            group.add(label);
        }
    }
    if (sx % stepX !== 0) {
        points.push(new THREE.Vector3(sx, 0, -offset - tickLen/2), new THREE.Vector3(sx, 0, -offset + tickLen/2));
        const label = this.createDimensionLabel(`${(sx*1000).toFixed(0)}`);
        label.position.set(sx, 0.05, -offset - 0.2);
        group.add(label);
    }

    // --- Y-axis ruler (Height) ---
    points.push(new THREE.Vector3(sx + offset, -0.2, sz), new THREE.Vector3(sx + offset, sy + 0.2, sz));
    
    const stepY = 1; // Ticks every 1 meter
    for (let y = 0; y <= sy; y += stepY) {
        points.push(new THREE.Vector3(sx + offset - tickLen/2, y, sz), new THREE.Vector3(sx + offset + tickLen/2, y, sz));
        if (y > 0) {
            const label = this.createDimensionLabel(`${(y*1000).toFixed(0)}`);
            label.position.set(sx + offset + 0.3, y, sz);
            group.add(label);
        }
    }
    if (sy % stepY !== 0) {
        points.push(new THREE.Vector3(sx + offset - tickLen/2, sy, sz), new THREE.Vector3(sx + offset + tickLen/2, sy, sz));
        const label = this.createDimensionLabel(`${(sy*1000).toFixed(0)}`);
        label.position.set(sx + offset + 0.3, sy, sz);
        group.add(label);
    }
    
    group.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points), lineMat));
    
    group.traverse(c => {
        if (c.isLine || c.isSprite) c.raycast = () => {};
    });
    
    return group;
  }

  _createTruckCabin(sx, sy, sz) {
    const group = new THREE.Group();
    this.truckCabin = group;
    const cabinBuildId = this._cabinBuildId;
    
    const setupMesh = (geometry) => {
        if (cabinBuildId !== this._cabinBuildId || this.truckCabin !== group) return;
        const cabinMat = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xcccccc });
        const mesh = new THREE.Mesh(geometry, cabinMat);

        geometry.computeBoundingBox();
        const bbox = geometry.boundingBox;
        const size = new THREE.Vector3();
        bbox.getSize(size);

        const targetHeight = 3.8;
        const scale = targetHeight / size.y;
        mesh.scale.set(scale, scale, scale);

        group.position.set(sx / 2, -1.25, trailerKingpinZ(this, sz) + 1.5);
        mesh.position.set(0, 0, 0);
        
        const edgeMat = new THREE.LineBasicMaterial({ color: 0x666666 });
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 15), edgeMat);
        mesh.add(edges);
        
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.raycast = () => {};
        
        group.add(mesh);

        // --- Add Steerable Front Wheels and Rear Wheels ---
        this.truckRearWheels = [];
        const setupFrontWheels = (frontWheelModel) => {
            if (cabinBuildId !== this._cabinBuildId || this.truckCabin !== group) return;
            const wl = frontWheelModel.clone();
            wl.scale.set(1.08, 1.08, 1.08);
            wl.rotation.order = 'YXZ';
            // Left front wheel position
            wl.position.set(0.93, 0.486, 1.74);
            wl.rotation.y = Math.PI;
            group.add(wl);
            this.frontLeftWheel = wl;
            
            const wr = frontWheelModel.clone();
            wr.scale.set(1.08, 1.08, 1.08);
            wr.rotation.order = 'YXZ';
            // Right front wheel position
            wr.position.set(-0.93, 0.486, 1.74);
            group.add(wr);
            this.frontRightWheel = wr;
            
            // Add rear wheels for Axles 1 and 2
            const rearZ = [-0.97, -2.32];
            rearZ.forEach(z => {
                const rl = frontWheelModel.clone();
                rl.scale.set(1.08, 1.08, 1.08);
                rl.position.set(0.93, 0.486, z);
                rl.rotation.y = Math.PI;
                rl.userData = { isLeft: true };
                group.add(rl);
                this.truckRearWheels.push(rl);
                
                const rr = frontWheelModel.clone();
                rr.scale.set(1.08, 1.08, 1.08);
                rr.position.set(-0.93, 0.486, z);
                rr.userData = { isLeft: false };
                group.add(rr);
                this.truckRearWheels.push(rr);
            });
            
            this.requestRender();
        };

        if (cachedFrontWheelGeometry) {
            setupFrontWheels(cachedFrontWheelGeometry);
        } else {
            const loader = new GLTFLoader();
            loader.load('/models/TIRES_01.glb', (gltf) => {
                if (cabinBuildId !== this._cabinBuildId || this.truckCabin !== group) return;
                let frontWheelGroup = new THREE.Group();
                gltf.scene.traverse((child) => {
                    if (meshNameKey(child.name) === 'WHEELFRONT001' && child.isMesh) {
                        const wMesh = child.clone();
                        wMesh.geometry.computeBoundingBox();
                        const center = new THREE.Vector3();
                        wMesh.geometry.boundingBox.getCenter(center);
                        wMesh.geometry.translate(-center.x, -center.y, -center.z);
                        wMesh.position.set(0, 0, 0);
                        wMesh.material = cabinMat;
                        wMesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(wMesh.geometry, 15), edgeMat));
                        frontWheelGroup.add(wMesh);
                    }
                });
                cachedFrontWheelGeometry = frontWheelGroup;
                setupFrontWheels(frontWheelGroup);
            });
        }
        // -----------------------------

        this.requestRender();
    };

    if (cachedTruckGeometry) {
        setupMesh(cachedTruckGeometry);
    } else {
        const loader = new STLLoader();
        loader.load('/models/truck.stl', (geometry) => {
            if (cabinBuildId !== this._cabinBuildId || this.truckCabin !== group) return;
            geometry.rotateX(-Math.PI / 2);
            geometry.computeBoundingBox();
            const bbox = geometry.boundingBox;
            geometry.translate(
                -(bbox.max.x + bbox.min.x) / 2,
                -bbox.min.y,
                -(bbox.max.z + bbox.min.z) / 2
            );
            cachedTruckGeometry = geometry;
            setupMesh(geometry);
        }, undefined, (error) => {
            console.error('Error loading truck STL:', error);
        });
    }

    return group;
  }

  _createTrailerChassis(sx, sy, sz) {
    const group = new THREE.Group();
    group.name = "trailerChassis";

    const chassisMat = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xdcdcdc });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x555555 });
    const blackMat = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xcccccc });
    const redMat = new THREE.MeshLambertMaterial({ color: 0xff3333, emissive: 0x661111 });

    const addMesh = (geo, mat, posX, posY, posZ, rotX = 0, rotY = 0, rotZ = 0) => {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(posX, posY, posZ);
      if (rotX) mesh.rotation.x = rotX;
      if (rotY) mesh.rotation.y = rotY;
      if (rotZ) mesh.rotation.z = rotZ;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.raycast = () => {};

      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 15), edgeMat);
      mesh.add(edges);
      group.add(mesh);
      return mesh;
    };

    const layout = trailerLayout(sz);

    // 1. Main Longitudinal Rails (продольные швеллеры/лонжероны рамы)
    const railLength = layout.kingpinZ - 0.1;
    const railGeo = new THREE.BoxGeometry(0.12, 0.22, railLength);
    addMesh(railGeo, chassisMat, 0.4, -0.11, railLength / 2 + 0.1);
    addMesh(railGeo, chassisMat, sx - 0.4, -0.11, railLength / 2 + 0.1);

    // Transverse Crossmembers (поперечины рамы между лонжеронами)
    const crossWidth = (sx - 0.8) - 0.02;
    const crossGeo = new THREE.BoxGeometry(crossWidth, 0.12, 0.08);
    const numCrossmembers = Math.floor(layout.kingpinZ / 1.2);
    for (let c = 1; c <= numCrossmembers; c++) {
      const cZ = c * 1.2;
      if (cZ < layout.kingpinZ - 0.5) {
        addMesh(crossGeo, chassisMat, sx / 2, -0.11, cZ);
      }
    }

    // 2. Kingpin Plate (седельно-опорная плита с шкворнем под пятак тягача)
    const kingpinZ = layout.kingpinZ;
    const kingpinPlateGeo = new THREE.BoxGeometry(sx - 0.6, 0.04, Math.min(1.4, sz * 0.35));
    addMesh(kingpinPlateGeo, chassisMat, sx / 2, -0.22, kingpinZ);

    const pinGeo = new THREE.CylinderGeometry(0.04, 0.04, 0.14, 16);
    addMesh(pinGeo, blackMat, sx / 2, -0.29, kingpinZ);

    // 3. Suspension & Axles — число осей зависит от длины кузова
    const axleBeamGeo = new THREE.CylinderGeometry(0.07, 0.07, sx - 0.35, 16);
    const hubGeo = new THREE.CylinderGeometry(0.14, 0.14, 0.15, 16);
    const airBagGeo = new THREE.CylinderGeometry(0.13, 0.13, 0.28, 16);
    const brakeChamberGeo = new THREE.CylinderGeometry(0.08, 0.08, 0.16, 12);
    const trailingArmGeo = new THREE.BoxGeometry(0.08, 0.08, 0.8);

    for (const zPos of layout.axleZs) {
      const wheelCenterY = -0.75;

      addMesh(axleBeamGeo, chassisMat, sx / 2, wheelCenterY, zPos, 0, 0, Math.PI / 2);
      addMesh(hubGeo, blackMat, 0.2, wheelCenterY, zPos, 0, 0, Math.PI / 2);
      addMesh(hubGeo, blackMat, sx - 0.2, wheelCenterY, zPos, 0, 0, Math.PI / 2);
      addMesh(airBagGeo, chassisMat, 0.4, wheelCenterY + 0.25, zPos);
      addMesh(airBagGeo, chassisMat, sx - 0.4, wheelCenterY + 0.25, zPos);
      addMesh(trailingArmGeo, chassisMat, 0.4, wheelCenterY, zPos + 0.2);
      addMesh(trailingArmGeo, chassisMat, sx - 0.4, wheelCenterY, zPos + 0.2);
      addMesh(brakeChamberGeo, blackMat, 0.55, wheelCenterY + 0.1, zPos - 0.15, Math.PI / 4, 0, 0);
      addMesh(brakeChamberGeo, blackMat, sx - 0.55, wheelCenterY + 0.1, zPos - 0.15, Math.PI / 4, 0, 0);
    }

    // 4. Landing Gear Legs (выдвижные опорные стойки прицепа JOST)
    if (layout.landingZ != null) {
      const lgZ = layout.landingZ;
      const legGeo = new THREE.BoxGeometry(0.12, 1.2, 0.12);
      addMesh(legGeo, chassisMat, 0.4, -0.6, lgZ);
      addMesh(legGeo, chassisMat, sx - 0.4, -0.6, lgZ);

      const footGeo = new THREE.CylinderGeometry(0.12, 0.16, 0.05, 12);
      addMesh(footGeo, blackMat, 0.4, -1.22, lgZ);
      addMesh(footGeo, blackMat, sx - 0.4, -1.22, lgZ);

      const legCrossGeo = new THREE.BoxGeometry(crossWidth, 0.08, 0.08);
      addMesh(legCrossGeo, chassisMat, sx / 2, -0.4, lgZ);
    }

    // 5. Side Protection Guards (боковая защита от заезда)
    const lastAxleZ = layout.axleZs[layout.axleZs.length - 1];
    const guardZStart = lastAxleZ + 1.15;
    const guardZEnd = (layout.landingZ != null ? layout.landingZ : kingpinZ) - 0.45;
    if (guardZEnd > guardZStart + 0.6) {
      const guardLength = guardZEnd - guardZStart;
      const barGeo = new THREE.BoxGeometry(0.03, 0.04, guardLength);

      addMesh(barGeo, chassisMat, 0.05, -0.22, guardZStart + guardLength / 2);
      addMesh(barGeo, chassisMat, 0.05, -0.42, guardZStart + guardLength / 2);

      addMesh(barGeo, chassisMat, sx - 0.05, -0.22, guardZStart + guardLength / 2);
      addMesh(barGeo, chassisMat, sx - 0.05, -0.42, guardZStart + guardLength / 2);

      const bracketGeo = new THREE.BoxGeometry(0.02, 0.35, 0.03);
      const steps = 3;
      for (let s = 0; s < steps; s++) {
        const bZ = guardZStart + (s / (steps - 1)) * guardLength;
        addMesh(bracketGeo, chassisMat, 0.06, -0.3, bZ);
        addMesh(bracketGeo, chassisMat, sx - 0.06, -0.3, bZ);
      }
    }

    // 6. Mudguards (пластиковые брызговики над колесами)
    const mudWidth = 0.48;
    const mudTopGeo = new THREE.BoxGeometry(mudWidth, 0.02, 1.1);
    const mudFlapGeo = new THREE.BoxGeometry(mudWidth, 0.45, 0.02);

    for (const zPos of layout.axleZs) {
      const lX = 0.22;
      addMesh(mudTopGeo, blackMat, lX, -0.01, zPos);
      addMesh(mudFlapGeo, blackMat, lX, -0.235, zPos - 0.54);
      addMesh(mudFlapGeo, blackMat, lX, -0.235, zPos + 0.54);

      const rX = sx - 0.22;
      addMesh(mudTopGeo, blackMat, rX, -0.01, zPos);
      addMesh(mudFlapGeo, blackMat, rX, -0.235, zPos - 0.54);
      addMesh(mudFlapGeo, blackMat, rX, -0.235, zPos + 0.54);
    }

    // 7. Spare Wheel Carrier & Tool Box (держатель запаски и ящик)
    if (sz > 8) {
      const spareWheelGeo = new THREE.CylinderGeometry(0.48, 0.48, 0.24, 16);
      addMesh(spareWheelGeo, blackMat, sx / 2 - 0.3, -0.65, 6.2, 0, 0, Math.PI / 2);
      addMesh(spareWheelGeo, blackMat, sx / 2 + 0.3, -0.65, 6.2, 0, 0, Math.PI / 2);

      const toolBoxGeo = new THREE.BoxGeometry(0.45, 0.4, 0.7);
      addMesh(toolBoxGeo, blackMat, 0.3, -0.4, 7.5);
    }

    // 8. Rear Bumper (задний противоподкатный бампер) & Taillights
    const bumperGeo = new THREE.BoxGeometry(sx - 0.1, 0.12, 0.08);
    addMesh(bumperGeo, chassisMat, sx / 2, -0.5, 0.05);

    const bumperBracketGeo = new THREE.BoxGeometry(0.08, 0.35, 0.08);
    addMesh(bumperBracketGeo, chassisMat, 0.4, -0.25, 0.15);
    addMesh(bumperBracketGeo, chassisMat, sx - 0.4, -0.25, 0.15);

    const lightGeo = new THREE.BoxGeometry(0.25, 0.05, 0.01);
    addMesh(lightGeo, redMat, 0.4, -0.5, 0.005);
    addMesh(lightGeo, redMat, sx - 0.4, -0.5, 0.005);

    return group;
  }

  _createMiniCooperMesh() {
    const group = new THREE.Group();
    group.name = "miniCooper";

    const containerL = (this.containerL || 1360) / 100;
    group.position.set(-4.5, -1.0, containerL / 2);
    group.rotation.y = 0;

    // Materials for Iconic MINI Cooper S JCW Track Spoke / Rally White Alloy Wheels
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.85, metalness: 0.05 });
    const rimMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.1, metalness: 0.15 }); // Glossy Pure White Paint
    const lipMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.06, metalness: 0.25 });
    const capMat = new THREE.MeshLambertMaterial({ color: 0x0f172a, emissive: 0x020617 });
    const redAccentMat = new THREE.MeshLambertMaterial({ color: 0xdc2626 });
    const brakeMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.85, roughness: 0.2 });
    const caliperMat = new THREE.MeshLambertMaterial({ color: 0xdc2626 }); // Red Brembo Caliper

    const wheelRadius = 0.32;
    const wheelWidth = 0.22;

    const tireGeo = new THREE.CylinderGeometry(wheelRadius, wheelRadius, wheelWidth, 36);
    const rimGeo = new THREE.CylinderGeometry(0.245, 0.245, wheelWidth + 0.012, 32);
    const lipGeo = new THREE.CylinderGeometry(0.258, 0.258, 0.018, 32);
    const capGeo = new THREE.CylinderGeometry(0.08, 0.08, wheelWidth + 0.025, 20);
    const capRingGeo = new THREE.CylinderGeometry(0.088, 0.088, wheelWidth + 0.026, 20);
    const brakeGeo = new THREE.CylinderGeometry(0.215, 0.215, 0.028, 24);
    const caliperGeo = new THREE.BoxGeometry(0.075, 0.13, 0.065);

    const createSolidSteerableWheelUnit = (isLeft) => {
      const wheelPivot = new THREE.Group(); // Steerable Pivot (turns Left / Right with steering wheel)
      wheelPivot.rotation.order = 'YXZ';

      const rollingSpinGroup = new THREE.Group(); // Rolling Spin Group (rotates as car drives)
      rollingSpinGroup.rotation.order = 'YXZ';

      // 1. Michelin Pilot Sport Rubber Tire
      const tire = new THREE.Mesh(tireGeo, tireMat);
      tire.rotation.z = Math.PI / 2;
      tire.castShadow = true;
      rollingSpinGroup.add(tire);

      // 2. Glossy White Alloy Rim Ring
      const rim = new THREE.Mesh(rimGeo, rimMat);
      rim.rotation.z = Math.PI / 2;
      rollingSpinGroup.add(rim);

      // 3. White Outer Rim Lips
      const lipL = new THREE.Mesh(lipGeo, lipMat);
      lipL.rotation.z = Math.PI / 2;
      lipL.position.x = wheelWidth / 2;
      rollingSpinGroup.add(lipL);

      const lipR = new THREE.Mesh(lipGeo, lipMat);
      lipR.rotation.z = Math.PI / 2;
      lipR.position.x = -wheelWidth / 2;
      rollingSpinGroup.add(lipR);

      // 4. Black Center Hub Cap with Red JCW Ring Accent
      const cap = new THREE.Mesh(capGeo, capMat);
      cap.rotation.z = Math.PI / 2;
      rollingSpinGroup.add(cap);

      const capRing = new THREE.Mesh(capRingGeo, redAccentMat);
      capRing.rotation.z = Math.PI / 2;
      rollingSpinGroup.add(capRing);

      // 5. 10-Spoke MINI JCW Track Spoke White Rally Alloy Design
      const spokeGeo = new THREE.BoxGeometry(0.016, wheelWidth + 0.016, 0.42);
      for (let i = 0; i < 10; i++) {
        const spoke = new THREE.Mesh(spokeGeo, rimMat);
        spoke.rotation.x = (i * Math.PI * 2) / 10;
        rollingSpinGroup.add(spoke);
      }

      // Tire + Rim + Cap ALL belong to rollingSpinGroup, which belongs to wheelPivot!
      wheelPivot.add(rollingSpinGroup);

      // 6. Internal Ventilated Disc Brake Rotor & Red JCW Brembo Caliper
      const brake = new THREE.Mesh(brakeGeo, brakeMat);
      brake.rotation.z = Math.PI / 2;
      brake.position.x = isLeft ? -0.04 : 0.04;
      wheelPivot.add(brake);

      const caliper = new THREE.Mesh(caliperGeo, caliperMat);
      caliper.position.set(isLeft ? -0.04 : 0.04, 0.12, 0.08);
      wheelPivot.add(caliper);

      wheelPivot.userData = { rollingSpinGroup };
      return wheelPivot;
    };

    // Steerable Front Left & Front Right Wheel Assemblies
    this.miniFrontLeftWheel = createSolidSteerableWheelUnit(true);
    this.miniFrontLeftWheel.position.set(0.85, wheelRadius, 1.25);
    group.add(this.miniFrontLeftWheel);

    this.miniFrontRightWheel = createSolidSteerableWheelUnit(false);
    this.miniFrontRightWheel.position.set(-0.85, wheelRadius, 1.25);
    group.add(this.miniFrontRightWheel);

    // Rear Wheel Assemblies
    this.miniRearWheels = [];
    const rearL = createSolidSteerableWheelUnit(true);
    rearL.position.set(0.85, wheelRadius, -1.25);
    group.add(rearL);
    this.miniRearWheels.push(rearL);

    const rearR = createSolidSteerableWheelUnit(false);
    rearR.position.set(-0.85, wheelRadius, -1.25);
    group.add(rearR);
    this.miniRearWheels.push(rearR);

    const setupGltfCar = (gltfScene) => {
      const carModel = gltfScene.clone(true);

      carModel.traverse((child) => {
        if (child.isMesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          if (child.material) {
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            mats.forEach(mat => {
              mat.side = THREE.DoubleSide;
              mat.needsUpdate = true;
            });
          }

          const nodeName = child.name || '';

          // Hide original static model wheel meshes & detached floor nodes so only our steerable solid 3D wheels are visible
          const hideNodes = [
            'Object_124', 'Object_125', 'Object_126', 'Object_127', 'Object_128', 'Object_129',
            'Object_130', 'Object_131', 'Object_132', 'Object_133', 'Object_134', 'Object_135',
            'Object_136', 'Object_137', 'Object_138', 'Object_139', 'Object_140', 'Object_141',
            'Object_142', 'Object_143', 'Object_144', 'Object_145'
          ];
          if (hideNodes.includes(nodeName)) {
            child.visible = false;
          }
        }
      });

      const bbox = new THREE.Box3().setFromObject(carModel);
      const size = new THREE.Vector3();
      bbox.getSize(size);

      const maxDim = Math.max(size.x, size.y, size.z);
      const targetLength = 4.0;
      const scale = maxDim > 0 ? targetLength / maxDim : 1.0;

      carModel.scale.set(scale, scale, scale);

      const scaledBbox = new THREE.Box3().setFromObject(carModel);
      carModel.position.set(
        -(scaledBbox.max.x + scaledBbox.min.x) / 2,
        -scaledBbox.min.y,
        -(scaledBbox.max.z + scaledBbox.min.z) / 2
      );

      // Keep a stable body ref — never pitch/roll wheel pivots
      this.miniCarBody = carModel;
      group.add(carModel);
      this.requestRender();
    };

    if (cachedCooperGLTF) {
      setupGltfCar(cachedCooperGLTF);
    } else {
      const loader = new GLTFLoader();
      loader.load(
        '/models/cooper.glb',
        (gltf) => {
          cachedCooperGLTF = gltf.scene;
          setupGltfCar(gltf.scene);
        },
        undefined,
        (err) => {
          console.error("GLTF cooper.glb load error:", err);
        }
      );
    }

    return group;
  }

  handleForkliftCargoPickupToggle() {
    this._dropForkedCargo();
  }

  _dropForkedCargo() {
    if (!this.cargoGroup) return;
    for (const child of this.cargoGroup.children) {
      if (!child.userData?._forkLocal) continue;
      child.userData._forkLocal = null;
      child.userData._physVy = 0;
    }
    this._cargoNeedsPhys = true;
    this.requestRender();
  }

  _releaseMagicForkAttach() {
    if (!this.attachedCargoMeshes?.length) return;
    for (const mesh of [...this.attachedCargoMeshes]) {
      this.cargoGroup.attach(mesh);
      mesh.userData._forkLocal = null;
      mesh.userData._physVy = 0;
    }
    this.attachedCargoMeshes = [];
    this.attachedCargoMesh = null;
  }

  _attachCargoToForks(mesh) {
    if (!this.attachedCargoMeshes) this.attachedCargoMeshes = [];
    if (this.attachedCargoMeshes.includes(mesh)) return;

    this.forkCarriage.attach(mesh);
    mesh.userData._physVel = new THREE.Vector2(0, 0);
    this.attachedCargoMeshes.push(mesh);
    this.attachedCargoMesh = this.attachedCargoMeshes[0];
    this._layoutForkliftCargoStack();
  }

  _layoutForkliftCargoStack() {
    if (!this.attachedCargoMeshes?.length) return;

    const seatZ = this.forkCargoSeat?.z ?? 1.2;
    let stackY = 0.05;

    for (const mesh of this.attachedCargoMeshes) {
      const h = (mesh.userData?.h || 30) / 100;
      const l = (mesh.userData?.l || 30) / 100;
      // Center on forks; longer boxes sit a bit further out
      mesh.position.set(0, stackY + h / 2, seatZ + Math.min(l * 0.15, 0.25));
      mesh.rotation.set(0, 0, 0);
      stackY += h + 0.01; // tiny gap between stacked boxes
    }
  }

  _dropTopForkliftCargo() {
    if (!this.attachedCargoMeshes?.length) return;
    const mesh = this.attachedCargoMeshes.pop();
    this.attachedCargoMesh = this.attachedCargoMeshes[0] || null;
    this.cargoGroup.attach(mesh);
    this._settleDroppedCargo(mesh);
    this._layoutForkliftCargoStack();
  }

  _settleDroppedCargo(mesh) {
    const inside = this._applyDropY(mesh);
    if (inside) {
      mesh.userData.isStaged = false;
      mesh.userData.isManual = true;
      mesh.userData.packed = true;
    } else {
      mesh.userData.isStaged = true;
      mesh.userData.isManual = false;
      mesh.userData.packed = false;
    }
    mesh.rotation.set(0, mesh.rotation.y, 0);
    mesh.userData._physVel = new THREE.Vector2(0, 0);
    this._separateCargoAabb(mesh);
    this._applyDropY(mesh);
    this._syncCargoUserData(mesh);
    if (this.onCargoPlaced) this.onCargoPlaced(mesh.userData);
  }

  _dropAllForkliftCargo() {
    this._releaseMagicForkAttach();
    this._dropForkedCargo();
  }

  _isForkliftAttachedCargo(mesh) {
    return !!this.attachedCargoMeshes?.includes(mesh);
  }

  _getForkTineWorldBox() {
    if (!this.forklift?.visible || !this.forkCarriage) return null;
    this.forkCarriage.updateWorldMatrix(true, true);
    const box = new THREE.Box3();
    let found = false;
    this.forkCarriage.traverse((ch) => {
      if (ch.isMesh && ch.userData?.isForkTine) {
        box.expandByObject(ch);
        found = true;
      }
    });
    if (found) return box;
    if (!this.forkTip) return null;
    const p = new THREE.Vector3();
    this.forkTip.getWorldPosition(p);
    const size = new THREE.Vector3(0.72, 0.07, 1.15);
    const center = p.clone();
    center.y -= 0.02;
    box.setFromCenterAndSize(center, size);
    return box;
  }

  _aabbOverlapXZ(a, b, minOverlap = 0.04) {
    const ox = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
    const oz = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
    return ox > minOverlap && oz > minOverlap;
  }

  _cargoFloorTop(mesh) {
    if (this._isCargoInsideTrailer(mesh)) return this.trailerFloorY ?? 0;
    return -1;
  }

  _updateCargoBodies(dt) {
    this._releaseMagicForkAttach();
    if (!this.cargoGroup) return false;

    const meshes = [];
    for (const child of this.cargoGroup.children) {
      if (!child.isMesh || !child.userData?.w) continue;
      if (child === this.draggedMesh) continue;
      if (!child.userData._physVel) child.userData._physVel = new THREE.Vector2(0, 0);
      if (child.userData._physVy == null) child.userData._physVy = 0;
      meshes.push(child);
    }
    if (!meshes.length) return false;

    meshes.sort((a, b) => a.position.y - b.position.y);
    this.cargoGroup.updateWorldMatrix(true, true);
    const forkBox = this.currentVehicle === 'forklift' ? this._getForkTineWorldBox() : null;
    const G = 9.8;
    let moving = false;
    const sy = (this.containerH || 0) / 100;
    const floorY0 = this.trailerFloorY ?? 0;

    for (const mesh of meshes) {
      const h = (mesh.userData.h || 30) / 100;
      const hw = (mesh.userData.w || 30) / 200;
      const hl = (mesh.userData.l || 30) / 200;
      let supportTop = this._cargoFloorTop(mesh);

      for (const other of meshes) {
        if (other === mesh) continue;
        const oh = (other.userData.h || 30) / 200;
        if (other.position.y + oh > mesh.position.y + 0.01) continue;
        const ow = other.userData.w / 200;
        const ol = other.userData.l / 200;
        const ox = hw + ow - Math.abs(mesh.position.x - other.position.x);
        const oz = hl + ol - Math.abs(mesh.position.z - other.position.z);
        if (ox > 0.04 && oz > 0.04) {
          supportTop = Math.max(supportTop, other.position.y + oh);
        }
      }

      let onForks = false;
      if (forkBox) {
        const meshBox = new THREE.Box3().setFromObject(mesh);
        if (this._aabbOverlapXZ(meshBox, forkBox, 0.05)) {
          const forkTop = forkBox.max.y;
          const bottom = meshBox.min.y;
          if (forkTop >= bottom - 0.12 && forkTop <= bottom + Math.min(0.4, h * 0.65)) {
            const forkWorld = new THREE.Vector3();
            mesh.getWorldPosition(forkWorld);
            forkWorld.y = forkTop;
            this.cargoGroup.worldToLocal(forkWorld);
            supportTop = Math.max(supportTop, forkWorld.y);
            onForks = forkWorld.y >= supportTop - 0.02;
          }
        }
      }

      const restY = supportTop + h / 2;
      const rideForks = (world) => {
        this.cargoGroup.worldToLocal(world);
        if (world.y < restY) world.y = restY;
        mesh.position.copy(world);
        mesh.userData._physVy = 0;
        if (mesh.userData._physVel) mesh.userData._physVel.set(0, 0);
      };
      if (onForks && mesh.userData._forkLocal && this.forkCarriage) {
        const world = mesh.userData._forkLocal.clone();
        this.forkCarriage.localToWorld(world);
        rideForks(world);
        moving = true;
      } else if (onForks && this.forkCarriage) {
        const world = new THREE.Vector3();
        mesh.getWorldPosition(world);
        world.y = forkBox.max.y + h / 2;
        this.forkCarriage.worldToLocal(world);
        mesh.userData._forkLocal = world.clone();
        this.forkCarriage.localToWorld(world);
        rideForks(world);
        moving = true;
      } else {
        mesh.userData._forkLocal = null;
        mesh.userData._physVy -= G * dt;
        mesh.position.y += mesh.userData._physVy * dt;
        if (mesh.position.y <= restY) {
          mesh.position.y = restY;
          if (mesh.userData._physVy < 0) mesh.userData._physVy = 0;
        } else {
          moving = true;
        }
        if (Math.abs(mesh.userData._physVy) > 0.05) moving = true;
      }

      if (this._isCargoInsideTrailer(mesh) && sy > 0) {
        const maxY = floorY0 + sy - h / 2;
        if (mesh.position.y > maxY) {
          mesh.position.y = maxY;
          mesh.userData._physVy = Math.min(0, mesh.userData._physVy);
        }
      }

      const inside = this._isCargoInsideTrailer(mesh);
      mesh.userData.isStaged = !inside;
      mesh.userData.isManual = !!inside;
      mesh.userData.packed = !!inside;
      this._syncCargoUserData(mesh);
    }

    return moving;
  }

  _findForkliftPickupTarget() {
    if (!this.forkCarriage) return null;

    const tip = this.forkTip || this.forkCarriage;
    const forkWorldPos = new THREE.Vector3();
    tip.getWorldPosition(forkWorldPos);

    const forkQuat = new THREE.Quaternion();
    this.forklift.getWorldQuaternion(forkQuat);
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(forkQuat);

    let best = null;
    let bestScore = Infinity;

    for (const child of this.cargoGroup.children) {
      if (!child.isMesh || !child.userData?.w) continue;
      if (this._isForkliftAttachedCargo(child)) continue;

      const itemPos = new THREE.Vector3();
      child.getWorldPosition(itemPos);

      const toItem = itemPos.clone().sub(forkWorldPos);
      const dist = toItem.length();
      if (dist > 2.8) continue;

      const box = new THREE.Box3().setFromObject(child);
      const bottomY = box.min.y;
      const yGap = forkWorldPos.y - bottomY;
      if (yGap < -0.2 || yGap > 0.55) continue;

      const dir = toItem.lengthSq() > 1e-6 ? toItem.normalize() : forward.clone();
      const forwardDot = dir.dot(forward);
      if (forwardDot < 0.15) continue;

      const score = dist + Math.abs(yGap) * 1.5 - Math.max(0, forwardDot) * 0.8;
      if (score < bestScore) {
        bestScore = score;
        best = child;
      }
    }

    return best;
  }

  _getForkliftCargoMeshes() {
    const list = [];
    for (const child of this.cargoGroup.children) {
      if (!child.isMesh || !child.userData?.w) continue;
      if (this._isForkliftAttachedCargo(child)) continue;
      if (!child.userData._physVel) child.userData._physVel = new THREE.Vector2(0, 0);
      list.push(child);
    }
    return list;
  }

  _updateForkliftPhysics() {
    if (!this.forklift || !this.forkVelocity) return;

    const cargoMeshes = this._getForkliftCargoMeshes();
    this.cargoGroup.updateWorldMatrix(true, true);
    if (this.containerGroup) this.containerGroup.updateWorldMatrix(true, true);

    const yaw = this.forkAngle || 0;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);

    // Chassis hull only (no fork tips) — tips may reach into doorway for pickup
    const hullLocal = [
      [0.55, 0.4, 0.75],
      [-0.55, 0.4, 0.75],
      [0.55, 0.4, -1.2],
      [-0.55, 0.4, -1.2],
      [0.45, 1.0, 0.15],
      [-0.45, 1.0, 0.15],
      [0.0, 0.55, 0.1],
      [0.0, 0.55, -0.6],
    ];

    const worldHull = hullLocal.map(([lx, ly, lz]) => new THREE.Vector3(
      this.forklift.position.x + lx * cos + lz * sin,
      this.forklift.position.y + ly,
      this.forklift.position.z - lx * sin + lz * cos
    ));

    let hitThisFrame = false;

    // ——— 1) Trailer is SOLID: keep chassis outside the cargo volume ———
    if (this.containerW && this.containerL && this.containerGroup) {
      const invTrail = new THREE.Matrix4().copy(this.containerGroup.matrixWorld).invert();
      const sx = this.containerW / 100;
      const sy = (this.containerH || 260) / 100;
      const sz = this.containerL / 100;
      const margin = 0.08;

      for (const wp of worldHull) {
        const local = wp.clone().applyMatrix4(invTrail);

        // Inside (or slightly into) the trailer box?
        if (
          local.x < -margin || local.x > sx + margin ||
          local.z < -margin || local.z > sz + margin ||
          local.y < -1.2 || local.y > sy + 0.6
        ) continue;

        const distLeft = local.x - (-margin);
        const distRight = (sx + margin) - local.x;
        const distRear = local.z - (-margin);   // open doors at z=0
        const distFront = (sz + margin) - local.z;
        const minDist = Math.min(distLeft, distRight, distRear, distFront);

        let pushLocalX = 0;
        let pushLocalZ = 0;
        if (minDist === distLeft) pushLocalX = -distLeft;
        else if (minDist === distRight) pushLocalX = distRight;
        else if (minDist === distRear) pushLocalZ = -distRear;
        else pushLocalZ = distFront;

        const pushWorld = new THREE.Vector3(pushLocalX, 0, pushLocalZ)
          .transformDirection(this.containerGroup.matrixWorld);
        const n = new THREE.Vector2(pushWorld.x, pushWorld.z);
        const nLen = n.length();
        if (nLen < 1e-8) continue;
        n.multiplyScalar(1 / nLen);

        const sep = Math.max(minDist, 0.04);
        this.forklift.position.x += n.x * sep;
        this.forklift.position.z += n.y * sep;

        const into = this.forkVelocity.dot(n);
        if (into < 0) {
          this.forkVelocity.sub(n.clone().multiplyScalar(1.45 * into));
        }

        if (this.forkVelocity.length() > 0.012 && !hitThisFrame) {
          this.collisionShake = Math.min(this.forkVelocity.length() * 2.0, 0.2);
          hitThisFrame = true;
        }
        break;
      }
    }

    // ——— 2) Cargo collision in world XZ (mast can hit boxes even from below bed) ———
    // Recompute hull after trailer separation
    const worldHull2 = hullLocal.map(([lx, ly, lz]) => new THREE.Vector3(
      this.forklift.position.x + lx * cos + lz * sin,
      this.forklift.position.y + ly,
      this.forklift.position.z - lx * sin + lz * cos
    ));

    for (const mesh of cargoMeshes) {
      if (mesh.userData._forkLocal) continue;
      const box = new THREE.Box3().setFromObject(mesh);
      // Expand slightly so contact feels solid
      box.min.x -= 0.02; box.min.z -= 0.02;
      box.max.x += 0.02; box.max.z += 0.02;
      // Vertical: collide if hull overlaps cargo height band (or mast sticks through bed)
      box.min.y -= 0.4;
      box.max.y += 0.2;

      for (const wp of worldHull2) {
        if (
          wp.x < box.min.x || wp.x > box.max.x ||
          wp.z < box.min.z || wp.z > box.max.z ||
          wp.y < box.min.y || wp.y > box.max.y
        ) continue;

        const distLeft = wp.x - box.min.x;
        const distRight = box.max.x - wp.x;
        const distBack = wp.z - box.min.z;
        const distFront = box.max.z - wp.z;
        const minDist = Math.min(distLeft, distRight, distBack, distFront);

        let nx = 0;
        let nz = 0;
        if (minDist === distLeft) nx = -1;
        else if (minDist === distRight) nx = 1;
        else if (minDist === distBack) nz = -1;
        else nz = 1;

        const sep = Math.max(minDist, 0.03);
        this.forklift.position.x += nx * sep;
        this.forklift.position.z += nz * sep;

        const n = new THREE.Vector2(nx, nz);
        const into = this.forkVelocity.dot(n);
        if (into < 0) {
          this.forkVelocity.sub(n.clone().multiplyScalar(1.4 * into));
        }

        // Push cargo in cargoGroup local space
        const pushWorld = new THREE.Vector3(nx, 0, nz);
        const pushLocal = pushWorld.clone().transformDirection(
          new THREE.Matrix4().copy(this.cargoGroup.matrixWorld).invert()
        );
        const mass = Math.max(1, mesh.userData.weight || 10);
        const impactSpeed = this.forkVelocity.length();
        const impulse = Math.min(Math.max(impactSpeed, 0.02) * (30 / mass), 0.2);
        mesh.userData._physVel.x += pushLocal.x * impulse;
        mesh.userData._physVel.y += pushLocal.z * impulse;

        if (impactSpeed > 0.008 && !hitThisFrame) {
          this.collisionShake = Math.min(Math.max(impactSpeed, 0.04) * 2.5, 0.22);
          hitThisFrame = true;
        }
        break;
      }
    }

    // ——— 3) Integrate cargo sliding ———
    const cw = (this.containerW || 235) / 100;
    const cl = (this.containerL || 1360) / 100;

    for (const mesh of cargoMeshes) {
      const vel = mesh.userData._physVel;
      if (mesh.userData._forkLocal || !vel || vel.lengthSq() < 1e-8) continue;

      mesh.position.x += vel.x;
      mesh.position.z += vel.y;
      vel.multiplyScalar(0.88);

      const h = (mesh.userData.h || 30) / 100;
      const hw = (mesh.userData.w || 30) / 100 / 2;
      const hl = (mesh.userData.l || 30) / 100 / 2;

      const inside =
        mesh.position.x > -0.5 && mesh.position.x < cw + 0.5 &&
        mesh.position.z > -0.5 && mesh.position.z < cl + 0.5;
      if (inside) {
        mesh.position.y = Math.max(mesh.position.y, h / 2);
        if (mesh.position.x < hw) {
          mesh.position.x = hw;
          vel.x = Math.abs(vel.x) * 0.25;
        }
        if (mesh.position.x > cw - hw) {
          mesh.position.x = cw - hw;
          vel.x = -Math.abs(vel.x) * 0.25;
        }
        if (mesh.position.z > cl - hl) {
          mesh.position.z = cl - hl;
          vel.y = -Math.abs(vel.y) * 0.25;
        }
        // Keep near rear for unloading, but don't fall out z<0 unless pushed hard
        if (mesh.position.z < hl) {
          mesh.position.z = hl;
          vel.y = Math.abs(vel.y) * 0.2;
        }
      }

      if (vel.lengthSq() < 1e-6) vel.set(0, 0);
      this._syncCargoUserData(mesh);
    }

    // ——— 4) Cargo ↔ cargo ———
    for (let i = 0; i < cargoMeshes.length; i++) {
      for (let j = i + 1; j < cargoMeshes.length; j++) {
        const a = cargoMeshes[i];
        const b = cargoMeshes[j];
        const aw = (a.userData.w / 100) / 2;
        const al = (a.userData.l / 100) / 2;
        const ah = (a.userData.h / 100) / 2;
        const bw = (b.userData.w / 100) / 2;
        const bl = (b.userData.l / 100) / 2;
        const bh = (b.userData.h / 100) / 2;

        if (a.userData._forkLocal || b.userData._forkLocal) continue;
        const dx = b.position.x - a.position.x;
        const dz = b.position.z - a.position.z;
        const overlapX = aw + bw - Math.abs(dx);
        const overlapZ = al + bl - Math.abs(dz);
        const overlapY = ah + bh - Math.abs(a.position.y - b.position.y);
        if (overlapX <= 0 || overlapZ <= 0 || overlapY <= 0) continue;

        const massA = Math.max(1, a.userData.weight || 10);
        const massB = Math.max(1, b.userData.weight || 10);
        const invA = 1 / massA;
        const invB = 1 / massB;
        const invSum = invA + invB;

        if (overlapY < overlapX && overlapY < overlapZ) {
          const push = (overlapY + 0.002) * Math.sign((b.position.y - a.position.y) || 1);
          a.position.y -= push * (invA / invSum);
          b.position.y += push * (invB / invSum);
          continue;
        }

        if (overlapX < overlapZ) {
          const push = (overlapX + 0.002) * Math.sign(dx || 1);
          a.position.x -= push * (invA / invSum);
          b.position.x += push * (invB / invSum);
          const jImp = (-(b.userData._physVel.x - a.userData._physVel.x) * 0.4) / invSum;
          a.userData._physVel.x -= jImp * invA;
          b.userData._physVel.x += jImp * invB;
        } else {
          const push = (overlapZ + 0.002) * Math.sign(dz || 1);
          a.position.z -= push * (invA / invSum);
          b.position.z += push * (invB / invSum);
          const jImp = (-(b.userData._physVel.y - a.userData._physVel.y) * 0.4) / invSum;
          a.userData._physVel.y -= jImp * invA;
          b.userData._physVel.y += jImp * invB;
        }
      }
    }
  }

  _createForkliftMesh() {
    const group = new THREE.Group();
    group.name = "forklift";

    const containerL = (this.containerL || 1360) / 100;
    group.position.set(-8.5, -1.0, containerL / 2 - 2.0);
    group.rotation.y = Math.PI / 2;
    this.forkAngle = group.rotation.y;

    this.forkCarriage = new THREE.Group();
    this.forkCarriage.name = "forkCarriage";
    this.forkLiftY = 0;
    this.forkTip = new THREE.Object3D();
    this.forkTip.position.set(0, 0.22, 1.75);
    this.forkCarriage.add(this.forkTip);
    this.forkRearLeftWheel = null;
    this.forkRearRightWheel = null;
    this.forkFrontWheels = null;

    // Solid steerable rear tires (do NOT cut them from the GLB — that shreds the body).
    const addProceduralRearWheels = (parent) => {
      const tireMat = new THREE.MeshStandardMaterial({
        color: 0x111827,
        roughness: 0.92,
        metalness: 0.02,
      });
      const hubMat = new THREE.MeshStandardMaterial({
        color: 0xd1d5db,
        metalness: 0.55,
        roughness: 0.35,
      });
      const rimMat = new THREE.MeshStandardMaterial({
        color: 0x4b5563,
        metalness: 0.4,
        roughness: 0.45,
      });

      const wheelRadius = 0.30;
      const wheelWidth = 0.20;

      const buildWheel = (x, name) => {
        const pivot = new THREE.Group();
        pivot.name = name;
        // Slightly outside chassis so tires read clearly and cover baked stubs
        pivot.position.set(x, wheelRadius, -1.05);
        pivot.rotation.order = 'YXZ';

        const spin = new THREE.Group();
        spin.rotation.order = 'YXZ';

        const tire = new THREE.Mesh(
          new THREE.CylinderGeometry(wheelRadius, wheelRadius, wheelWidth, 28),
          tireMat
        );
        tire.rotation.z = Math.PI / 2;
        tire.castShadow = true;
        tire.receiveShadow = true;
        spin.add(tire);

        const rim = new THREE.Mesh(
          new THREE.CylinderGeometry(wheelRadius * 0.62, wheelRadius * 0.62, wheelWidth + 0.02, 20),
          rimMat
        );
        rim.rotation.z = Math.PI / 2;
        spin.add(rim);

        const hub = new THREE.Mesh(
          new THREE.CylinderGeometry(0.08, 0.08, wheelWidth + 0.04, 12),
          hubMat
        );
        hub.rotation.z = Math.PI / 2;
        spin.add(hub);

        pivot.add(spin);
        pivot.userData.spinGroup = spin;
        parent.add(pivot);
        return pivot;
      };

      this.forkRearLeftWheel = buildWheel(0.62, 'forkRearLeft');
      this.forkRearRightWheel = buildWheel(-0.62, 'forkRearRight');
    };

    const addProceduralForks = (parent, frontZ) => {
      const steel = new THREE.MeshStandardMaterial({
        color: 0xb0b7c0,
        metalness: 0.85,
        roughness: 0.28,
      });
      const paint = new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        metalness: 0.35,
        roughness: 0.45,
      });

      const mast = new THREE.Group();
      mast.position.set(0, 0, frontZ - 0.05);
      parent.add(mast);

      const railL = new THREE.Mesh(new THREE.BoxGeometry(0.07, 2.0, 0.1), paint);
      railL.position.set(0.38, 1.0, 0);
      railL.castShadow = true;
      mast.add(railL);
      const railR = railL.clone();
      railR.position.x = -0.38;
      mast.add(railR);

      mast.add(this.forkCarriage);
      this.forkCarriage.position.set(0, 0.15, 0.08);

      const backrest = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.55, 0.06), paint);
      backrest.position.set(0, 0.28, 0);
      backrest.castShadow = true;
      this.forkCarriage.add(backrest);

      const tineGeo = new THREE.BoxGeometry(0.12, 0.055, 1.15);
      const tineL = new THREE.Mesh(tineGeo, steel);
      tineL.position.set(0.28, 0.03, 0.58);
      tineL.castShadow = true;
      tineL.userData.isForkTine = true;
      this.forkCarriage.add(tineL);
      const tineR = tineL.clone();
      tineR.position.x = -0.28;
      tineR.userData.isForkTine = true;
      this.forkCarriage.add(tineR);

      this.forkTip.position.set(0, 0.06, 1.15);
      this.forkLiftBaseY = 0.15;
      this.forkCargoSeat = new THREE.Vector3(0, 0.1, 0.7);
      this.forkCarriage.position.y = this.forkLiftBaseY;
    };

    const setupGltfForklift = (gltfScene) => {
      while (group.children.length) group.remove(group.children[0]);
      [...this.forkCarriage.children].forEach((ch) => {
        if (ch !== this.forkTip) this.forkCarriage.remove(ch);
      });
      this.forkCarriage.position.set(0, 0, 0);
      this.forkTip.position.set(0, 0.22, 1.75);
      this.forkRearLeftWheel = null;
      this.forkRearRightWheel = null;

      const forkliftModel = gltfScene.clone(true);

      const bbox = new THREE.Box3().setFromObject(forkliftModel);
      const size = new THREE.Vector3();
      bbox.getSize(size);
      const maxDim = Math.max(size.x, size.y, size.z);
      const scale = maxDim > 0 ? 3.4 / maxDim : 1.0;
      forkliftModel.scale.set(scale, scale, scale);

      const scaledBbox = new THREE.Box3().setFromObject(forkliftModel);
      forkliftModel.position.set(
        -(scaledBbox.max.x + scaledBbox.min.x) / 2,
        -scaledBbox.min.y,
        -(scaledBbox.max.z + scaledBbox.min.z) / 2
      );

      forkliftModel.updateWorldMatrix(true, true);
      const modelInverse = new THREE.Matrix4().copy(forkliftModel.matrixWorld).invert();

      const meshes = [];
      forkliftModel.traverse((child) => {
        if (child.isMesh && child.geometry) meshes.push(child);
      });

      let extractedForkTris = 0;

      meshes.forEach((child) => {
        child.castShadow = true;
        child.receiveShadow = true;

        const baked = child.geometry.clone();
        if (!baked.index) {
          const nVerts = baked.attributes.position.count;
          const idxArr = new Array(nVerts);
          for (let i = 0; i < nVerts; i++) idxArr[i] = i;
          baked.setIndex(idxArr);
        }

        const toModelLocal = new THREE.Matrix4().multiplyMatrices(modelInverse, child.matrixWorld);
        baked.applyMatrix4(toModelLocal);

        const posAttr = baked.attributes.position;
        const idxAttr = baked.index;
        const bodyIdx = [];
        const forkIdx = [];
        const vA = new THREE.Vector3();
        const vB = new THREE.Vector3();
        const vC = new THREE.Vector3();

        // Only split forks for lift animation. Keep rear of body intact.
        for (let i = 0; i < idxAttr.count; i += 3) {
          const a = idxAttr.getX(i);
          const b = idxAttr.getX(i + 1);
          const c = idxAttr.getX(i + 2);
          vA.fromBufferAttribute(posAttr, a);
          vB.fromBufferAttribute(posAttr, b);
          vC.fromBufferAttribute(posAttr, c);

          const avgY = (vA.y + vB.y + vC.y) / 3;
          const avgZ = (vA.z + vB.z + vC.z) / 3;
          const isFork = avgZ > 1.05 && avgY < 0.38;

          if (isFork) forkIdx.push(a, b, c);
          else bodyIdx.push(a, b, c);
        }

        const mat = child.material;
        if (mat) {
          const mats = Array.isArray(mat) ? mat : [mat];
          mats.forEach((m) => {
            m.side = THREE.DoubleSide;
            m.needsUpdate = true;
          });
        }

        child.visible = false;

        if (bodyIdx.length > 0) {
          const bodyGeo = baked.clone();
          bodyGeo.setIndex(bodyIdx);
          bodyGeo.computeVertexNormals();
          const bodyMesh = new THREE.Mesh(bodyGeo, mat);
          bodyMesh.castShadow = true;
          bodyMesh.receiveShadow = true;
          bodyMesh.name = "forkliftBody";
          forkliftModel.add(bodyMesh);
        }

        if (forkIdx.length > 0) {
          extractedForkTris += forkIdx.length / 3;
          const forkGeo = baked.clone();
          forkGeo.setIndex(forkIdx);
          forkGeo.computeVertexNormals();
          const forkMesh = new THREE.Mesh(forkGeo, mat);
          forkMesh.castShadow = true;
          forkMesh.receiveShadow = true;
          forkMesh.name = "forkliftForks";
          forkMesh.userData.isForkTine = true;
          this.forkCarriage.add(forkMesh);
        }
      });

      forkliftModel.add(this.forkCarriage);
      this.forkLiftBaseY = 0;
      this.forkCargoSeat = new THREE.Vector3(0, 0.28, 1.35);
      this.forkCarriage.position.y = this.forkLiftBaseY;

      // Always use clean procedural rear tires for steering
      addProceduralRearWheels(forkliftModel);

      if (extractedForkTris < 50) {
        meshes.forEach((child) => { child.visible = true; });
        [...forkliftModel.children].forEach((ch) => {
          if (ch.name === "forkliftBody") forkliftModel.remove(ch);
        });
        [...this.forkCarriage.children].forEach((ch) => {
          if (ch !== this.forkTip) this.forkCarriage.remove(ch);
        });
        addProceduralForks(forkliftModel, 1.7);
      }

      group.add(forkliftModel);
      this.requestRender();
    };

    if (cachedForkliftGLTF) {
      setupGltfForklift(cachedForkliftGLTF);
    } else {
      const loader = new GLTFLoader();
      loader.load(
        '/models/forklift.glb',
        (gltf) => {
          cachedForkliftGLTF = gltf.scene;
          setupGltfForklift(gltf.scene);
        },
        undefined,
        (err) => {
          console.error("GLTF forklift.glb load error:", err);
        }
      );
    }

    return group;
  }

  switchActiveVehicle(type = null) {
    if (!this.forklift) {
      this.forklift = this._createForkliftMesh();
      this.scene.add(this.forklift);
    }
    if (!this.miniCooper) {
      this.miniCooper = this._createMiniCooperMesh();
      this.scene.add(this.miniCooper);
    }

    const cycle = ['truck', 'mini', 'forklift'];
    if (type) {
      this.currentVehicle = type;
    } else {
      const idx = cycle.indexOf(this.currentVehicle);
      this.currentVehicle = cycle[(idx + 1) % cycle.length];
    }

    if (this.miniCooper) this.miniCooper.visible = (this.currentVehicle === 'mini');
    if (this.forklift) this.forklift.visible = (this.currentVehicle === 'forklift');
    if (this.currentVehicle !== 'forklift') this._setForkTargetMesh(null);

    const pill = document.getElementById('vehicle-switch-pill');
    if (pill) {
      if (this.currentVehicle === 'truck') {
        pill.innerHTML = '🚚 Тягач MAN [Клик / Нажмите V]';
        pill.style.background = '#2563eb';
      } else if (this.currentVehicle === 'mini') {
        pill.innerHTML = '🏎️ Mini Drift [Клик / Нажмите V]';
        pill.style.background = '#e11d48';
      } else {
        pill.innerHTML = '🚜 Вилочный Погрузчик [Вилы под коробку | Q/E высота | V]';
        pill.style.background = '#d97706';
      }
    }

    if (this.currentVehicle === 'mini' && this.miniCooper) {
      const pos = this.miniCooper.position;
      this.controls.target.copy(pos);
      this.camera.position.set(pos.x - 7, pos.y + 4.5, pos.z - 11);
    } else if (this.currentVehicle === 'forklift' && this.forklift) {
      const pos = this.forklift.position;
      this.controls.target.copy(pos);
      this.camera.position.set(pos.x - 5, pos.y + 3.8, pos.z - 7);
    } else if (this.truckCabin) {
      const pos = this.truckCabin.position;
      this.controls.target.copy(pos);
      this.camera.position.set(pos.x - 11, pos.y + 8.5, pos.z - 20);
    }

    this.controls.update();
    this.requestRender();
  }

  captureMultiAngleSnapshots(containerDim = { w: 245, h: 260, l: 1360 }) {
    if (!this.renderer || !this.camera || !this.scene) return null;

    const originalPos = this.camera.position.clone();
    const originalTarget = this.controls.target.clone();

    const cW = (containerDim?.w || 245) / 100;
    const cH = (containerDim?.h || 260) / 100;
    const cL = (containerDim?.l || 1360) / 100;

    const xCenter = cW / 2;
    const yCenter = cH / 2 + 0.2;
    const zCenter = cL / 2 + 1.8;
    const maxDim = Math.max(cW, cH, cL + 3.8);

    const center = new THREE.Vector3(xCenter, yCenter, zCenter);

    const captureAngle = (camPos, targetPos) => {
      this.camera.position.copy(camPos);
      this.controls.target.copy(targetPos);
      this.camera.lookAt(targetPos);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      return this.renderer.domElement.toDataURL('image/png');
    };

    const snapshots = {
      isometric: captureAngle(
        new THREE.Vector3(-cW * 1.8, cH * 2.5, zCenter + cL * 0.9),
        center
      ),
      top: captureAngle(
        new THREE.Vector3(xCenter, cH + maxDim * 1.25, zCenter),
        center
      ),
      side: captureAngle(
        new THREE.Vector3(-xCenter - maxDim * 1.35, yCenter, zCenter),
        center
      ),
      rear: captureAngle(
        new THREE.Vector3(xCenter, yCenter, -cL * 1.1),
        new THREE.Vector3(xCenter, yCenter, cL / 2)
      )
    };

    this.camera.position.copy(originalPos);
    this.controls.target.copy(originalTarget);
    this.camera.lookAt(originalTarget);
    this.controls.update();
    this.requestRender();

    return snapshots;
  }

  setCameraPresetView(presetName, containerDim = null, animate = true) {
    if (!this.camera || !this.controls) return;

    const cW = (containerDim?.w || this.containerW || 245) / 100;
    const cH = (containerDim?.h || this.containerH || 260) / 100;
    const cL = (containerDim?.l || this.containerL || 1360) / 100;

    // Center of full vehicle (trailer + truck cabin which extends forward by ~3.6m)
    const xCenter = cW / 2;
    const yCenter = cH / 2 + 0.2;
    const zCenter = cL / 2 + 1.8;

    const maxDim = Math.max(cW, cH, cL + 3.8);
    const centerTarget = new THREE.Vector3(xCenter, yCenter, zCenter);
    let targetCamPos;

    switch (presetName) {
      case 'top':
        targetCamPos = new THREE.Vector3(xCenter, cH + maxDim * 1.25, zCenter);
        break;
      case 'side':
        // Look directly at side profile (Z-axis along truck body)
        targetCamPos = new THREE.Vector3(-xCenter - maxDim * 1.35, yCenter, zCenter);
        break;
      case 'rear':
        // Look directly from behind doors towards container front
        targetCamPos = new THREE.Vector3(xCenter, yCenter, -cL * 1.1);
        centerTarget.set(xCenter, yCenter, cL / 2);
        break;
      case 'isometric':
      case 'default':
      default:
        targetCamPos = new THREE.Vector3(-cW * 1.8, cH * 2.5, zCenter + cL * 0.9);
        break;
    }

    const applyOffset = () => {
      const appEl = document.getElementById('app');
      const sidebarOpen = !(appEl && appEl.classList.contains('sidebar-closed'));
      this.applySidebarViewOffset(sidebarOpen, true);
    };

    if (!animate) {
      this.camera.position.copy(targetCamPos);
      this.controls.target.copy(centerTarget);
      this.controls.update();
      applyOffset();
      this.requestRender();
      return;
    }

    const startCamPos = this.camera.position.clone();
    const startTarget = this.controls.target.clone();
    const startTime = performance.now();
    const duration = 600;

    const animateCamera = (now) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / duration);
      const ease = 1 - Math.pow(1 - progress, 3);

      this.camera.position.lerpVectors(startCamPos, targetCamPos, ease);
      this.controls.target.lerpVectors(startTarget, centerTarget, ease);
      this.controls.update();
      applyOffset();
      this.requestRender();

      if (progress < 1) {
        requestAnimationFrame(animateCamera);
      } else {
        this.camera.position.copy(targetCamPos);
        this.controls.target.copy(centerTarget);
        this.controls.update();
        applyOffset();
        this.requestRender();
      }
    };
    requestAnimationFrame(animateCamera);
  }

  setStepChangeCallback(fn) {
    this.onStepChangeCallback = fn;
  }

  setPlaybackSpeed(speed) {
    this.playbackState.speed = Math.max(0.5, Number(speed) || 2);
    if (this.playbackState.isPlaying) {
      this.pauseLoadingAnimation();
      this.playLoadingAnimation();
    }
  }

  toggleLoadingAnimation() {
    if (this.playbackState.isPlaying) {
      this.pauseLoadingAnimation();
    } else {
      this.playLoadingAnimation();
    }
  }

  playLoadingAnimation() {
    if (this.playbackState.totalSteps === 0) return;
    if (this.playbackState.currentStep >= this.playbackState.totalSteps) {
      this.setLoadingStep(0, false);
    }
    this.playbackState.isPlaying = true;
    this._notifyStepChange();

    const interval = Math.max(120, 1000 / (1.5 * this.playbackState.speed));
    if (this.playbackState.timerId) clearInterval(this.playbackState.timerId);
    this.playbackState.timerId = setInterval(() => {
      if (this.playbackState.currentStep < this.playbackState.totalSteps) {
        this.setLoadingStep(this.playbackState.currentStep + 1, true);
      } else {
        this.pauseLoadingAnimation();
      }
    }, interval);
  }

  pauseLoadingAnimation() {
    this.playbackState.isPlaying = false;
    if (this.playbackState.timerId) {
      clearInterval(this.playbackState.timerId);
      this.playbackState.timerId = null;
    }
    this._notifyStepChange();
  }

  setLoadingStep(step, animate = true) {
    const total = this.playbackState.totalSteps;
    const clampedStep = Math.max(0, Math.min(step, total));
    this.playbackState.currentStep = clampedStep;

    const itemsToDraw = (this.playbackState.placedItems || []).slice(0, clampedStep);
    this._renderCargoStep(itemsToDraw, this.playbackState.pallets, this.playbackState.stagedItems, animate, clampedStep);
    this._notifyStepChange();
  }

  _notifyStepChange() {
    if (typeof this.onStepChangeCallback === 'function') {
      const step = this.playbackState.currentStep;
      const total = this.playbackState.totalSteps;
      const currentItem = step > 0 && this.playbackState.placedItems ? this.playbackState.placedItems[step - 1] : null;
      this.onStepChangeCallback({
        step,
        totalSteps: total,
        isPlaying: this.playbackState.isPlaying,
        speed: this.playbackState.speed,
        item: currentItem
      });
    }
  }

  drawCargo(placedItems = [], pallets = [], stagedItems = []) {
    this.playbackState.placedItems = placedItems || [];
    this.playbackState.pallets = pallets || [];
    this.playbackState.stagedItems = stagedItems || [];
    this.playbackState.totalSteps = (placedItems || []).length;
    this.playbackState.currentStep = this.playbackState.totalSteps;
    this.playbackState.isPlaying = false;
    if (this.playbackState.timerId) {
      clearInterval(this.playbackState.timerId);
      this.playbackState.timerId = null;
    }

    this._renderCargoStep(this.playbackState.placedItems, pallets, stagedItems, false, this.playbackState.totalSteps);
    this._notifyStepChange();
  }

  _renderCargoStep(placedItems, pallets = [], stagedItems = [], animate = false, currentStep = 0) {
    if (this.transformControl) {
      this.transformControl.detach();
      this.selectedMesh = null;
    }

    this.disposeGroup(this.cargoGroup);
    this._setHoverMesh(null);
    this._setForkTargetMesh(null);

    if (pallets.length > 0) {
      if (!this._palletMat) {
        const woodTex = this.createWoodTexture('#d4a373');
        this._palletMat = new THREE.MeshLambertMaterial({ map: woodTex });
      }

      for (const pal of pallets) {
        const pw = pal.w / 100;
        const ph = pal.h / 100;
        const pl = pal.l / 100;
        const geoKey = `pal_${pw}_${ph}_${pl}`;
        if (!this._geoCache[geoKey]) {
          this._geoCache[geoKey] = new THREE.BoxGeometry(pw, ph, pl);
        }
        const mesh = new THREE.Mesh(this._geoCache[geoKey], this._palletMat);
        mesh.position.set(pal.x/100 + pw/2, pal.y/100 + ph/2, pal.z/100 + pl/2);
        mesh.receiveShadow = true;
        this.cargoGroup.add(mesh);
      }
    }

    const allItemsToDraw = [...placedItems, ...stagedItems];
    let animatedMesh = null;
    let targetPosY = 0;

    for (let i = 0; i < allItemsToDraw.length; i++) {
      const p = allItemsToDraw[i];
      if (!p.packed && !p.isStaged) continue;
      const mesh = this._createCargoMesh(p);

      if (animate && i === placedItems.length - 1 && p.packed) {
        animatedMesh = mesh;
        targetPosY = mesh.position.y;
        mesh.position.y += 2.0; // Start 2 meters above target
      }
      this.cargoGroup.add(mesh);
    }

    if (animatedMesh) {
      const startY = animatedMesh.position.y;
      const startTime = performance.now();
      const duration = 250 / Math.max(0.5, this.playbackState.speed);

      const animLoop = (now) => {
        const elapsed = now - startTime;
        const progress = Math.min(1, elapsed / duration);
        const ease = 1 - Math.pow(1 - progress, 3);
        animatedMesh.position.y = startY + (targetPosY - startY) * ease;
        this.requestRender();

        if (progress < 1) {
          requestAnimationFrame(animLoop);
        } else {
          animatedMesh.position.y = targetPosY;
          this.requestRender();
        }
      };
      requestAnimationFrame(animLoop);
    } else {
      this.requestRender();
    }
  }

  _calcSidebarViewOffset(isSidebarOpen) {
    if (!isSidebarOpen || window.innerWidth <= 768) return 0;
    const width = this.canvas?.clientWidth || window.innerWidth;
    const sidebarEl = document.getElementById('scene-sidebar-right');
    const sidebarCover = sidebarEl
      ? Math.min(sidebarEl.offsetWidth + 40, Math.max(width, 1) * 0.45)
      : 390;
    return sidebarCover * 0.5;
  }

  applySidebarViewOffset(isSidebarOpen, immediate = false) {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (width <= 0 || height <= 0) return;
    const targetOffset = this._calcSidebarViewOffset(isSidebarOpen);
    if (immediate) {
      this.currentViewOffset = targetOffset;
      if (targetOffset === 0) this.camera.clearViewOffset();
      else this.camera.setViewOffset(width, height, targetOffset, 0, width, height);
    }
    this.requestRender();
  }


  onWindowResize() {
    const parent = this.canvas.parentElement;
    const w = parent ? parent.clientWidth : this.canvas.clientWidth;
    const h = parent ? parent.clientHeight : this.canvas.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    const app = document.getElementById('app');
    const open = !(app && app.classList.contains('sidebar-closed'));
    this.applySidebarViewOffset(open, true);
    this.requestRender();
  }

  // --- Render-on-Demand ---
  // Instead of rendering 60fps constantly, we only render when something changes.
  // This drops GPU/CPU usage to ~0% when the scene is static.



  _getPhysicsDt() {
    const now = performance.now();
    const raw = (now - (this._physTime || now)) / 1000;
    this._physTime = now;
    if (!Number.isFinite(raw) || raw <= 0) return 1 / 60;
    return Math.min(0.05, Math.max(0.001, raw));
  }

  _stepSuspension(state, target, stiffness, damping, dt, limit) {
    if (!state) return { pos: 0, vel: 0 };
    const acc = (target - state.pos) * stiffness - state.vel * damping;
    state.vel += acc * dt;
    state.pos += state.vel * dt;
    state.pos = THREE.MathUtils.clamp(state.pos, -limit, limit);
    return state;
  }

  _brakingDistanceMeters(speedMs, decelMs2) {
    if (speedMs < 0.3 || decelMs2 < 0.1) return 0;
    return (speedMs * speedMs) / (2 * decelMs2);
  }
  
  requestRender() {
    if (!this._renderScheduled) {
      this._renderScheduled = true;
      requestAnimationFrame(() => this._render());
    }
  }

  _render() {
    this._renderScheduled = false;
    
    let needsMore = false;
    
    // Camera lerp animation (double-click zoom in/out)
    if (this.targetCameraPos && this.targetControlsCenter) {
      this.camera.position.lerp(this.targetCameraPos, 0.1);
      this.controls.target.lerp(this.targetControlsCenter, 0.1);
      
      if (this.camera.position.distanceTo(this.targetCameraPos) < 0.05 && 
          this.controls.target.distanceTo(this.targetControlsCenter) < 0.05) {
        this.camera.position.copy(this.targetCameraPos);
        this.controls.target.copy(this.targetControlsCenter);
        this.targetCameraPos = null;
        this.targetControlsCenter = null;
      } else {
        needsMore = true;
      }
    }
    

    // Camera Boundary (Dome) to prevent disappearing
    const maxCameraDistance = 60;
    const centerPoint = new THREE.Vector3(0,0,0);
    if (this.camera.position.distanceTo(centerPoint) > maxCameraDistance) {
        const dir = this.camera.position.clone().sub(centerPoint).normalize();
        this.camera.position.copy(centerPoint).add(dir.multiplyScalar(maxCameraDistance));
        this.controls.update();
    }

    if (this.isGameMode) {
        needsMore = true; // Continuous rendering
        if (this.controls.enableDamping) {
          this._savedOrbitDamping = true;
          this.controls.enableDamping = false;
        }
        const dt = this._getPhysicsDt();

        if (this.currentVehicle === 'mini' && this.miniCooper) {
            // —— Mini: stable drive + controllable drift ——
            let targetSteer = 0;
            if (this.keys.a) targetSteer = 0.88;
            else if (this.keys.d) targetSteer = -0.88;

            if (this.miniSteeringAngle === undefined) this.miniSteeringAngle = 0;
            this.miniSteeringAngle += (targetSteer - this.miniSteeringAngle) * Math.min(1, 12 * dt);

            if (this.miniVelocity === undefined) this.miniVelocity = new THREE.Vector2(0, 0);
            if (this.miniAngle === undefined) this.miniAngle = 0;
            if (!this._miniVelIsMs) {
              if (this.miniVelocity.length() > 0 && this.miniVelocity.length() < 2) {
                this.miniVelocity.multiplyScalar(60);
              }
              this._miniVelIsMs = true;
            }

            const heading = new THREE.Vector2(Math.sin(this.miniAngle), Math.cos(this.miniAngle));
            const right = new THREE.Vector2(-Math.cos(this.miniAngle), Math.sin(this.miniAngle));

            let forwardSpeed = this.miniVelocity.dot(heading);
            let lateralSpeed = this.miniVelocity.dot(right);

            const VMAX = 280 / 3.6;
            const VMAX_REV = 40 / 3.6;
            const BRAKE_ABS = 9.0;
            const COAST = 0.8;
            const ROLL_RES = 0.18;

            let isBraking = false;
            let brakeA = BRAKE_ABS;

            if (this.keys.w) {
              const ratio = Math.min(1, Math.max(0, Math.abs(forwardSpeed) / VMAX));
              const accel = 13.0 * Math.pow(1 - ratio, 0.8);
              if (forwardSpeed >= 0) {
                forwardSpeed = Math.min(forwardSpeed + accel * dt, VMAX);
              } else {
                forwardSpeed = Math.min(forwardSpeed + BRAKE_ABS * dt, 0);
              }
            } else if (this.keys.s) {
              if (forwardSpeed > 0.4) {
                isBraking = true;
                brakeA = BRAKE_ABS;
                forwardSpeed = Math.max(forwardSpeed - BRAKE_ABS * dt, 0);
              } else {
                const ratio = Math.min(1, Math.max(0, Math.abs(Math.min(forwardSpeed, 0)) / VMAX_REV));
                const accel = 5.0 * (1 - ratio);
                forwardSpeed = Math.max(forwardSpeed - accel * dt, -VMAX_REV);
              }
            } else {
              const drag = COAST + ROLL_RES * (Math.abs(forwardSpeed) / VMAX);
              if (forwardSpeed > 0) forwardSpeed = Math.max(forwardSpeed - drag * dt, 0);
              else if (forwardSpeed < 0) forwardSpeed = Math.min(forwardSpeed + drag * dt, 0);
            }

            if (this.keys.space && forwardSpeed > 0.05) {
              isBraking = true;
              brakeA = 4.8;
              forwardSpeed = Math.max(forwardSpeed - 4.8 * dt, 0);
              const steerSign = Math.abs(this.miniSteeringAngle) > 0.06
                ? Math.sign(this.miniSteeringAngle)
                : (Math.abs(lateralSpeed) > 0.5 ? Math.sign(lateralSpeed) : 0);
              if (steerSign !== 0) {
                lateralSpeed -= steerSign * Math.max(forwardSpeed, 7) * 1.7 * dt;
              }
            }

            if (
              this.keys.w &&
              !this.keys.space &&
              Math.abs(this.miniSteeringAngle) > 0.4 &&
              forwardSpeed > 20
            ) {
              lateralSpeed -= Math.sign(this.miniSteeringAngle) * forwardSpeed * 0.28 * dt;
            }

            const latCap = Math.max(10, Math.abs(forwardSpeed) * 1.15);
            lateralSpeed = THREE.MathUtils.clamp(lateralSpeed, -latCap, latCap);

            const isDrifting =
              (this.keys.space && Math.abs(forwardSpeed) > 3) ||
              Math.abs(lateralSpeed) > 6;

            if (isDrifting) {
              lateralSpeed *= Math.exp(-0.75 * dt);
              if (this.keys.w) lateralSpeed *= 1 + 0.18 * dt;
              else if (!this.keys.space) lateralSpeed *= Math.exp(-2.4 * dt);
            } else {
              const grip = 11 + Math.min(12, Math.abs(forwardSpeed) * 0.14);
              lateralSpeed *= Math.exp(-grip * dt);
            }

            this.miniVelocity
              .copy(heading).multiplyScalar(forwardSpeed)
              .add(right.clone().multiplyScalar(lateralSpeed));

            const wheelbase = 2.4;
            const speedSteerLimit = 1 / (1 + Math.abs(forwardSpeed) / 55);
            const wheelSteerTarget = this.miniSteeringAngle * 0.55 * speedSteerLimit;
            if (this._miniWheelSteer === undefined) this._miniWheelSteer = 0;
            this._miniWheelSteer += (wheelSteerTarget - this._miniWheelSteer) * Math.min(1, 14 * dt);
            const wheelSteer = this._miniWheelSteer;

            let yawRate = 0;
            if (Math.abs(forwardSpeed) > 0.45) {
              yawRate = (forwardSpeed / wheelbase) * Math.tan(wheelSteer);
            }

            if (isDrifting) {
              yawRate = yawRate * 0.55 - lateralSpeed * 0.32;
              if (Math.abs(wheelSteer) > 0.02) {
                yawRate += Math.sign(wheelSteer) * Math.abs(forwardSpeed) * 0.1;
              }
              if (this.keys.w) {
                yawRate -= Math.sign(this.miniSteeringAngle || lateralSpeed || 1) * 0.45;
              }
            }
            yawRate = THREE.MathUtils.clamp(yawRate, -3.2, 3.2);
            this.miniAngle += yawRate * dt;

            let pitchTarget = 0;
            if (this.keys.w && forwardSpeed > -0.2) pitchTarget = -0.014;
            else if (isBraking) pitchTarget = 0.018;
            else if (this.keys.s && forwardSpeed < -0.2) pitchTarget = 0.01;

            let rollTarget = THREE.MathUtils.clamp(
              -forwardSpeed * yawRate * 0.005 - lateralSpeed * 0.01,
              -0.045,
              0.045
            );
            if (Math.abs(rollTarget) < 0.005) rollTarget = 0;

            if (this.miniPitchPos === undefined) this.miniPitchPos = 0;
            if (this.miniRollPos === undefined) this.miniRollPos = 0;
            const leanK = 1 - Math.exp(-5.5 * dt);
            this.miniPitchPos += (pitchTarget - this.miniPitchPos) * leanK;
            this.miniRollPos += (rollTarget - this.miniRollPos) * leanK;
            if (Math.abs(this.miniPitchPos) < 0.0005) this.miniPitchPos = 0;
            if (Math.abs(this.miniRollPos) < 0.0005) this.miniRollPos = 0;

            this.miniCooper.rotation.y = this.miniAngle;
            this.miniCooper.position.x += this.miniVelocity.x * dt;
            this.miniCooper.position.z += this.miniVelocity.y * dt;

            if (this.miniCarBody) {
              this.miniCarBody.rotation.order = 'YXZ';
              this.miniCarBody.rotation.z = this.miniRollPos;
              this.miniCarBody.rotation.x = this.miniPitchPos;
            }

            if (this.miniFrontLeftWheel || this.miniFrontRightWheel) {
              if (this.miniFrontLeftWheel) this.miniFrontLeftWheel.rotation.set(0, wheelSteer, 0);
              if (this.miniFrontRightWheel) this.miniFrontRightWheel.rotation.set(0, wheelSteer, 0);
              const wheelR = 0.32;
              const spinDelta = Number.isFinite(forwardSpeed) ? (forwardSpeed / wheelR) * dt : 0;
              if (this.miniFrontLeftWheel?.userData?.rollingSpinGroup) {
                this.miniFrontLeftWheel.userData.rollingSpinGroup.rotation.x += spinDelta;
              }
              if (this.miniFrontRightWheel?.userData?.rollingSpinGroup) {
                this.miniFrontRightWheel.userData.rollingSpinGroup.rotation.x += spinDelta;
              }
              if (this.miniRearWheels) {
                this.miniRearWheels.forEach(rw => {
                  rw.rotation.x = 0;
                  rw.rotation.z = 0;
                  if (rw.userData?.rollingSpinGroup) rw.userData.rollingSpinGroup.rotation.x += spinDelta;
                });
              }
            }

            const miniSpeed = this.miniVelocity.length();
            const showSkids =
              miniSpeed > 7 &&
              (this.keys.space || Math.abs(lateralSpeed) > 7.5);
            if (showSkids) {
              const smokeIntensity = THREE.MathUtils.clamp(
                (miniSpeed - 7) / 10 + (this.keys.space ? 0.35 : 0),
                0,
                1
              );
              this._tireSqueal = Math.max(this._tireSqueal, smokeIntensity);
              const smokeChance = 0.22 + 0.45 * smokeIntensity;
              const q = this.miniCooper.quaternion;
              const base = this.miniCooper.position;
              const wheelOffsets = [
                { key: 'mFL', local: new THREE.Vector3(0.85, 0, 1.25) },
                { key: 'mFR', local: new THREE.Vector3(-0.85, 0, 1.25) },
                { key: 'mRL', local: new THREE.Vector3(0.85, 0, -1.25) },
                { key: 'mRR', local: new THREE.Vector3(-0.85, 0, -1.25) },
              ];
              if (!this.miniPrevWheelPositions) this.miniPrevWheelPositions = {};
              wheelOffsets.forEach(w => {
                const worldPos = w.local.clone().applyQuaternion(q).add(base);
                const prev = this.miniPrevWheelPositions[w.key];
                if (prev && prev.distanceTo(worldPos) > 0.05) {
                  this.createSkidSegment(prev, worldPos, 0.17);
                    if (Math.random() < smokeChance) {
                      this._spawnTireSmoke(worldPos, smokeIntensity);
                    }
                }
                this.miniPrevWheelPositions[w.key] = worldPos;
              });
            } else {
              this.miniPrevWheelPositions = null;
            }

            const kmh = Math.round(Math.abs(forwardSpeed) * 3.6);
            const gear = kmh < 45 ? 1 : kmh < 80 ? 2 : kmh < 120 ? 3 : kmh < 160 ? 4 : kmh < 200 ? 5 : kmh < 240 ? 6 : 7;
            const stopM = this._brakingDistanceMeters(Math.abs(forwardSpeed), isBraking ? brakeA : BRAKE_ABS);
            const pill = document.getElementById('vehicle-switch-pill');
            if (pill) {
              const brakeHint = isBraking
                ? ` | Путь ~${stopM.toFixed(0)} м`
                : (kmh > 30 ? ` | ABS ~${stopM.toFixed(0)} м` : '');
              const modeText = this.keys.space
                ? ' [РУЧНИК]'
                : (isDrifting ? ' [ДРИФТ]' : (isBraking ? ' [ТОРМОЗ]' : (forwardSpeed < -0.3 ? ' [ЗАДНИЙ]' : '')));
              const throttle = this.keys.w ? 1 : 0;
              const brake = this.keys.space ? 1 : 0;
              const rpm = 850 + Math.abs(forwardSpeed) * 240 + throttle * 450 - brake * 160;
              const tach = THREE.MathUtils.clamp((rpm - 800) / 5000, 0, 1);
              const tachBar = '<span style="display:inline-block;width:70px;height:6px;background:#0f172a;border-radius:3px;vertical-align:middle;margin-left:8px;"><span style="display:block;height:100%;width:' + Math.round(tach * 100) + '%;background:#22c55e;border-radius:3px;"></span></span>';
              pill.innerHTML = `🏎️ Mini Drift | ${kmh} км/ч | ${gear}-я${modeText}${brakeHint} | RPM ${Math.round(rpm)}${tachBar} | [V]`;
              pill.style.background = isDrifting ? '#dc2626' : (isBraking ? '#b45309' : '#e11d48');
            }

            const follow = 1 - Math.exp(-8 * dt);
            const previousTarget = this.controls.target.clone();
            this.controls.target.lerp(this.miniCooper.position, follow);
            this.camera.position.add(this.controls.target.clone().sub(previousTarget));
        } else if (this.currentVehicle === 'forklift' && this.forklift) {
            let targetSteer = 0;
            if (this.keys.a) targetSteer = 0.85;
            else if (this.keys.d) targetSteer = -0.85;

            if (this.forkSteeringAngle === undefined) this.forkSteeringAngle = 0;
            this.forkSteeringAngle += (targetSteer - this.forkSteeringAngle) * Math.min(1, 12 * dt);

            if (this.forkVelocity === undefined) this.forkVelocity = new THREE.Vector2(0, 0);
            if (this.forkAngle === undefined) this.forkAngle = this.forklift.rotation.y || Math.PI / 2;
            if (!this._forkVelIsMs) {
              if (this.forkVelocity.length() > 0 && this.forkVelocity.length() < 2) {
                this.forkVelocity.multiplyScalar(60);
              }
              this._forkVelIsMs = true;
            }

            const heading = new THREE.Vector2(Math.sin(this.forkAngle), Math.cos(this.forkAngle));
            let forwardSpeed = this.forkVelocity.dot(heading);
            const VMAX = 4.2;
            const VMAX_REV = 2.4;
            const ACCEL = 3.2;
            if (this.keys.w) {
                forwardSpeed = Math.min(forwardSpeed + ACCEL * dt, VMAX);
            } else if (this.keys.s) {
                forwardSpeed = Math.max(forwardSpeed - ACCEL * dt, -VMAX_REV);
            } else {
                if (forwardSpeed > 0) forwardSpeed = Math.max(forwardSpeed - 5 * dt, 0);
                else if (forwardSpeed < 0) forwardSpeed = Math.min(forwardSpeed + 5 * dt, 0);
            }

            this.forkVelocity.copy(heading).multiplyScalar(forwardSpeed);
            const wheelbase = 1.55;
            let yawRate = 0;
            if (Math.abs(forwardSpeed) > 0.05) {
              yawRate = (forwardSpeed / wheelbase) * Math.tan(this.forkSteeringAngle);
            }
            this.forkAngle += yawRate * dt;

            this.forklift.rotation.y = this.forkAngle;
            this.forklift.position.x += this.forkVelocity.x * dt;
            this.forklift.position.z += this.forkVelocity.y * dt;

            if (this.forkRearLeftWheel) this.forkRearLeftWheel.rotation.y = this.forkSteeringAngle;
            if (this.forkRearRightWheel) this.forkRearRightWheel.rotation.y = this.forkSteeringAngle;
            const spinDelta = (forwardSpeed / 0.3) * dt;
            if (this.forkRearLeftWheel?.userData?.spinGroup) {
              this.forkRearLeftWheel.userData.spinGroup.rotation.x += spinDelta;
            }
            if (this.forkRearRightWheel?.userData?.spinGroup) {
              this.forkRearRightWheel.userData.spinGroup.rotation.x += spinDelta;
            }

            const FORK_LIFT_MAX = 1.55;
            const baseY = this.forkLiftBaseY || 0;
            if (this.forkLiftY === undefined) this.forkLiftY = 0;
            if (this.keys.q) {
                this.forkLiftY = Math.min(this.forkLiftY + 0.7 * dt, FORK_LIFT_MAX);
            } else if (this.keys.e) {
                this.forkLiftY = Math.max(this.forkLiftY - 0.7 * dt, 0);
            }

            if (this.forkCarriage) {
                this.forkCarriage.position.y = baseY + this.forkLiftY;
            }

            this._updateForkliftPhysics();

            const nearCargo = this._findForkliftPickupTarget();
            const kmh = Math.round(Math.abs(forwardSpeed) * 3.6);
            const liftPercent = Math.round((this.forkLiftY / FORK_LIFT_MAX) * 100);
            const pill = document.getElementById('vehicle-switch-pill');
            if (pill) {
                const cargoHint = nearCargo
                  ? ` | Вилы под ${nearCargo.userData.name || 'груз'} — [Q] подъём [E] спуск [F]/[X] сброс`
                  : ' | Вилы под коробку, [Q]/[E] высота, [F] сброс';
                this._setForkTargetMesh(nearCargo);
                pill.innerHTML = `🚜 Погрузчик | ${kmh} км/ч | Вилы: ${liftPercent}%${cargoHint} | [V]`;
                pill.style.background = nearCargo ? '#16a34a' : '#d97706';
            }

            const followF = 1 - Math.exp(-8 * dt);
            const previousTarget = this.controls.target.clone();
            this.controls.target.lerp(this.forklift.position, followF);
            this.camera.position.add(this.controls.target.clone().sub(previousTarget));

            if (this.collisionShake && this.collisionShake > 0.01) {
                this.camera.position.x += (Math.random() - 0.5) * this.collisionShake;
                this.camera.position.y += (Math.random() - 0.5) * this.collisionShake;
                this.camera.position.z += (Math.random() - 0.5) * this.collisionShake;
                this.collisionShake *= 0.88;
            }
        } else if (this.truckCabin) {
            const coupled = !!(this.isTrailerCoupled && this.containerGroup && this.containerW);
            const steerK = 1 - Math.exp(-14 * dt);
            let targetSteer = 0;
            if (this.keys.a) targetSteer = 0.88;
            else if (this.keys.d) targetSteer = -0.88;
            if (this.steeringAngle === undefined) this.steeringAngle = 0;
            this.steeringAngle += (targetSteer - this.steeringAngle) * steerK;
            if (Math.abs(this.steeringAngle) < 0.002 && targetSteer === 0) this.steeringAngle = 0;

            if (this.vehicleVelocity === undefined) this.vehicleVelocity = new THREE.Vector2(0, 0);
            if (this.vehicleAngle === undefined) this.vehicleAngle = 0;

            const heading = new THREE.Vector2(Math.sin(this.vehicleAngle), Math.cos(this.vehicleAngle));
            const right = new THREE.Vector2(-Math.cos(this.vehicleAngle), Math.sin(this.vehicleAngle));

            let forwardSpeed = this.vehicleVelocity.dot(heading);
            let lateralSpeed = this.vehicleVelocity.dot(right);
            if (!this._truckVelIsMs) {
              if (this.vehicleVelocity.length() > 0 && this.vehicleVelocity.length() < 2) {
                this.vehicleVelocity.multiplyScalar(60);
                forwardSpeed = this.vehicleVelocity.dot(heading);
                lateralSpeed = this.vehicleVelocity.dot(right);
              }
              this._truckVelIsMs = true;
            }
            const prevSpeed = forwardSpeed;

            const VMAX = (coupled ? 105 : 120) / 3.6;
            const VMAX_REV = (coupled ? 22 : 28) / 3.6;
            const ACCEL = coupled ? 6.2 : 7.8;
            const BRAKE_ABS = coupled ? 8.0 : 9.5;
            const COAST = coupled ? 0.55 : 0.4;
            this.isBraking = false;
            let activeBrakeMs2 = BRAKE_ABS;
            const handbrake = !!this.keys.space;

            // —— Bicycle-model: сцепление осей (0 = locked/slide, 1 = полный grip) ——
            // Ручник блокирует ЗАД тягача → дрифт без прицепа / джекнайф со сцепкой.
            // Источники: handbrake-cornering (CDC 2011), jackknife tractor-trailer (TRB/Chalmers).
            let rearGrip = 1;
            let frontGrip = 1;
            if (handbrake && Math.abs(forwardSpeed) > 1.5) {
              rearGrip = 0.05; // locked rear
              frontGrip = coupled ? 0.85 : 0.95;
            }

            if (this.keys.w && !this.keys.s) {
              if (forwardSpeed < -0.12) {
                this.isBraking = true;
                activeBrakeMs2 = BRAKE_ABS;
                forwardSpeed = Math.min(forwardSpeed + BRAKE_ABS * dt, 0);
              } else {
                const ratio = THREE.MathUtils.clamp(forwardSpeed / VMAX, 0, 1);
                // С ручником газ крутит зад, но тяга слабее (spin)
                const driveMul = handbrake ? (coupled ? 0.25 : 0.45) : 1;
                const accel = ACCEL * driveMul * Math.pow(1 - ratio, 0.45);
                forwardSpeed = Math.min(forwardSpeed + accel * dt, VMAX);
              }
            } else if (this.keys.s && !this.keys.w) {
              if (forwardSpeed > 0.15 && !handbrake) {
                this.isBraking = true;
                activeBrakeMs2 = BRAKE_ABS;
                forwardSpeed = Math.max(forwardSpeed - BRAKE_ABS * dt, 0);
              } else if (!handbrake) {
                const ratio = THREE.MathUtils.clamp(-forwardSpeed / VMAX_REV, 0, 1);
                const accel = (coupled ? 4.2 : 5.2) * (1 - ratio);
                forwardSpeed = Math.max(forwardSpeed - accel * dt, -VMAX_REV);
              }
            } else if (!handbrake) {
              if (forwardSpeed > 0) forwardSpeed = Math.max(forwardSpeed - COAST * dt, 0);
              else if (forwardSpeed < 0) forwardSpeed = Math.min(forwardSpeed + COAST * dt, 0);
            }

            if (handbrake) {
              this.isBraking = Math.abs(forwardSpeed) > 0.05;
              // Ручник = блокировка задней оси, не полный стоп: лёгкий сброс скорости
              const hbDecel = this.keys.w ? (coupled ? 1.6 : 2.2) : (coupled ? 3.5 : 4.5);
              activeBrakeMs2 = hbDecel;
              if (forwardSpeed > 0) forwardSpeed = Math.max(0, forwardSpeed - hbDecel * dt);
              else if (forwardSpeed < 0) forwardSpeed = Math.min(0, forwardSpeed + hbDecel * dt);
            }

            if (Math.abs(this.steeringAngle) > 0.05) this._lastSteerSign = Math.sign(this.steeringAngle);
            const steerSign = Math.abs(this.steeringAngle) > 0.04
              ? Math.sign(this.steeringAngle)
              : (Math.abs(lateralSpeed) > 0.35 ? Math.sign(lateralSpeed) : (this._lastSteerSign || 0));

            const wheelbase = coupled ? 2.7 : 2.4;
            const speedSteerLimit = 1 / (1 + Math.abs(forwardSpeed) / 48);
            const wheelSteer = this.steeringAngle * 0.92 * speedSteerLimit;

            // Кинематический yaw от передних колёс (bicycle)
            let yawRate = 0;
            if (Math.abs(forwardSpeed) > 0.04) {
              yawRate = (forwardSpeed / wheelbase) * Math.tan(wheelSteer) * frontGrip;
            } else if ((this.keys.w || this.keys.s) && Math.abs(wheelSteer) > 0.04) {
              yawRate = (this.keys.s && !this.keys.w ? -1.4 : 1.4) / wheelbase * Math.tan(wheelSteer);
            }

            // Зад без сцепления → oversteer: кузов крутится В СТОРОНУ руля сильнее, зад уходит наружу
            if (rearGrip < 0.3 && Math.abs(forwardSpeed) > 2) {
              const dir = steerSign !== 0 ? steerSign : (this._lastSteerSign || 1);
              const slip = (1 - rearGrip);
              // Боковой slip наружу поворота (A=+1 влево → lateral отрицательный в нашей оси right)
              lateralSpeed -= dir * Math.abs(forwardSpeed) * slip * (coupled ? 2.2 : 3.0) * dt;
              // Yaw В ТУ ЖЕ сторону, что и руль (раньше был минус — кузов вставал обратно прямо)
              yawRate += dir * Math.abs(forwardSpeed) * slip * (coupled ? 0.28 : 0.42);
              if (this.keys.w) {
                lateralSpeed *= 1 + 0.12 * dt;
                yawRate += dir * (coupled ? 0.35 : 0.55);
              }
              // Со сцепкой: прицеп толкает седло → усиливает складывание в сторону заноса
              if (coupled && this.containerGroup) {
                let art = this.containerGroup.rotation.y - this.vehicleAngle;
                art = Math.atan2(Math.sin(art), Math.cos(art));
                yawRate += art * Math.abs(forwardSpeed) * 0.1;
                if (Math.abs(art) > 0.05) {
                  lateralSpeed -= Math.sign(art) * Math.abs(forwardSpeed) * 0.25 * dt;
                }
              }
            } else {
              // Обычный grip: лёгкий understeer/oversteer на газе/тормозе
              if (this.isBraking && !handbrake && Math.abs(this.steeringAngle) > 0.1 && Math.abs(forwardSpeed) > 7) {
                lateralSpeed -= Math.sign(this.steeringAngle) * Math.abs(forwardSpeed) * (coupled ? 0.3 : 0.5) * dt;
              }
              if (this.keys.w && !handbrake && Math.abs(this.steeringAngle) > 0.28 && forwardSpeed > 12) {
                lateralSpeed -= Math.sign(this.steeringAngle) * forwardSpeed * (coupled ? 0.16 : 0.26) * dt;
              }
            }

            const latCap = Math.max(coupled ? 8 : 12, Math.abs(forwardSpeed) * (coupled ? 0.9 : 1.2));
            lateralSpeed = THREE.MathUtils.clamp(lateralSpeed, -latCap, latCap);

            this.isDrifting =
              rearGrip < 0.3 ||
              Math.abs(lateralSpeed) > (coupled ? 1.8 : 2.6);

            if (this.isDrifting) {
              const latDamp = rearGrip < 0.3 ? (coupled ? 0.35 : 0.25) : (coupled ? 0.7 : 0.5);
              lateralSpeed *= Math.exp(-latDamp * dt);
              if (!handbrake && !this.keys.w) lateralSpeed *= Math.exp(-1.4 * dt);
            } else {
              const grip = (coupled ? 6.5 : 8.5) + Math.min(10, Math.abs(forwardSpeed) * 0.1);
              lateralSpeed *= Math.exp(-grip * dt);
            }

            // В дрифте: yaw от заноса ДОБАВЛЯЕТСЯ к повороту кузова, не вычитает руль
            if (this.isDrifting) {
              yawRate = yawRate * 0.85 - lateralSpeed * (coupled ? 0.2 : 0.3);
              // Лёгкая помощь рулём в сторону заноса (не противодействие)
              if (handbrake && Math.abs(wheelSteer) > 0.02) {
                yawRate += Math.sign(wheelSteer) * Math.abs(forwardSpeed) * 0.08;
              }
            }
            yawRate = THREE.MathUtils.clamp(yawRate, coupled ? -2.6 : -3.4, coupled ? 2.6 : 3.4);

            if (this.isTrailerCoupled && this.containerGroup && this.containerW) {
                let diffAngle = this.containerGroup.rotation.y - this.vehicleAngle;
                diffAngle = Math.atan2(Math.sin(diffAngle), Math.cos(diffAngle));
                // Со сцепкой разрешаем сильное складывание именно в дрифте (джекнайф ~65°)
                const maxJackknife = this.isDrifting ? 1.15 : 0.95;
                if (Math.abs(diffAngle) >= maxJackknife) {
                  if (diffAngle > 0 && yawRate < 0) yawRate *= 0.15;
                  else if (diffAngle < 0 && yawRate > 0) yawRate *= 0.15;
                } else if (!this.isDrifting && Math.abs(diffAngle) > 0.78 && diffAngle * yawRate < 0) {
                    yawRate *= 0.45;
                }
            }

            this.vehicleVelocity.copy(heading).multiplyScalar(forwardSpeed).add(right.clone().multiplyScalar(lateralSpeed));
            const speed = this.vehicleVelocity.length();
            const rawLongAccel = (forwardSpeed - prevSpeed) / Math.max(dt, 0.001);
            if (this._truckLongAccelSm === undefined) this._truckLongAccelSm = 0;
            this._truckLongAccelSm += (rawLongAccel - this._truckLongAccelSm) * Math.min(1, 8 * dt);
            const longAccel = this._truckLongAccelSm;

            this.vehicleAngle += yawRate * dt;
            heading.set(Math.sin(this.vehicleAngle), Math.cos(this.vehicleAngle));
            right.set(-Math.cos(this.vehicleAngle), Math.sin(this.vehicleAngle));
            this.vehicleVelocity.copy(heading).multiplyScalar(forwardSpeed).add(right.clone().multiplyScalar(lateralSpeed));

            const MAX_PITCH = 0.045;
            const MAX_ROLL = 0.11;
            const latG = forwardSpeed * yawRate + lateralSpeed * 0.35;
            let targetCabinRoll = THREE.MathUtils.clamp(-latG * 0.016, -MAX_ROLL, MAX_ROLL);
            if (Math.abs(targetCabinRoll) < 0.003) targetCabinRoll = 0;
            let targetTrailerRoll = THREE.MathUtils.clamp(-latG * 0.02, -0.12, 0.12);
            let targetPitch = THREE.MathUtils.clamp(-longAccel * 0.0045, -MAX_PITCH, MAX_PITCH);
            if (this.isBraking && Math.abs(forwardSpeed) > 3) targetPitch = Math.max(targetPitch, 0.022);
            else if (this.keys.w && forwardSpeed > 2) targetPitch = Math.min(targetPitch, -0.012);
            if (Math.abs(targetPitch) < 0.003) targetPitch = 0;

            // Stabilize at near-zero speed: avoid micro bob/roll from noisy accel/yaw.
            if (Math.abs(forwardSpeed) < 0.8) {
              targetCabinRoll = 0;
              targetPitch = 0;
              targetTrailerRoll = 0;
            }

            if (!this.truckRollState) this.truckRollState = { pos: this.rollPos || 0, vel: this.rollVel || 0 };
            if (!this.truckPitchState) this.truckPitchState = { pos: this.pitchPos || 0, vel: this.pitchVel || 0 };
            this._stepSuspension(this.truckRollState, targetCabinRoll, 24, 16, dt, MAX_ROLL);
            this._stepSuspension(this.truckPitchState, targetPitch, 26, 18, dt, MAX_PITCH);
            if (Math.abs(this.truckPitchState.pos) < 0.001 && Math.abs(targetPitch) < 0.001) {
              this.truckPitchState.pos = 0; this.truckPitchState.vel = 0;
            }
            if (Math.abs(this.truckRollState.pos) < 0.001 && Math.abs(targetCabinRoll) < 0.001) {
              this.truckRollState.pos = 0; this.truckRollState.vel = 0;
            }
            this.rollPos = this.truckRollState.pos;
            this.rollVel = this.truckRollState.vel;
            this.pitchPos = this.truckPitchState.pos;
            this.pitchVel = this.truckPitchState.vel;

            const cabinMesh = this.truckCabin.children[0];
            if (cabinMesh) {
                cabinMesh.rotation.z = this.rollPos;
                cabinMesh.rotation.x = this.pitchPos;
            }

            if (this.trailerRollPos === undefined) this.trailerRollPos = 0;
            this.trailerRollPos = THREE.MathUtils.lerp(
                this.trailerRollPos,
                targetTrailerRoll,
                1 - Math.exp(-6 * dt)
            );
            if (this.containerGroup && !this.isTrailerCoupled) {
                this.containerGroup.rotation.z = this.trailerRollPos;
            }

            this.truckCabin.rotation.y = this.vehicleAngle;
            this.truckCabin.position.x += this.vehicleVelocity.x * dt;
            this.truckCabin.position.z += this.vehicleVelocity.y * dt;

            this._truckStopDistM = this._brakingDistanceMeters(Math.abs(forwardSpeed), this.isBraking ? activeBrakeMs2 : BRAKE_ABS);
            this._truckKmh = Math.round(Math.abs(forwardSpeed) * 3.6);
            this._truckIsBraking = this.isBraking;

            // Boundary for truck
            const truckDist = this.truckCabin.position.distanceTo(centerPoint);
            if (truckDist > maxCameraDistance - 5) {
                const bounceDir = this.truckCabin.position.clone().sub(centerPoint).normalize();
                this.truckCabin.position.copy(centerPoint).add(bounceDir.multiplyScalar(maxCameraDistance - 5));
                this.vehicleVelocity.set(0, 0);
            }

            // 5. Articulation physics for the trailer!
            if (this.isTrailerCoupled && this.containerW && this.containerL) {
                const sx = this.containerW / 100;
                const sz = this.containerL / 100;
                
                // Hitch position at the back of the truck cabin (placed on top of the truck chassis rails Y=1.05)
                const hitchPos = new THREE.Vector3(0, 1.05, -1.5)
                    .applyQuaternion(this.truckCabin.quaternion)
                    .add(this.truckCabin.position);
                
                const axleZ = trailerAxleZ(this, sz);
                const kingpinZ = trailerKingpinZ(this, sz);
                const L = trailerHitchLength(this, sz);
                
                // Initialize trailer axles position based on current containerGroup world position to prevent teleporting
                if (!this.trailerAxlesWorldPos) {
                    this.trailerAxlesWorldPos = new THREE.Vector3(sx/2, -1.25, axleZ)
                        .applyAxisAngle(new THREE.Vector3(0, 1, 0), this.containerGroup.rotation.y)
                        .add(this.containerGroup.position);
                }

                const bump = stepCoupledTrailer(this, hitchPos, L, sx, sz, dt);
                if (bump > 0.08) {
                    this.collisionShake = Math.max(this.collisionShake || 0, 0.03);
                    if (Math.abs(forwardSpeed) > 2) {
                        forwardSpeed *= 0.97;
                        this.vehicleVelocity.multiplyScalar(0.97);
                    }
                }

            } else {
                this._prevHitchPos = null;
                // If decoupled, check collision between cab and trailer in 2D XZ space!
                if (this.containerW && this.containerL) {
                    if (this._uncoupleGrace > 0) {
                      this._uncoupleGrace = Math.max(0, this._uncoupleGrace - dt);
                    } else {
                    const sx = this.containerW / 100;
                    const sz = this.containerL / 100;
                    
                    // Define cab test points in local coordinates
                    const cabPoints2D = [
                        new THREE.Vector2(0, 3.1),    // Front Center
                        new THREE.Vector2(0, -3.1),   // Back Center
                        new THREE.Vector2(1.4, 3.1),   // Front Left
                        new THREE.Vector2(-1.4, 3.1),  // Front Right
                        new THREE.Vector2(1.4, -3.1),  // Rear Left
                        new THREE.Vector2(-1.4, -3.1)  // Rear Right
                    ];
                    
                    if (this.trailerVelocity2D === undefined) this.trailerVelocity2D = new THREE.Vector2(0, 0);
                    
                    const cabX = this.truckCabin.position.x;
                    const cabZ = this.truckCabin.position.z;
                    const cabYaw = this.vehicleAngle;
                    
                    const trailX = this.containerGroup.position.x;
                    const trailZ = this.containerGroup.position.z;
                    const trailYaw = this.containerGroup.rotation.y;
                    
                    for (let i = 0; i < cabPoints2D.length; i++) {
                        const localPt = cabPoints2D[i];
                        // World XZ of cab test point
                        const worldX = cabX + localPt.x * Math.cos(cabYaw) + localPt.y * Math.sin(cabYaw);
                        const worldZ = cabZ - localPt.x * Math.sin(cabYaw) + localPt.y * Math.cos(cabYaw);
                        
                        // Convert to trailer-local XZ space
                        const dx = worldX - trailX;
                        const dz = worldZ - trailZ;
                        
                        const localX = dx * Math.cos(-trailYaw) - dz * Math.sin(-trailYaw);
                        const localZ = dx * Math.sin(-trailYaw) + dz * Math.cos(-trailYaw);
                        
                        const margin = 0.05;
                        // Коллизия по всей раме до шкворня (включая «шею»), карман только у седла
                        const hitchZ = trailerKingpinZ(this, sz);
                        const zEnd = hitchZ;
                        const inHitchPocket =
                          localZ > hitchZ - 0.85 &&
                          localZ < hitchZ + 0.45 &&
                          localX > sx / 2 - 0.55 &&
                          localX < sx / 2 + 0.55;
                        if (inHitchPocket) continue;

                        if (localX >= -margin && localX <= sx + margin && localZ >= -margin && localZ <= zEnd + margin) {
                            // Collision detected!
                            const distLeft = localX - (-margin);
                            const distRight = (sx + margin) - localX;
                            const distBack = localZ - (-margin);
                            const distFront = (zEnd + margin) - localZ;
                            
                            const minDist = Math.min(distLeft, distRight, distBack, distFront);
                            
                            let pushLocalX = 0;
                            let pushLocalZ = 0;
                            if (minDist === distLeft) pushLocalX = -distLeft;
                            else if (minDist === distRight) pushLocalX = distRight;
                            else if (minDist === distBack) pushLocalZ = -distBack;
                            else pushLocalZ = distFront;
                            
                            // Convert push vector back to world space
                            const pushWorldX = pushLocalX * Math.cos(trailYaw) - pushLocalZ * Math.sin(trailYaw);
                            const pushWorldZ = pushLocalX * Math.sin(trailYaw) + pushLocalZ * Math.cos(trailYaw);
                            
                            // Push cab out
                            this.truckCabin.position.x += pushWorldX;
                            this.truckCabin.position.z += pushWorldZ;
                            
                            // Collision response
                            const impactSpeed = this.vehicleVelocity.length();
                            if (impactSpeed > 1.2) {
                                // Camera shake intensity (vibration) - gentle rattle
                                this.collisionShake = Math.min(impactSpeed * 0.08, 0.25);
                                
                                // Suspension spring impulse (gentle thud, capped)
                                const impulse = Math.min(impactSpeed * 0.04, 0.12);
                                if (this.truckPitchState) {
                                  this.truckPitchState.vel += (pushLocalZ > 0 ? 1 : -1) * impulse * 6.0;
                                  this.truckRollState.vel += (pushLocalX > 0 ? 1 : -1) * impulse * 6.0;
                                }
                                
                                // Reflect cab velocity (bounce)
                                const pushNormal = new THREE.Vector2(pushWorldX, pushWorldZ).normalize();
                                const dot = this.vehicleVelocity.dot(pushNormal);
                                if (dot < 0) {
                                    this.vehicleVelocity.sub(pushNormal.clone().multiplyScalar(1.15 * dot));
                                }
                                
                                // Transfer momentum to trailer
                                if (!this.trailerVelocity2D) this.trailerVelocity2D = new THREE.Vector2(0, 0);
                                this.trailerVelocity2D.add(pushNormal.clone().multiplyScalar(-impactSpeed * 0.15));
                            }
                            break; // resolve one point per frame
                        }
                    }
                    } // end uncoupleGrace else
                    
                    // Slide decoupled trailer from momentum (constrained by tires - rolls forward/back, no sideways floating)
                    if (!this.trailerVelocity2D) this.trailerVelocity2D = new THREE.Vector2(0, 0);
                    if (this.trailerVelocity2D.lengthSq() > 0.0001) {
                        const trailerHeading = new THREE.Vector2(Math.sin(this.containerGroup.rotation.y), Math.cos(this.containerGroup.rotation.y));
                        const trailerRight = new THREE.Vector2(-Math.cos(this.containerGroup.rotation.y), Math.sin(this.containerGroup.rotation.y));
                        
                        let tForward = this.trailerVelocity2D.dot(trailerHeading);
                        let tLateral = this.trailerVelocity2D.dot(trailerRight);
                        
                        tForward *= Math.exp(-1.2 * dt);
                        tLateral *= Math.exp(-20 * dt);
                        
                        this.trailerVelocity2D.copy(trailerHeading).multiplyScalar(tForward).add(trailerRight.clone().multiplyScalar(tLateral));
                        
                        this.containerGroup.position.x += this.trailerVelocity2D.x * dt;
                        this.containerGroup.position.z += this.trailerVelocity2D.y * dt;
                    }
                }
            }

            // 6. Skid marks!
            // Generate skid marks when drifting or braking
            if ((this.isBraking || this.isDrifting) && speed > 1.8) {
                const smokeIntensity = THREE.MathUtils.clamp((speed - 1.8) / 12 + (this.isDrifting ? 0.35 : 0.1), 0, 1);
                this._tireSqueal = Math.max(this._tireSqueal, smokeIntensity);
                const smokeChanceRear = 0.22 + 0.4 * smokeIntensity;
                const wheels = [];
                // Add truck wheels
                wheels.push({ key: 'L_front', pos: new THREE.Vector3(0.93, -1.0, 1.74).applyQuaternion(this.truckCabin.quaternion).add(this.truckCabin.position) });
                wheels.push({ key: 'R_front', pos: new THREE.Vector3(-0.93, -1.0, 1.74).applyQuaternion(this.truckCabin.quaternion).add(this.truckCabin.position) });
                wheels.push({ key: 'L_rear', pos: new THREE.Vector3(0.90, -1.0, -2.32).applyQuaternion(this.truckCabin.quaternion).add(this.truckCabin.position) });
                wheels.push({ key: 'R_rear', pos: new THREE.Vector3(-0.90, -1.0, -2.32).applyQuaternion(this.truckCabin.quaternion).add(this.truckCabin.position) });
                
                // Add trailer wheels if coupled
                if (this.isTrailerCoupled && this.containerW && this.containerL) {
                    const sx = this.containerW / 100;
                    const sz = this.containerL / 100;
                    const trailerAngle = this.containerGroup.rotation.y;
                    const axleZ = trailerAxleZ(this, sz);
                    wheels.push({ key: 'TL_rear', pos: new THREE.Vector3(0.22, -1.0, axleZ).applyAxisAngle(new THREE.Vector3(0, 1, 0), trailerAngle).add(this.containerGroup.position) });
                    wheels.push({ key: 'TR_rear', pos: new THREE.Vector3(sx - 0.22, -1.0, axleZ).applyAxisAngle(new THREE.Vector3(0, 1, 0), trailerAngle).add(this.containerGroup.position) });
                }
                
                if (!this.prevWheelPositions) this.prevWheelPositions = {};
                
                wheels.forEach(w => {
                    const isRear = w.key.indexOf('rear') !== -1;
                    const shouldLeaveMark = this.isDrifting || isRear;
                    
                    if (shouldLeaveMark) {
                        const prevPos = this.prevWheelPositions[w.key];
                        if (prevPos) {
                            this.createSkidSegment(prevPos, w.pos);
                            if (isRear && Math.random() < smokeChanceRear) {
                              this._spawnTireSmoke(w.pos, smokeIntensity);
                            }
                        }
                        this.prevWheelPositions[w.key] = w.pos.clone();
                    } else {
                        this.prevWheelPositions[w.key] = null;
                    }
                });
            } else {
            this.prevWheelPositions = null;
            this.miniPrevWheelPositions = null;
            this.prevLeftSkidPos = null;
            this.prevRightSkidPos = null;
            this.prevLeftTruckSkidPos = null;
            this.prevRightTruckSkidPos = null;
            }
            
            // 7. Steering Front Wheels & Spinning Wheels (Ackermann Steering Geometry)
            if (this.frontLeftWheel && this.frontRightWheel) {
                let leftAngle = this.steeringAngle;
                let rightAngle = this.steeringAngle;
                if (this.steeringAngle > 0.01) {
                    leftAngle *= 1.12;
                    rightAngle *= 0.9;
                } else if (this.steeringAngle < -0.01) {
                    leftAngle *= 0.9;
                    rightAngle *= 1.12;
                }

                this.frontLeftWheel.rotation.y = Math.PI + leftAngle;
                this.frontRightWheel.rotation.y = rightAngle;

                const spinAmt = (forwardSpeed / 0.5) * dt;
                this.frontLeftWheel.rotation.x -= spinAmt;
                this.frontRightWheel.rotation.x += spinAmt;
            }

            if (this.truckRearWheels) {
                const spinAmt = (forwardSpeed / 0.5) * dt;
                this.truckRearWheels.forEach(w => {
                    const direction = w.userData.isLeft ? -1 : 1;
                    w.rotation.x += spinAmt * direction;
                });
            }

            if (this.isTrailerCoupled && this.spinWheels) {
                const spinAmt = (forwardSpeed / 0.5) * dt;
                this.spinWheels.forEach((w) => {
                    const direction = w.userData.isLeft ? 1 : -1;
                    w.rotation.x += spinAmt * direction;
                });
            }

            const pill = document.getElementById('vehicle-switch-pill');
            if (pill) {
                const kmh = this._truckKmh || 0;
                const stopM = this._truckStopDistM || 0;
                const braking = this._truckIsBraking;
                const brakeHint = braking
                  ? ` | Торм. путь ~${stopM.toFixed(0)} м`
                  : (kmh > 15 ? ` | Путь ABS ~${stopM.toFixed(0)} м` : '');
                let artDeg = 0;
                if (coupled && this.containerGroup) {
                  let art = this.containerGroup.rotation.y - this.vehicleAngle;
                  art = Math.atan2(Math.sin(art), Math.cos(art));
                  artDeg = Math.round(Math.abs(art) * 180 / Math.PI);
                }
                const modeText = this.isDrifting
                  ? (coupled ? ` [ДЖЕКНАЙФ ${artDeg}°]` : ' [ДРИФТ]')
                  : (this.keys.space ? ' [РУЧНИК]' : (braking ? ' [ТОРМОЖЕНИЕ]' : ''));
                const throttle = this.keys.w ? 1 : 0;
                const brake = this.keys.space ? 1 : 0;
                const speedMs = (kmh || 0) / 3.6;
                const rpm = 850 + speedMs * 220 + throttle * 380 - brake * 160;
                const tach = THREE.MathUtils.clamp((rpm - 800) / 5000, 0, 1);
                const tachBar = '<span style="display:inline-block;width:70px;height:6px;background:#0f172a;border-radius:3px;vertical-align:middle;margin-left:8px;"><span style="display:block;height:100%;width:' + Math.round(tach * 100) + '%;background:#22c55e;border-radius:3px;"></span></span>';
                pill.innerHTML = `🚚 Тягач MAN | ${kmh} км/ч${modeText}${brakeHint} | RPM ${Math.round(rpm)}${tachBar} | [V]`;
                pill.style.background = this.isDrifting ? '#dc2626' : (this.keys.space ? '#b45309' : (braking ? '#b45309' : '#2563eb'));
            }
            
            // Follow camera smoothly while allowing mouse rotation via OrbitControls
            const followT = 1 - Math.exp(-7 * dt);
            const previousTarget = this.controls.target.clone();
            this.controls.target.lerp(this.truckCabin.position, followT);
            this.camera.position.add(this.controls.target.clone().sub(previousTarget));
            
            // Apply camera shake/vibration on collision impact
            if (this.collisionShake && this.collisionShake > 0.01) {
                this.camera.position.x += (Math.random() - 0.5) * this.collisionShake;
                this.camera.position.y += (Math.random() - 0.5) * this.collisionShake;
                this.camera.position.z += (Math.random() - 0.5) * this.collisionShake;
                this.collisionShake *= 0.88; // shake decay factor
            }
        }

        // Update tire smoke particles (Mini + MAN drift)
        this._updateTireSmokes(dt);

        this._updateCargoBodies(dt);

        // Update engine + tire squeal sounds
        this._updateVehicleAudio(dt);
    }

    if (!this.isGameMode && this._cargoNeedsPhys) {
      const dt = this._getPhysicsDt();
      if (this._updateCargoBodies(dt)) needsMore = true;
      else this._cargoNeedsPhys = false;
    }

    // Sidebar offset: open → truck left of panel; closed → center
    const app = document.getElementById('app');
    const isSidebarOpen = !(app && app.classList.contains('sidebar-closed'));
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const targetOffset = this._calcSidebarViewOffset(isSidebarOpen);
    
    if (this.currentViewOffset === undefined) {
      this.currentViewOffset = targetOffset;
    }
    
    if (width > 0 && height > 0) {
      if (Math.abs(this.currentViewOffset - targetOffset) > 0.5) {
        this.currentViewOffset += (targetOffset - this.currentViewOffset) * 0.2;
        this.camera.setViewOffset(width, height, this.currentViewOffset, 0, width, height);
        needsMore = true;
      } else {
        this.currentViewOffset = targetOffset;
        if (targetOffset === 0) {
          this.camera.clearViewOffset();
        } else {
          this.camera.setViewOffset(width, height, this.currentViewOffset, 0, width, height);
        }
      }
    }
    
    if (!this.isGameMode && this._savedOrbitDamping) {
      this.controls.enableDamping = true;
      this._savedOrbitDamping = false;
    }
    this.controls.update(); // Drives damping; fires 'change' if camera moved → chains requestRender
    this.renderer.render(this.scene, this.camera);
    
    // If an animation is in progress, keep rendering
    if (needsMore) {
      this.requestRender();
    }
  }

  showCouplingMessage(text, color = '#333') {
    if (!this.couplingMessageEl) {
        this.couplingMessageEl = document.createElement('div');
        this.couplingMessageEl.style.position = 'absolute';
        this.couplingMessageEl.style.top = '60px';
        this.couplingMessageEl.style.left = '50%';
        this.couplingMessageEl.style.transform = 'translateX(-50%)';
        this.couplingMessageEl.style.padding = '12px 24px';
        this.couplingMessageEl.style.borderRadius = '8px';
        this.couplingMessageEl.style.fontFamily = 'sans-serif';
        this.couplingMessageEl.style.fontSize = '16px';
        this.couplingMessageEl.style.fontWeight = 'bold';
        this.couplingMessageEl.style.zIndex = '2000';
        this.couplingMessageEl.style.transition = 'opacity 0.3s ease';
        document.body.appendChild(this.couplingMessageEl);
    }
    
    this.couplingMessageEl.innerText = text;
    this.couplingMessageEl.style.backgroundColor = 'rgba(255, 255, 255, 0.9)';
    this.couplingMessageEl.style.border = `2px solid ${color}`;
    this.couplingMessageEl.style.color = color;
    this.couplingMessageEl.style.opacity = '1';
    
    if (this.couplingMessageTimeout) {
        clearTimeout(this.couplingMessageTimeout);
    }
    this.couplingMessageTimeout = setTimeout(() => {
        this.couplingMessageEl.style.opacity = '0';
    }, 3000);
  }

  handleTrailerCouplingToggling() {
    if (!this.truckCabin || !this.containerW) return;
    
    if (this.isTrailerCoupled) {
        this.isTrailerCoupled = false;
        this._prevHitchPos = null;
        this.trailerAxlesWorldPos = null;

        // Развести тягач и прицеп: иначе кабина остаётся внутри кузова и коллизия «приклеивает».
        const sx = this.containerW / 100;
        const sz = this.containerL / 100;
        const kingpinZ = trailerKingpinZ(this, sz);
        this.containerGroup.updateMatrixWorld(true);
        this.truckCabin.updateMatrixWorld(true);

        const hitchOnTrailer = new THREE.Vector3(sx / 2, 0, kingpinZ)
          .applyMatrix4(this.containerGroup.matrixWorld);
        const cabHitch = new THREE.Vector3(0, 0, -1.5)
          .applyMatrix4(this.truckCabin.matrixWorld);
        const sep = new THREE.Vector3(cabHitch.x - hitchOnTrailer.x, 0, cabHitch.z - hitchOnTrailer.z);
        const heading = new THREE.Vector3(Math.sin(this.vehicleAngle || 0), 0, Math.cos(this.vehicleAngle || 0));
        let push = heading.clone();
        if (sep.lengthSq() > 0.01 && sep.dot(heading) < 0) push.copy(sep).normalize();
        const clearDist = 2.8;
        const need = clearDist - Math.max(0, sep.dot(push));
        if (need > 0) {
          this.truckCabin.position.x += push.x * need;
          this.truckCabin.position.z += push.z * need;
        }

        this.trailerVelocity2D = new THREE.Vector2(0, 0);
        if (this.vehicleVelocity) this.vehicleVelocity.multiplyScalar(0.85);
        this._uncoupleGrace = 0.6;
        this.showCouplingMessage("Прицеп отцеплен! Отъезжайте вперёд.", "#f39c12");
    } else {
        const sx = this.containerW / 100;
        const sz = this.containerL / 100;
        const kingpinZ = trailerKingpinZ(this, sz);

        this.containerGroup.updateMatrixWorld(true);
        this.truckCabin.updateMatrixWorld(true);

        // Горизонтальная дистанция: Y седла и шкворня разные по дизайну модели
        const trailerHitchWorld = new THREE.Vector3(sx / 2, 0, kingpinZ)
            .applyMatrix4(this.containerGroup.matrixWorld);
        const cabHitchWorld = new THREE.Vector3(0, 0, -1.5)
            .applyMatrix4(this.truckCabin.matrixWorld);

        const dist = Math.hypot(
          trailerHitchWorld.x - cabHitchWorld.x,
          trailerHitchWorld.z - cabHitchWorld.z
        );

        if (dist < 4.0) {
            this.isTrailerCoupled = true;
            this._uncoupleGrace = 0;

            // Всегда соосно: иначе оси по курсу кабины, а pose — по старому yaw прицепа → рывок
            this.containerGroup.rotation.y = this.vehicleAngle;

            const hitchPos2D = new THREE.Vector3(cabHitchWorld.x, -1.0, cabHitchWorld.z);
            const L = trailerHitchLength(this, sz);
            const headingDir = new THREE.Vector3(
              Math.sin(this.vehicleAngle), 0, Math.cos(this.vehicleAngle)
            ).normalize();

            this.trailerAxlesWorldPos = hitchPos2D.clone().sub(headingDir.multiplyScalar(L));
            this._prevHitchPos = hitchPos2D.clone();
            poseTrailerOnHitch(this, hitchPos2D, L, sx, sz);

            this.showCouplingMessage("Прицеп успешно прицеплен!", "#2ecc71");
        } else {
            this.showCouplingMessage(
              `Слишком далеко (${dist.toFixed(1)} м). Подъедьте седлом к шкворню (< 4 м)`,
              "#e74c3c"
            );
        }
    }
  }

  createSkidSegment(p1, p2, width = 0.3) {
    const dir = new THREE.Vector3().subVectors(p2, p1);
    const length = dir.length();
    if (length < 0.01) return;
    
    const geom = new THREE.PlaneGeometry(width, length);
    geom.rotateX(-Math.PI / 2);
    
    const mat = new THREE.MeshBasicMaterial({
        color: 0x111111,
        transparent: true,
        opacity: 0.75,
        depthWrite: false
    });
    const mesh = new THREE.Mesh(geom, mat);
    
    const midpoint = new THREE.Vector3().addVectors(p1, p2).multiplyScalar(0.5);
    mesh.position.copy(midpoint);
    mesh.position.y = -0.99;
    
    const angle = Math.atan2(dir.x, dir.z);
    mesh.rotation.y = angle;
    mesh.raycast = () => {};
    
    this.skidMarkGroup.add(mesh);
    this.skidMarkSegments.push(mesh);
    
    if (this.skidMarkSegments.length > 400) {
        const old = this.skidMarkSegments.shift();
        this.skidMarkGroup.remove(old);
        old.geometry.dispose();
        old.material.dispose();
    }
  }

  _spawnTireSmoke(worldPos, intensity = 1) {
    if (!this.tireSmokeGroup || !this._tireSmokeBaseMat) return;
    const t = THREE.MathUtils.clamp(intensity, 0, 1);

    if (this.tireSmokeParticles.length >= this._tireSmokeMax) {
      const old = this.tireSmokeParticles.shift();
      this.tireSmokeGroup.remove(old);
      if (old.material) old.material.dispose();
    }

    const life = 0.45 + Math.random() * 0.35;
    const baseScale = (0.10 + Math.random() * 0.10) * (0.65 + 1.35 * t);

    // Clone per-sprite so each particle can fade independently.
    const mat = this._tireSmokeBaseMat.clone();
    mat.opacity = 1;

    const sprite = new THREE.Sprite(mat);
    sprite.position.copy(worldPos);
    sprite.position.y = -0.99 + (Math.random() - 0.5) * 0.12;
    sprite.scale.set(baseScale, baseScale, 1);

    const vel = new THREE.Vector3(
      (Math.random() - 0.5) * 0.5 * (0.5 + t),
      0.05 + Math.random() * 0.18 * (0.4 + t),
      (Math.random() - 0.5) * 0.5 * (0.5 + t)
    );

    sprite.userData = { age: 0, life, vel, baseScale };
    this.tireSmokeGroup.add(sprite);
    this.tireSmokeParticles.push(sprite);
  }

  _updateTireSmokes(dt) {
    if (!this.tireSmokeParticles || this.tireSmokeParticles.length === 0) return;

    for (let i = this.tireSmokeParticles.length - 1; i >= 0; i--) {
      const s = this.tireSmokeParticles[i];
      const ud = s.userData || {};
      ud.age = (ud.age || 0) + dt;

      if (ud.age >= ud.life) {
        this.tireSmokeParticles.splice(i, 1);
        this.tireSmokeGroup.remove(s);
        if (s.material) s.material.dispose();
        continue;
      }

      const t = ud.age / ud.life;

      // Rise + slow down
      s.position.addScaledVector(ud.vel, dt);
      ud.vel.multiplyScalar(0.94);

      // Fade + expand
      const k = 1 - t;
      const alpha = Math.max(0, k * k);
      if (s.material) s.material.opacity = alpha;

      const grow = 1 + t * 2.0;
      const sc = (ud.baseScale || 0.2) * grow;
      s.scale.set(sc, sc, 1);
    }
  }

  _ensureVehicleAudio() {
    try {
      if (this._audio && this._audio.ctx) {
        if (this._audio.ctx.state === 'suspended') this._audio.ctx.resume();
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = 0.9;
      master.connect(ctx.destination);

      // Engine: single oscillator following speed/throttle.
      const engineOsc = ctx.createOscillator();
      engineOsc.type = 'sawtooth';
      const engineGain = ctx.createGain();
      engineGain.gain.value = 0;
      engineOsc.connect(engineGain);
      engineGain.connect(master);
      engineOsc.start();

      // Tire squeal: filtered looping noise.
      const bufferSize = 2 * ctx.sampleRate;
      const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const output = noiseBuffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) output[i] = Math.random() * 2 - 1;

      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuffer;
      noise.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 1200;
      filter.Q.value = 1.2;

      const squealGain = ctx.createGain();
      squealGain.gain.value = 0;

      noise.connect(filter);
      filter.connect(squealGain);
      squealGain.connect(master);
      noise.start();

      this._audio = { ctx, master, engineOsc, engineGain, noise, filter, squealGain };
    } catch (_) {
      this._audio = null;
    }
  }

  _updateVehicleAudio(dt) {
    if (!this._audio || !this._audio.ctx) return;
    if (!this.isGameMode) return;

    const { engineOsc, engineGain, filter, squealGain } = this._audio;

    // Decay squeal intensity smoothly
    this._tireSqueal *= Math.exp(-6.5 * dt);
    const sq = THREE.MathUtils.clamp(this._tireSqueal, 0, 1);

    // Speed proxy
    let speedMs = 0;
    if (this.currentVehicle === 'mini' && this.miniVelocity) speedMs = this.miniVelocity.length();
    if (this.currentVehicle === 'truck' && this.vehicleVelocity) speedMs = this.vehicleVelocity.length();

    const throttle = this.keys.w ? 1 : 0;
    const brake = this.keys.space ? 1 : 0;

    // Engine pitch mapping (simple arcade feel)
    const rpm = 850 + speedMs * 240 + throttle * 450 - brake * 160;
    const hz = Math.max(35, rpm / 9); // audible scale
    engineOsc.frequency.setTargetAtTime(hz, this._audio.ctx.currentTime, 0.02);

    // Engine volume: only when moving / throttling
    const targetEngineGain = Math.min(1, speedMs / 12 + throttle * 0.25);
    engineGain.gain.setTargetAtTime(targetEngineGain * 0.22, this._audio.ctx.currentTime, 0.04);

    // Squeal volume from tire slip intensity
    const targetSqueal = sq * sq * 0.35 * (this.keys.space ? 1.15 : 1.0);
    squealGain.gain.setTargetAtTime(targetSqueal, this._audio.ctx.currentTime, 0.03);

    // Filter follows squeal intensity
    filter.frequency.setTargetAtTime(900 + 3200 * sq, this._audio.ctx.currentTime, 0.03);
  }

  clearCaches() {
    // Dispose all cached geometries
    for (const key in this._geoCache) {
      this._geoCache[key].dispose();
    }
    this._geoCache = {};
    
    // Dispose all cached materials and their textures
    for (const key in this._matCache) {
      const mats = Array.isArray(this._matCache[key]) ? this._matCache[key] : [this._matCache[key]];
      mats.forEach(m => {
        if (m.map) m.map.dispose();
        m.dispose();
      });
    }
    this._matCache = {};
    
    // Dispose cached textures
    for (const key in this._texCache) {
      this._texCache[key].dispose();
    }
    this._texCache = {};
    
    if (this._palletMat) {
      if (this._palletMat.map) this._palletMat.map.dispose();
      this._palletMat.dispose();
      this._palletMat = null;
    }
  }

  spawnManualClone(p) {
    const item = {
      ...p,
      isManual: true,
      packed: !p.isStaged,
      isStaged: !!p.isStaged,
    };
    const mesh = this._createCargoMesh(item);
    this.cargoGroup.add(mesh);
    if (Array.isArray(this.selectedMesh?.material)) {
      this.selectedMesh.material.forEach((m) => m.emissive.setHex(0x000000));
    }
    this.selectedMesh = mesh;
    if (Array.isArray(mesh.material)) {
      mesh.material.forEach((m) => m.emissive.setHex(0x444444));
    }
    if (this.currentToolMode === 'translate' || this.currentToolMode === 'rotate') {
      try { this.transformControl.attach(mesh); } catch (_) {}
    }
    if (this.onCargoSelect) this.onCargoSelect(mesh.userData);
    this.requestRender();
    return mesh;
  }
}
