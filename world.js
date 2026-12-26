
// =====================================
// [merged] mapGenerator.js
// =====================================
// ==========================================
// mapGenerator.js
// 3Dボクセル地形: データ解析とメッシュ生成
//
// マップ形式:
//   window.MapData_<id> = {
//     size: [W, H, D],
//     blocks: [[x, y, z, "full"], [x, y, z, "slope", "east"], ...]
//   }
//   x,z はマス単位（1マス = blockSize）、y は半ブロック単位。
//   坂道の向きは登り方向で8方向:
//     east/west/south/north/northeast/northwest/southeast/southwest
//   full は半ブロック高さ（1単位）。slope は1ブロック高さ（2単位）で、
//   エントリの y が底面。上面は低い側 = y、高い側 = y+2 まで斜めに上がり、
//   上のブロックの上面に接続する（y+1 のセルも坂道が占める）。
// ==========================================

window.MapGenerator = {
    rawMapData: null,
    _index: null,
    _indexSource: null,
    _version: 0,

    SLOPE_DIRS: {
        east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1],
        northeast: [1, -1], northwest: [-1, -1],
        southeast: [1, 1], southwest: [-1, 1]
    },

    mapSize: function(data) {
        const d = data || this.rawMapData;
        if (!d || !Array.isArray(d.size)) return { mapW: 0, mapH: 0, mapD: 0 };
        return { mapW: d.size[0] || 0, mapH: d.size[1] || 0, mapD: d.size[2] || 0 };
    },

    // ブロックを "x,y,z" -> [type, dir] の索引にする（データ差し替え時のみ再構築）
    _buildIndex: function() {
        if (this._indexSource === this.rawMapData && this._indexVersion === this._version) {
            return this._index;
        }
        const index = new Map();
        const data = this.rawMapData;
        if (data && Array.isArray(data.blocks)) {
            for (const b of data.blocks) {
                if (!Array.isArray(b) || b.length < 4) continue;
                index.set(b[0] + ',' + b[1] + ',' + b[2], [b[3], b[4] || null]);
            }
        }
        this._index = index;
        this._indexSource = this.rawMapData;
        this._indexVersion = this._version;
        return index;
    },

    getBlock: function(x, y, z) {
        const cell = this._buildIndex().get(x + ',' + y + ',' + z);
        return cell ? [x, y, z, cell[0], cell[1]] : null;
    },

    // ブロックが占める高さ（半ブロック単位）。slope は1ブロック分。
    blockHeight: function(type) { return type === 'slope' ? 2 : 1; },

    // 指定列で最も高い地形上面の中心高さ（半ブロック単位）。
    // slope の中心は上面から半ブロック下。地形が無ければ null。
    // スポーン高度をマップごとの地面に合わせるために使う。
    getColumnSurfaceUnits: function(data, x, z) {
        if (!data || !Array.isArray(data.blocks)) return null;
        let surface = null;
        for (const b of data.blocks) {
            if (!Array.isArray(b) || b[0] !== x || b[2] !== z) continue;
            const top = b[1] + this.blockHeight(b[3]);
            const centerTop = b[3] === 'slope' ? top - 1 : top;
            if (surface === null || centerTop > surface) surface = centerTop;
        }
        return surface;
    },

    setBlock: function(x, y, z, type, dir) {
        const data = this.rawMapData;
        if (!data || !Array.isArray(data.blocks) || !Array.isArray(data.size)) return false;
        if (x < 0 || z < 0 || y < 0 || x >= data.size[0] || z >= data.size[2]) return false;
        const height = type ? this.blockHeight(type) : 1;
        if (y + height > data.size[1]) data.size[1] = y + height;
        const removeAt = (rx, ry, rz) => {
            const i = data.blocks.findIndex(b => b[0] === rx && b[1] === ry && b[2] === rz);
            if (i >= 0) data.blocks.splice(i, 1);
            return i >= 0;
        };
        if (!type) {
            // slope の上半分（y-1 が底面）を消す場合も坂道ごと消す
            if (!removeAt(x, y, z)) {
                const below = data.blocks.find(b => b[0] === x && b[1] === y - 1 && b[2] === z);
                if (below && below[3] === 'slope') removeAt(x, y - 1, z);
            }
        } else {
            // 占める範囲と重なる既存ブロック（下の slope の上半分含む）は置き換える
            const below = data.blocks.find(b => b[0] === x && b[1] === y - 1 && b[2] === z);
            if (below && below[3] === 'slope') removeAt(x, y - 1, z);
            for (let i = 0; i < height; i++) removeAt(x, y + i, z);
            data.blocks.push(dir ? [x, y, z, type, dir] : [x, y, z, type]);
        }
        this._version++;
        return true;
    },

    // 互換API: 列ごとのレイヤー（bottom/topはブロック単位、isOdd=上面が坂道）
    parseMap: function() {
        const { mapW, mapH, mapD } = this.mapSize();
        if (!mapW || !mapD) return { parsedMap: [], mapW: 0, mapD: 0 };
        const index = this._buildIndex();
        const parsedMap = [];
        for (let x = 0; x < mapW; x++) {
            parsedMap[x] = [];
            for (let z = 0; z < mapD; z++) {
                const layers = [];
                let y = 0;
                while (y < mapH) {
                    if (!index.has(x + ',' + y + ',' + z)) { y++; continue; }
                    const bottom = y;
                    let topCell = index.get(x + ',' + y + ',' + z);
                    let top = y + this.blockHeight(topCell[0]);
                    // slope の上半分（y+1）にはエントリが無いが、上面は y+2。
                    // その上に接して積まれたブロックは同じレイヤーに含める。
                    while (top < mapH && index.has(x + ',' + top + ',' + z)) {
                        topCell = index.get(x + ',' + top + ',' + z);
                        top += this.blockHeight(topCell[0]);
                    }
                    layers.push({
                        bottom: bottom * 0.5,
                        top: top * 0.5,
                        val: top - bottom,
                        isOdd: topCell[0] === 'slope',
                        slopeDir: topCell[0] === 'slope' ? (topCell[1] || 'east') : null
                    });
                    y = top;
                }
                parsedMap[x][z] = layers;
            }
        }
        return { parsedMap, mapW, mapD };
    },

    // 坂道の基本の角の高さ（半ブロック単位）。baseY は底面、cx,cz は ±1。
    // 1ブロック（2単位）上がる: 低い側 = baseY、中心 = baseY+1、高い側 = baseY+2。
    // 斜め坂道は低い角 = baseY、隣り合う2角 = baseY+1、高い角 = baseY+2 の平面。
    _slopeCornerUnits: function(dir, baseY, cx, cz) {
        const d = this.SLOPE_DIRS[dir] || [1, 0];
        const denom = Math.abs(d[0]) + Math.abs(d[1]);
        return baseY + 1 + (d[0] * cx + d[1] * cz) / denom;
    },

    // 坂道の四隅（半ブロック単位）。隣接する坂道（前後左右・斜め）と
    // 共有する角は、それぞれの基本の高さの平均に合わせて継ぎ目を滑らかにする。
    // ただし平均化で坂道の低い側の角が床より持ち上がったり、高い側の角が
    // 上の面より下がったりすると出入りに段差ができる。そのため、触れる
    // 坂道のどれかにとって低い角（=底面）なら一番低い値に、高い角
    // （=底面+2）なら一番高い値に合わせる。低い角と高い角が同時にある
    // 角だけ平均にする。slopesAt(x,z) はその列の坂道 [{base, dir}] を返す。
    // 共有する角に触れる坂道の集合はどちらのセルから見ても同じなので、
    // 隣り合う坂道同士で角の高さが一致し、段差なくつながる。
    _slopeCornersUnits: function(x, z, baseY, dir, slopesAt) {
        const cornerXZ = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
        return cornerXZ.map(([cx, cz]) => {
            const own = this._slopeCornerUnits(dir, baseY, cx, cz);
            const vals = [{ h: own, base: baseY }];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    if (dx === 0 && dz === 0) continue;
                    // この角に触れる隣セルだけ（角の方向にあるセル）
                    if (dx !== 0 && dx !== cx) continue;
                    if (dz !== 0 && dz !== cz) continue;
                    for (const n of slopesAt(x + dx, z + dz)) {
                        if (Math.abs(n.base - baseY) > 2) continue;
                        const h = this._slopeCornerUnits(
                            n.dir, n.base, cx - 2 * dx, cz - 2 * dz);
                        if (Math.abs(h - own) > 2) continue;
                        vals.push({ h: h, base: n.base });
                    }
                }
            }
            const hasLow = vals.some(v => v.h === v.base);
            const hasHigh = vals.some(v => v.h === v.base + 2);
            const heights = vals.map(v => v.h);
            if (hasLow && !hasHigh) return Math.min(...heights);
            if (hasHigh && !hasLow) return Math.max(...heights);
            return heights.reduce((a, b) => a + b, 0) / heights.length;
        });
    },

    // 互換API: 上面の四隅の高さ（ブロック単位）。坂道なら隣接坂道と
    // 調整済みの角を、平らなら上面そのままを返す。
    getCornerHeights: function(parsedMap, mapW, mapD, cx, cz, myTop) {
        let slopeDir = null;
        const layers = (parsedMap[cx] && parsedMap[cx][cz]) || [];
        for (const l of layers) {
            if (Math.abs(l.top - myTop) < 0.01 && l.isOdd) slopeDir = l.slopeDir || 'east';
        }
        if (!slopeDir) {
            return { pXpZ: myTop, mXpZ: myTop, pXmZ: myTop, mXmZ: myTop, center: myTop };
        }
        const slopesAt = (x, z) => {
            const ls = (parsedMap[x] && parsedMap[x][z]) || [];
            return ls.filter(l => l.isOdd).map(l => ({
                base: Math.round(l.top * 2) - 2, dir: l.slopeDir || 'east'
            }));
        };
        const baseY = Math.round(myTop * 2) - 2;
        const c = this._slopeCornersUnits(cx, cz, baseY, slopeDir, slopesAt)
            .map(v => v * 0.5);
        return {
            mXmZ: c[0], pXmZ: c[1], pXpZ: c[2], mXpZ: c[3],
            center: (c[0] + c[1] + c[2] + c[3]) / 4
        };
    },

    createMesh: function() {
        const { mapW, mapH, mapD } = this.mapSize();
        const index = this._buildIndex();
        const vertices = [], normals = [], colors = [];
        const colorSlope = new THREE.Color(0x81C784);
        const colorEven1 = new THREE.Color(0x4CAF50);
        const colorEven2 = new THREE.Color(0x388E3C);

        const addFace = (v0, v1, v2, color) => {
            const ax = v1[0] - v0[0], ay = v1[1] - v0[1], az = v1[2] - v0[2];
            const bx = v2[0] - v0[0], by = v2[1] - v0[1], bz = v2[2] - v0[2];
            const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
            const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
            if (len === 0) return;
            vertices.push(...v0, ...v1, ...v2);
            const n = [nx / len, ny / len, nz / len];
            normals.push(...n, ...n, ...n);
            colors.push(color.r, color.g, color.b, color.r, color.g, color.b, color.r, color.g, color.b);
        };
        const addQuad = (v0, v1, v2, v3, color) => { addFace(v0, v1, v2, color); addFace(v0, v2, v3, color); };
        const addPoly = (pts, color) => {
            for (let i = 1; i + 1 < pts.length; i++) addFace(pts[0], pts[i], pts[i + 1], color);
        };

        const cellAt = (x, y, z) => index.get(x + ',' + y + ',' + z) || null;
        // 列ごとの坂道一覧（隣接坂道との角調整用）
        const slopesByColumn = new Map();
        for (const [key, cell] of index) {
            if (cell[0] !== 'slope') continue;
            const [sx, sy, sz] = key.split(',').map(Number);
            const ck = sx + ',' + sz;
            if (!slopesByColumn.has(ck)) slopesByColumn.set(ck, []);
            slopesByColumn.get(ck).push({ base: sy, dir: cell[1] || 'east' });
        }
        const slopesAt = (x, z) => slopesByColumn.get(x + ',' + z) || [];

        for (const [key, cell] of index) {
            const [x, y, z] = key.split(',').map(Number);
            const type = cell[0], dir = cell[1];
            const px = x - mapW / 2 + 0.5;
            const pz = z - mapD / 2 + 0.5;
            const yB = y * 0.5;
            const yT = yB + this.blockHeight(type) * 0.5;
            const col = type === 'slope' ? colorSlope
                : ((x + z) % 2 === 0 ? colorEven1 : colorEven2);
            // 四隅: mXmZ, pXmZ, pXpZ, mXpZ
            const cornerXZ = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
            const topY = type === 'slope'
                ? this._slopeCornersUnits(x, z, y, dir, slopesAt).map(v => v * 0.5)
                : cornerXZ.map(() => yT);
            const top = cornerXZ.map(([cx, cz], i) => [px + cx * 0.5, topY[i], pz + cz * 0.5]);
            const bot = cornerXZ.map(([cx, cz]) => [px + cx * 0.5, yB, pz + cz * 0.5]);

            // 上面: 上に何もなければ描く（坂道は常に描く）。
            // 坂道は隣接調整で非平面になることがあるため中心点への4三角形で張る
            // （ペイントバトルと同じ形。対角線で角が削れる問題も起きない）。
            const above = cellAt(x, y + this.blockHeight(type), z);
            if (type === 'slope') {
                const center = [px, (topY[0] + topY[1] + topY[2] + topY[3]) / 4, pz];
                addFace(top[0], center, top[1], col);
                addFace(top[1], center, top[2], col);
                addFace(top[2], center, top[3], col);
                addFace(top[3], center, top[0], col);
            } else if (!above) {
                addQuad(top[0], top[3], top[2], top[1], col);
            }
            // 底面: 下に何もなければ描く（下の坂道の上半分も「ある」扱い）
            const below = cellAt(x, y - 1, z);
            if (!below) {
                addQuad(bot[0], bot[1], bot[2], bot[3], col);
            }
            // 側面: 4方向（-z, +x, +z, -x）。角インデックスの組と隣セル
            const sides = [
                { a: 0, b: 1, nx: x, nz: z - 1 },
                { a: 1, b: 2, nx: x + 1, nz: z },
                { a: 2, b: 3, nx: x, nz: z + 1 },
                { a: 3, b: 0, nx: x - 1, nz: z }
            ];
            for (const s of sides) {
                const neighbor = cellAt(s.nx, y, s.nz);
                const neighborAbove = cellAt(s.nx, y + 1, s.nz);
                const neighborBelow = cellAt(s.nx, y - 1, s.nz);
                if (neighbor && neighbor[0] === 'full' && type === 'full') continue;
                // 隣も坂道なら共有する辺の高さが調整済みで一致するので側面は不要
                if (neighbor && neighbor[0] === 'slope' && type === 'slope') continue;
                // 坂道の側面が隣のフル2段（1ブロック分）に全面隠れる場合だけ省く
                if (type === 'slope' && neighbor && neighbor[0] === 'full' &&
                    neighborAbove && neighborAbove[0] === 'full') continue;
                if (type === 'full' && neighbor && neighbor[0] === 'slope') {
                    // 隣の坂道（同じ高さ）の上面より上に出ている部分だけ描く
                    const nCorners = this._slopeCornersUnits(
                        s.nx, s.nz, y, neighbor[1] || 'east', slopesAt);
                    const ca = cornerXZ[s.a], cb = cornerXZ[s.b];
                    const hA = nCorners[cornerXZ.findIndex(([cx, cz]) =>
                        cx === (s.nx !== x ? -ca[0] : ca[0]) &&
                        cz === (s.nz !== z ? -ca[1] : ca[1]))] * 0.5;
                    const hB = nCorners[cornerXZ.findIndex(([cx, cz]) =>
                        cx === (s.nx !== x ? -cb[0] : cb[0]) &&
                        cz === (s.nz !== z ? -cb[1] : cb[1]))] * 0.5;
                    addPoly([bot[s.b], bot[s.a],
                        [top[s.a][0], Math.min(Math.max(hA, yB), yT), top[s.a][2]],
                        top[s.a], top[s.b],
                        [top[s.b][0], Math.min(Math.max(hB, yB), yT), top[s.b][2]]], col);
                    continue;
                }
                if (type === 'full' && neighborBelow && neighborBelow[0] === 'slope' &&
                    !neighbor) {
                    // 下の坂道の上半分がこのセルの高さまで伸びている。
                    // その上面より上に出ている部分だけ描く
                    const nCorners = this._slopeCornersUnits(
                        s.nx, s.nz, y - 1, neighborBelow[1] || 'east', slopesAt);
                    const ca = cornerXZ[s.a], cb = cornerXZ[s.b];
                    const hA = nCorners[cornerXZ.findIndex(([cx, cz]) =>
                        cx === (s.nx !== x ? -ca[0] : ca[0]) &&
                        cz === (s.nz !== z ? -ca[1] : ca[1]))] * 0.5;
                    const hB = nCorners[cornerXZ.findIndex(([cx, cz]) =>
                        cx === (s.nx !== x ? -cb[0] : cb[0]) &&
                        cz === (s.nz !== z ? -cb[1] : cb[1]))] * 0.5;
                    addPoly([bot[s.b], bot[s.a],
                        [top[s.a][0], Math.min(Math.max(hA, yB), yT), top[s.a][2]],
                        top[s.a], top[s.b],
                        [top[s.b][0], Math.min(Math.max(hB, yB), yT), top[s.b][2]]], col);
                    continue;
                }
                // 通常の側面（坂道は台形/三角形になる）
                addPoly([bot[s.b], bot[s.a], top[s.a], top[s.b]], col);
            }
        }

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
        geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
        mesh.scale.set(bs, bs, bs);
        mesh.userData.isTerrain = true;
        return mesh;
    }
};

;

// =====================================
// [merged] map_manager.js
// =====================================
// =====================================
// map_manager.js
// マップ変更UI、3Dプレビュー、同期と暗転演出を管理
// ★ マップ変更ボタンのサイズを、右上の「ミニゲーム」ボタン等と統一
// =====================================

window.MapManager = {
    currentMapId: 'default',
    state: 'IDLE', // IDLE, PROPOSING
    currentProposal: null,
    proposalGeneration: 0, // 申請タイマーの世代管理 (古いタイマーの復活防止, A11)
    proposeEndTime: 0,
    
    // プレビュー用3D
    preview: {
        scene: null, camera: null, renderer: null,
        mesh: null, reqId: null, isRunning: false, loopActive: false, requestedMapId: null,
        angle: Math.PI / 4, isDragging: false, lastX: 0
    },

    listIndex: 0,
    // クリエイティブ等から「選んで読み込むだけ」で使う場合の選択コールバック。
    // null のときは通常どおりマップ変更の申請・投票に進む。
    selectorOptions: null,
    // 選択画面に出すマップ一覧。読み込み専用モードではオリジナルマップ
    // (custom) を除く既存マップだけにする。
    selectorList: function() {
        const list = window.MapList || [];
        return this.selectorOptions ? list.filter(m => m.id !== 'custom') : list;
    },

    initUI: function() {
        if (document.getElementById('map-change-btn')) return; // 二重初期化防止
        const style = document.createElement('style');
        style.innerHTML = `
            #map-change-btn {
                position: absolute; left: 10px; padding: 8px 16px;
                background: rgba(40, 40, 60, 0.85); border: 2px solid rgba(100, 200, 255, 0.9);
                border-radius: 8px; color: #fff; font-weight: bold; font-family: sans-serif;
                font-size: 14px; box-shadow: 0 4px 10px rgba(0,0,0,0.4); pointer-events: auto;
                cursor: pointer; text-shadow: 1px 1px 2px rgba(0,0,0,0.5); z-index: 100;
                display: flex; justify-content: center; align-items: center; transition: 0.2s;
            }
            #map-change-btn:active { background: rgba(40, 40, 60, 1.0); transform: scale(0.95); }
            #map-change-btn.proposing { background: rgba(255, 100, 0, 0.85); border-color: #ffaa00; }

            /* 通常のマップ選択ウィンドウ */
            #map-window {
                position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
                width: 90%; max-width: 450px; height: 75%; max-height: 550px;
                background: rgba(15, 15, 25, 0.95); border: 3px solid #64c8ff; border-radius: 12px;
                box-shadow: 0 10px 40px rgba(0,0,0,0.8); display: none; flex-direction: column;
                z-index: 2000; pointer-events: auto; font-family: sans-serif; color: white;
            }
            .map-header {
                position: relative; text-align: center; font-size: 16px; font-weight: bold;
                padding: 12px 10px; border-bottom: 2px solid rgba(255,255,255,0.2);
            }
            .map-header-btn {
                position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
                background: none; border: none; color: white; font-size: 18px; cursor: pointer; font-weight: bold;
            }
            .map-preview-area {
                width: 100%; height: 220px; background: #87CEEB; position: relative;
                border-bottom: 2px solid #555; overflow: hidden; flex-shrink: 0;
            }
            .map-preview-hint { position: absolute; bottom: 5px; right: 5px; background: rgba(0,0,0,0.5); color: white; font-size: 11px; padding: 3px 6px; border-radius: 4px; pointer-events: none; z-index: 10; }

            .map-info-area { flex: 1; padding: 15px; display: flex; flex-direction: column; overflow-y: auto; }
            .map-nav { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
            .map-nav-btn { background: #444; border: 2px solid #666; color: white; width: 40px; height: 40px; border-radius: 50%; font-size: 20px; cursor: pointer; font-weight: bold; }
            .map-nav-btn:active { background: #666; transform: scale(0.95); }
            #map-title-display { font-size: 20px; font-weight: bold; color: #64c8ff; text-align: center; flex: 1; text-shadow: 0 2px 4px rgba(0,0,0,0.5); }
            #map-desc-display { font-size: 13px; line-height: 1.5; color: #ddd; background: rgba(0,0,0,0.4); padding: 10px; border-radius: 8px; flex: 1; }
            #map-start-btn { width: 100%; padding: 15px; background: #4CAF50; color: white; font-size: 18px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; margin-top: 15px; box-shadow: 0 4px 10px rgba(0,0,0,0.4); }
            #map-start-btn:active { transform: scale(0.98); background: #45a049; }
            #map-start-btn:disabled { background: #555; color: #888; cursor: not-allowed; transform: none; }

            /* マップ変更「申請用」の独立ポップアップ */
            #map-proposal-popup {
                position: absolute; top: 0; left: 0; width: 100%; height: 100%;
                background: rgba(0,0,0,0.7); display: none; justify-content: center; align-items: center;
                z-index: 3000; pointer-events: auto; font-family: sans-serif;
            }
            .map-proposal-content {
                width: 90%; max-width: 400px; background: rgba(20,20,30,0.95);
                border: 3px solid #ffaa00; border-radius: 12px; padding: 15px;
                display: flex; flex-direction: column; color: white; box-shadow: 0 10px 40px rgba(0,0,0,0.8);
            }
            #map-proposal-preview {
                width: 100%; height: 180px; background: #87CEEB; border-radius: 8px; position: relative; overflow: hidden; margin: 10px 0;
            }
            .map-proposal-desc { font-size: 13px; line-height: 1.4; color: #ccc; text-align: center; margin-bottom: 10px; }
            .map-proposal-remain { text-align: center; font-size: 16px; font-weight: bold; color: #ffaa00; margin-bottom: 15px; }
            .map-proposal-btns { display: flex; justify-content: center; gap: 15px; width: 100%; }
            .map-prop-btn { flex: 1; padding: 12px; font-size: 16px; font-weight: bold; border: none; border-radius: 8px; cursor: pointer; color: white; box-shadow: 0 4px 6px rgba(0,0,0,0.4); }
            .map-prop-btn:active { transform: scale(0.95); }
            .map-prop-btn.join { background: #4CAF50; }
            .map-prop-btn.decline { background: #f44336; }

            #map-fade-overlay {
                position: fixed; top: 0; left: 0; width: 100%; height: 100%;
                background: black; opacity: 0; pointer-events: none;
                transition: opacity 0.5s ease; z-index: 99999;
            }
        `;
        document.head.appendChild(style);

        const uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return;

        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 

        // 左上のマップ変更ボタン
        const mapBtn = document.createElement('div');
        mapBtn.id = 'map-change-btn';
        mapBtn.innerText = 'マップ変更';
        mapBtn.style.top = (topExclusionHeight + 15) + 'px';
        uiLayer.appendChild(mapBtn);

        // マップ選択ウィンドウ (自分で選ぶ用)
        const mapWindow = document.createElement('div');
        mapWindow.id = 'map-window';
        mapWindow.innerHTML = `
            <div class="map-header">
                <span id="map-header-title">マップ選択</span>
                <button class="map-header-btn" id="map-close-btn">❌</button>
            </div>
            <div class="map-preview-area" id="map-preview-area">
                <div class="map-preview-hint">↔ ドラッグで回転</div>
            </div>
            <div class="map-info-area">
                <div class="map-nav">
                    <button class="map-nav-btn" id="map-prev-btn">⬅</button>
                    <div id="map-title-display">マップ名</div>
                    <button class="map-nav-btn" id="map-next-btn">➡</button>
                </div>
                <div id="map-desc-display">説明文</div>
                <button id="map-start-btn">このマップに変更する</button>
            </div>
        `;
        uiLayer.appendChild(mapWindow);

        // マップ変更申請専用ポップアップ
        const proposalPopup = document.createElement('div');
        proposalPopup.id = 'map-proposal-popup';
        proposalPopup.innerHTML = `
            <div class="map-proposal-content">
                <div class="map-header" style="border:none; padding:0 0 10px 0;">
                    <span id="map-proposal-title">マップ名 (マップ変更)</span>
                    <button class="map-header-btn" id="map-proposal-close">❌</button>
                </div>
                <div class="map-proposal-desc">全員が承諾するか、時間経過で切り替わります。<br>(1人でも拒否でキャンセル)</div>
                <div id="map-proposal-preview">
                    <div class="map-preview-hint">↔ ドラッグで回転</div>
                </div>
                <div class="map-proposal-remain" id="map-proposal-remain">残り時間: --秒</div>
                <div class="map-proposal-btns" id="map-proposal-btns"></div>
            </div>
        `;
        uiLayer.appendChild(proposalPopup);

        const fadeOverlay = document.createElement('div');
        fadeOverlay.id = 'map-fade-overlay';
        document.body.appendChild(fadeOverlay);

        // イベント設定
        const preventTouch = (e) => e.stopPropagation();
        
        mapBtn.addEventListener('mousedown', preventTouch);
        mapBtn.addEventListener('touchstart', preventTouch, {passive: false});
        mapBtn.addEventListener('click', () => {
            if (window.MinigameManager && window.MinigameManager.state !== 'IDLE') return;
            
            if (this.state === 'PROPOSING') {
                this.showMapProposalPopup();
            } else {
                this.openSelector();
            }
        });

        // マップ選択ウィンドウのイベント
        mapWindow.addEventListener('mousedown', preventTouch);
        mapWindow.addEventListener('touchstart', preventTouch, {passive: false});
        const closeBtn = mapWindow.querySelector('#map-close-btn');
        const cancelSelector = () => {
            const opts = this.selectorOptions;
            this.closeSelector();
            if (opts && typeof opts.onCancel === 'function') opts.onCancel();
        };
        closeBtn.addEventListener('click', cancelSelector);
        closeBtn.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation(); cancelSelector(); }, {passive: false});
        
        mapWindow.querySelector('#map-prev-btn').addEventListener('click', () => {
            const list = this.selectorList();
            this.listIndex = (this.listIndex - 1 + list.length) % list.length;
            this.renderCurrentMap();
        });
        mapWindow.querySelector('#map-next-btn').addEventListener('click', () => {
            const list = this.selectorList();
            this.listIndex = (this.listIndex + 1) % list.length;
            this.renderCurrentMap();
        });
        mapWindow.querySelector('#map-start-btn').addEventListener('click', () => {
            const opts = this.selectorOptions;
            if (opts && typeof opts.onSelect === 'function') {
                const mapData = this.selectorList()[this.listIndex];
                this.closeSelector();
                if (mapData) opts.onSelect(mapData);
            } else {
                this.proposeMapChange();
            }
        });

        // 申請ポップアップのイベント
        proposalPopup.addEventListener('mousedown', preventTouch);
        proposalPopup.addEventListener('touchstart', preventTouch, {passive: false});
        const propCloseBtn = proposalPopup.querySelector('#map-proposal-close');
        propCloseBtn.addEventListener('click', () => { this.closeProposalPopup(); });
        propCloseBtn.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation(); this.closeProposalPopup(); }, {passive: false});

        this.initPreview3D();

        setInterval(() => {
            if (window.MinigameManager && window.MinigameManager.state !== 'IDLE') {
                mapBtn.style.display = 'none';
            } else {
                mapBtn.style.display = 'flex';
            }
        }, 500);
    },

    initPreview3D: function() {
        if (typeof THREE === 'undefined') return;
        if (this.preview.renderer) return; // 二重生成防止

        this.preview.scene = new THREE.Scene();
        this.preview.scene.background = new THREE.Color(0x87CEEB);
        this.preview.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
        this.preview.renderer = new THREE.WebGLRenderer({ antialias: true });
        this.preview.renderer.setPixelRatio(window.devicePixelRatio);

        const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
        this.preview.scene.add(ambientLight);
        
        const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
        dirLight.position.set(20, 40, 20);
        this.preview.scene.add(dirLight);

        const dom = this.preview.renderer.domElement;
        dom.style.position = 'absolute';
        dom.style.top = '0';
        dom.style.left = '0';
        dom.style.width = '100%';
        dom.style.height = '100%';
        dom.style.cursor = 'grab';
        
        dom.addEventListener('mousedown', () => { dom.style.cursor = 'grabbing'; });
        dom.addEventListener('mouseup', () => { dom.style.cursor = 'grab'; });

        const onStart = (x) => { this.preview.isDragging = true; this.preview.lastX = x; };
        const onMove = (x) => {
            if (!this.preview.isDragging) return;
            const dx = x - this.preview.lastX;
            this.preview.angle -= dx * 0.01;
            this.preview.lastX = x;
        };
        const onEnd = () => { this.preview.isDragging = false; dom.style.cursor = 'grab'; };

        dom.addEventListener('mousedown', (e) => { e.stopPropagation(); onStart(e.clientX); });
        document.addEventListener('mousemove', (e) => onMove(e.clientX));
        document.addEventListener('mouseup', onEnd);
        
        dom.addEventListener('touchstart', (e) => { e.stopPropagation(); onStart(e.touches[0].clientX); }, {passive: false});
        dom.addEventListener('touchmove', (e) => { e.stopPropagation(); onMove(e.touches[0].clientX); }, {passive: false});
        dom.addEventListener('touchend', onEnd);
    },

    // プレビューの描画ループは常に1本だけにする (A11)
    startPreview: function() {
        this.preview.isRunning = true;
        if (this.preview.loopActive) return;
        this.preview.loopActive = true;
        this.animatePreview();
    },

    stopPreview: function() {
        this.preview.isRunning = false;
        this.preview.loopActive = false;
        if (this.preview.reqId) cancelAnimationFrame(this.preview.reqId);
        this.preview.reqId = null;
        if (this.preview.renderer) {
            const dom = this.preview.renderer.domElement;
            if (dom.parentNode) dom.parentNode.removeChild(dom);
        }
    },

    disposePreviewMesh: function() {
        if (!this.preview.mesh) return;
        if (this.preview.scene) this.preview.scene.remove(this.preview.mesh);
        if (this.preview.mesh.geometry) this.preview.mesh.geometry.dispose();
        const material = this.preview.mesh.material;
        if (Array.isArray(material)) material.forEach((m) => { if (m) m.dispose(); });
        else if (material) material.dispose();
        this.preview.mesh = null;
    },

    // options を渡すと申請・投票なしの「選んで読み込むだけ」モードになる
    // (クリエイティブの既存マップ読み込み用)。省略時は通常のマップ変更。
    openSelector: function(options) {
        this.selectorOptions = options || null;
        const headerTitle = document.getElementById('map-header-title');
        if (headerTitle) {
            headerTitle.innerText = (options && options.title) || 'マップ選択';
        }
        document.getElementById('map-window').style.display = 'flex';
        this.listIndex = this.selectorList().findIndex(m => m.id === this.currentMapId);
        if (this.listIndex === -1) this.listIndex = 0;
        
        const container = document.getElementById('map-preview-area');
        container.appendChild(this.preview.renderer.domElement);
        
        setTimeout(() => {
            const w = container.clientWidth;
            const h = container.clientHeight;
            this.preview.camera.aspect = w / h;
            this.preview.camera.updateProjectionMatrix();
            this.preview.renderer.setSize(w, h);
        }, 10);

        this.renderCurrentMap();
        this.startPreview();
    },

    closeSelector: function() {
        this.selectorOptions = null;
        const mapWindow = document.getElementById('map-window');
        if (mapWindow) mapWindow.style.display = 'none';
        this.stopPreview();
    },

    renderCurrentMap: function() {
        const list = this.selectorList();
        if (list.length === 0) return;
        if (this.listIndex < 0 || this.listIndex >= list.length) this.listIndex = 0;
        const mapData = list[this.listIndex];
        this.preview.requestedMapId = mapData.id;
        document.getElementById('map-title-display').innerText = mapData.title;
        document.getElementById('map-desc-display').innerText = mapData.description;

        const startBtn = document.getElementById('map-start-btn');
        if (this.selectorOptions) {
            startBtn.disabled = false;
            startBtn.innerText = this.selectorOptions.buttonText || 'このマップを読み込む';
        } else if (mapData.id === this.currentMapId) {
            startBtn.disabled = true;
            startBtn.innerText = '現在このマップにいます';
        } else {
            startBtn.disabled = false;
            startBtn.innerText = 'このマップに変更する';
        }

        this.disposePreviewMesh();

        if (!window['MapData_' + mapData.id]) {
            if (window.loadGameScript) {
                window.loadGameScript(mapData.script, (success) => {
                    if (success === false) {
                        console.error('マップデータの読み込みに失敗しました: ' + mapData.script);
                        return;
                    }
                    // 読込中に別のマップへ切り替えていたら古い結果を捨てる
                    if (this.preview.requestedMapId !== mapData.id) return;
                    this.buildPreviewMesh(mapData.id);
                });
            }
        } else {
            this.buildPreviewMesh(mapData.id);
        }
    },

    buildPreviewMesh: function(mapId) {
        if (!window['MapData_' + mapId] || !window.MapGenerator || !this.preview.scene) return;
        if (this.preview.requestedMapId && this.preview.requestedMapId !== mapId) return;
        this.disposePreviewMesh(); // 上書きで古いメッシュがリークしないように

        const backupData = window.MapGenerator.rawMapData;
        window.MapGenerator.rawMapData = window['MapData_' + mapId];

        this.preview.mesh = window.MapGenerator.createMesh();
        this.preview.mesh.material.roughness = 1.0;
        
        this.preview.scene.add(this.preview.mesh);
        window.MapGenerator.rawMapData = backupData;
    },

    animatePreview: function() {
        if (!this.preview.isRunning) {
            this.preview.loopActive = false;
            this.preview.reqId = null;
            return;
        }
        this.preview.reqId = requestAnimationFrame(() => this.animatePreview());
        if (!this.preview.renderer || !this.preview.scene || !this.preview.camera) return;

        const mapDataInfo = this.selectorList()[this.listIndex];
        let mapW = 21, mapD = 21;
        if (mapDataInfo && window['MapData_' + mapDataInfo.id] && window.MapGenerator) {
            const dims = window.MapGenerator.mapSize(window['MapData_' + mapDataInfo.id]);
            if (dims.mapW) { mapW = dims.mapW; mapD = dims.mapD; }
        }
        
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
        const maxDim = Math.max(mapW, mapD);
        const actualSize = maxDim * bs;

        const dist = actualSize * 0.9;
        const height = actualSize * 0.7;

        this.preview.camera.position.x = Math.sin(this.preview.angle) * dist;
        this.preview.camera.position.z = Math.cos(this.preview.angle) * dist;
        this.preview.camera.position.y = height;
        this.preview.camera.lookAt(0, 0, 0);

        this.preview.renderer.render(this.preview.scene, this.preview.camera);
    },

    getSpawnPosition: function(mapId) {
        const mapData = window.MapList.find(m => m.id === mapId);
        let px = 0, py = 20, pz = 0;
        
        if (mapData && mapData.spawnGrid) {
            const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
            let mapW = 21, mapD = 21;
            
            const terrainData = window['MapData_' + mapId] ||
                (mapId === this.currentMapId && window.MapGenerator
                    ? window.MapGenerator.rawMapData : null);
            if (window.MapGenerator) {
                const dims = window.MapGenerator.mapSize(terrainData);
                if (dims.mapW) { mapW = dims.mapW; mapD = dims.mapD; }
            }

            if (mapData.spawnGrid.row !== undefined && mapData.spawnGrid.col !== undefined) {
                px = (mapData.spawnGrid.row - mapW / 2 + 0.5) * bs;
                pz = (mapData.spawnGrid.col - mapD / 2 + 0.5) * bs;

                // 出現高度は固定値ではなく、スポーン列の地面の少し上にする。
                // お城のように地面が旧固定値20より高いマップでは、地面より
                // 下に出現して落下してしまうため。yは半ブロック単位なので
                // ワールド高さは units * (bs / 2)。
                if (window.MapGenerator &&
                    typeof window.MapGenerator.getColumnSurfaceUnits === 'function') {
                    const surfaceUnits = window.MapGenerator.getColumnSurfaceUnits(
                        terrainData, mapData.spawnGrid.row, mapData.spawnGrid.col);
                    if (surfaceUnits !== null) {
                        py = surfaceUnits * (bs / 2) + 0.5;
                    }
                }
            }
        }
        return new THREE.Vector3(px, py, pz);
    },

    respawnPlayer: function() {
        if (typeof player === 'undefined' || !player) return;
        const spawnPos = this.getSpawnPosition(this.currentMapId);
        player.position.copy(spawnPos);
        // マップごとに開始時の向き（カメラ角度）が指定されていれば合わせる。
        // カメラは player + (sin,cos)*距離 に置かれて player を向くので、
        // 視線方向は -(sin,cos)。お城は PI/2 で西の正面入り口を向く。
        const mapData = window.MapList
            ? window.MapList.find(m => m.id === this.currentMapId) : null;
        if (mapData && typeof mapData.spawnAngle === 'number' &&
            window.mainContext) {
            window.mainContext.cameraAngle = mapData.spawnAngle;
            window.mainContext.currentFacingAngle = mapData.spawnAngle - Math.PI;
            if (typeof window.updateCamera === 'function') {
                window.updateCamera(true, 0.016, window.mainContext);
            }
        }
        if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
        if (typeof window.setIsJumping === 'function') window.setIsJumping(true);
        
        if (window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
            window.MultiplayerManager.forceSendPos();
        }
    },

    // ==========================================
    // 申請と同期のシステム
    // ==========================================
    
    showMapProposalPopup: function() {
        const popup = document.getElementById('map-proposal-popup');
        if (!popup || !this.currentProposal || !this.preview.renderer) return;

        // 投票受信のたびに呼ばれるため、表示内容が変わらない再表示では
        // プレビューメッシュの作り直しや描画ループの追加をしない (A11)
        const myIdForKey = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const popupKey = this.currentProposal.timestamp + ':' + myIdForKey + ':' +
            String(this.currentProposal.votes ? this.currentProposal.votes[myIdForKey] : undefined);
        if (popup.style.display === 'flex' && this._proposalPopupKey === popupKey) return;
        this._proposalPopupKey = popupKey;

        document.getElementById('map-proposal-title').innerText = this.currentProposal.title;
        
        // プレビューのセットアップ
        const previewContainer = document.getElementById('map-proposal-preview');
        previewContainer.appendChild(this.preview.renderer.domElement);
        
        setTimeout(() => {
            const w = previewContainer.clientWidth;
            const h = previewContainer.clientHeight;
            if (w > 0 && h > 0) {
                this.preview.camera.aspect = w / h;
                this.preview.camera.updateProjectionMatrix();
                this.preview.renderer.setSize(w, h);
            }
        }, 10);

        this.listIndex = window.MapList.findIndex(m => m.id === this.currentProposal.mapId);
        if (this.listIndex === -1) this.listIndex = 0;
        this.renderCurrentMap();
        this.startPreview();
        
        // ボタンの生成と配置
        const btnContainer = document.getElementById('map-proposal-btns');
        btnContainer.innerHTML = '';
        
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const isProposer = String(this.currentProposal.proposerId) === myId;
        let hasVoted = this.currentProposal.votes[myId] !== undefined;

        if (isProposer) {
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'map-prop-btn decline'; 
            cancelBtn.innerText = '申請を取り下げる';
            cancelBtn.onclick = () => {
                this.sendMapCancel("申請者がマップ変更を取り下げました。");
            };
            btnContainer.appendChild(cancelBtn);
        } else if (hasVoted) {
            const waitMsg = document.createElement('div');
            waitMsg.style.color = '#00ffff';
            waitMsg.style.fontWeight = 'bold';
            waitMsg.style.padding = '10px 0';
            waitMsg.innerText = '他のプレイヤーの返答を待っています...';
            btnContainer.appendChild(waitMsg);
        } else {
            const joinBtn = document.createElement('button');
            joinBtn.className = 'map-prop-btn join';
            joinBtn.innerText = '承諾する';
            joinBtn.onclick = () => {
                if (typeof window.addLog === 'function') window.addLog('マップ変更を承諾しました。', 'sys');
                this.sendVote(true);
            };
            
            const declineBtn = document.createElement('button');
            declineBtn.className = 'map-prop-btn decline';
            declineBtn.innerText = '拒否する';
            declineBtn.onclick = () => {
                this.sendVote(false);
            };
            btnContainer.appendChild(joinBtn);
            btnContainer.appendChild(declineBtn);
        }
        
        popup.style.display = 'flex';
    },

    closeProposalPopup: function() {
        const popup = document.getElementById('map-proposal-popup');
        if (popup) popup.style.display = 'none';
        this._proposalPopupKey = null;
        this.stopPreview();
    },

    getMyId: function() {
        return String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
    },

    // 現在ルームにいるメンバーのID一覧 (自分 + 他プレイヤー)
    getCurrentMemberIds: function() {
        const ids = [this.getMyId()];
        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            Object.keys(window.MultiplayerManager.otherPlayers).forEach((id) => {
                // 外部参加者はマップ変更の投票に参加しないので分母に入れない
                if (typeof window.__isExternalPlayerId === 'function' && window.__isExternalPlayerId(id)) return;
                ids.push(String(id));
            });
        }
        return ids;
    },

    proposeMapChange: function() {
        if (this.state === 'PROPOSING') return; // 申請中の二重申請防止
        if (!window.MapList || !window.MapList[this.listIndex]) return;
        const mapData = window.MapList[this.listIndex];
        if (mapData.id === this.currentMapId) return;
        this.closeSelector();

        const timestamp = Date.now();
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');

        this.currentProposal = {
            isMapChange: true,
            mapId: mapData.id,
            title: mapData.title + ' (マップ変更)',
            proposerId: myId,
            timestamp: timestamp,
            votes: { [myId]: true },
            // 申請時点で在室していたメンバーだけを投票対象にする。
            // 途中入室者は分母に入れず、確定通知 (map_sync_current) で追従させる (A11)
            voterIds: this.getCurrentMemberIds()
        };
        this.proposalGeneration++;

        this.state = 'PROPOSING';
        
        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) {
            mapBtn.innerText = 'マップ詳細';
            mapBtn.classList.add('proposing');
        }

        const totalUsers = this.currentProposal.voterIds.length;

        if (totalUsers === 1) {
            if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">マップを変更します！</span>', 'sys');
            this.executeMapChange(this.currentProposal.mapId);
        } else {
            if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">マップ変更を申請しました。他プレイヤーの承諾を待っています...</span>', 'sys');
            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({ type: 'map_propose', proposal: this.currentProposal });
            }
            // 申請者はタイマーのみ開始 (UIは「マップ詳細」を押すまで出さない)
            this.startProposalTimer(timestamp);
        }
    },

    receiveProposal: function(proposal) {
        if (window.MinigameManager && window.MinigameManager.state !== 'IDLE') return;
        // 不正な申請データで例外・誤動作しないように検証する
        if (!proposal || typeof proposal !== 'object') return;
        if (!window.MapList || !window.MapList.some(m => m.id === proposal.mapId)) return;
        if (proposal.mapId === this.currentMapId) return;
        if (!proposal.votes || typeof proposal.votes !== 'object') proposal.votes = {};
        if (typeof proposal.timestamp !== 'number') proposal.timestamp = Date.now();
        // 受付時間を過ぎた古い申請は無視する (確定済みなら map_sync_current で追従する)
        if (Date.now() - proposal.timestamp > 70000) return;
        if (!Array.isArray(proposal.voterIds) || proposal.voterIds.length === 0) {
            // voterIds の無い旧クライアントからの申請は受信時点の在室者で代用する
            proposal.voterIds = this.getCurrentMemberIds();
        } else {
            proposal.voterIds = proposal.voterIds.map((id) => String(id));
        }
        if (this.state === 'PROPOSING' && this.currentProposal) {
            if (this.currentProposal.timestamp === proposal.timestamp) return; // 重複受信
            // 同時申請は早い方を優先し、遅い方は無視する (確定通知で全員が収束する)
            if (proposal.timestamp > this.currentProposal.timestamp) return;
        }

        this.proposalGeneration++;
        this.state = 'PROPOSING';
        this.currentProposal = proposal;
        
        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) {
            mapBtn.innerText = 'マップ詳細';
            mapBtn.classList.add('proposing');
        }

        this.showMapProposalPopup();
        this.startProposalTimer(proposal.timestamp);
    },

    startProposalTimer: function(startTimestamp) {
        this.proposeEndTime = startTimestamp + 60000;
        // 世代を固定し、キャンセル/確定/別申請の後に古いタイマーが復活しないようにする (A11)
        const generation = this.proposalGeneration;
        let timeUpHandled = false;

        const updateTimer = () => {
            if (this.state !== 'PROPOSING' || generation !== this.proposalGeneration) return;
            if (!this.currentProposal || this.currentProposal.timestamp !== startTimestamp) return;

            const remain = Math.ceil((this.proposeEndTime - Date.now()) / 1000);
            const remainEl = document.getElementById('map-proposal-remain');
            if (remainEl) {
                remainEl.innerText = `残り時間: ${Math.max(0, remain)}秒`;
            }
            
            if (remain > 0) {
                requestAnimationFrame(updateTimer);
            } else if (!timeUpHandled) {
                timeUpHandled = true;
                this.checkVotes(true);
            }
        };
        updateTimer();
    },

    sendVote: function(isAgree) {
        if (this.state !== 'PROPOSING' || !this.currentProposal) return;
        const myId = this.getMyId();
        if (this.currentProposal.votes[myId] !== undefined) return; // 二重投票防止
        this.currentProposal.votes[myId] = isAgree;
        if (window.MultiplayerManager) {
            window.MultiplayerManager.sendData({ type: 'map_vote', userId: myId, vote: isAgree });
        }
        
        if (!isAgree) {
            this.sendMapCancel("あなたがマップ変更を拒否したため、キャンセルされました。");
        } else {
            this.showMapProposalPopup(); 
            this.checkVotes();
        }
    },
    
    sendMapCancel: function(reason) {
        if (this.state !== 'PROPOSING') return;
        this.cancelProposal(reason);
        if (window.MultiplayerManager) {
            window.MultiplayerManager.sendData({ type: 'map_cancel', reason: reason });
        }
    },

    checkVotes: function(isTimeUp = false) {
        if (this.state !== 'PROPOSING' || !this.currentProposal) return;

        // 投票対象は申請時点の在室者 (voterIds) のうち、今も在室している人だけ。
        // 退出者の票は数えず、途中入室者は分母に入れない (A11)
        const currentIds = this.getCurrentMemberIds();
        const voterIds = (Array.isArray(this.currentProposal.voterIds) && this.currentProposal.voterIds.length > 0)
            ? this.currentProposal.voterIds.map((id) => String(id))
            : currentIds;
        const eligibleIds = voterIds.filter((id) => currentIds.indexOf(id) !== -1);
        const totalUsers = Math.max(eligibleIds.length, 1);

        let agreeCount = 0;
        let hasDecline = false;
        eligibleIds.forEach((uid) => {
            if (this.currentProposal.votes[uid] === true) agreeCount++;
            if (this.currentProposal.votes[uid] === false) hasDecline = true;
        });

        if (hasDecline) {
            this.cancelProposal("メンバーがマップ変更を拒否したため、キャンセルされました。");
            return;
        }

        if (agreeCount >= totalUsers || isTimeUp) {
            this.executeMapChange(this.currentProposal.mapId);
        }
    },

    // 途中入室時: 既存仕様どおり申請を取り下げるが、他クライアントにも通知して収束させる。
    // multiplayer.js の入室処理から呼ぶこと (従来の cancelProposal 直接呼び出しの置換)
    handlePlayerJoin: function(userId) {
        if (this.state !== 'PROPOSING') return;
        this.sendMapCancel("途中入室者がいたためマップ変更を取り下げました。");
    },

    // 退出時: その人の票を除いて再集計する (全員承諾済みなら即確定する)。
    // multiplayer.js の退室処理から呼ぶこと
    handlePlayerExit: function(userId) {
        if (this.state !== 'PROPOSING' || !this.currentProposal) return;
        delete this.currentProposal.votes[String(userId)];
        this.checkVotes();
    },

    cancelProposal: function(reason) {
        if (this.state === 'IDLE') return;
        this.proposalGeneration++; // 申請タイマーを無効化
        this.state = 'IDLE';
        this.currentProposal = null;
        this.closeProposalPopup();
        
        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) {
            mapBtn.classList.remove('proposing');
            mapBtn.innerText = 'マップ変更';
        }
        
        if (typeof window.addLog === 'function') window.addLog(`<span style="color:#ff3300;">${reason}</span>`, 'sys');
    },

    setupInitialMap: function(mapId) {
        if (!window.MapList || !window.MapList.some(m => m.id === mapId)) {
            console.error('不明なマップIDです: ' + mapId);
            return;
        }
        this.proposalGeneration++;
        this.currentMapId = mapId;
        this.state = 'IDLE';
        this.currentProposal = null;

        if (!window['MapData_' + mapId]) {
            const mapData = window.MapList.find(m => m.id === mapId);
            const scriptPath = mapData ? mapData.script : '';
            if (window.loadGameScript && scriptPath) {
                window.loadGameScript(scriptPath, (success) => {
                    if (success === false || !window['MapData_' + mapId]) {
                        console.error('マップデータの読み込みに失敗しました: ' + scriptPath);
                        if (typeof window.addLog === 'function') window.addLog('<span style="color:#ff3300;">マップの読み込みに失敗しました。</span>', 'sys');
                        return; // 現在の地形を消さずに残す
                    }
                    this.rebuildMapMesh(mapId);
                });
            } else {
                this.rebuildMapMesh(mapId);
            }
        } else {
            this.rebuildMapMesh(mapId);
        }
    },

    // options.notify === false のときは確定通知を送らない
    // (map_sync_current 受信による追従実行で通知がループしないように)
    executeMapChange: function(mapId, options) {
        if (!window.MapList || !window.MapList.some(m => m.id === mapId)) {
            console.error('不明なマップIDです: ' + mapId);
            return;
        }
        const prevMapId = this.currentMapId;
        this.proposalGeneration++; // 申請タイマーを無効化
        this.state = 'IDLE';
        this.currentMapId = mapId;
        this.currentProposal = null;
        this.closeProposalPopup();
        this.closeSelector();

        const mapBtn = document.getElementById('map-change-btn');
        if (mapBtn) {
            mapBtn.classList.remove('proposing');
            mapBtn.innerText = 'マップ変更';
        }

        // 確定通知: 投票に参加していなかった途中入室者や、申請を取りこぼした
        // クライアントも同じマップに追従できるようにする (A11)
        if (!options || options.notify !== false) {
            if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                window.MultiplayerManager.sendData({ type: 'map_sync_current', mapId: mapId, confirmed: true });
            }
        }

        if (prevMapId !== mapId) if (window.SFX) window.SFX.play('mapChange');
        const overlay = document.getElementById('map-fade-overlay');
        if (overlay) overlay.style.opacity = '1';

        if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ffff;">マップを切り替えています...</span>', 'sys');

        setTimeout(() => {
            const failChange = () => {
                // 読込失敗時は元のマップのままにして暗転を戻す
                console.error('マップデータの読み込みに失敗しました: ' + mapId);
                if (this.currentMapId === mapId) this.currentMapId = prevMapId;
                if (overlay) overlay.style.opacity = '0';
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#ff3300;">マップの読み込みに失敗しました。</span>', 'sys');
            };
            if (!window['MapData_' + mapId]) {
                const mapData = window.MapList.find(m => m.id === mapId);
                const scriptPath = mapData ? mapData.script : '';
                if (window.loadGameScript && scriptPath) {
                    window.loadGameScript(scriptPath, (success) => {
                        if (success === false || !window['MapData_' + mapId]) { failChange(); return; }
                        this.rebuildMapMesh(mapId);
                    });
                } else {
                    failChange();
                }
            } else {
                this.rebuildMapMesh(mapId);
            }
        }, 600);
    },

    rebuildMapMesh: function(mapId) {
        if (!window.MapGenerator || typeof scene === 'undefined') return;

        if (window.mapMesh) {
            scene.remove(window.mapMesh);
            if (window.mapMesh.geometry) window.mapMesh.geometry.dispose();
            const material = window.mapMesh.material;
            if (Array.isArray(material)) material.forEach((m) => { if (m) m.dispose(); });
            else if (material) material.dispose();
            window.mapMesh = null;
        }

        if (window['MapData_' + mapId]) {
            window.MapGenerator.rawMapData = window['MapData_' + mapId];
            window.mapMesh = window.MapGenerator.createMesh();
            scene.add(window.mapMesh);
        }

        if (window.ItemSystem && typeof window.ItemSystem.clearAllItems === 'function') {
            window.ItemSystem.clearAllItems();
        }

        this.respawnPlayer();

        setTimeout(() => {
            const overlay = document.getElementById('map-fade-overlay');
            if (overlay) overlay.style.opacity = '0';
        }, 100);
    },

    handleNetworkMessage: function(msg) {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'map_propose') {
            this.receiveProposal(msg.proposal);
        } else if (msg.type === 'map_vote') {
            if (msg.userId === undefined || msg.userId === null) return;
            if (this.currentProposal && this.currentProposal.votes) {
                this.currentProposal.votes[String(msg.userId)] = msg.vote;
                if (msg.vote === false) {
                    this.cancelProposal("メンバーがマップ変更を拒否したため、キャンセルされました。");
                } else {
                    if (this.state === 'PROPOSING') this.showMapProposalPopup();
                    this.checkVotes();
                }
            }
        } else if (msg.type === 'map_cancel') {
            this.cancelProposal(typeof msg.reason === 'string' && msg.reason ? msg.reason : "マップ変更がキャンセルされました。");
        } else if (msg.type === 'map_sync_current') {
            if (!window.MapList || !window.MapList.some(m => m.id === msg.mapId)) return;
            if (window.MultiplayerManager && window.MultiplayerManager.isSyncing) {
                clearTimeout(window.MultiplayerManager.syncTimeout);
                this.setupInitialMap(msg.mapId);
                window.MultiplayerManager.hideSyncOverlay();
            } else if (this.currentMapId !== msg.mapId && (msg.confirmed === true || this.state !== 'PROPOSING')) {
                // 確定通知 (confirmed) への追従は申請中でも確定を優先して収束させる (A11)。
                // confirmed の無い通常の同期応答 (pos_req への返信等) では申請を潰さない。
                // 追従実行では通知を再送しない
                this.executeMapChange(msg.mapId, { notify: false });
            } else if (msg.confirmed === true && this.state === 'PROPOSING' &&
                       this.currentProposal && this.currentProposal.mapId === msg.mapId) {
                // 既にそのマップにいる状態で確定通知を受けた場合は申請だけ畳む
                this.proposalGeneration++;
                this.state = 'IDLE';
                this.currentProposal = null;
                this.closeProposalPopup();
                const mapBtn = document.getElementById('map-change-btn');
                if (mapBtn) { mapBtn.classList.remove('proposing'); mapBtn.innerText = 'マップ変更'; }
            }
        }
    }
};

// 初期化は loader.js の startGame から MapManager.initUI() を明示的に呼ぶ (A7)。
// 以前の setTimeout(3000) 頼みは、読込が遅いと UI が生成されない/二重生成の原因になるため廃止。



;

// =====================================
// [merged] player.js
// =====================================
// =====================================
// player.js
// プレイヤーキャラクターの生成とテクスチャ、吹き出し処理
// ★チャットの吹き出しを文字数に合わせて自動リサイズ＆折り返し表示に対応
// =====================================

// GRAVITY外で選べるアイコン(絵文字)。これ以外は既定のニコちゃんマークにする。
const EMOJI_ICONS = ['🐸', '🐱', '🐶', '🐰'];

function createIconTexture(emojiIcon) {
    const canvas = document.createElement('canvas');
    canvas.width = 512; canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const emoji = EMOJI_ICONS.includes(emojiIcon) ? emojiIcon : '';

    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 512, 512);
    ctx.beginPath(); ctx.arc(256, 256, 240, 0, Math.PI * 2);
    ctx.fillStyle = emoji ? '#fff3c4' : '#FFDD88'; ctx.fill();
    ctx.lineWidth = 12; ctx.strokeStyle = '#FFAA00'; ctx.stroke();

    if (emoji) {
        // 外部参加者が選んだアイコンを円盤上面に大きく描く
        ctx.font = '300px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(emoji, 256, 268);
        const emojiTexture = new THREE.CanvasTexture(canvas);
        emojiTexture.center.set(0.5, 0.5);
        emojiTexture.rotation = -Math.PI / 2;
        if (typeof renderer !== 'undefined' && renderer) emojiTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
        emojiTexture.minFilter = THREE.LinearMipmapLinearFilter;
        emojiTexture.magFilter = THREE.LinearFilter;
        emojiTexture.userData = { emojiIcon: emoji };
        return emojiTexture;
    }

    ctx.fillStyle = '#333333';
    ctx.beginPath(); ctx.arc(180, 320, 30, 0, Math.PI * 2); ctx.fill(); 
    ctx.beginPath(); ctx.arc(332, 320, 30, 0, Math.PI * 2); ctx.fill(); 
    ctx.beginPath(); ctx.arc(256, 320, 80, 0.2 * Math.PI, 0.8 * Math.PI); 
    ctx.lineWidth = 16; ctx.strokeStyle = '#333333'; ctx.stroke();

    ctx.fillStyle = '#FFFFFF'; ctx.font = 'bold 90px sans-serif'; 
    ctx.textAlign = 'center'; ctx.fillText('G', 256, 220);

    const texture = new THREE.CanvasTexture(canvas);
    texture.center.set(0.5, 0.5);
    texture.rotation = -Math.PI / 2;

    if (typeof renderer !== 'undefined' && renderer) texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.userData = { emojiIcon: '' };
    return texture;
}

function createNameSprite(name) {
    const canvas = document.createElement('canvas');
    canvas.width = 512; canvas.height = 128;
    const ctx = canvas.getContext('2d');
    
    name = String(name == null ? 'Player' : name);
    // 長い名前がキャンバス幅 (512px) からはみ出して切れないようフォントを縮める
    let fontSize = 50;
    ctx.font = 'bold ' + fontSize + 'px sans-serif';
    while (fontSize > 16 && ctx.measureText(name).width > 500) {
        fontSize -= 2;
        ctx.font = 'bold ' + fontSize + 'px sans-serif';
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 6; ctx.strokeStyle = '#000000'; ctx.strokeText(name, 256, 64);
    ctx.fillStyle = '#FFFFFF'; ctx.fillText(name, 256, 64);
    
    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter; 
    
    const material = new THREE.SpriteMaterial({ map: texture });
    const sprite = new THREE.Sprite(material);
    
    sprite.scale.set(4, 1, 1);
    sprite.position.y = 1.8; 
    
    return sprite;
}

// ★ チャットの吹き出しを自動リサイズ＆折り返し表示する関数
window.showChatBubble = function(targetMesh, text) {
    if (!targetMesh) return;
    text = String(text == null ? '' : text); // 数値等が来ても例外にしない
    // 既に吹き出しがあれば削除
    if (targetMesh.chatSprite) {
        targetMesh.remove(targetMesh.chatSprite);
        if (targetMesh.chatSprite.material.map) targetMesh.chatSprite.material.map.dispose();
        targetMesh.chatSprite.material.dispose();
        targetMesh.chatSprite = null;
    }

    // まずテキストを計測するための見えないCanvasを用意
    const tempCanvas = document.createElement('canvas');
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.font = 'bold 44px sans-serif';
    
    const MAX_TEXT_WIDTH = 400; // 1行の最大幅
    const lines = [];
    let currentLine = "";
    
    // 文字の長さに合わせて自動で改行を挿入
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '\n') {
            lines.push(currentLine);
            currentLine = "";
            continue;
        }
        const testLine = currentLine + char;
        const metrics = tempCtx.measureText(testLine);
        if (metrics.width > MAX_TEXT_WIDTH && i > 0) {
            lines.push(currentLine);
            currentLine = char;
        } else {
            currentLine = testLine;
        }
    }
    if (currentLine) {
        lines.push(currentLine);
    }

    // すべての行の中で最も長い幅を特定
    let maxLineWidth = 0;
    for (let line of lines) {
        const w = tempCtx.measureText(line).width;
        if (w > maxLineWidth) maxLineWidth = w;
    }

    // 吹き出しの余白とサイズを計算
    const paddingX = 30;
    const paddingY = 20;
    const lineHeight = 50;
    
    const bubbleWidth = Math.max(maxLineWidth + paddingX * 2, 80);
    const bubbleHeight = lines.length * lineHeight + paddingY * 2;
    const tailHeight = 30;
    
    // 実際のCanvasを生成
    const canvas = document.createElement('canvas');
    canvas.width = bubbleWidth + 20;  // 左右の影や線の余白
    canvas.height = bubbleHeight + tailHeight + 20; // 上下の余白
    const ctx = canvas.getContext('2d');

    // 吹き出しの背景（角丸＋しっぽ）を描画
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 6;
    
    const x = 10, y = 10, radius = 20;
    
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + bubbleWidth - radius, y);
    ctx.quadraticCurveTo(x + bubbleWidth, y, x + bubbleWidth, y + radius);
    ctx.lineTo(x + bubbleWidth, y + bubbleHeight - radius);
    ctx.quadraticCurveTo(x + bubbleWidth, y + bubbleHeight, x + bubbleWidth - radius, y + bubbleHeight);
    
    // しっぽの描画（常に中央に配置）
    const tailCenter = x + bubbleWidth / 2;
    ctx.lineTo(tailCenter + 20, y + bubbleHeight);
    ctx.lineTo(tailCenter, y + bubbleHeight + tailHeight);
    ctx.lineTo(tailCenter - 20, y + bubbleHeight);
    
    ctx.lineTo(x + radius, y + bubbleHeight);
    ctx.quadraticCurveTo(x, y + bubbleHeight, x, y + bubbleHeight - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
    ctx.fill(); 
    ctx.stroke();

    // 文字の描画
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 44px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    
    const startY = y + paddingY + lineHeight / 2;
    for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], x + bubbleWidth / 2, startY + i * lineHeight);
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    
    const material = new THREE.SpriteMaterial({ map: texture, depthTest: false }); 
    const sprite = new THREE.Sprite(material);
    
    // Canvasの解像度に合わせて、3D空間上のスケールを自動調整
    const scaleFactor = 102.4;
    sprite.scale.set(canvas.width / scaleFactor, canvas.height / scaleFactor, 1);
    
    // 吹き出しが大きくなっても、しっぽの先端がネームプレートの真上に来るようにY座標を調整
    sprite.position.y = 2.2 + (canvas.height / scaleFactor) / 2;
    
    targetMesh.add(sprite);
    targetMesh.chatSprite = sprite;
    targetMesh.chatTimer = 5.0; // 5秒表示
};

function initPlayer() {
    player = new THREE.Group();
    
    const baseGeo = new THREE.CylinderGeometry(playerRadius, playerRadius, 0.2, 32);
    const blackMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.7 });
    const baseMesh = new THREE.Mesh(baseGeo, blackMat);
    baseMesh.position.y = 0.1; baseMesh.castShadow = true; 
    player.add(baseMesh);

    const topGeo = new THREE.CylinderGeometry(playerRadius, playerRadius, 0.2, 32);
    const defaultIconTexture = createIconTexture(window.GameState && window.GameState.userInfo ? window.GameState.userInfo.icon : '');
    const sideMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
    const topMat = new THREE.MeshStandardMaterial({ map: defaultIconTexture, roughness: 0.7 });
    const bottomMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
    
    const topMesh = new THREE.Mesh(topGeo, [sideMat, topMat, bottomMat]);
    topMesh.position.y = 0.3; topMesh.castShadow = true; 
    player.add(topMesh);

    let userName = "Player";
    if (window.GameState && window.GameState.userInfo && window.GameState.userInfo.name) {
        userName = window.GameState.userInfo.name;
        if (window.GameState.userInfo.icon) userName = window.GameState.userInfo.icon + ' ' + userName;
    }
    const nameSprite = createNameSprite(userName);
    player.add(nameSprite);

    player.position.set(0, 20, 0);
    scene.add(player);

    if (window.GameState && window.GameState.userInfo && window.GameState.userInfo.portrait) {
        const imageUrl = window.GameState.userInfo.portrait;
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin('anonymous');
        loader.load(
            imageUrl,
            function (loadedTexture) {
                loadedTexture.center.set(0.5, 0.5);
                loadedTexture.rotation = -Math.PI / 2;
                if (typeof renderer !== 'undefined' && renderer) loadedTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
                loadedTexture.minFilter = THREE.LinearMipmapLinearFilter;
                loadedTexture.magFilter = THREE.LinearFilter;
                
                topMesh.material[1].map = loadedTexture;
                topMesh.material[1].needsUpdate = true;
            },
            undefined, function (err) {}
        );
    }
}

;

// =====================================
// [merged] input.js
// =====================================
// =====================================
// input.js
// タッチ・マウス操作の入力制御
// ★ネット(🕸️)に乗っている間のジャンプ禁止を実装
// =====================================

function setupInputs() {
    if (window.__inputsSetupDone) return; // 二重初期化でリスナーが重ならないように
    joystickBase = document.getElementById('joystick-base');
    joystickStick = document.getElementById('joystick-stick');
    jumpBtn = document.getElementById('jump-btn');

    if (!jumpBtn) return;
    window.__inputsSetupDone = true;

    jumpBtn.addEventListener('mousedown', doJump);
    jumpBtn.addEventListener('touchstart', (e) => { e.preventDefault(); doJump(); }, { passive: false });
    
    document.addEventListener('mousedown', onPointerDownPC);
    document.addEventListener('mousemove', onPointerMovePC);
    document.addEventListener('mouseup', onPointerUpPC);
    
    document.addEventListener('touchstart', onTouchStart, { passive: false });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd);
    document.addEventListener('touchcancel', onTouchEnd);
}

function doJump() { 
    // ★追加: ネットに乗って遅延効果を受けている間はジャンプさせない
    if (window.ItemSystem && window.ItemSystem.isOnNet) return;

    const canFly = window.ItemSystem && window.ItemSystem.isFlyMode;
    
    if (!isJumping || canFly) { 
        isJumping = true; 
        if (window.SFX) window.SFX.play('jump');
        
        // フライ中は少しジャンプ力を高めて連続で飛びやすくする
        if (canFly) {
            verticalVelocity = typeof jumpPower !== 'undefined' ? jumpPower * 1.2 : 0.4;
        } else {
            verticalVelocity = typeof jumpPower !== 'undefined' ? jumpPower : 0.3; 
        }
        
        if (window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
            window.MultiplayerManager.forceSendPos();
        }
    } 
}

let isMouseDown = false;

// ジャンプボタン/アイテムスロットは子要素 (jump-btn-normal, spec-up 等) が
// イベント対象になるため、id の直接比較では漏れる。closest で判定する (A10)
function isOnButtonUI(e) {
    const t = e && e.target;
    return !!(t && typeof t.closest === 'function' && t.closest('#jump-btn, #item-slot'));
}

function onPointerDownPC(e) {
    if (isOnButtonUI(e)) return;
    if (e.target.tagName.toLowerCase() === 'canvas' || e.target.id === 'ui-layer') {
        isMouseDown = true; startX = e.clientX; startY = e.clientY; showJoystick(startX, startY);
    }
}
function onPointerMovePC(e) { if (isMouseDown) updateJoystick(e.clientX, e.clientY); }
function onPointerUpPC(e) { isMouseDown = false; hideJoystick(); }

function onTouchStart(e) {
    if (isOnButtonUI(e)) return;
    for (let i = 0; i < e.changedTouches.length; i++) {
        const touch = e.changedTouches[i];
        if (joystickTouchId === null) {
            joystickTouchId = touch.identifier; startX = touch.clientX; startY = touch.clientY;
            showJoystick(startX, startY); break;
        }
    }
}
function onTouchMove(e) {
    for (let i = 0; i < e.changedTouches.length; i++) {
        const touch = e.changedTouches[i];
        if (touch.identifier === joystickTouchId) { updateJoystick(touch.clientX, touch.clientY); break; }
    }
}
function onTouchEnd(e) {
    for (let i = 0; i < e.changedTouches.length; i++) {
        const touch = e.changedTouches[i];
        if (touch.identifier === joystickTouchId) { joystickTouchId = null; hideJoystick(); break; }
    }
}

function showJoystick(x, y) {
    if(!joystickBase) return;
    joystickBase.style.display = 'block'; joystickBase.style.left = x + 'px'; joystickBase.style.top = y + 'px';
    joystickStick.style.transform = `translate(-50%, -50%)`;
}
function updateJoystick(currentX, currentY) {
    if(!joystickBase) return;
    let dx = currentX - startX, dy = currentY - startY;
    const distance = Math.min(Math.sqrt(dx * dx + dy * dy), maxRadius);
    const angle = Math.atan2(dy, dx), stickX = distance * Math.cos(angle), stickY = distance * Math.sin(angle);
    joystickStick.style.transform = `translate(calc(-50% + ${stickX}px), calc(-50% + ${stickY}px))`;
    moveVector.set(stickX / maxRadius, stickY / maxRadius);
}
function hideJoystick() { 
    if(joystickBase) joystickBase.style.display = 'none'; 
    moveVector.set(0, 0); 
}

;

// =====================================
// [merged] item_system.js
// =====================================
// =====================================
// item_system.js
// ミニゲーム用アイテムの出現、取得、管理、同期（コアロジック）
// ★プラグインからの特別ルール（アイテム固定・スタック許可）を受け入れる変数を追加
// ★アイテムの出現位置を「高さ10（ブロック5個分）以下の場所」に制限
// ★デバッグや今後の拡張用に、利用可能な全アイテムのリストを追加定義
// ★このゲームにホスト／担当者の概念はない。出現も取得も各クライアントが
//   自分側で即時処理して他者へ共有する（受信の速さで優劣を付けない。
//   同時取得や出現数の多少のずれは緩く許容する）
// ★初期化は loader の startGame から window.initItemSystem() を呼ぶ（冪等）
// =====================================

window.ItemSystem = {
    enabled: true, 
    fieldItems: {}, 
    maxItems: 1,    
    
    // ★追加: システムに登録されているアイテムのIDリスト
    availableItemTypes: ['fly', 'bomb', 'net'],
    
    // ミニゲーム用特別ルール変数
    forceItemType: null, // 例: 'bomb' (ランダムではなくこれを必ず引く)
    isStackable: false,  // trueの場合、複数所持(個数表示)を許可
    stackedCount: 0,     // スタック中の個数
    
    mySlotItem: null,
    isFlyMode: false,
    isCoolingDown: false,
    canPickup: true,
    isOnNet: false,

    _spawnSeq: 0,
    _loopStarted: false,
    _boundSlotUI: null,

    lastTime: performance.now(),

    // 冪等: 何度呼んでもリスナー・ループは二重登録されない。
    // #item-slot がまだ無い時点で呼ばれても、後から再度呼べばバインドされる。
    init: function() {
        const slot = document.getElementById('item-slot');
        if (slot) {
            this.slotUI = slot;
            if (this._boundSlotUI !== slot) {
                this._boundSlotUI = slot;
                slot.addEventListener('mousedown', (e) => this.useItem());
                slot.addEventListener('touchstart', (e) => { e.preventDefault(); this.useItem(); }, {passive: false});
            }
        }

        if (!this._loopStarted) {
            this._loopStarted = true;
            this.lastTime = performance.now();
            const loop = () => {
                this.update();
                requestAnimationFrame(loop);
            };
            loop();
        }
    },

    getMyId: function() {
        return (window.GameState && window.GameState.userInfo && window.GameState.userInfo.user_id != null)
            ? String(window.GameState.userInfo.user_id) : 'local';
    },

    canHoldItem: function() {
        return !this.mySlotItem || (this.isStackable && this.mySlotItem === this.forceItemType);
    },

    _disposeObject: function(obj) {
        if (!obj || typeof obj.traverse !== 'function') return;
        obj.traverse((child) => {
            if (child.geometry && typeof child.geometry.dispose === 'function') child.geometry.dispose();
            const materials = Array.isArray(child.material) ? child.material : (child.material ? [child.material] : []);
            materials.forEach((m) => {
                if (m.map && typeof m.map.dispose === 'function') m.map.dispose();
                if (typeof m.dispose === 'function') m.dispose();
            });
        });
    },

    _removeFieldItemMesh: function(id) {
        const mesh = this.fieldItems[id];
        if (!mesh) return;
        if (typeof scene !== 'undefined' && scene) scene.remove(mesh);
        this._disposeObject(mesh);
        delete this.fieldItems[id];
    },

    checkAndSpawnItems: function(delta) {
        if (!this.enabled || this.maxItems === 0) return;
        // 途中入室の同期中はマップ未確定なので出現させない
        if (window.MultiplayerManager && window.MultiplayerManager.isSyncing) return;
        // 出現は各クライアントが自分側で判定して共有する（担当者は決めない）
        const currentCount = Object.keys(this.fieldItems).length;
        if (currentCount < this.maxItems) {
            // 旧: 毎フレーム2%（60fps前提）。フレームレートに依らない時間ベース確率に変換
            const dt = Math.min(Math.max(delta || 0, 0), 0.1);
            const probability = 1 - Math.pow(1 - 0.02, dt * 60);
            if (Math.random() < probability) {
                this.spawnNewItem(true);
            }
        }
    },

    clearAllItems: function() {
        for (let id in this.fieldItems) {
            this._removeFieldItemMesh(id);
        }
        this.fieldItems = {};

        if (window.ItemEffects) {
            window.ItemEffects.clearAll();
        }
        
        this.mySlotItem = null;
        this.stackedCount = 0;
        this.isCoolingDown = false;
        this.isFlyMode = false;
        if (this.slotUI) this.slotUI.classList.remove('cooling');
        this.updateSlotUI();
    },
    
    // プラグイン（bom_battle / fly_high）の初期一斉出現もここを通る。
    spawnNewItem: function(isOriginator) {
        if (!window.MapGenerator || typeof scene === 'undefined' || !scene) return;
        if (!window.MapGenerator.rawMapData) return;

        const mapInfo = window.MapGenerator.parseMap();
        const parsedMap = mapInfo.parsedMap;
        const mapW = mapInfo.mapW;
        const mapD = mapInfo.mapD;
        const bs = typeof blockSize !== 'undefined' ? blockSize : 10;

        const validSpawns = [];
        for (let x = 1; x < mapW - 1; x++) {
            for (let z = 1; z < mapD - 1; z++) {
                const layers = parsedMap[x][z];
                for (let i = 0; i < layers.length; i++) {
                    const layer = layers[i];
                    // 上空が空いている（次のレイヤーまで十分な隙間がある）上面だけ
                    const gap = (i + 1 < layers.length) ? layers[i + 1].bottom - layer.top : Infinity;
                    if (gap < 1.0) continue;
                    let py = layer.top;
                    if (layer.isOdd) {
                        py = window.MapGenerator.getCornerHeights(parsedMap, mapW, mapD, x, z, py).center;
                    }
                    // アイテムの出現高さを論理座標の 10.0（ブロック5個分）以下に制限する
                    if (py <= 10.0) {
                        validSpawns.push({
                            x: (x - mapW / 2 + 0.5) * bs,
                            y: py * bs,
                            z: (z - mapD / 2 + 0.5) * bs
                        });
                    }
                }
            }
        }

        if (validSpawns.length === 0) validSpawns.push({ x: 0, y: 2.0 * bs, z: 0 });

        const spawn = validSpawns[Math.floor(Math.random() * validSpawns.length)];
        const itemYOffset = 1.5;
        const pos = { x: spawn.x, y: spawn.y + itemYOffset, z: spawn.z };
        const itemId = 'item_' + this.getMyId() + '_' + Date.now() + '_' + (++this._spawnSeq) + '_' + Math.floor(Math.random() * 1000);

        this.placeFieldItem(itemId, pos);

        if (isOriginator && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'item_spawn', id: itemId, pos: pos
            });
        }
    },
    
    placeFieldItem: function(id, pos) {
        if (typeof scene === 'undefined' || !scene) return;
        if (id == null || !pos || !isFinite(pos.x) || !isFinite(pos.y) || !isFinite(pos.z)) return;
        id = String(id);
        if (this.fieldItems[id]) return;
        
        const group = new THREE.Group();
        const sphereGeo = new THREE.SphereGeometry(1.2, 16, 16);
        const glassMat = new THREE.MeshStandardMaterial({
            color: 0xffffff, transparent: true, opacity: 0.3, 
            roughness: 0.1, metalness: 0.2, emissive: 0x333333, depthWrite: false 
        });
        const sphere = new THREE.Mesh(sphereGeo, glassMat);
        group.add(sphere);

        const canvas = document.createElement('canvas');
        canvas.width = 128; canvas.height = 128;
        const ctx = canvas.getContext('2d');
        ctx.font = 'bold 80px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.shadowColor = 'rgba(0,0,0,0.8)'; ctx.shadowBlur = 4;
        ctx.shadowOffsetX = 2; ctx.shadowOffsetY = 2;
        ctx.fillStyle = '#ffcc00'; ctx.fillText('❓', 64, 64);
        
        const tex = new THREE.CanvasTexture(canvas);
        tex.needsUpdate = true;
        const spriteMat = new THREE.SpriteMaterial({ map: tex, depthTest: true, depthWrite: false, transparent: true }); 
        const sprite = new THREE.Sprite(spriteMat);
        sprite.scale.set(1.8, 1.8, 1); 
        group.add(sprite);
        
        group.position.set(pos.x, pos.y, pos.z);
        group.userData = { baseY: pos.y, time: 0 }; 
        scene.add(group);
        
        this.fieldItems[id] = group;
    },
    
    // フィールドアイテムに触れたときの入口。
    // 取得者側で即時取得し、item_pickup で他者へ共有するだけ。
    // 同時に触れて両方が取得しても取り消しはしない（緩くてよい）。
    pickupItem: function(id) {
        if (id == null) return;
        id = String(id);
        if (!this.fieldItems[id]) return;
        if (window.isSpectatorMode) return;
        if (!this.canHoldItem()) return;
        this.grantPickupItem(id, true);
    },

    // 旧バージョン（担当者承認方式）の取得要求への互換応答。
    // 承認として item_pickup を返し、旧クライアントが取得できるようにする。
    handlePickupRequest: function(id, requesterId) {
        if (id == null || requesterId == null) return;
        id = String(id);
        this._removeFieldItemMesh(id);
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'item_pickup', id: id, userId: String(requesterId)
            });
        }
    },

    // 実際にスロットへ入れる処理（取得者側で即時呼ぶ）。取得したアイテムIDを返す
    grantPickupItem: function(id, broadcast) {
        if (typeof scene === 'undefined' || !scene) return;
        id = String(id);
        this._removeFieldItemMesh(id);

        let gottenItem = this.forceItemType;
        if (!gottenItem) {
            // ★変更: 自身のリスト(availableItemTypes)を参照してランダム抽選する
            const items = this.availableItemTypes;
            gottenItem = items[Math.floor(Math.random() * items.length)];
        }

        if (this.isStackable) {
            this.mySlotItem = gottenItem;
            this.stackedCount++;
        } else {
            this.mySlotItem = gottenItem;
        }

        this.updateSlotUI();
        if (window.SFX) window.SFX.play('itemGet');

        if (broadcast && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'item_pickup', id: id, userId: this.getMyId()
            });
        }
        return gottenItem;
    },

    remotePickupItem: function(id) {
        if (id == null) return;
        this._removeFieldItemMesh(String(id));
    },

    updateSlotUI: function() {
        if (!this.slotUI) return;
        if (this.mySlotItem && !this.isCoolingDown) {
            this.slotUI.classList.add('active');
            let iconText = '';
            if (this.mySlotItem === 'fly') iconText = '🪽';
            else if (this.mySlotItem === 'bomb') iconText = '💣';
            else if (this.mySlotItem === 'net') iconText = '🕸️';
            // デバッグブラシや追加アイテム用のテキストフォールバック
            else iconText = '✨'; 
            
            if (this.isStackable && this.stackedCount > 1) {
                this.slotUI.innerHTML = `${iconText}<div class="item-timer" style="bottom:-5px; right:-5px; font-size:16px;">x${this.stackedCount}</div>`;
            } else {
                this.slotUI.innerHTML = iconText;
            }
        } else if (!this.isCoolingDown) {
            this.slotUI.classList.remove('active');
            this.slotUI.innerHTML = '';
        }
    },
    
    useItem: function() {
        if (!this.mySlotItem || this.isCoolingDown) return;
        // 観戦中は使用不可。プレイヤー未生成・効果未読込でも消費しない（判定は消費前）
        if (window.isSpectatorMode) return;
        if (typeof player === 'undefined' || !player) return;
        if (!window.ItemEffects) return;

        const item = this.mySlotItem;
        
        if (this.isStackable && this.stackedCount > 1) {
            this.stackedCount--;
        } else {
            this.mySlotItem = null;
            this.stackedCount = 0;
        }
        
        this.updateSlotUI();
        if (window.SFX) window.SFX.play(item === 'fly' ? 'useFly' : (item === 'bomb' ? 'useBomb' : 'useNet'));
        window.ItemEffects.use(item, player.position, true);
    },
    
    handleNetworkMessage: function(msgData, senderId) {
        if (!msgData || typeof msgData.type !== 'string') return;
        if (msgData.type === 'item_spawn') {
            this.placeFieldItem(msgData.id, msgData.pos);
        } else if (msgData.type === 'item_pickup_req') {
            // 要求者はSDKペイロードの送信者IDを優先（無ければ自己申告値）
            this.handlePickupRequest(msgData.id, senderId != null ? senderId : msgData.userId);
        } else if (msgData.type === 'item_pickup') {
            // 他者が取得した。手元の表示を消すだけ（自分の取得は取り消さない）
            this.remotePickupItem(msgData.id);
        } else if (msgData.type === 'item_pickup_deny') {
            // 旧バージョン互換: 否認を受けたら手元の表示を消す
            if (msgData.userId != null && String(msgData.userId) === this.getMyId()) {
                this.remotePickupItem(msgData.id);
            }
        } else {
            if (window.ItemEffects) {
                window.ItemEffects.handleNetwork(msgData);
            }
        }
    },
    
    update: function() {
        const now = performance.now();
        // タブ復帰直後の巨大deltaでタイマー類が一気に進まないよう上限を付ける
        const delta = Math.min(Math.max((now - this.lastTime) / 1000, 0), 0.1);
        this.lastTime = now;

        if (typeof scene === 'undefined' || !scene) return;

        this.checkAndSpawnItems(delta);

        if (window.ItemEffects) {
            window.ItemEffects.update(delta);
        }

        for (let id in this.fieldItems) {
            let itemMesh = this.fieldItems[id];
            const ud = itemMesh.userData;
            ud.time += delta * 2.5;
            itemMesh.position.y = ud.baseY + Math.sin(ud.time) * 0.4;
            itemMesh.rotation.y += delta;
            
            const canGet = this.canHoldItem();
            
            if (!window.isSpectatorMode && typeof player !== 'undefined' && player && canGet && !this.isCoolingDown && this.canPickup !== false) {
                const dist = player.position.distanceTo(itemMesh.position);
                const pickupRadius = typeof playerRadius !== 'undefined' ? playerRadius * 3.0 : 3.0;
                if (dist < pickupRadius) {
                    this.pickupItem(id);
                    break; 
                }
            }
        }
    }
};

// loader の startGame から呼ぶ初期化入口（冪等）。setTimeout頼みの初期化は廃止。
window.initItemSystem = function() {
    if (window.ItemSystem) window.ItemSystem.init();
    if (window.ItemEffects) window.ItemEffects.init();
};


;

// =====================================
// [merged] item_effects.js
// =====================================
// =====================================
// item_effects.js
// 取得したアイテムの具体的な効果や動作、アニメーションを管理する
// ★ Terrain（地形）メッシュの取得元を window.mapMesh に統一
// ★ ネットのレイキャスト判定を再帰的(true)にし、正確に地表に沿わせるように改善
// ★ 修正: ネット設置者(ownerId)を通信し、他クライアント画面での設置直後の即時発動バグを修正
// ★ ネットに netId を付け重複配置を防止。途中入室者へは pos_req 応答で既存ネットを同期
// ★ ネット発動は踏んだ本人が item_net_trigger で通知し、全員の5秒タイマーを揃える
// ★ 観戦中・未出現の他プレイヤーはネットを発動させない。未発動ネットの永続は意図どおり
// ★ 初期化は loader の startGame から window.initItemSystem() 経由（冪等）
// =====================================

window.ItemEffects = {
    activeBombs: [],
    activeNets: [],
    explosions: [],
    knockback: null,
    lastPlayerPos: null,

    // フライタイマーの保持と世代管理（clearAll後に古いタイマーが新しいフライを切らない）
    flyInterval: null,
    flyGeneration: 0,
    _netSeq: 0,
    _initialized: false,

    // 冪等。THREE未読込の時点で呼ばれた場合は初期化済みにせず再試行可能にする。
    init: function() {
        if (this._initialized) return;
        if (typeof THREE !== 'undefined') {
            if (!this.lastPlayerPos) this.lastPlayerPos = new THREE.Vector3();
            this._initialized = true;
        }
    },

    _disposeObject: function(obj) {
        if (!obj || typeof obj.traverse !== 'function') return;
        obj.traverse((child) => {
            if (child.geometry && typeof child.geometry.dispose === 'function') child.geometry.dispose();
            const materials = Array.isArray(child.material) ? child.material : (child.material ? [child.material] : []);
            materials.forEach((m) => {
                if (m.map && typeof m.map.dispose === 'function') m.map.dispose();
                if (typeof m.dispose === 'function') m.dispose();
            });
        });
    },

    _removeFromScene: function(obj) {
        if (!obj) return;
        if (typeof scene !== 'undefined' && scene) scene.remove(obj);
        this._disposeObject(obj);
    },

    _isValidPos: function(pos) {
        return !!pos && isFinite(pos.x) && isFinite(pos.y) && isFinite(pos.z);
    },

    use: function(itemName, pos, isOriginator) {
        if (itemName === 'fly') this.startFly();
        else if (itemName === 'bomb') this.placeBomb(pos, isOriginator);
        else if (itemName === 'net') this.placeNet(pos, isOriginator);
    },

    handleNetwork: function(msgData) {
        if (!msgData || typeof msgData.type !== 'string') return;
        if (msgData.type === 'item_bomb') this.placeBomb(msgData.pos, false);
        // ★ 修正: 受信側でも ownerId を引き渡す。netIdで重複配置を防ぎ、
        // 途中入室者向け再同期では発動状態・残り時間・設置後経過も引き継ぐ
        else if (msgData.type === 'item_net') {
            this.placeNet(msgData.pos, false, msgData.ownerId, msgData.netId, {
                isTriggered: !!msgData.isTriggered,
                timer: msgData.timer,
                timeSincePlaced: msgData.timeSincePlaced
            });
        }
        else if (msgData.type === 'item_net_trigger') this.handleNetTrigger(msgData.netId);
    },

    // 踏んだ本人のクライアントから届く発動通知。既に発動済みなら何もしない（冪等）。
    handleNetTrigger: function(netId) {
        if (netId == null) return;
        const net = this.activeNets.find(n => n.netId === String(netId));
        if (net && !net.isTriggered) net.isTriggered = true;
    },

    triggerNet: function(net, broadcast) {
        if (!net || net.isTriggered) return;
        net.isTriggered = true;
        if (broadcast && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'item_net_trigger', netId: net.netId
            });
        }
    },

    startFly: function() {
        if (!window.ItemSystem) return;
        // 前回のタイマーが残っていれば止め、世代を進めて古いコールバックを無効化する
        if (this.flyInterval) {
            clearInterval(this.flyInterval);
            this.flyInterval = null;
        }
        const generation = ++this.flyGeneration;

        window.ItemSystem.isFlyMode = true;
        window.ItemSystem.isCoolingDown = true;

        const slotUI = window.ItemSystem.slotUI;
        if (slotUI) {
            slotUI.innerHTML = '<span style="filter: grayscale(100%); opacity: 0.5;">🪽</span><div class="item-timer">5</div>';
            slotUI.classList.add('cooling');
        }

        let time = 5;
        this.flyInterval = setInterval(() => {
            if (generation !== this.flyGeneration) return; // 世代が古いタイマーは何もしない
            time--;
            if (time <= 0) {
                clearInterval(this.flyInterval);
                this.flyInterval = null;
                window.ItemSystem.isFlyMode = false;
                window.ItemSystem.isCoolingDown = false;
                if (slotUI) slotUI.classList.remove('cooling');
                window.ItemSystem.updateSlotUI();
            } else {
                if (slotUI) {
                    const timerEl = slotUI.querySelector('.item-timer');
                    if (timerEl) timerEl.innerText = time;
                }
            }
        }, 1000);
    },

    cancelFly: function() {
        this.flyGeneration++;
        if (this.flyInterval) {
            clearInterval(this.flyInterval);
            this.flyInterval = null;
        }
        if (window.ItemSystem) {
            window.ItemSystem.isFlyMode = false;
            window.ItemSystem.isCoolingDown = false;
            if (window.ItemSystem.slotUI) window.ItemSystem.slotUI.classList.remove('cooling');
        }
    },

    placeBomb: function(pos, isOriginator) {
        if (typeof scene === 'undefined' || !scene) return;
        if (!this._isValidPos(pos)) return;
        const bombGroup = new THREE.Group();
        const geo = new THREE.SphereGeometry(0.8, 16, 16);
        const mat = new THREE.MeshStandardMaterial({color: 0x111111, roughness: 0.8});
        const mesh = new THREE.Mesh(geo, mat);
        bombGroup.add(mesh);
        bombGroup.position.set(pos.x, pos.y + 0.8, pos.z);
        scene.add(bombGroup);
        
        this.activeBombs.push({ mesh: bombGroup, timer: 3.0 });
        
        if (isOriginator && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'item_bomb', pos: {x: pos.x, y: pos.y, z: pos.z}
            });
        }
    },

    explodeBomb: function(bomb) {
        if (typeof scene === 'undefined' || !scene) return;
        if (window.SFX) {
            let sfxGain = 0.7;
            if (typeof player !== 'undefined' && player && bomb.mesh) {
                const sfxDist = player.position.distanceTo(bomb.mesh.position);
                sfxGain = Math.max(0.15, Math.min(1, 1.2 - sfxDist / 60));
            }
            window.SFX.play('explosion', { gain: sfxGain });
        }
        const bs = typeof blockSize !== 'undefined' ? blockSize : 10;
        const maxRadius = 4.5 * bs; 
        
        const expGroup = new THREE.Group();
        const expGeo = new THREE.SphereGeometry(maxRadius * 0.1, 16, 16); 
        const expMat = new THREE.MeshBasicMaterial({color: 0xff4400, transparent: true, opacity: 0.8});
        const expMesh = new THREE.Mesh(expGeo, expMat);
        expGroup.add(expMesh);
        
        const ringGeo = new THREE.RingGeometry(maxRadius * 0.1, maxRadius * 0.15, 32);
        const ringMat = new THREE.MeshBasicMaterial({color: 0xffff00, transparent: true, opacity: 1.0, side: THREE.DoubleSide});
        const ringMesh = new THREE.Mesh(ringGeo, ringMat);
        ringMesh.rotation.x = -Math.PI / 2;
        expGroup.add(ringMesh);

        expGroup.position.copy(bomb.mesh.position);
        scene.add(expGroup);
        this.explosions.push({ mesh: expMesh, ring: ringMesh, group: expGroup, timer: 0.5, maxRadius: maxRadius });
        
        if (typeof player !== 'undefined' && player) {
            if (window.isSpectatorMode) return;

            const dist = player.position.distanceTo(bomb.mesh.position);
            if (dist <= maxRadius) {
                // 上方へは飛ばさない（天井を貫通して上に行けてしまうため意図的に
                // 水平方向のみの吹き飛ばし。旧コードの verticalVelocity=60 は
                // window代入が効かず実質無効だったので、その挙動を維持する）。
                // 小さな浮き上がりも天井までの余裕がある範囲に制限する。
                let hop = 2.0;
                if (window.mapMesh && typeof THREE !== 'undefined') {
                    const headY = player.position.y + 0.5; // プレイヤー上面(0.4)＋余裕
                    const upRay = new THREE.Raycaster(
                        new THREE.Vector3(player.position.x, headY, player.position.z),
                        new THREE.Vector3(0, 1, 0));
                    const upHits = upRay.intersectObject(window.mapMesh, false);
                    if (upHits.length > 0) hop = Math.max(0, Math.min(hop, upHits[0].distance - 0.1));
                }
                player.position.y += hop;
                
                const dir = player.position.clone().sub(bomb.mesh.position);
                dir.y = 0; 
                if (dir.lengthSq() === 0) dir.set(1, 0, 0);
                dir.normalize();
                
                this.knockback = {
                    dir: dir,
                    speed: bs * 50.0, 
                    timer: 0.8
                };
                
                if (window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
                    window.MultiplayerManager.forceSendPos();
                }
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#ff3300;">💣 大爆発に吹き飛ばされた！</span>', 'sys');
            }
        }
    },

    // ★ 修正: 引数に ownerId を追加。netId は重複配置防止、state は途中入室者向け再同期用
    placeNet: function(pos, isOriginator, ownerId, netId, state) {
        if (typeof scene === 'undefined' || !scene) return;
        if (!this._isValidPos(pos)) return;
        const bs = typeof blockSize !== 'undefined' ? blockSize : 10;

        const myId = (window.GameState && window.GameState.userInfo && window.GameState.userInfo.user_id != null)
            ? String(window.GameState.userInfo.user_id) : 'local';
        // ownerId は型不一致（数値/文字列）を避けるため文字列に正規化して保持・送信する
        let currentOwnerId = ownerId != null ? String(ownerId) : (isOriginator ? myId : null);
        const currentNetId = netId != null
            ? String(netId)
            : 'net_' + myId + '_' + Date.now() + '_' + (++this._netSeq) + '_' + Math.floor(Math.random() * 1000);
        // 同じネットの再送（エコー・pos_reqへの複数人応答）で二重配置しない
        if (this.activeNets.some(n => n.netId === currentNetId)) return;
        
        const canvas = document.createElement('canvas');
        canvas.width = 256; canvas.height = 256;
        const ctx = canvas.getContext('2d');
        ctx.font = '200px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('🕸️', 128, 128);
        const tex = new THREE.CanvasTexture(canvas);
        
        const geo = new THREE.PlaneGeometry(bs * 1.2, bs * 1.2);
        geo.rotateX(-Math.PI / 2); 
        
        const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false });
        const mesh = new THREE.Mesh(geo, mat);
        
        const raycaster = new THREE.Raycaster(new THREE.Vector3(pos.x, pos.y + bs, pos.z), new THREE.Vector3(0, -1, 0));
        
        let terrainMesh = window.mapMesh || (scene.children.find(c => c.userData && c.userData.isTerrain) || null);
        
        if (terrainMesh) {
            const intersects = raycaster.intersectObject(terrainMesh, true);
            if (intersects.length > 0) {
                const hit = intersects[0];
                mesh.position.copy(hit.point);
                
                if (hit.face) {
                    let normal = hit.face.normal.clone();
                    let normalMatrix = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
                    normal.applyMatrix3(normalMatrix).normalize();
                    
                    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), normal);
                    mesh.position.add(normal.multiplyScalar(bs * 0.05)); 
                } else {
                    mesh.position.y += bs * 0.05;
                }
            } else {
                mesh.position.set(pos.x, pos.y + 0.5, pos.z);
            }
        } else {
            mesh.position.set(pos.x, pos.y + 0.5, pos.z);
        }
        
        scene.add(mesh);

        const restoredTimer = (state && isFinite(state.timer))
            ? Math.min(Math.max(state.timer, 0), 5.0) : 5.0;
        const restoredAge = (state && isFinite(state.timeSincePlaced))
            ? Math.max(state.timeSincePlaced, 0) : 0.0;
        this.activeNets.push({
            mesh: mesh,
            netId: currentNetId,
            timer: restoredTimer,
            // 再同期で自分のネットが戻ってきた場合も設置者猶予を効かせる
            isMine: !!isOriginator || (currentOwnerId !== null && currentOwnerId === myId),
            timeSincePlaced: restoredAge,
            isTriggered: !!(state && state.isTriggered),
            ownerId: currentOwnerId, // ★ 修正: 設置者のIDを記録
            placedPos: { x: pos.x, y: pos.y, z: pos.z } // 途中入室者への再同期用
        });

        if (isOriginator && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                // ★ 修正: 通信時に設置者のIDとネットIDを送信
                type: 'item_net', pos: {x: pos.x, y: pos.y, z: pos.z},
                ownerId: currentOwnerId, netId: currentNetId
            });
        }
    },

    clearAll: function() {
        // フライ中ならタイマーごと止める（古いタイマーが次のフライを切らないように）
        this.cancelFly();

        for (let i = this.activeBombs.length - 1; i >= 0; i--) {
            this._removeFromScene(this.activeBombs[i].mesh);
        }
        this.activeBombs = [];

        for (let i = this.activeNets.length - 1; i >= 0; i--) {
            this._removeFromScene(this.activeNets[i].mesh);
        }
        this.activeNets = [];

        for (let i = this.explosions.length - 1; i >= 0; i--) {
            this._removeFromScene(this.explosions[i].group);
        }
        this.explosions = [];

        this.knockback = null;
        if (window.ItemSystem) window.ItemSystem.isOnNet = false;
        // 次の拘束判定で古い位置との差分を引かないよう基準位置を合わせ直す
        if (this.lastPlayerPos && typeof player !== 'undefined' && player) {
            this.lastPlayerPos.copy(player.position);
        }
    },

    update: function(delta) {
        if (typeof scene === 'undefined' || !scene) return;

        if (this.knockback && typeof player !== 'undefined' && player) {
            this.knockback.timer -= delta;
            if (this.knockback.timer > 0) {
                let moveDist = this.knockback.speed * delta;
                
                // 判定の高さはプレイヤー本体(上面0.4)の範囲内にする。
                // 高い位置で判定すると天井ブロックに当たって横の吹き飛びが止まる
                let rayOrigin = new THREE.Vector3(player.position.x, player.position.y + 0.3, player.position.z);
                let ray = new THREE.Raycaster(rayOrigin, this.knockback.dir);
                
                let terrainMap = window.mapMesh || (scene.children.find(c => c.userData && c.userData.isTerrain) || null);
                
                let canMove = true;
                if (terrainMap) {
                    let hits = ray.intersectObject(terrainMap, true);
                    let checkDist = moveDist + (typeof playerRadius !== 'undefined' ? playerRadius : 1.0);
                    if (hits.length > 0 && hits[0].distance < checkDist) {
                        canMove = false;
                        this.knockback.speed *= 0.2; 
                    }
                }

                if (canMove) {
                    player.position.x += this.knockback.dir.x * moveDist;
                    player.position.z += this.knockback.dir.z * moveDist;
                }
                this.knockback.speed *= 0.9; 
            } else {
                this.knockback = null;
            }
        }

        for (let i = this.activeBombs.length - 1; i >= 0; i--) {
            let b = this.activeBombs[i];
            b.timer -= delta;
            const scale = 1.0 + Math.sin(b.timer * 15) * 0.2;
            b.mesh.scale.set(scale, scale, scale);
            if (b.timer <= 0) {
                this.explodeBomb(b);
                this._removeFromScene(b.mesh);
                this.activeBombs.splice(i, 1);
            }
        }
        
        for (let i = this.explosions.length - 1; i >= 0; i--) {
            let exp = this.explosions[i];
            exp.timer -= delta;
            let progress = 1.0 - (exp.timer / 0.5); 
            
            let ballScale = 1.0 + progress * 10.0; 
            exp.mesh.scale.set(ballScale, ballScale, ballScale);
            exp.mesh.material.opacity = (1.0 - progress) * 0.8;
            
            let ringScale = 1.0 + progress * 15.0;
            exp.ring.scale.set(ringScale, ringScale, ringScale);
            exp.ring.material.opacity = (1.0 - progress);
            
            if (exp.timer <= 0) {
                this._removeFromScene(exp.group);
                this.explosions.splice(i, 1);
            }
        }
        
        if (window.ItemSystem) window.ItemSystem.isOnNet = false;
        let captureTargetPos = null; 
        const bs = typeof blockSize !== 'undefined' ? blockSize : 10;
        
        for (let i = this.activeNets.length - 1; i >= 0; i--) {
            let n = this.activeNets[i];
            n.timeSincePlaced += delta;
            
            let canAffectMe = !n.isMine || (n.isMine && n.timeSincePlaced >= 1.0);
            
            // 自分（ローカルプレイヤー）との判定
            if (!window.isSpectatorMode && typeof player !== 'undefined' && player) {
                const dist = Math.hypot(player.position.x - n.mesh.position.x, player.position.z - n.mesh.position.z);
                const yDist = Math.abs(player.position.y - n.mesh.position.y);
                
                if (dist < (bs * 0.8) && yDist < (bs * 0.15)) {
                    if (canAffectMe) {
                        // 踏んだ本人が発動を通知し、全員の5秒タイマーの開始を揃える
                        this.triggerNet(n, true);
                        if (window.ItemSystem) window.ItemSystem.isOnNet = true;
                        captureTargetPos = n.mesh.position.clone();
                    }
                }
            }
            
            // 他プレイヤー（otherPlayers）との判定
            if (window.MultiplayerManager) {
                const others = window.MultiplayerManager.otherPlayers;
                for (let uid in others) {
                    let p = others[uid];
                    // 観戦中（リタイア含む）・まだ位置未受信の他プレイヤーは発動させない。
                    // 観戦者のメッシュは最後の位置に凍結するため、そのままだと幽霊が踏み続ける。
                    if (!p || p.isSpectator || p.hasReceivedFirstPos === false) continue;
                    if (p.mesh && p.mesh.visible === false) continue;

                    // ★ 修正: 他プレイヤーがネットの設置者の場合、設置から1秒間は当たり判定から除外する
                    if (n.ownerId !== null && String(uid) === String(n.ownerId) && n.timeSincePlaced < 1.0) {
                        continue;
                    }

                    if (p.mesh) {
                        const dist = Math.hypot(p.mesh.position.x - n.mesh.position.x, p.mesh.position.z - n.mesh.position.z);
                        const yDist = Math.abs(p.mesh.position.y - n.mesh.position.y);
                        if (dist < (bs * 0.8) && yDist < (bs * 0.15)) {
                            // 他人の観測では通知しない（補間位置の誤判定で全員のネットを
                            // 消費しないため）。発動通知は踏んだ本人のクライアントが出す。
                            this.triggerNet(n, false);
                        }
                    }
                }
            }
            
            if (n.isTriggered) {
                n.timer -= delta;
                if (n.timer < 2.0) {
                    n.mesh.material.opacity = (Math.sin(n.timer * 15) * 0.5 + 0.5);
                }
                
                if (n.timer <= 0) {
                    this._removeFromScene(n.mesh);
                    this.activeNets.splice(i, 1);
                }
            }
        }
        
        if (!window.isSpectatorMode && typeof player !== 'undefined' && player && this.lastPlayerPos) {
            if (window.ItemSystem && window.ItemSystem.isOnNet && captureTargetPos) {
                const deltaPos = player.position.clone().sub(this.lastPlayerPos);
                deltaPos.y = 0; 
                if (deltaPos.lengthSq() > 0) {
                    player.position.x -= deltaPos.x;
                    player.position.z -= deltaPos.z;
                }
                
                const dx = captureTargetPos.x - player.position.x;
                const dz = captureTargetPos.z - player.position.z;
                
                player.position.x += dx * 10.0 * delta;
                player.position.z += dz * 10.0 * delta;
            }
            this.lastPlayerPos.copy(player.position);
        }

        // ネットに捕まった瞬間・解けた瞬間の効果音
        const nowOnNet = !!(window.ItemSystem && window.ItemSystem.isOnNet);
        if (nowOnNet && !this._sfxWasOnNet) if (window.SFX) window.SFX.play('netCaught');
        else if (!nowOnNet && this._sfxWasOnNet) if (window.SFX) window.SFX.play('netFree');
        this._sfxWasOnNet = nowOnNet;
    }
};

// 初期化は item_system.js の window.initItemSystem() から呼ばれる（setTimeout廃止）



;

// =====================================
// [merged] multiplayer.js
// =====================================
// =========================================================
// multiplayer.js
// メンバーリストUIの生成とマルチプレイ管理
// ★ 途中入室者向けの「マップ同期レイヤー」のタイムアウト制御を強化
// ★ 同期完了までの間、画面を覆ってマップを見せない処理を追加
// ★ ラグ補償（速度計算・予測位置・位置履歴の保存）を追加
// ★ Y方向は空中のみ速度+重力で予測し、地面高さ(gy)で下限を切ってめり込みを防ぐ
// ★ 位置送信の速度に上限・dt下限・テレポート/長時間停止時のリセットを追加
// ★ 受信例外をログ化し、type検証・未知ユーザーの仮登録・scene未生成時の保留を追加
// ★ pos_req応答でフィールドアイテムに加え既存ネットも途中入室者へ同期する
// =========================================================

window.MultiplayerManager = {
    otherPlayers: {},
    lastSentPos: { x: 0, y: 0, z: 0 },
    lastSendTime: 0,
    sendInterval: 100,
    _hasSentPos: false,

    // scene未生成・未登録ユーザーの受信を捨てずに保留する置き場
    pendingPlayers: {},   // userId -> user情報（scene生成後にaddPlayer）
    pendingMoves: {},     // userId -> 最新のmoveデータ
    pendingSpectator: {}, // userId -> isSpectator
    _lastSpectatorMode: null,
    
    // 途中入室用同期レイヤー
    syncOverlay: null,
    isSyncing: false,
    syncTimeout: null,
    _lastResyncAt: 0,
    _resyncListenerAdded: false,

    // アプリ非アクティブから戻った時に絶対座標で再同期する。
    // 非アクティブ中はタイマーや描画が止まり、移動メッセージを取りこぼすため、
    // 復帰時に自分の位置を送り直し、相手の位置も要求し直す。
    // (バックグラウンド移行で退室扱いになる既存仕様は変えない)
    resyncPositions: function() {
        const now = Date.now();
        if (now - this._lastResyncAt < 1000) return;
        this._lastResyncAt = now;
        const gs = window.GameState || {};
        if (!gs.currentRoomId && !gs.isExternal) return; // ローカルでは何もしない
        this.forceSendPos();
        this.requestPositions();
    },

    initUI: function() {
        if (!this._resyncListenerAdded) {
            this._resyncListenerAdded = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') this.resyncPositions();
            });
            window.addEventListener('focus', () => this.resyncPositions());
            window.addEventListener('pageshow', () => this.resyncPositions());
        }
        const style = document.createElement('style');
        style.innerHTML = `
            #member-btn { position: absolute; bottom: 210px; right: -2px; padding: 6px 10px 6px 14px; background-color: #fce4b2; border: 2px solid #000; border-radius: 20px 0 0 20px; display: flex; justify-content: center; align-items: center; color: #000; font-size: 13px; font-weight: bold; font-family: sans-serif; box-shadow: -2px 4px 10px rgba(0,0,0,0.2); pointer-events: auto; cursor: pointer; z-index: 100; }
            #member-btn:active { transform: scale(0.95); transform-origin: right center; }

            #member-window { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 85%; max-width: 350px; height: 60%; max-height: 400px; background: rgba(20, 20, 30, 0.95); border: 3px solid rgba(255, 255, 255, 0.8); border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.7); display: none; flex-direction: column; z-index: 1000; pointer-events: auto; }
            .member-header { display: flex; justify-content: space-between; align-items: center; padding: 10px 15px; border-bottom: 2px solid rgba(255,255,255,0.2); font-size: 16px; font-weight: bold; color: white; font-family: sans-serif; }
            .member-close-btn { background: none; border: none; color: white; font-size: 16px; cursor: pointer; padding: 5px; }
            .member-list { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 10px; }
            .member-item { display: flex; align-items: center; background: rgba(255,255,255,0.1); padding: 8px; border-radius: 8px; }
            .member-icon { width: 40px; height: 40px; border-radius: 50%; background: #ccc; margin-right: 15px; background-size: cover; background-position: center; border: 2px solid rgba(255,255,255,0.5); display: flex; justify-content: center; align-items: center; font-size: 20px; flex-shrink: 0; }
            .member-name { color: white; font-size: 14px; font-weight: bold; font-family: sans-serif; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .member-status { font-size: 12px; font-weight: bold; padding-left: 10px; white-space: nowrap; text-align: right; }
        `;
        document.head.appendChild(style);

        const uiLayer = document.getElementById('ui-layer');
        if (!uiLayer) return;

        const preventTouch = (e) => e.stopPropagation();

        const memberBtn = document.createElement('div');
        memberBtn.id = 'member-btn';
        memberBtn.innerText = 'メンバーリスト';
        uiLayer.appendChild(memberBtn);

        const memberWindow = document.createElement('div');
        memberWindow.id = 'member-window';
        
        memberWindow.innerHTML = `
            <div id="member-room-info" style="padding: 10px 15px 0 15px; display: flex; justify-content: space-between; align-items: center; font-size: 14px; font-weight: bold; color: #00ffff; font-family: sans-serif;">
                <span>入室コード: <span id="member-room-id-text">----</span></span>
                <button id="member-room-id-copy" style="background: #4CAF50; color: white; border: none; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;">コピー</button>
            </div>
            <div id="member-invite-info" style="padding: 8px 15px 0 15px; font-family: sans-serif;">
                <div style="display: flex; justify-content: space-between; align-items: center; font-size: 13px; font-weight: bold; color: #ffcc00;">
                    <span>Android用招待アドレス</span>
                    <button id="member-invite-copy" style="background: #4CAF50; color: white; border: none; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;">アドレスをコピー</button>
                </div>
                <div id="member-invite-status" style="font-size: 11px; color: #aaa; margin-top: 4px; word-break: break-all;">開くと名前とアイコンを決めて、この部屋へ自動で入室できます。</div>
            </div>
            <div class="member-header"><span>ルームメンバー</span><button class="member-close-btn" id="member-close-btn">❌</button></div>
            <div class="member-list" id="member-list-content"></div>
        `;
        uiLayer.appendChild(memberWindow);

        const copyBtn = memberWindow.querySelector('#member-room-id-copy');
        copyBtn.addEventListener('click', () => {
            const roomId = window.GameState ? window.GameState.currentRoomId : '';
            if (!roomId || window.GameState.isLocalMode) return;
            const joinCode = window.__joinCode4 || (window.RoomCode ? window.RoomCode.encode(roomId) : null);

            const textArea = document.createElement("textarea");
            textArea.value = joinCode || roomId;
            textArea.style.position = "fixed";
            textArea.style.left = "-9999px";
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            
            try {
                document.execCommand('copy');
                copyBtn.innerText = "コピー完了!";
                copyBtn.style.background = "#ffaa00";
                copyBtn.style.color = "#000";
                setTimeout(() => {
                    copyBtn.innerText = "コピー";
                    copyBtn.style.background = "#4CAF50";
                    copyBtn.style.color = "white";
                }, 2000);
            } catch (err) {
                console.error("コピー失敗", err);
            }
            document.body.removeChild(textArea);
        });

        // 招待アドレス(末尾にルームID)のコピー。ページ遷移は起こさない。
        const inviteCopyBtn = memberWindow.querySelector('#member-invite-copy');
        inviteCopyBtn.addEventListener('click', () => {
            const statusEl = document.getElementById('member-invite-status');
            const roomId = window.GameState ? window.GameState.currentRoomId : '';
            const inviteUrl = (roomId && !window.GameState.isLocalMode && typeof window.buildInviteUrl === 'function')
                ? window.buildInviteUrl(roomId) : null;
            if (!inviteUrl) {
                if (statusEl) statusEl.innerText = 'この部屋ではAndroid用招待アドレスを作れません。';
                return;
            }
            const showResult = (ok) => {
                inviteCopyBtn.innerText = ok ? "コピー完了!" : "コピー失敗";
                inviteCopyBtn.style.background = ok ? "#ffaa00" : "#cc4444";
                inviteCopyBtn.style.color = ok ? "#000" : "white";
                if (statusEl) {
                    statusEl.innerText = ok
                        ? 'コピーしました: ' + inviteUrl
                        : 'コピーできませんでした。アドレスを手で写してください: ' + inviteUrl;
                }
                setTimeout(() => {
                    inviteCopyBtn.innerText = "アドレスをコピー";
                    inviteCopyBtn.style.background = "#4CAF50";
                    inviteCopyBtn.style.color = "white";
                }, 2000);
            };
            const fallbackCopy = () => {
                const textArea = document.createElement("textarea");
                textArea.value = inviteUrl;
                textArea.style.position = "fixed";
                textArea.style.left = "-9999px";
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                let ok = false;
                try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
                document.body.removeChild(textArea);
                showResult(ok);
            };
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(inviteUrl).then(() => showResult(true), fallbackCopy);
            } else {
                fallbackCopy();
            }
        });

        window.updateMemberList = function() {
            const listEl = document.getElementById('member-list-content');
            if (!listEl) return;
            listEl.innerHTML = '';

            let allUsers = [];
            
            const myId = (window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local';

            if (window.GameState && window.GameState.userInfo) {
                allUsers.push({
                    user_id: window.GameState.userInfo.user_id,
                    user_name: window.GameState.userInfo.user_name || window.GameState.userInfo.name || "Player",
                    portrait: window.GameState.userInfo.portrait || window.GameState.userInfo.portait || "",
                    emojiIcon: window.GameState.userInfo.icon || ""
                });
            } else {
                allUsers.push({ user_id: 'local', user_name: "テストプレイヤー (あなた)", portrait: "" });
            }

            if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
                for (let id in window.MultiplayerManager.otherPlayers) {
                    let op = window.MultiplayerManager.otherPlayers[id];
                    allUsers.push({
                        user_id: id,
                        user_name: op.name || "Player",
                        portrait: op.icon || "",
                        emojiIcon: op.emojiIcon || ""
                    });
                }
            }

            allUsers.forEach(user => {
                const item = document.createElement('div');
                item.className = 'member-item';
                
                item.style.cursor = 'pointer';
                item.addEventListener('click', () => {
                    const uidStr = String(user.user_id);
                    if (uidStr === 'local') return; 
                    
                    const uid = Number(user.user_id);
                    if (!uid || isNaN(uid)) return;

                    const webUrl = "https://www.gravity.place/user/" + uid;
                    const paramObj = { uid: uid, selectedIndex: 0, web_url: webUrl, s: "web", b: "user" };
                    const innerUrl = "usercenter?0=" + encodeURIComponent(JSON.stringify(paramObj));
                    const deepLink = "slme://internal?type=5&ani=1&url=" + encodeURIComponent(innerUrl);

                    try {
                        window.top.location.href = deepLink;
                    } catch (e) {
                        let i = document.createElement('iframe');
                        i.style.cssText = 'position:absolute;width:0;height:0;opacity:0';
                        i.src = deepLink;
                        document.body.appendChild(i);
                        setTimeout(function() { i.remove(); }, 5000);
                    }
                });
                
                const icon = document.createElement('div');
                icon.className = 'member-icon';
                const avatarUrl = user.portrait || user.portait;
                if (avatarUrl) {
                    icon.style.backgroundImage = `url(${avatarUrl})`;
                } else if (user.emojiIcon) {
                    icon.style.backgroundColor = '#fff3c4';
                    icon.innerText = user.emojiIcon;
                } else {
                    icon.style.backgroundColor = '#ffaa00';
                    icon.innerText = '👤';
                }
                
                const name = document.createElement('div');
                name.className = 'member-name';
                name.innerText = user.user_name || user.name || "Player";
                
                const statusEl = document.createElement('div');
                statusEl.className = 'member-status';
                statusEl.style.color = '#aaa';
                
                if (window.MinigameManager) {
                    const state = window.MinigameManager.state;
                    const uidStr = String(user.user_id);
                    
                    if (state === 'PROPOSING') {
                        let vote = null;
                        if (window.MinigameManager.currentProposal && window.MinigameManager.currentProposal.votes) {
                            if (window.MinigameManager.currentProposal.votes[uidStr] !== undefined) {
                                vote = window.MinigameManager.currentProposal.votes[uidStr];
                            }
                        }
                        if (uidStr === 'local' && vote === null && window.MinigameManager.myVote !== null) {
                            vote = window.MinigameManager.myVote;
                        }

                        if (vote === true) {
                            statusEl.innerText = '参加';
                            statusEl.style.color = '#00ff00';
                        } else if (vote === false) {
                            statusEl.innerText = '不参加';
                            statusEl.style.color = '#ff4444';
                        } else {
                            statusEl.innerText = '考え中...';
                            statusEl.style.color = '#ffcc00';
                        }
                    } else if (state === 'PLAYING' || state === 'RESULT') {
                        let isParticipating = false;
                        let isRetired = false;
                        let currentScoreText = "スコア取得中...";
                        
                        if (window.MinigameManager.resultData) {
                            const rd = window.MinigameManager.resultData.find(d => String(d.id) === uidStr);
                            if (rd) {
                                isParticipating = true;
                                isRetired = rd.isRetired;
                                if (rd.currentScoreText) currentScoreText = rd.currentScoreText;
                            }
                        }

                        if (isParticipating) {
                            if (isRetired) {
                                statusEl.innerText = 'リタイア';
                                statusEl.style.color = '#ff4444';
                            } else {
                                statusEl.id = 'member-score-' + uidStr; 
                                statusEl.innerText = currentScoreText;
                                statusEl.style.color = '#00ffff';
                            }
                        } else {
                            statusEl.innerText = '観戦中';
                        }
                    }
                }

                item.appendChild(icon);
                item.appendChild(name);
                item.appendChild(statusEl);
                listEl.appendChild(item);
            });
        };

        let lastScoreRequestTime = 0;

        memberBtn.addEventListener('click', () => { 
            const roomInfoArea = document.getElementById('member-room-info');
            const inviteInfoArea = document.getElementById('member-invite-info');
            const roomIdText = document.getElementById('member-room-id-text');
            if (window.GameState && window.GameState.currentRoomId && !window.GameState.isLocalMode) {
                const joinCode = window.__joinCode4 || (window.RoomCode ? window.RoomCode.encode(window.GameState.currentRoomId) : null);
                roomIdText.innerText = joinCode || window.GameState.currentRoomId;
                roomInfoArea.style.display = 'flex';
                if (inviteInfoArea) inviteInfoArea.style.display = '';
            } else {
                roomInfoArea.style.display = 'none';
                if (inviteInfoArea) inviteInfoArea.style.display = 'none';
            }
            
            window.updateMemberList(); 
            memberWindow.style.display = 'flex'; 

            if (window.MinigameManager && window.MinigameManager.state === 'PLAYING') {
                const now = Date.now();
                if (now - lastScoreRequestTime > 3000) { 
                    lastScoreRequestTime = now;
                    if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                        window.MultiplayerManager.sendData({ type: 'mg_request_score' });
                        if (typeof window.MinigameManager.replyMyScore === 'function') {
                            window.MinigameManager.replyMyScore(); 
                        }
                    }
                }
            }
        });

        memberBtn.addEventListener('mousedown', preventTouch);
        memberBtn.addEventListener('touchstart', preventTouch, {passive: false});

        memberWindow.querySelector('#member-close-btn').addEventListener('click', () => { memberWindow.style.display = 'none'; });
        memberWindow.addEventListener('mousedown', preventTouch);
        memberWindow.addEventListener('touchstart', preventTouch, {passive: false});
    },

    // ★ 途中入室用オーバーレイの表示と同期開始
    startSync: function() {
        if (this.isSyncing) return;
        this.isSyncing = true;
        
        this.syncOverlay = document.createElement('div');
        this.syncOverlay.id = 'room-sync-overlay';
        this.syncOverlay.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background: #000; z-index:999999; display:flex; flex-direction:column; align-items:center; justify-content:center; color:#fff; font-family:sans-serif; transition: opacity 0.5s ease;';
        this.syncOverlay.innerHTML = '<div style="font-size:24px; font-weight:bold; color:#00ffff; margin-bottom: 20px;">ルーム情報を同期中...</div><div class="loader-spinner" style="width: 50px; height: 50px; border: 5px solid #333; border-top: 5px solid #00ffff; border-radius: 50%; animation: spin 1s linear infinite;"></div><style>@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }</style>';
        document.body.appendChild(this.syncOverlay);
        
        this.requestPositions(); // 他プレイヤーに状況を要求
        
        // 3秒経過しても誰も答えてくれなかったら強制的に初期マップで開始
        this.syncTimeout = setTimeout(() => {
            if (this.isSyncing) {
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#aaaaaa;">同期応答がありませんでした。標準マップで開始します。</span>', 'sys');
                if (window.MapManager) window.MapManager.setupInitialMap('default');
                this.hideSyncOverlay();
            }
        }, 3000);
    },

    hideSyncOverlay: function() {
        if (!this.isSyncing) return;
        this.isSyncing = false;
        if (this.syncTimeout) clearTimeout(this.syncTimeout);
        
        if (this.syncOverlay) {
            this.syncOverlay.style.opacity = '0';
            setTimeout(() => {
                if (this.syncOverlay && this.syncOverlay.parentNode) {
                    this.syncOverlay.parentNode.removeChild(this.syncOverlay);
                }
                this.syncOverlay = null;
            }, 500);
        }
        
        // 同期が完了してマップが生成されたら自分の位置情報を送信開始
        setTimeout(() => { this.forceSendPos(); }, 500);
    },

    sendData: function(data) {
        if (typeof window.sendMultiplayerMessage === 'function') {
            window.sendMultiplayerMessage(data);
        }
    },
    
    requestPositions: function() {
        this.sendData({ type: 'pos_req' });
    },
    
    forceSendPos: function() {
        if (typeof player === 'undefined' || !player || this.isSyncing) return;
        if (window.isSpectatorMode) return;
        if (!isFinite(player.position.x) || !isFinite(player.position.y) || !isFinite(player.position.z)) return;

        const nowTime = Date.now();
        const perfNow = performance.now(); // 速度計算用に現在時間を取得
        player.lastMoveTime = nowTime;

        // 前回送信位置からの速度を計算 (msあたりの移動量、X/Zのみ。Yは予測しない)
        let vx = 0;
        let vz = 0;
        const dtRaw = perfNow - this.lastSendTime;
        const dx = player.position.x - this.lastSentPos.x;
        const dz = player.position.z - this.lastSentPos.z;
        const distXZ = Math.hypot(dx, dz);

        // 初回・テレポート級の移動・長時間停止後は速度0で基準位置だけリセットする
        // （リスポーンや観戦復帰の瞬間移動を高速移動として予測させない）
        if (this._hasSentPos && dtRaw > 0 && dtRaw <= 1000 && distXZ <= 30) {
            // 連打でdtが極端に小さいと速度が暴れるため下限を設ける
            const dt = Math.max(dtRaw, 50);
            vx = dx / dt;
            vz = dz / dt;

            // 速度が極端に小さい場合は0とする（停止時の不要な予測移動を抑える）
            if (Math.abs(vx) < 0.0005) vx = 0;
            if (Math.abs(vz) < 0.0005) vz = 0;

            // 上限: 通常移動16u/s・爆弾ノックバック初期200u/sを踏まえ0.2/ms(=200u/s)で頭打ち
            const speed = Math.hypot(vx, vz);
            const maxSpeed = 0.2;
            if (speed > maxSpeed) {
                vx = vx / speed * maxSpeed;
                vz = vz / speed * maxSpeed;
            }
        }

        this.sendData({
            type: 'move',
            x: player.position.x,
            y: player.position.y,
            z: player.position.z,
            qx: player.quaternion.x,
            qy: player.quaternion.y,
            qz: player.quaternion.z,
            qw: player.quaternion.w,
            vx: vx, // X方向の速度
            vz: vz, // Z方向の速度
            // 上下速度と空中フラグ。受信側がジャンプの上昇・落下を予測して
            // 頂点が遅れて潰れて見えないようにする(旧クライアントは無視する)。
            vy: (typeof verticalVelocity !== 'undefined' && isFinite(verticalVelocity)) ? verticalVelocity : 0,
            air: (typeof isJumping !== 'undefined') ? !!isJumping : false,
            // 足下の地面の高さ。落下予測が地面を突き抜けないよう受信側で下限に使う。
            gy: (typeof window.__lastGroundY === 'number' && isFinite(window.__lastGroundY)) ? window.__lastGroundY : player.position.y,
            timestamp: nowTime
        });

        this.lastSentPos.x = player.position.x;
        this.lastSentPos.y = player.position.y;
        this.lastSentPos.z = player.position.z;
        this.lastSendTime = perfNow;
        this._hasSentPos = true;
    },

    update: function(delta) {
        // 観戦状態の遷移を他クライアントへ通知する。ミニゲーム側は enter/exitSpectatorMode
        // でも送るが、デバッグマップ等の直接代入では送られず、凍結したメッシュが
        // ネットを発動させる等の幽霊判定になるため、ここでも拾う（重複送信は冪等）。
        const spectatorNow = !!window.isSpectatorMode;
        if (this._lastSpectatorMode === null) {
            this._lastSpectatorMode = spectatorNow;
        } else if (spectatorNow !== this._lastSpectatorMode) {
            this._lastSpectatorMode = spectatorNow;
            this.sendData({ type: 'mg_spectator', isSpectator: spectatorNow });
            if (!spectatorNow) this.forceSendPos();
        }

        // scene生成前に保留したプレイヤーがいればここで実体化する
        if (typeof scene !== 'undefined' && scene) this.flushPendingPlayers();
        if (typeof player === 'undefined' || !player || this.isSyncing) return;
        if (!isFinite(delta) || delta < 0) delta = 0;

        if (!window.isSpectatorMode) {
            const now = performance.now();
            const dist = Math.hypot(player.position.x - this.lastSentPos.x, player.position.z - this.lastSentPos.z);
            const yDiff = Math.abs(player.position.y - this.lastSentPos.y);
            
            if (now - this.lastSendTime > 2000) {
                // 静止中も2秒ごとに絶対座標を送り直す。アプリ非アクティブ中に
                // 最終位置のmoveが失われると、送信側が静止したままでは二度と
                // 送られず、相手画面でズレた位置に残り続けてしまうため。
                this.forceSendPos();
            } else if (dist > 0.05 || yDiff > 0.05) {
                // 空中(ジャンプ・落下)は上下の動きが速いので送信間隔を半分にする。
                // 100ms間隔だと頂点付近のサンプルが少なく、相手画面で緩慢に見える。
                const airborne = (typeof isJumping !== 'undefined' && isJumping);
                const interval = airborne ? Math.min(this.sendInterval, 50) : this.sendInterval;
                if (now - this.lastSendTime > interval) {
                    this.forceSendPos();
                }
            }
        }

        const currentNow = Date.now(); // 位置履歴のタイムスタンプ用

        for (const id in this.otherPlayers) {
            const p = this.otherPlayers[id];
            if (p.mesh && p.targetPos && p.hasReceivedFirstPos !== false) {
                // 表示位置と目標位置が大きく離れていたら補間せず合わせる。
                // 非アクティブ中に取りこぼした移動やリスポーンで、ズレた位置から
                // ゆっくり追いかける見え方になるのを防ぐ。
                if (p.mesh.position.distanceTo(p.targetPos) > 12) {
                    p.mesh.position.copy(p.targetPos);
                    if (p.targetQuat) p.mesh.quaternion.copy(p.targetQuat);
                }
                const prevY = p.mesh.position.y;
                p.mesh.position.lerp(p.targetPos, Math.min(1, 15 * delta));
                // 空中の上下だけは速く寄せる。水平の滑らかさは従来のまま。
                const yRate = p.remoteAir ? 25 : 15;
                p.mesh.position.y = prevY + (p.targetPos.y - prevY) * Math.min(1, yRate * delta);
                if (p.targetQuat) {
                    p.mesh.quaternion.slerp(p.targetQuat, Math.min(1, 12 * delta));
                }
                
                if (p.mesh.chatTimer > 0) {
                    p.mesh.chatTimer -= delta;
                    if (p.mesh.chatTimer <= 0 && p.mesh.chatSprite) {
                        p.mesh.remove(p.mesh.chatSprite);
                        if (p.mesh.chatSprite.material.map) p.mesh.chatSprite.material.map.dispose();
                        p.mesh.chatSprite.material.dispose();
                        p.mesh.chatSprite = null;
                    }
                }

                // ★ 変更: 位置履歴の保存 (実際に表示されている座標 p.mesh.position を保存する)
                if (!Array.isArray(p.positionHistory)) p.positionHistory = [];
                p.positionHistory.push({
                    x: p.mesh.position.x,
                    y: p.mesh.position.y,
                    z: p.mesh.position.z,
                    timestamp: currentNow
                });

                // 200ms以上経過した古いデータを削除
                while (p.positionHistory.length > 0 && currentNow - p.positionHistory[0].timestamp > 200) {
                    p.positionHistory.shift();
                }
            }
        }
    },
    
    handleMessage: function(payload) {
        try {
            this._handleMessage(payload);
        } catch (e) {
            // 例外を握り潰さず、どのメッセージで起きたか分かる形で残す
            console.error('[Multiplayer] handleMessage error:', payload && payload.type, e);
        }
    },

    _handleMessage: function(payload) {
        if (!payload || typeof payload.type !== 'string') {
            console.warn('[Multiplayer] invalid payload:', payload);
            return;
        }
        const type = payload.type;
        const data = payload.data;
        if (!data || typeof data !== 'object') {
            console.warn('[Multiplayer] invalid data for type:', type);
            return;
        }

        if (type === 'aitools_game_joinroom') {
            if (data.user_id == null) return;
            this.addPlayer(data);
            const userName = data.user_name || data.name || '誰か';
            if (typeof window.addLog === 'function') {
                window.addLog(`<span style="color:#aaffaa;">[入室] ${userName} が参加しました。</span>`, 'sys');
            }
            this.forceSendPos();

            if (window.MapManager && typeof window.MapManager.handlePlayerJoin === 'function') {
                window.MapManager.handlePlayerJoin(data.user_id);
            }

        } else if (type === 'aitools_game_exitroom') {
            if (data.user_id == null) return;
            const userName = data.user_name || data.name || '誰か';
            if (typeof window.addLog === 'function') {
                window.addLog(`<span style="color:#ffaaaa;">[退室] ${userName} が退出しました。</span>`, 'sys');
            }
            this.removePlayer(data);

            if (window.MinigameManager && typeof window.MinigameManager.handlePlayerExit === 'function') {
                window.MinigameManager.handlePlayerExit(data.user_id);
            }
            if (window.MapManager && typeof window.MapManager.handlePlayerExit === 'function') {
                window.MapManager.handlePlayerExit(data.user_id);
            }

        } else if (type === 'aitools_game_sendmsg') {
            let msgData;
            try {
                msgData = JSON.parse(data.msg_data);
            } catch (e) {
                console.warn('[Multiplayer] failed to parse msg_data:', e);
                return;
            }
            if (!msgData || typeof msgData.type !== 'string') {
                console.warn('[Multiplayer] invalid msgData:', msgData);
                return;
            }

            // ★ map_sync_current 等は map_manager 内で受け取り、そこから hideSyncOverlay を呼ぶためここではスルー

            if (msgData.type === 'move') {
                if (data.user_id != null) this.updatePlayerPos(data.user_id, msgData);
            } else if (msgData.type === 'pos_req') {
                this.forceSendPos();

                if (window.ItemSystem && window.ItemSystem.fieldItems) {
                    for (let id in window.ItemSystem.fieldItems) {
                        let itemMesh = window.ItemSystem.fieldItems[id];
                        if (!itemMesh || !itemMesh.position) continue;
                        const baseY = (itemMesh.userData && isFinite(itemMesh.userData.baseY))
                            ? itemMesh.userData.baseY : itemMesh.position.y;
                        this.sendData({
                            type: 'item_spawn',
                            id: id,
                            pos: { x: itemMesh.position.x, y: baseY, z: itemMesh.position.z }
                        });
                    }
                }

                // 既存ネットも途中入室者へ同期する（netIdで受信側が重複を弾くため
                // 全員が応答しても二重配置にならない）。発動状態と残り時間も渡す。
                if (window.ItemEffects && Array.isArray(window.ItemEffects.activeNets)) {
                    for (let net of window.ItemEffects.activeNets) {
                        if (!net || !net.mesh) continue;
                        const pos = net.placedPos || net.mesh.position;
                        this.sendData({
                            type: 'item_net',
                            pos: { x: pos.x, y: pos.y, z: pos.z },
                            ownerId: net.ownerId,
                            netId: net.netId,
                            isTriggered: !!net.isTriggered,
                            timer: net.timer,
                            timeSincePlaced: net.timeSincePlaced
                        });
                    }
                }

                if (window.isSpectatorMode) {
                    this.sendData({ type: 'mg_spectator', isSpectator: true });
                }

                // 現在のマップ情報を確実に送る
                if (window.MapManager) {
                    this.sendData({
                        type: 'map_sync_current',
                        mapId: window.MapManager.currentMapId
                    });
                }

                if (window.MinigameManager && window.MinigameManager.state !== 'IDLE' && window.MinigameManager.currentProposal) {
                    const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
                    if (String(window.MinigameManager.currentProposal.proposerId) === myId) {
                        this.sendData({
                            type: 'mg_sync_state',
                            state: window.MinigameManager.state,
                            targetStartTime: window.MinigameManager.targetStartTime,
                            targetEndTime: window.MinigameManager.targetEndTime,
                            proposal: window.MinigameManager.currentProposal,
                            votes: window.MinigameManager.currentProposal.votes
                        });
                    }

                    if (window.MinigameManager.state === 'PLAYING') {
                        if (typeof window.MinigameManager.replyMyScore === 'function') {
                            window.MinigameManager.replyMyScore();
                        }
                    }
                }
            } else if (msgData.type === 'mg_spectator') {
                if (data.user_id == null) return;
                const uid = String(data.user_id);
                const p = this.otherPlayers[uid];
                if (p) {
                    p.isSpectator = !!msgData.isSpectator;
                    if (p.mesh) p.mesh.visible = !msgData.isSpectator;
                } else {
                    // 未登録なら保留し、登録時に反映する
                    this.pendingSpectator[uid] = !!msgData.isSpectator;
                }
                if (window.MinigameManager && typeof window.MinigameManager.checkAllSpectators === 'function') {
                    window.MinigameManager.checkAllSpectators();
                }
            } else if (msgData.type === 'chat') {
                if (window.SFX) window.SFX.play('chat');
                if (typeof window.addLog === 'function') {
                    window.addLog(`<span style="color:#ffaa00;">${msgData.senderName}:</span> ${msgData.text}`, 'chat');
                }
                const p = data.user_id == null ? null : this.otherPlayers[String(data.user_id)];
                if (p && p.mesh && typeof window.showChatBubble === 'function') {
                    window.showChatBubble(p.mesh, msgData.text);
                }
            } else if (msgData.type.startsWith('item_')) {
                if (window.ItemSystem) {
                    window.ItemSystem.handleNetworkMessage(msgData, data.user_id);
                }
            } else if (msgData.type.startsWith('map_')) {
                if (window.MapManager) {
                    window.MapManager.handleNetworkMessage(msgData);
                }
            } else if (msgData.type.startsWith('mg_')) {
                if (window.MinigameManager) {
                    window.MinigameManager.handleNetworkMessage(msgData);
                }
            } else {
                console.warn('[Multiplayer] unknown msg type:', msgData.type);
            }
        }
    },

    flushPendingPlayers: function() {
        if (typeof scene === 'undefined' || !scene) return;
        const pending = this.pendingPlayers;
        this.pendingPlayers = {};
        for (let uid in pending) {
            this.addPlayer(pending[uid]);
        }
    },

    addPlayer: function(user) {
        if (!user || user.user_id == null) return;
        const uid = String(user.user_id);
        if (window.GameState && window.GameState.userInfo && uid === String(window.GameState.userInfo.user_id)) return;

        // scene未生成なら捨てずに保留し、生成後（update/initExistingPlayers）に実体化する
        if (typeof scene === 'undefined' || !scene || typeof THREE === 'undefined') {
            this.pendingPlayers[uid] = user;
            return;
        }

        const existing = this.otherPlayers[uid];
        if (existing) {
            // 仮登録（move先行）だった場合や、後から名前・アイコンが
            // 届いて変わった場合は、本物の情報でメッシュを作り直す
            const incomingName = user.user_name || user.name || "";
            const incomingPortrait = user.portrait || user.portait || "";
            const incomingEmoji = user.icon || "";
            const infoChanged = (incomingName && incomingName !== existing.name) ||
                (incomingPortrait && incomingPortrait !== existing.icon) ||
                (incomingEmoji && incomingEmoji !== existing.emojiIcon);
            if ((existing.isProvisional && (incomingName || incomingPortrait || incomingEmoji)) || infoChanged) {
                existing.name = incomingName || existing.name;
                existing.icon = incomingPortrait || existing.icon;
                existing.emojiIcon = incomingEmoji || existing.emojiIcon || "";
                const oldMesh = existing.mesh;
                const newMesh = this.createPlayerMesh({
                    user_name: existing.name,
                    portrait: existing.icon,
                    icon: existing.emojiIcon
                });
                if (oldMesh) {
                    newMesh.position.copy(oldMesh.position);
                    newMesh.quaternion.copy(oldMesh.quaternion);
                    newMesh.visible = oldMesh.visible;
                    if (oldMesh.chatSprite) {
                        const chatSprite = oldMesh.chatSprite;
                        oldMesh.remove(chatSprite);
                        oldMesh.chatSprite = null;
                        newMesh.add(chatSprite);
                        newMesh.chatSprite = chatSprite;
                        newMesh.chatTimer = oldMesh.chatTimer;
                    }
                    oldMesh.userData.removed = true;
                    scene.remove(oldMesh);
                    this._disposeObject(oldMesh);
                }
                scene.add(newMesh);
                existing.mesh = newMesh;
                existing.isProvisional = false;
            }
            return;
        }

        const mesh = this.createPlayerMesh(user);
        scene.add(mesh);

        const isSpectator = !!this.pendingSpectator[uid];
        delete this.pendingSpectator[uid];
        if (isSpectator) mesh.visible = false;

        this.otherPlayers[uid] = {
            id: user.user_id,
            name: user.user_name || user.name || "Player",
            icon: user.portrait || user.portait || "",
            emojiIcon: user.icon || "",
            mesh: mesh,
            targetPos: new THREE.Vector3(0, 20, 0),
            targetQuat: new THREE.Quaternion(),
            lastMoveTime: 0,
            hasReceivedFirstPos: false,
            isSpectator: isSpectator,
            isProvisional: !!user.isProvisional,
            positionHistory: [] // 位置履歴用配列を初期化
        };

        // 登録前に届いていた移動があれば即座に反映する
        if (this.pendingMoves[uid]) {
            const pendingMove = this.pendingMoves[uid];
            delete this.pendingMoves[uid];
            this.updatePlayerPos(uid, pendingMove);
        }
    },

    _disposeObject: function(obj) {
        if (!obj || typeof obj.traverse !== 'function') return;
        obj.traverse((child) => {
            if (child.geometry && typeof child.geometry.dispose === 'function') child.geometry.dispose();
            const materials = Array.isArray(child.material) ? child.material : (child.material ? [child.material] : []);
            materials.forEach((m) => {
                if (m.map && typeof m.map.dispose === 'function') m.map.dispose();
                if (typeof m.dispose === 'function') m.dispose();
            });
        });
    },

    removePlayer: function(user) {
        if (!user || user.user_id == null) return;
        const uid = String(user.user_id);
        delete this.pendingPlayers[uid];
        delete this.pendingMoves[uid];
        delete this.pendingSpectator[uid];
        const p = this.otherPlayers[uid];
        if (p) {
            if (p.mesh) {
                p.mesh.userData.removed = true; // アイコン読込完了後の差し替えを止める
                if (typeof scene !== 'undefined' && scene) scene.remove(p.mesh);
                this._disposeObject(p.mesh);
            }
            delete this.otherPlayers[uid];
        }
    },

    updatePlayerPos: function(userId, data) {
        if (userId == null || !data) return;
        if (!isFinite(data.x) || !isFinite(data.y) || !isFinite(data.z)) return;
        const uid = String(userId);
        if (window.GameState && window.GameState.userInfo && uid === String(window.GameState.userInfo.user_id)) return;

        let p = this.otherPlayers[uid];
        if (!p) {
            // 未登録ユーザーの移動は捨てず、仮登録（scene未生成なら保留）して反映する
            if (typeof scene !== 'undefined' && scene && typeof THREE !== 'undefined') {
                this.addPlayer({ user_id: userId, isProvisional: true });
                p = this.otherPlayers[uid];
            }
            if (!p) {
                this.pendingMoves[uid] = data;
                if (!this.pendingPlayers[uid]) {
                    this.pendingPlayers[uid] = { user_id: userId, isProvisional: true };
                }
                return;
            }
        }

        const timestamp = isFinite(data.timestamp) ? data.timestamp : Date.now();
        if (!p.lastMoveTime || timestamp >= p.lastMoveTime) {
            // ラグ補償 (予測位置の計算)
            // ※P2P環境の時計ズレを考慮し、latencyがマイナスにならないよう Math.max(0, ...) で補正
            const latency = Math.max(0, Date.now() - timestamp);
            // 非アクティブ中に溜まって遅れて届いた古いmoveは、速度予測をすると
            // 実際の現在位置からさらにズレる。古いものは予測せず絶対座標として扱う。
            const predictionTime = latency <= 300 ? Math.min(latency, 80) : 0;

            let vx = isFinite(data.vx) ? data.vx : 0;
            let vz = isFinite(data.vz) ? data.vz : 0;
            // 上下速度(単位/秒)。ジャンプ初速26.8・フライ時32程度を踏まえ頭打ちにする。
            let vy = isFinite(data.vy) ? Math.max(-50, Math.min(40, data.vy)) : 0;
            p.remoteAir = !!data.air && Math.abs(vy) > 0.5;
            // 送信側上限と同じ0.2/msで受信側も頭打ちにする（旧クライアント対策）
            const speed = Math.hypot(vx, vz);
            if (speed > 0.2) {
                vx = vx / speed * 0.2;
                vz = vz / speed * 0.2;
            }

            const predictedX = data.x + vx * predictionTime;
            const predictedZ = data.z + vz * predictionTime;
            // Y座標も空中では速度と重力で予測する。予測しないと、送信間隔と
            // 補間の遅れで頂点が遅れて低く潰れて見える(外部参加者で特に目立った)。
            // 地面の高さ(gy)が届いていれば、それより下へは予測しない。
            let predictedY = data.y;
            if (p.remoteAir) {
                const pt = predictionTime / 1000;
                const grav = (typeof gravity !== 'undefined' && isFinite(gravity)) ? gravity : -60.0;
                predictedY = data.y + vy * pt + 0.5 * grav * pt * pt;
                if (isFinite(data.gy)) predictedY = Math.max(predictedY, data.gy);
            }

            // targetPosに予測位置をセット (既存のlerpはここに向かう)
            p.targetPos.set(predictedX, predictedY, predictedZ);

            if (isFinite(data.qx) && isFinite(data.qy) && isFinite(data.qz) && isFinite(data.qw)) {
                p.targetQuat.set(data.qx, data.qy, data.qz, data.qw);
            }

            if (!p.hasReceivedFirstPos) {
                p.mesh.position.copy(p.targetPos);
                p.mesh.quaternion.copy(p.targetQuat);
                p.hasReceivedFirstPos = true;
            } else if (latency > 1000) {
                // 1秒以上遅れて届いた位置は、補間で追いかけずその場で合わせる
                p.mesh.position.copy(p.targetPos);
                if (p.targetQuat) p.mesh.quaternion.copy(p.targetQuat);
            }

            p.lastMoveTime = timestamp;
        }
    },

    createPlayerMesh: function(user) {
        const group = new THREE.Group();
        const baseGeo = new THREE.CylinderGeometry(playerRadius, playerRadius, 0.2, 32);
        const blackMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.7 });
        const baseMesh = new THREE.Mesh(baseGeo, blackMat);
        baseMesh.position.y = 0.1; 
        baseMesh.castShadow = true; 
        group.add(baseMesh);

        const topGeo = new THREE.CylinderGeometry(playerRadius, playerRadius, 0.2, 32);
        let iconTexture = null;
        if (typeof window.createIconTexture === 'function') iconTexture = window.createIconTexture(user.icon || '');
        const sideMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
        const topMat = new THREE.MeshStandardMaterial({ map: iconTexture, roughness: 0.7 });
        const bottomMat = new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.7 });
        const topMesh = new THREE.Mesh(topGeo, [sideMat, topMat, bottomMat]);
        topMesh.position.y = 0.3; 
        topMesh.castShadow = true; 
        group.add(topMesh);

        const avatarUrl = user.portrait || user.portait;
        if (avatarUrl) {
            const loader = new THREE.TextureLoader();
            loader.setCrossOrigin('anonymous');
            loader.load(avatarUrl, (loadedTexture) => {
                loadedTexture.center.set(0.5, 0.5);
                loadedTexture.rotation = -Math.PI / 2;
                if (group.userData.removed) return; // 退室済みメッシュには差し替えない
                if (typeof renderer !== 'undefined' && renderer) loadedTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
                loadedTexture.minFilter = THREE.LinearMipmapLinearFilter;
                loadedTexture.magFilter = THREE.LinearFilter;
                topMesh.material[1].map = loadedTexture;
                topMesh.material[1].needsUpdate = true;
            });
        }

        if (typeof window.createNameSprite === 'function') {
            const nameStr = (user.icon ? user.icon + ' ' : '') + (user.user_name || user.name || "Player");
            const nameSprite = window.createNameSprite(nameStr);
            group.add(nameSprite);
        }

        group.position.set(0, 20, 0);
        return group;
    },

    initExistingPlayers: function() {
        if (window.GameState && window.GameState.roomUsers) {
            window.GameState.roomUsers.forEach(user => {
                this.addPlayer(user);
            });
        }
        this.flushPendingPlayers();
    }
};

window.onMultiplayerMessage = function(payload) {
    if (window.MultiplayerManager) {
        window.MultiplayerManager.handleMessage(payload);
    }
};


;

// =====================================
// [merged] main.js
// =====================================
// =====================================
// main.js
// 水平Raycasterを用いた正確な壁・坂道判定と姿勢制御
// ★ マップ生成のタイミングを同期レイヤーの完了後、または一番最初の入室時に完全に分離しました
// =====================================

window.mapMesh = null; // グローバルなマップメッシュ参照
let raycaster = new THREE.Raycaster();
let downVector = new THREE.Vector3(0, -1, 0);

window.currentFacingAngle = 0; 

// ==========================================
// 本編用コンテキスト
// ==========================================
window.mainContext = {
    get player() { return player; },
    get scene() { return scene; },
    get camera() { return camera; },
    get moveVector() { return moveVector; },
    get isJumping() { return isJumping; },
    set isJumping(v) { isJumping = v; },
    get verticalVelocity() { return verticalVelocity; },
    set verticalVelocity(v) { verticalVelocity = v; },
    get cameraAngle() { return cameraAngle; },
    set cameraAngle(v) { cameraAngle = v; },
    get currentFacingAngle() { return window.currentFacingAngle; },
    set currentFacingAngle(v) { window.currentFacingAngle = v; },
    get cameraSliderValue() { return window.cameraSliderValue; },
    set cameraSliderValue(v) { window.cameraSliderValue = v; },
    get isCameraAuto() { return window.isCameraAuto; },
    get isSpectatorMode() { return window.isSpectatorMode; },
    isDemo: false
};

function getTerrainMeshes(ctx) {
    let meshes = [];
    if (!ctx || !ctx.scene) return meshes;
    ctx.scene.children.forEach(c => {
        if (c.visible) {
            if (c.userData && c.userData.isTerrain) {
                meshes.push(c);
            } else if (c.isGroup) {
                c.children.forEach(child => {
                    if (child.visible && child.userData && child.userData.isTerrain) {
                        meshes.push(child);
                    }
                });
            }
        }
    });
    return meshes;
}

window.initThreeJS = function() {
    if (window.__threeJSInitDone) return; // 二重初期化で canvas / リスナーが重ならないように
    window.__threeJSInitDone = true;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x87CEEB);
    scene.fog = new THREE.Fog(0x87CEEB, 20, 150);

    camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 1000);
    
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    document.body.appendChild(renderer.domElement);

    clock = new THREE.Clock();

    const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(30, 60, 30);
    dirLight.castShadow = true;
    const d = 60;
    dirLight.shadow.camera.left = -d; dirLight.shadow.camera.right = d;
    dirLight.shadow.camera.top = d; dirLight.shadow.camera.bottom = -d;
    dirLight.shadow.mapSize.width = 1024; dirLight.shadow.mapSize.height = 1024;
    scene.add(dirLight);

    initPlayer();
    
    // ★ 修正: ここでは即座にマップを作らず、入室順によって分岐させる
    if (window.MultiplayerManager) {
        window.MultiplayerManager.initExistingPlayers();
        
        // 自分以外に人がいれば「後から入室した」と判定
        const isLateJoin = Object.keys(window.MultiplayerManager.otherPlayers).length > 0;
        
        if (isLateJoin) {
            // 同期レイヤーを出し、マップを作らずに待機
            window.MultiplayerManager.startSync();
        } else {
            // 自分が最初の一人なら、フェードなしで即座に初期マップを作る
            if (window.MapManager && typeof window.MapManager.setupInitialMap === 'function') {
                window.MapManager.setupInitialMap('default');
            }
            setTimeout(() => {
                window.MultiplayerManager.requestPositions();
                window.MultiplayerManager.forceSendPos(); 
            }, 1000);
        }
    } else {
        // オフライン・エラー時は即座に初期マップを作る
        if (window.MapManager && typeof window.MapManager.setupInitialMap === 'function') {
            window.MapManager.setupInitialMap('default');
        }
    }

    window.addEventListener('keydown', (e) => {
        if (window.isSpectatorMode) {
            if (e.code === 'Space') window.specMoveUp = true;
            if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') window.specMoveDown = true;
        }
    });
    window.addEventListener('keyup', (e) => {
        if (window.isSpectatorMode) {
            if (e.code === 'Space') window.specMoveUp = false;
            if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') window.specMoveDown = false;
        }
    });

    updateCamera(true, 0.016);
    window.addEventListener('resize', onWindowResize);
};

window.onWindowResize = function() {
    if (!camera || !renderer) return;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
};

window.animate = function() {
    requestAnimationFrame(window.animate);
    
    // ★追加: 途中入室の同期画面中はキャラクター等を動かさず完全に停止させる
    if (window.MultiplayerManager && window.MultiplayerManager.isSyncing) {
        return;
    }
    
    if (!clock || !renderer || !scene || !camera) return;
    const rawDelta = clock.getDelta();
    const delta = Math.min(rawDelta, 0.05); 
    
    updatePlayer(delta);
    
    if (window.MultiplayerManager) {
        window.MultiplayerManager.update(delta);
    }

    if (window.MinigameManager && typeof window.MinigameManager.update === 'function') {
        window.MinigameManager.update(delta);
    }
    
    updateCamera(false, delta);
    renderer.render(scene, camera);
};

function getGroundInfo(terrainMeshes, playerPosition, pRadius, myStepHeight) {
    let currentGroundY = -100;
    let groundNormal = new THREE.Vector3(0, 1, 0);

    if (terrainMeshes.length > 0) {
        let rayHeight = 2.5; 
        let origin = new THREE.Vector3(playerPosition.x, playerPosition.y + rayHeight, playerPosition.z);
        raycaster.set(origin, downVector);
        let intersects = raycaster.intersectObjects(terrainMeshes, false);

        for (let i = 0; i < intersects.length; i++) {
            let hitNormal = intersects[i].face.normal.clone();
            let normalMatrix = new THREE.Matrix3().getNormalMatrix(intersects[i].object.matrixWorld);
            hitNormal.applyMatrix3(normalMatrix).normalize();

            if (hitNormal.y > 0.3) {
                if (intersects[i].point.y <= playerPosition.y + myStepHeight + 1.5) {
                    currentGroundY = intersects[i].point.y;
                    groundNormal.copy(hitNormal);
                    break;
                }
            }
        }
    }
    return { currentGroundY, groundNormal };
}

window.updatePlayer = function(delta, ctx = window.mainContext) {
    if (!ctx || !ctx.player) return;
    const rotationSpeed = 12;
    let pRadius = typeof playerRadius !== 'undefined' ? playerRadius : 1.2;
    let myStepHeight = typeof stepHeight !== 'undefined' ? stepHeight : 1.5;
    
    if (!ctx.isDemo && ctx.player && ctx.player.chatTimer > 0) {
        ctx.player.chatTimer -= delta;
        if (ctx.player.chatTimer <= 0 && ctx.player.chatSprite) {
            ctx.player.remove(ctx.player.chatSprite);
            if (ctx.player.chatSprite.material.map) ctx.player.chatSprite.material.map.dispose();
            ctx.player.chatSprite.material.dispose();
            ctx.player.chatSprite = null;
        }
    }

    let terrainMeshes = getTerrainMeshes(ctx);
    let groundInfo = getGroundInfo(terrainMeshes, ctx.player.position, pRadius, myStepHeight);
    let currentGroundY = groundInfo.currentGroundY;
    let groundNormal = groundInfo.groundNormal;

    let mX = 0, mZ = 0;

    if (ctx.moveVector.lengthSq() > 0.01) {
        const camForwardX = -Math.sin(ctx.cameraAngle), camForwardZ = -Math.cos(ctx.cameraAngle);
        const camRightX = Math.cos(ctx.cameraAngle), camRightZ = -Math.sin(ctx.cameraAngle);

        const moveDirX = camRightX * ctx.moveVector.x + camForwardX * (-ctx.moveVector.y);
        const moveDirZ = camRightZ * ctx.moveVector.x + camForwardZ * (-ctx.moveVector.y);
        const moveDirection = new THREE.Vector2(moveDirX, moveDirZ).normalize();
        const inputLength = Math.min(ctx.moveVector.length(), 1.0);
        
        let mSpeed = typeof moveSpeed !== 'undefined' ? moveSpeed : 16.0;
        mX = moveDirection.x * (inputLength * mSpeed) * delta;
        mZ = moveDirection.y * (inputLength * mSpeed) * delta;

        const targetRotationY = Math.atan2(moveDirection.x, moveDirection.y);
        ctx.currentFacingAngle = targetRotationY; 
        
        if (ctx.moveVector.y <= 0.2 && Math.abs(ctx.moveVector.x) > 0.05) {
            let targetCameraAngle = targetRotationY + Math.PI;
            let diff = targetCameraAngle - ctx.cameraAngle;
            while (diff < -Math.PI) diff += Math.PI * 2;
            while (diff > Math.PI) diff -= Math.PI * 2;
            ctx.cameraAngle += diff * 3.0 * delta;
        }
    }

    let isFalling = (ctx.isJumping && ctx.player.position.y > currentGroundY + 3.0);

    if (!ctx.isDemo && window.MultiplayerManager && !isFalling && !ctx.isSpectatorMode) {
        const others = window.MultiplayerManager.otherPlayers;
        for (let id in others) {
            let other = others[id];
            if (other.mesh && other.hasReceivedFirstPos !== false && !other.isSpectator) {
                let dx = ctx.player.position.x - other.mesh.position.x;
                let dz = ctx.player.position.z - other.mesh.position.z;
                let dy = ctx.player.position.y - other.mesh.position.y;
                
                let distXZ = Math.hypot(dx, dz);
                let combinedRadius = pRadius * 1.8; 
                
                if (distXZ < combinedRadius && dy > -0.2 && dy < 0.8) {
                    if (distXZ === 0) { 
                        dx = (Math.random() - 0.5) * 0.1;
                        dz = (Math.random() - 0.5) * 0.1;
                        distXZ = Math.hypot(dx, dz);
                    }
                    
                    let overlap = combinedRadius - distXZ;
                    
                    if (Math.abs(dy) < 0.4) {
                        mX += (dx / distXZ) * overlap * 0.5;
                        mZ += (dz / distXZ) * overlap * 0.5;
                    } else if (dy >= 0.4) {
                        let slideForce = overlap * 0.15; 
                        mX += (dx / distXZ) * slideForce;
                        mZ += (dz / distXZ) * slideForce;
                    }
                }
            }
        }
    }

    const nextX = ctx.player.position.x + mX;
    const nextZ = ctx.player.position.z + mZ;
    let margin = pRadius * 0.8; 
    let wallCheckY = ctx.player.position.y + myStepHeight * 0.8; 
    // 壁判定の上側もプレイヤー本体(上面0.4)の範囲内にする（天井近くの横移動が止まらないように）
    let headCheckY = ctx.player.position.y + 0.45;

    let canMoveX = true;
    if (Math.abs(mX) > 0.001 && terrainMeshes.length > 0) {
        let dirX = new THREE.Vector3(Math.sign(mX), 0, 0);
        let checkOrigins = [
            new THREE.Vector3(ctx.player.position.x, wallCheckY, ctx.player.position.z),
            new THREE.Vector3(ctx.player.position.x, headCheckY, ctx.player.position.z)
        ];

        for (let origin of checkOrigins) {
            raycaster.set(origin, dirX);
            let interX = raycaster.intersectObjects(terrainMeshes, false);
            if (interX.length > 0 && interX[0].distance < margin + Math.abs(mX)) {
                let normal = interX[0].face.normal.clone();
                let normalMatrix = new THREE.Matrix3().getNormalMatrix(interX[0].object.matrixWorld);
                normal.applyMatrix3(normalMatrix).normalize();
                
                if (normal.y < 0.6) {
                    canMoveX = false;
                    break;
                }
            }
        }
    }
    if (canMoveX) ctx.player.position.x = nextX;

    let canMoveZ = true;
    if (Math.abs(mZ) > 0.001 && terrainMeshes.length > 0) {
        let dirZ = new THREE.Vector3(0, 0, Math.sign(mZ));
        let checkOrigins = [
            new THREE.Vector3(ctx.player.position.x, wallCheckY, ctx.player.position.z),
            new THREE.Vector3(ctx.player.position.x, headCheckY, ctx.player.position.z)
        ];

        for (let origin of checkOrigins) {
            raycaster.set(origin, dirZ);
            let interZ = raycaster.intersectObjects(terrainMeshes, false);
            if (interZ.length > 0 && interZ[0].distance < margin + Math.abs(mZ)) {
                let normal = interZ[0].face.normal.clone();
                let normalMatrix = new THREE.Matrix3().getNormalMatrix(interZ[0].object.matrixWorld);
                normal.applyMatrix3(normalMatrix).normalize();
                
                if (normal.y < 0.6) {
                    canMoveZ = false;
                    break;
                }
            }
        }
    }
    if (canMoveZ) ctx.player.position.z = nextZ;

    groundInfo = getGroundInfo(terrainMeshes, ctx.player.position, pRadius, myStepHeight);
    currentGroundY = groundInfo.currentGroundY;
    groundNormal = groundInfo.groundNormal;
    if (!ctx.isDemo) window.__lastGroundY = currentGroundY;

    if (ctx.isSpectatorMode) {
        const flySpeed = 20.0;
        if (!ctx.isDemo && window.specMoveUp) ctx.player.position.y += flySpeed * delta;
        if (!ctx.isDemo && window.specMoveDown) ctx.player.position.y -= flySpeed * delta;
        
        if (ctx.player.position.y < -30) ctx.player.position.y = 20;

        ctx.verticalVelocity = 0; 
        ctx.isJumping = false; 
    } else {
        if (ctx.isJumping) {
            let grav = typeof gravity !== 'undefined' ? gravity : -60.0;
            ctx.verticalVelocity += grav * delta;
            
            // 天井判定: 接触する直前まで速度を落とさない。
            // 旧判定は頭上3.0（プレイヤー上面0.4の2.6上）で速度を0にしていたため、
            // 天井に触れていないのに不自然に止まって見えた。
            let ceilingY = null;
            if (ctx.verticalVelocity > 0 && terrainMeshes.length > 0) {
                const headOffset = 0.5; // プレイヤー上面(0.4)＋わずかな余裕
                let upRayOrigin = new THREE.Vector3(ctx.player.position.x, ctx.player.position.y + headOffset, ctx.player.position.z);
                let upRay = new THREE.Raycaster(upRayOrigin, new THREE.Vector3(0, 1, 0));
                let upHits = upRay.intersectObjects(terrainMeshes, false);
                if (upHits.length > 0) ceilingY = upHits[0].point.y - headOffset;
            }

            ctx.player.position.y += ctx.verticalVelocity * delta;
            if (ceilingY !== null && ctx.player.position.y >= ceilingY) {
                ctx.player.position.y = ceilingY;
                ctx.verticalVelocity = 0;
            }
            
            if (ctx.verticalVelocity < 0 && ctx.player.position.y <= currentGroundY) {
                if (!ctx.isDemo && window.SFX) window.SFX.play('land', { gain: Math.min(1, Math.max(0.25, -ctx.verticalVelocity / 45)) });
                ctx.player.position.y = currentGroundY; 
                ctx.isJumping = false; 
                ctx.verticalVelocity = 0;
                
                if (!ctx.isDemo && window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
                    window.MultiplayerManager.forceSendPos();
                }
            }
        } else {
            const groundGap = ctx.player.position.y - currentGroundY;
            if (groundGap > 1.2 && ctx.verticalVelocity <= 0) {
                ctx.isJumping = true;
                ctx.verticalVelocity = 0;
            } else if (currentGroundY > ctx.player.position.y) {
                // 登りは即座に地面へ合わせる。補間で遅れると足が坂道に
                // 埋まり、壁判定のレイが坂道の下を通って奥の壁に当たって
                // 坂道の途中で止まってしまう（最下面の段差の正体）。
                ctx.player.position.y = currentGroundY;
            } else {
                ctx.player.position.y += (currentGroundY - ctx.player.position.y) * 0.3;
            }
        }
        
        if (ctx.player.position.y < -30) {
            if (!ctx.isDemo) if (window.SFX) window.SFX.play('fall');
            // 落下起因のリタイアであることをミニゲーム側が判定できるよう、
            // リスポーンと executeRetire の前にフラグを立てる (A12)。
            // ミニゲーム側はペナルティ判定後に window._fallPenaltyPending を false に戻すこと。
            const willRetireByFall = !ctx.isDemo && !ctx.isSpectatorMode &&
                window.MinigameManager && window.MinigameManager.state === 'PLAYING' &&
                typeof window.MinigameManager.executeRetire === 'function';
            if (willRetireByFall) {
                window._fallPenaltyPending = true;
                window._lastFallAt = Date.now();
            }

            if (!ctx.isDemo && window.MapManager && typeof window.MapManager.respawnPlayer === 'function') {
                window.MapManager.respawnPlayer();
            } else {
                ctx.player.position.set(0, 20, 0);
                ctx.isJumping = true;
                ctx.verticalVelocity = 0;
            }

            if (willRetireByFall) {
                window.MinigameManager.executeRetire();
            }
        }
    }

    const rotQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ctx.currentFacingAngle || 0);
    const effectiveNormal = (!ctx.isJumping && !ctx.isSpectatorMode) ? groundNormal : new THREE.Vector3(0, 1, 0);
    const tiltQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), effectiveNormal);
    ctx.player.quaternion.slerp(tiltQuat.multiply(rotQuat), rotationSpeed * delta);
};

function getCameraPosBySlider(val, cAngle, playerPos, ctx) {
    let baseDist = (ctx && typeof ctx.cameraDistance !== 'undefined') ? ctx.cameraDistance : (typeof cameraDistance !== 'undefined' ? cameraDistance : 5);
    let baseHeight = (ctx && typeof ctx.cameraHeight !== 'undefined') ? ctx.cameraHeight : (typeof cameraHeight !== 'undefined' ? cameraHeight : 15);
    
    let cDist, cHeight;

    if (val >= 0.1) {
        let diff = val - 0.5; 
        cHeight = baseHeight + (diff * 35.0); 
        cDist = baseDist + (diff * 15.0);     
        cHeight = Math.max(cHeight, 1.0);
        cDist = Math.max(cDist, 1.0);
    } else {
        let diff = 0.1 - 0.5; 
        let minHeight = Math.max(baseHeight + (diff * 35.0), 1.0);
        let minDist = Math.max(baseDist + (diff * 15.0), 1.0);
        
        cHeight = minHeight; 
        let t = val / 0.1;   
        cDist = 0.1 + t * (minDist - 0.1); 
    }

    return new THREE.Vector3(
        playerPos.x + Math.sin(cAngle) * cDist,
        playerPos.y + cHeight, 
        playerPos.z + Math.cos(cAngle) * cDist
    );
}

window.updateCamera = function(instant, delta = 0.016, ctx = window.mainContext) {
    let cAngle = ctx.cameraAngle || 0;
    
    if (typeof ctx.cameraSliderValue === 'undefined') {
        ctx.cameraSliderValue = 0.5;
    }

    if (ctx.isCameraAuto && typeof ctx.player !== 'undefined') {
        let terrainMeshes = getTerrainMeshes(ctx);
        if (terrainMeshes.length > 0) {
            
            let lookTarget = ctx.player.position.clone();
            lookTarget.y += 1.0; 
            
            let currentCamPos = getCameraPosBySlider(ctx.cameraSliderValue, cAngle, ctx.player.position, ctx);
            
            let upCamPos = currentCamPos.clone();
            upCamPos.y += 1.0; 
            
            let backDir = new THREE.Vector3(Math.sin(cAngle), 0, Math.cos(cAngle)).normalize();
            let backCamPos = currentCamPos.clone().add(backDir.multiplyScalar(0.8)); 
            
            let diagCamPos = currentCamPos.clone();
            diagCamPos.y += 1.0; 
            diagCamPos.add(new THREE.Vector3(Math.sin(cAngle), 0, Math.cos(cAngle)).normalize().multiplyScalar(0.8)); 
            
            let mainHit = false;
            let subHit = false;

            let dirMain = new THREE.Vector3().subVectors(currentCamPos, lookTarget);
            let distMain = dirMain.length();
            dirMain.normalize();
            raycaster.set(lookTarget, dirMain);
            let hitsMain = raycaster.intersectObjects(terrainMeshes, false);
            if (hitsMain.length > 0 && hitsMain[0].distance < distMain - 0.1) {
                mainHit = true;
            }

            let dirSubUp = new THREE.Vector3().subVectors(upCamPos, lookTarget);
            let distSubUp = dirSubUp.length();
            dirSubUp.normalize();
            raycaster.set(lookTarget, dirSubUp);
            let hitsSubUp = raycaster.intersectObjects(terrainMeshes, false);
            if (hitsSubUp.length > 0 && hitsSubUp[0].distance < distSubUp - 0.1) {
                subHit = true;
            }

            raycaster.set(currentCamPos, new THREE.Vector3(Math.sin(cAngle), 0, Math.cos(cAngle)).normalize()); 
            let hitsBack = raycaster.intersectObjects(terrainMeshes, false);
            if (hitsBack.length > 0 && hitsBack[0].distance < 0.8) {
                subHit = true;
            }
            
            let dirDiag = new THREE.Vector3().subVectors(diagCamPos, currentCamPos).normalize();
            raycaster.set(currentCamPos, dirDiag);
            let hitsDiag = raycaster.intersectObjects(terrainMeshes, false);
            if (hitsDiag.length > 0 && hitsDiag[0].distance < 1.0) {
                subHit = true;
            }

            if (mainHit) {
                ctx.cameraSliderValue -= 1.5 * delta; 
            } else if (subHit) {
                // 現状維持
            } else {
                let returnSpeed = 0.2 * delta; 
                if (ctx.cameraSliderValue > 0.5) {
                    ctx.cameraSliderValue -= returnSpeed;
                    if (ctx.cameraSliderValue < 0.5) ctx.cameraSliderValue = 0.5;
                } else if (ctx.cameraSliderValue < 0.5) {
                    ctx.cameraSliderValue += returnSpeed;
                    if (ctx.cameraSliderValue > 0.5) ctx.cameraSliderValue = 0.5;
                }
            }
            
            ctx.cameraSliderValue = Math.max(0.0, Math.min(1.0, ctx.cameraSliderValue));
            
            if (!ctx.isDemo) {
                const sliderEl = document.getElementById('camera-slider');
                if (sliderEl) {
                    sliderEl.value = ctx.cameraSliderValue * 100;
                }
            }
        }
    }

    const targetCamPos = getCameraPosBySlider(ctx.cameraSliderValue, cAngle, ctx.player.position, ctx);
    
    if (instant) ctx.camera.position.copy(targetCamPos);
    else ctx.camera.position.lerp(targetCamPos, 0.1);
    
    let lookTarget = ctx.player.position.clone();
    lookTarget.y += 1.0;
    ctx.camera.lookAt(lookTarget);
};



;
