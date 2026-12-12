(function () {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const SIZE = 1024;

  const state = {
    data: null,
    sel: null,
    texCache: Object.create(null),
    origRGBA: null,
    baseCanvas: null,
    compositeCanvas: document.createElement('canvas'),
    layers: [],
    activeLayerId: null,
    nextLayerId: 1,
    editorReady: false,
    pendingEdits: false,
    autoRot: false,
    exporting: false
  };
  state.compositeCanvas.width = SIZE;
  state.compositeCanvas.height = SIZE;

  const Bcache = new Map();
  let astcCtx = null;
  let astcReadyPromise = null;
  let astcLock = Promise.resolve();
  let renderer, scene, camera, root, mat, curMesh, canvasTex;
  let rotX = 0, rotY = 0, distance = 1;
  let pointerId = null, pointerX = 0, pointerY = 0;
  let editorPointerId = null, editorPointerX = 0, editorPointerY = 0;
  let photoInputMode = 'replace';
  let thumbRenderer = null, thumbScene = null, thumbCam = null;
  const thumbCache = Object.create(null);
  const textureCanvas = document.createElement('canvas');
  textureCanvas.width = SIZE;
  textureCanvas.height = SIZE;
  const textureContext = textureCanvas.getContext('2d', { willReadFrequently: true });

  function toast(message) {
    const node = $('#toast');
    node.textContent = message;
    node.classList.add('on');
    clearTimeout(node._timer);
    node._timer = setTimeout(() => node.classList.remove('on'), 2600);
  }

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  function flipRows(rgba, width, height) {
    if (!rgba || rgba.length !== width * height * 4) {
      throw new Error('Format texture tidak valid.');
    }
    const output = new Uint8Array(rgba.length);
    const rowBytes = width * 4;
    for (let y = 0; y < height; y += 1) {
      output.set(rgba.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes);
    }
    return output;
  }

  function canvasFromRGBA(rgba, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const imageData = context.createImageData(width, height);
    imageData.data.set(rgba);
    context.putImageData(imageData, 0, 0);
    return canvas;
  }

  async function fetchBinary(path, label) {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`${label} tidak ditemukan (${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }

  async function getBundle(key) {
    if (Bcache.has(key)) return Bcache.get(key);
    const meta = state.data.bundles[key];
    if (!meta) throw new Error('Bundle untuk model ini tidak tersedia.');
    const bytes = await fetchBinary(`./assets/bundles/${meta.data}.bundle`, `Bundle ${meta.id}`);
    const parsed = ZENGINE.parse(bytes);
    const info = ZENGINE.readInfo(bytes, parsed);
    const stream = ZENGINE.decodeStream(bytes, info);
    const bundle = { key, bytes, parsed, info, stream };
    // Keep the working set small; texture thumbnails and decoded images have their own cache.
    Bcache.clear();
    Bcache.set(key, bundle);
    return bundle;
  }

  async function initASTC() {
    if (astcReadyPromise) return astcReadyPromise;
    astcReadyPromise = (async () => {
      if (window.__ASTC_GLUE_PROMISE__) await window.__ASTC_GLUE_PROMISE__;
      if (typeof window.AstcEncoderModule !== 'function' || !window.ASTC_API) {
        throw new Error('Modul texture ASTC tidak berhasil dimuat.');
      }
      const wasmResponse = await fetch('./assets/astcenc.wasm');
      if (!wasmResponse.ok) throw new Error('File ASTC WASM tidak ditemukan.');
      const wasmBinary = await wasmResponse.arrayBuffer();
      window.__ASTC_MODULE_PROMISE__ = window.AstcEncoderModule({ wasmBinary });
      await window.__ASTC_MODULE_PROMISE__;
      const api = window.ASTC_API;
      const config = new api.ASTCConfig(
        api.ASTCProfile.LDR_SRGB,
        8,
        8,
        1,
        api.ASTCQualityPreset.MEDIUM
      );
      astcCtx = new api.ASTCContext(config, 1);
      return true;
    })();
    return astcReadyPromise;
  }

  async function astcSerial(operation) {
    const next = astcLock.then(operation, operation);
    astcLock = next.catch(() => {});
    return next;
  }

  async function astcDecode(data, width, height) {
    return astcSerial(async () => {
      const api = window.ASTC_API;
      const image = new api.ASTCImage(api.ASTCType.U8, width, height);
      const swizzle = new api.ASTCSwizzle();
      await astcCtx.decompress(data, image, swizzle);
      return new Uint8Array(image.data);
    });
  }

  async function astcEncode(rgba, width, height) {
    return astcSerial(async () => {
      const api = window.ASTC_API;
      const image = new api.ASTCImage(api.ASTCType.U8, width, height, 1, rgba);
      const swizzle = new api.ASTCSwizzle();
      const result = await astcCtx.compress(image, swizzle);
      return new Uint8Array(result);
    });
  }

  /* ------------------------- 3D viewport ------------------------- */
  function initViewer() {
    const canvas = $('#viewer');
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true
    });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputEncoding = THREE.sRGBEncoding;
    if (THREE.ACESFilmicToneMapping !== undefined) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 0.92;
    }

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(34, 1, 0.01, 100);
    scene.add(new THREE.HemisphereLight(0xc4b4e7, 0x15111d, 0.68));

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.0);
    keyLight.position.set(2.4, 3.2, 4.2);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0x9a83d2, 0.48);
    fillLight.position.set(-3, -1.2, -2.6);
    scene.add(fillLight);

    root = new THREE.Group();
    root.rotation.order = 'YXZ';
    scene.add(root);

    canvasTex = new THREE.CanvasTexture(textureCanvas);
    canvasTex.flipY = true;
    canvasTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    if ('encoding' in canvasTex) canvasTex.encoding = THREE.sRGBEncoding;
    mat = new THREE.MeshStandardMaterial({
      map: canvasTex,
      metalness: 0.025,
      roughness: 0.84,
      color: 0xf1eff5
    });

    resizeViewer();
    window.addEventListener('resize', resizeViewer);
    bindOrbit(canvas);
    requestAnimationFrame(viewerLoop);
  }

  function resizeViewer() {
    if (!renderer) return;
    const canvas = $('#viewer');
    const bounds = canvas.parentElement.getBoundingClientRect();
    const width = Math.max(1, bounds.width);
    const height = Math.max(1, bounds.height);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  function bindOrbit(canvas) {
    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      pointerId = event.pointerId;
      pointerX = event.clientX;
      pointerY = event.clientY;
      state.autoRot = false;
      $('#btnRot').classList.remove('on');
      if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
    });

    canvas.addEventListener('pointermove', (event) => {
      if (pointerId === null || event.pointerId !== pointerId) return;
      event.preventDefault();
      const dx = event.clientX - pointerX;
      const dy = event.clientY - pointerY;
      rotY += dx * 0.009;
      // Keep the wall upright while allowing a broad, free vertical orbit.
      rotX = Math.max(-1.52, Math.min(1.52, rotX + dy * 0.008));
      pointerX = event.clientX;
      pointerY = event.clientY;
    });

    const releasePointer = (event) => {
      if (pointerId === null || (event && event.pointerId !== pointerId)) return;
      const id = pointerId;
      pointerId = null;
      try {
        if (canvas.hasPointerCapture && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      } catch (_) { /* Pointer capture may already have been released by the browser. */ }
    };
    canvas.addEventListener('pointerup', releasePointer);
    canvas.addEventListener('pointercancel', releasePointer);
    canvas.addEventListener('lostpointercapture', releasePointer);

    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      distance = Math.max(0.48, Math.min(2.25, distance + event.deltaY * 0.0011));
    }, { passive: false });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  function viewerLoop() {
    requestAnimationFrame(viewerLoop);
    if (state.autoRot && pointerId === null) rotY += 0.0035;
    if (root && curMesh) {
      root.rotation.set(-rotX, rotY, 0);
      camera.position.set(0, 0.12, 3.2 * distance);
      camera.lookAt(0, 0, 0);
    }
    renderer.render(scene, camera);
  }

  function geometryFrom(meta) {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(meta.verts.length * 3);
    meta.verts.forEach((value, index) => {
      positions[index * 3] = value[0];
      positions[index * 3 + 1] = value[1];
      positions[index * 3 + 2] = value[2];
    });
    const normals = new Float32Array(meta.norms.length * 3);
    meta.norms.forEach((value, index) => {
      normals[index * 3] = value[0];
      normals[index * 3 + 1] = value[1];
      normals[index * 3 + 2] = value[2];
    });
    const uvs = new Float32Array(meta.uvs.length * 2);
    meta.uvs.forEach((value, index) => {
      uvs[index * 2] = value[0];
      uvs[index * 2 + 1] = value[1];
    });
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(meta.idx);
    geometry.computeBoundingSphere();
    geometry.center();
    return geometry;
  }

  function setGeometry(meshMeta) {
    if (curMesh) {
      root.remove(curMesh);
      if (curMesh.geometry) curMesh.geometry.dispose();
    }
    const geometry = geometryFrom(meshMeta);
    const radius = geometry.boundingSphere ? geometry.boundingSphere.radius : 1;
    root.scale.setScalar(1.15 / (radius || 1));
    curMesh = new THREE.Mesh(geometry, mat);
    root.add(curMesh);
    state.autoRot = false;
    $('#btnRot').classList.remove('on');
    rotX = 0;
    rotY = 0;
    distance = 1;
  }

  /* ------------------------- texture loading ------------------------- */
  async function readSkinTexture(bundle, skin) {
    const cacheKey = `${bundle.key}|${skin.tex}`;
    if (state.texCache[cacheKey]) return state.texCache[cacheKey];
    const resourceNode = bundle.info.nodes.find((node) => node[3].endsWith('.resS'));
    if (!resourceNode) throw new Error('Resource texture tidak ditemukan.');
    const offset = resourceNode[0] + skin.resOff;
    const mipSize = Math.ceil(skin.tw / 8) * Math.ceil(skin.th / 8) * 16;
    const decoded = await astcDecode(bundle.stream.subarray(offset, offset + mipSize), skin.tw, skin.th);
    const rgba = flipRows(decoded, skin.tw, skin.th);
    state.texCache[cacheKey] = rgba;
    return rgba;
  }

  function setModelTextureFromCanvas(canvas) {
    textureContext.setTransform(1, 0, 0, 1, 0, 0);
    textureContext.clearRect(0, 0, SIZE, SIZE);
    textureContext.imageSmoothingQuality = 'high';
    textureContext.drawImage(canvas, 0, 0, SIZE, SIZE);
    canvasTex.needsUpdate = true;
  }

  async function selectSkin(key, skinIndex) {
    try {
      $('#appStatus').textContent = 'LOADING';
      await initASTC();
      const meta = state.data.bundles[key];
      if (!meta) throw new Error('Data model tidak tersedia.');
      const skin = meta.skins[skinIndex];
      if (!skin || skin.tfmt !== 51) throw new Error('Texture skin ini belum didukung.');
      const bundle = await getBundle(key);
      const rgba = await readSkinTexture(bundle, skin);

      state.sel = { key, skin, skinIdx: skinIndex };
      state.origRGBA = rgba;
      state.baseCanvas = canvasFromRGBA(rgba, skin.tw, skin.th);
      state.layers = [];
      state.activeLayerId = null;
      state.editorReady = false;
      state.pendingEdits = false;
      state.nextLayerId = 1;
      setModelTextureFromCanvas(state.baseCanvas);
      $('#empty').style.display = 'none';
      $('#sourcePlaceholder').style.display = 'none';
      $('#appStatus').textContent = 'MODEL READY';
      updateUI();
      updateApplyStatus();
      toast(`MODEL AKTIF · ${skin.name}`);
    } catch (error) {
      console.error(error);
      $('#appStatus').textContent = 'ERROR';
      toast(error.message || 'Gagal memuat model.');
    }
  }

  function updateUI() {
    const selected = state.sel;
    $('#selName').textContent = selected ? selected.skin.name : 'Belum ada model';
    $('#selPack').textContent = selected
      ? `PACK ${state.data.bundles[selected.key].id} · ${selected.skin.tw} × ${selected.skin.th}`
      : 'Pilih model untuk memulai';
    $('#btnExport').disabled = !selected || state.exporting;
    $('#btnEditor').disabled = !selected;
    $('#btnTex').disabled = !selected;
    $('#btnSwap').disabled = !selected;
  }

  /* ------------------------- picker and thumbnails ------------------------- */
  function openModelSheet(title) {
    $('#sheetModelTitle').textContent = title;
    $('#sheetModel').classList.add('on');
    $('#sheetModel').setAttribute('aria-hidden', 'false');
    buildModelGrid();
  }

  function buildModelGrid() {
    const wrapper = $('#modelGrid');
    wrapper.innerHTML = '';
    const items = [];
    Object.keys(state.data.bundles).forEach((key) => {
      const bundleMeta = state.data.bundles[key];
      // Show one catalog entry per model pack; export version is selected later.
      if (bundleMeta.ver !== 'ORI') return;
      bundleMeta.skins.forEach((skin, index) => {
        if (skin.tfmt === 51) items.push({ key, bundleMeta, skin, index });
      });
    });
    const groups = Object.create(null);
    items.forEach((item) => {
      (groups[item.bundleMeta.id] ||= []).push(item);
    });
    Object.keys(groups).sort().forEach((packId) => {
      const heading = document.createElement('div');
      heading.className = 'grouphd';
      heading.textContent = `PACK ${packId} · ${groups[packId].length} SKIN`;
      wrapper.appendChild(heading);
      const grid = document.createElement('div');
      grid.className = 'grid';
      groups[packId].forEach((item) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'mcard';
        card.dataset.key = item.key;
        card.dataset.index = String(item.index);
        if (state.sel && state.sel.key === item.key && state.sel.skinIdx === item.index) card.classList.add('on');
        const image = document.createElement('img');
        image.alt = `${item.skin.name} preview`;
        image.dataset.key = item.key;
        image.dataset.index = String(item.index);
        card.appendChild(image);
        const label = document.createElement('p');
        label.textContent = item.skin.name;
        card.appendChild(label);
        card.addEventListener('click', () => {
          $('#sheetModel').classList.remove('on');
          $('#sheetModel').setAttribute('aria-hidden', 'true');
          selectSkin(item.key, item.index);
        });
        grid.appendChild(card);
      });
      wrapper.appendChild(grid);
    });
    fillThumbnails(items);
  }

  function initThumbRenderer() {
    if (thumbRenderer) return;
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 300;
    thumbRenderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    thumbRenderer.setSize(300, 300, false);
    thumbRenderer.outputEncoding = THREE.sRGBEncoding;
    thumbScene = new THREE.Scene();
    thumbCam = new THREE.PerspectiveCamera(34, 1, 0.01, 100);
    thumbScene.add(new THREE.HemisphereLight(0xc4b4e7, 0x15111d, 0.7));
    const lightA = new THREE.DirectionalLight(0xffffff, 1.0);
    lightA.position.set(2.2, 3, 4);
    thumbScene.add(lightA);
    const lightB = new THREE.DirectionalLight(0x9a83d2, 0.45);
    lightB.position.set(-3, -1, -2);
    thumbScene.add(lightB);
  }

  async function makeThumbnail(item, rgba) {
    initThumbRenderer();
    const meshMeta = state.data.bundles[item.key].meshes[item.skin.mesh];
    if (!meshMeta) return '';
    const previewCanvas = canvasFromRGBA(rgba, item.skin.tw, item.skin.th);
    const map = new THREE.CanvasTexture(previewCanvas);
    const material = new THREE.MeshStandardMaterial({ map, metalness: 0.02, roughness: 0.84 });
    const geometry = geometryFrom(meshMeta);
    const radius = geometry.boundingSphere ? geometry.boundingSphere.radius : 1;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.scale.setScalar(1.15 / (radius || 1));
    thumbScene.add(mesh);
    thumbCam.position.set(0, 0.06, 3.05);
    thumbCam.lookAt(0, 0, 0);
    thumbRenderer.render(thumbScene, thumbCam);
    const result = thumbRenderer.domElement.toDataURL('image/jpeg', 0.82);
    thumbScene.remove(mesh);
    geometry.dispose();
    material.dispose();
    map.dispose();
    return result;
  }

  async function fillThumbnails(items) {
    for (const item of items) {
      const image = document.querySelector(`img[data-key="${item.key}"][data-index="${item.index}"]`);
      if (!image || !image.isConnected) continue;
      const cacheKey = `${item.key}|${item.skin.tex}`;
      if (thumbCache[cacheKey]) {
        image.src = thumbCache[cacheKey];
        continue;
      }
      try {
        await initASTC();
        const bundle = await getBundle(item.key);
        const rgba = await readSkinTexture(bundle, item.skin);
        const thumbnail = await makeThumbnail(item, rgba);
        if (thumbnail) {
          thumbCache[cacheKey] = thumbnail;
          image.src = thumbnail;
        }
      } catch (error) {
        image.style.background = '#211a2d';
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /* ------------------------- editor composition ------------------------- */
  function drawPhotoLayer(context, layer) {
    if (!layer || !layer.image) return;
    const image = layer.image;
    const baseScale = Math.max(SIZE / image.naturalWidth, SIZE / image.naturalHeight) * layer.scale;
    const drawWidth = image.naturalWidth * baseScale;
    const drawHeight = image.naturalHeight * baseScale;
    context.save();
    context.translate(SIZE / 2 + layer.x * SIZE, SIZE / 2 + layer.y * SIZE);
    context.scale(layer.stretchX, 1);
    context.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
    context.restore();
  }

  function renderEditorComposition() {
    if (!state.baseCanvas) return;
    const context = state.compositeCanvas.getContext('2d', { willReadFrequently: true });
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, SIZE, SIZE);
    context.imageSmoothingQuality = 'high';
    context.drawImage(state.baseCanvas, 0, 0, SIZE, SIZE);
    state.layers.forEach((layer) => drawPhotoLayer(context, layer));

    const preview = $('#editorCanvas');
    if (preview) {
      const previewContext = preview.getContext('2d');
      previewContext.clearRect(0, 0, preview.width, preview.height);
      previewContext.imageSmoothingQuality = 'high';
      previewContext.drawImage(state.compositeCanvas, 0, 0, preview.width, preview.height);
    }
  }

  function setPendingEdits() {
    state.pendingEdits = true;
    updateApplyStatus();
  }

  function updateApplyStatus() {
    const status = $('#applyStatus');
    if (!status) return;
    if (state.pendingEdits) {
      status.textContent = 'ADA PERUBAHAN · TERAPKAN KE MODEL';
      status.classList.add('dirty');
    } else {
      status.textContent = state.sel ? 'TEXTURE SINKRON DENGAN MODEL' : 'TEXTURE BELUM DIPILIH';
      status.classList.remove('dirty');
    }
  }

  function applyTextureToModel() {
    if (!state.sel || !state.baseCanvas) {
      toast('PILIH MODEL TERLEBIH DAHULU');
      return;
    }
    renderEditorComposition();
    setModelTextureFromCanvas(state.compositeCanvas);
    state.pendingEdits = false;
    updateApplyStatus();
    toast('TEXTURE DITERAPKAN KE MODEL 3D');
  }

  function openEditor() {
    if (!state.sel) {
      toast('PILIH MODEL TERLEBIH DAHULU');
      return;
    }
    const sourcePreview = $('#sourceTexturePreview');
    const sourceContext = sourcePreview.getContext('2d');
    sourceContext.clearRect(0, 0, sourcePreview.width, sourcePreview.height);
    sourceContext.drawImage(state.baseCanvas, 0, 0, sourcePreview.width, sourcePreview.height);
    $('#sourcePlaceholder').style.display = 'none';
    $('#transferPanel').hidden = state.editorReady;
    $('#editorWorkspace').hidden = !state.editorReady;
    if (state.editorReady) renderEditorComposition();
    $('#sheetEdit').classList.add('on');
    $('#sheetEdit').setAttribute('aria-hidden', 'false');
    requestAnimationFrame(resizeViewer);
  }

  function transferTextureToEditor() {
    if (!state.sel || !state.baseCanvas) {
      toast('PILIH MODEL TERLEBIH DAHULU');
      return;
    }
    state.editorReady = true;
    $('#transferPanel').hidden = true;
    $('#editorWorkspace').hidden = false;
    renderEditorComposition();
    renderLayerList();
    updateLayerControls();
    toast('TEXTURE DIPINDAHKAN KE EDITOR');
  }

  function activeLayer() {
    return state.layers.find((layer) => layer.id === state.activeLayerId) || null;
  }

  function renderLayerList() {
    const list = $('#layerList');
    list.innerHTML = '';
    if (!state.layers.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-layers';
      empty.textContent = 'Belum ada foto tambahan.';
      list.appendChild(empty);
    } else {
      state.layers.forEach((layer, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `layer-tab${layer.id === state.activeLayerId ? ' active' : ''}`;
        button.textContent = `FOTO ${index + 1}`;
        button.title = layer.fileName || `Foto ${index + 1}`;
        button.addEventListener('click', () => {
          state.activeLayerId = layer.id;
          renderLayerList();
          updateLayerControls();
        });
        list.appendChild(button);
      });
    }
    $('#layerCount').textContent = `${state.layers.length} FOTO`;
  }

  function updateLayerControls() {
    const layer = activeLayer();
    const hasLayer = !!layer;
    $('#photoZoom').disabled = !hasLayer;
    $('#photoStretch').disabled = !hasLayer;
    $('#btnShrink').disabled = !hasLayer;
    $('#btnDuplicate').disabled = !hasLayer;
    $('#btnDeleteLayer').disabled = !hasLayer;
    $$('[data-move]').forEach((button) => { button.disabled = !hasLayer; });
    $('#photoZoom').value = hasLayer ? String(Math.round(layer.scale * 100)) : '100';
    $('#photoStretch').value = hasLayer ? String(Math.round(layer.stretchX * 100)) : '100';
    $('#photoZoomValue').textContent = `${hasLayer ? Math.round(layer.scale * 100) : 100}%`;
    $('#photoStretchValue').textContent = `${hasLayer ? Math.round(layer.stretchX * 100) : 100}%`;
  }

  function addOrReplacePhoto(file, mode) {
    if (!file || !file.type.startsWith('image/')) {
      toast('PILIH FILE GAMBAR YANG VALID');
      return;
    }
    if (!state.editorReady) {
      toast('PINDAHKAN TEXTURE KE EDITOR TERLEBIH DAHULU');
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      let layer = mode === 'replace' ? activeLayer() : null;
      if (layer) {
        layer.image = image;
        layer.fileName = file.name;
      } else {
        const firstLayer = state.layers.length === 0;
        layer = {
          id: state.nextLayerId++,
          image,
          fileName: file.name,
          x: 0,
          y: 0,
          scale: firstLayer ? 1 : 0.42,
          stretchX: 1
        };
        state.layers.push(layer);
        state.activeLayerId = layer.id;
      }
      URL.revokeObjectURL(objectUrl);
      renderEditorComposition();
      renderLayerList();
      updateLayerControls();
      setPendingEdits();
      toast(mode === 'replace' ? 'FOTO DIPASANG PADA TEXTURE' : 'FOTO BARU DITAMBAHKAN');
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      toast('GAGAL MEMBACA FOTO');
    };
    image.src = objectUrl;
  }

  function duplicateActivePhoto() {
    const current = activeLayer();
    if (!current) return;
    const duplicate = {
      ...current,
      id: state.nextLayerId++,
      x: Math.max(-0.45, Math.min(0.45, current.x + 0.045)),
      y: Math.max(-0.45, Math.min(0.45, current.y + 0.045)),
      scale: Math.max(0.2, current.scale * 0.72)
    };
    state.layers.push(duplicate);
    state.activeLayerId = duplicate.id;
    renderEditorComposition();
    renderLayerList();
    updateLayerControls();
    setPendingEdits();
    toast(`FOTO DIGANDAKAN · FOTO ${state.layers.length}`);
  }

  function deleteActivePhoto() {
    if (!activeLayer()) return;
    const oldIndex = state.layers.findIndex((layer) => layer.id === state.activeLayerId);
    state.layers = state.layers.filter((layer) => layer.id !== state.activeLayerId);
    const nextLayer = state.layers[Math.min(oldIndex, state.layers.length - 1)] || null;
    state.activeLayerId = nextLayer ? nextLayer.id : null;
    renderEditorComposition();
    renderLayerList();
    updateLayerControls();
    setPendingEdits();
  }

  function moveActivePhoto(direction) {
    const layer = activeLayer();
    if (!layer) return;
    const step = 0.035;
    if (direction === 'left') layer.x = Math.max(-0.8, layer.x - step);
    if (direction === 'right') layer.x = Math.min(0.8, layer.x + step);
    if (direction === 'up') layer.y = Math.max(-0.8, layer.y - step);
    if (direction === 'down') layer.y = Math.min(0.8, layer.y + step);
    renderEditorComposition();
    setPendingEdits();
  }

  function bindEditorCanvasDrag() {
    const canvas = $('#editorCanvas');
    canvas.addEventListener('pointerdown', (event) => {
      if (!activeLayer()) return;
      event.preventDefault();
      editorPointerId = event.pointerId;
      editorPointerX = event.clientX;
      editorPointerY = event.clientY;
      if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (editorPointerId === null || event.pointerId !== editorPointerId) return;
      const layer = activeLayer();
      if (!layer) return;
      const bounds = canvas.getBoundingClientRect();
      layer.x = Math.max(-0.8, Math.min(0.8, layer.x + (event.clientX - editorPointerX) / bounds.width));
      layer.y = Math.max(-0.8, Math.min(0.8, layer.y + (event.clientY - editorPointerY) / bounds.height));
      editorPointerX = event.clientX;
      editorPointerY = event.clientY;
      renderEditorComposition();
      setPendingEdits();
    });
    const release = (event) => {
      if (editorPointerId === null || (event && event.pointerId !== editorPointerId)) return;
      editorPointerId = null;
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', release);
  }

  /* ------------------------- export / download ------------------------- */
  function setProcessProgress(progress, message) {
    const percent = Math.max(1, Math.min(100, Math.round(progress)));
    const button = $('#btnExport');
    button.style.setProperty('--progress', `${percent}%`);
    button.classList.add('processing');
    $('#processLabel').textContent = `PROSES ${percent}%`;
    $('#processHint').textContent = message || 'SEDANG DIPROSES';
  }

  function resetProcessButton() {
    const button = $('#btnExport');
    button.classList.remove('processing');
    button.style.removeProperty('--progress');
    $('#processLabel').textContent = 'PROSES';
    $('#processHint').textContent = 'ZIP · UKURAN FILE TETAP';
    state.exporting = false;
    updateUI();
  }

  function rgbaAt(resolution, sourceCanvas) {
    const canvas = document.createElement('canvas');
    canvas.width = resolution;
    canvas.height = resolution;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(sourceCanvas, 0, 0, resolution, resolution);
    return context.getImageData(0, 0, resolution, resolution).data;
  }

  function u32le(value) {
    return new Uint8Array([value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255]);
  }

  function findExportSkin(version) {
    const sourceMeta = state.data.bundles[state.sel.key];
    const targetKey = `${sourceMeta.id}_${version}`;
    const targetMeta = state.data.bundles[targetKey];
    if (!targetMeta) throw new Error(`Model versi FF ${version} tidak tersedia.`);
    let targetIndex = targetMeta.skins.findIndex((skin) => skin.name === state.sel.skin.name && skin.tfmt === 51);
    if (targetIndex < 0) {
      const indexedSkin = targetMeta.skins[state.sel.skinIdx];
      if (indexedSkin && indexedSkin.tfmt === 51) targetIndex = state.sel.skinIdx;
    }
    if (targetIndex < 0) throw new Error('Skin pasangan untuk versi ini tidak ditemukan.');
    return { key: targetKey, meta: targetMeta, skin: targetMeta.skins[targetIndex] };
  }

  async function doExport(version) {
    if (!state.sel || state.exporting) return;
    if (state.pendingEdits) {
      toast('TEKAN TERAPKAN TEXTURE KE MODEL SEBELUM PROSES');
      return;
    }
    state.exporting = true;
    updateUI();
    setProcessProgress(1, 'MENYIAPKAN FILE');
    await nextFrame();

    try {
      await initASTC();
      setProcessProgress(5, 'MEMUAT BUNDLE');
      await nextFrame();
      const target = findExportSkin(version);
      const bundle = await getBundle(target.key);
      const skin = target.skin;
      if (skin.tfmt !== 51) throw new Error('Format skin tidak didukung untuk proses ini.');

      const resourceNode = bundle.info.nodes.find((node) => node[3].endsWith('.resS'));
      if (!resourceNode) throw new Error('Resource texture pada bundle tidak ditemukan.');
      const blobOffset = resourceNode[0] + skin.resOff;
      const resolutionOptions = [512, 448, 384, 320, 256];
      let built = null;
      let usedResolution = 512;

      for (let index = 0; index < resolutionOptions.length; index += 1) {
        const resolution = resolutionOptions[index];
        const beforeEncode = [12, 29, 46, 63, 78][index];
        setProcessProgress(beforeEncode, `ENCODE TEXTURE ${resolution}px`);
        await nextFrame();
        const rgba = flipRows(rgbaAt(resolution, textureCanvas), resolution, resolution);
        const astc = await astcEncode(rgba, resolution, resolution);
        const mipSize = Math.ceil(resolution / 8) * Math.ceil(resolution / 8) * 16;
        setProcessProgress(Math.min(91, beforeEncode + 9), `MENYUSUN BUNDLE ${resolution}px`);
        await nextFrame();
        const patches = [
          { off: blobOffset, data: astc },
          { off: blobOffset + mipSize, data: new Uint8Array(skin.resSize - mipSize) },
          { off: skin.fields.w, data: u32le(resolution) },
          { off: skin.fields.h, data: u32le(resolution) },
          { off: skin.fields.cs, data: u32le(mipSize) },
          { off: skin.fields.mip, data: u32le(1) }
        ];
        const result = ZENGINE.patch(bundle.bytes, patches, { optDepth: 2048, depth: 192, look: 4 });
        if (result.ok) {
          built = result;
          usedResolution = resolution;
          break;
        }
      }

      if (!built) throw new Error('Ukuran texture tidak muat pada bundle.');
      setProcessProgress(93, 'MEMBUAT ZIP');
      await nextFrame();
      const packageName = version === 'ORI' ? 'com.dts.freefireth' : 'com.dts.freefiremax';
      const zipPath = `${packageName}/files/contentcache/Optional/android/gameassetbundles/${target.meta.file}`;
      const zipped = fflate.zipSync({ [zipPath]: new Uint8Array(built.bytes) }, { level: 0 });
      setProcessProgress(98, 'MENYIAPKAN UNDUHAN');
      await nextFrame();

      const suffix = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
      const fileName = `JAYN - GLOO WALL ${version} ${suffix}.zip`;
      const blob = new Blob([zipped], { type: 'application/zip' });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = fileName;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 20000);

      setProcessProgress(100, `SELESAI · ${usedResolution}px · ${version}`);
      toast(`FILE TERUNDUH · ${fileName}`);
      setTimeout(resetProcessButton, 2100);
    } catch (error) {
      console.error(error);
      toast(error.message || 'Proses ekspor gagal.');
      resetProcessButton();
    }
  }

  async function downloadOriginalTexture() {
    if (!state.sel) return;
    try {
      await initASTC();
      const rgba = state.origRGBA || await readSkinTexture(await getBundle(state.sel.key), state.sel.skin);
      const canvas = canvasFromRGBA(rgba, state.sel.skin.tw, state.sel.skin.th);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Gagal membuat file PNG.');
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = `${state.sel.skin.tex}.png`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 8000);
      toast('TEXTURE ASLI DIUNDUH');
    } catch (error) {
      toast(error.message || 'Gagal mengunduh texture.');
    }
  }

  /* ------------------------- event wiring ------------------------- */
  function openVersionPicker() {
    if (!state.sel) {
      toast('PILIH MODEL TERLEBIH DAHULU');
      return;
    }
    if (state.pendingEdits) {
      toast('TERAPKAN TEXTURE KE MODEL SEBELUM PROSES');
      return;
    }
    $('#sheetVersion').classList.add('on');
    $('#sheetVersion').setAttribute('aria-hidden', 'false');
  }

  function setPhotoInputMode(mode) {
    photoInputMode = mode;
    $('#filePhoto').click();
  }

  function wireEvents() {
    $('#btnModel').addEventListener('click', () => openModelSheet('PILIH MODEL'));
    $('#btnSwap').addEventListener('click', () => openModelSheet('GANTI SKIN'));
    $('#btnTex').addEventListener('click', downloadOriginalTexture);
    $('#btnEditor').addEventListener('click', openEditor);
    $('#btnExport').addEventListener('click', openVersionPicker);

    $('#btnFront').addEventListener('click', () => {
      rotX = 0;
      rotY = 0;
      distance = 1;
      state.autoRot = false;
      $('#btnRot').classList.remove('on');
    });
    $('#btnRot').addEventListener('click', () => {
      state.autoRot = !state.autoRot;
      $('#btnRot').classList.toggle('on', state.autoRot);
    });

    $('#closeModel').addEventListener('click', () => {
      $('#sheetModel').classList.remove('on');
      $('#sheetModel').setAttribute('aria-hidden', 'true');
    });
    $('#closeEdit').addEventListener('click', () => {
      $('#sheetEdit').classList.remove('on');
      $('#sheetEdit').setAttribute('aria-hidden', 'true');
    });
    $('#closeVersion').addEventListener('click', () => {
      $('#sheetVersion').classList.remove('on');
      $('#sheetVersion').setAttribute('aria-hidden', 'true');
    });
    $$('.sheet').forEach((sheet) => {
      sheet.addEventListener('click', (event) => {
        if (event.target !== sheet) return;
        sheet.classList.remove('on');
        sheet.setAttribute('aria-hidden', 'true');
      });
    });

    $$('.version-choice').forEach((button) => {
      button.addEventListener('click', () => {
        const version = button.dataset.version;
        $('#sheetVersion').classList.remove('on');
        $('#sheetVersion').setAttribute('aria-hidden', 'true');
        doExport(version);
      });
    });

    $('#btnTransfer').addEventListener('click', transferTextureToEditor);
    $('#btnPickPhoto').addEventListener('click', () => setPhotoInputMode('replace'));
    $('#btnAddPhoto').addEventListener('click', () => setPhotoInputMode('add'));
    $('#btnDuplicate').addEventListener('click', duplicateActivePhoto);
    $('#btnDeleteLayer').addEventListener('click', deleteActivePhoto);
    $('#btnShrink').addEventListener('click', () => {
      const layer = activeLayer();
      if (!layer) return;
      layer.scale = Math.max(0.2, layer.scale * 0.85);
      updateLayerControls();
      renderEditorComposition();
      setPendingEdits();
    });
    $('#photoZoom').addEventListener('input', (event) => {
      const layer = activeLayer();
      if (!layer) return;
      layer.scale = Number(event.target.value) / 100;
      $('#photoZoomValue').textContent = `${event.target.value}%`;
      renderEditorComposition();
      setPendingEdits();
    });
    $('#photoStretch').addEventListener('input', (event) => {
      const layer = activeLayer();
      if (!layer) return;
      layer.stretchX = Number(event.target.value) / 100;
      $('#photoStretchValue').textContent = `${event.target.value}%`;
      renderEditorComposition();
      setPendingEdits();
    });
    $$('[data-move]').forEach((button) => {
      button.addEventListener('click', () => moveActivePhoto(button.dataset.move));
    });
    $('#btnApplyTexture').addEventListener('click', applyTextureToModel);
    $('#filePhoto').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      if (file) addOrReplacePhoto(file, photoInputMode);
      event.target.value = '';
    });
    bindEditorCanvasDrag();

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      $$('.sheet.on').forEach((sheet) => {
        sheet.classList.remove('on');
        sheet.setAttribute('aria-hidden', 'true');
      });
    });
  }

  async function boot() {
    try {
      const response = await fetch('./assets/meta.json');
      if (!response.ok) throw new Error('assets/meta.json tidak ditemukan.');
      state.data = await response.json();
      initViewer();
      wireEvents();
      updateUI();
      $('#empty').style.display = 'flex';
      $('#appStatus').textContent = 'READY';
      // Initialize the encoder in the background. The processing action still awaits it.
      initASTC().catch((error) => {
        console.error(error);
        $('#appStatus').textContent = 'ASTC ERROR';
      });
    } catch (error) {
      console.error(error);
      $('#appStatus').textContent = 'ASSET ERROR';
      toast(error.message || 'Gagal memuat aset aplikasi.');
    }
  }

  document.addEventListener('DOMContentLoaded', boot, { once: true });
})();
