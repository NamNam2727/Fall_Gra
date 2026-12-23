// =====================================
// minigames/paint_battle.js
// 陣取りペイント・バトル プラグイン
// ★コアの `replyMyScore` をフックして、コア側を変更せずにメンバーリストへのスコア同期を実現
// =====================================

window.MinigamePlugins = window.MinigamePlugins || {};

window.MinigamePlugins['paint_battle'] = {
    isPlaying: false,
    isPrepared: false,
    settings: null,
    timeLimit: 3,
    remainTime: 0,
    
    // カラーパレット (最大10色)
    COLORS: [
        { name: '赤', hex: 0xff4444 }, { name: '青', hex: 0x4444ff },
        { name: '黄', hex: 0xffff44 }, { name: 'ピンク', hex: 0xff44ff },
        { name: 'オレンジ', hex: 0xffaa00 }, { name: '紫', hex: 0xaa44ff },
        { name: '水色', hex: 0x44ffff }, { name: '茶', hex: 0xaa6644 },
        { name: '白', hex: 0xeeeeee }, { name: '黒', hex: 0x444444 }
    ],
    
    myColorIndex: -1,
    playerColors: {}, 
    
    cells: [],       
    gridMap: {},     
    paintMesh: null, 
    
    paintBuffer: [], 
    syncTimer: 0,
    
    respawnTimer: 0,
    isRespawning: false,

    scoreUI: null,
    myScore: 0,

    originalPlaceFieldItem: null,
    originalUpdateSlotUI: null,
    originalPlaceBomb: null,
    originalExplodeBomb: null,
    originalExecuteRetire: null,
    originalReplyMyScore: null, // ★ コアのスコア同期関数を退避する変数

    _retired: false,
    _myId: function() { return String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local'); },
    _isMyRetired: function() {
        if (this._retired) return true;
        const mgr = window.MinigameManager;
        const d = (mgr && mgr.resultData) ? mgr.resultData.find(x => String(x.id) === this._myId()) : null;
        return !!(d && d.isRetired);
    },
    _isParticipant: function() {
        const mgr = window.MinigameManager;
        if (!mgr) return true;
        if (mgr.myVote === false) return false;
        // カウントダウン中は前ゲームの resultData が残りうるため、PLAYING 中のみそれで判定する
        if (Array.isArray(mgr.resultData) && mgr.resultData.length > 0 && (!mgr.state || mgr.state === 'PLAYING')) {
            return mgr.resultData.some(x => String(x.id) === this._myId());
        }
        return mgr.myVote === true;
    },
    _canSyncScore: function() { return !window.isSpectatorMode && !this._isMyRetired() && this._isParticipant(); },
    _canFallPenalty: function() { return this.isPlaying && !window.isSpectatorMode && !this._isMyRetired() && this._isParticipant(); },

    init: function(settings) {
        console.log("[Paint Battle] Initializing...");
        this.isPlaying = false;
        this._retired = false;
        this.isPrepared = false;
        this.settings = settings;
        this.timeLimit = settings && settings.time ? parseInt(settings.time, 10) : 3;
        
        this.myColorIndex = -1;
        this.playerColors = {};
        this.cells = [];
        this.gridMap = {};
        this.paintBuffer = [];
        this.respawnTimer = 0;
        this.isRespawning = false;
        this.myScore = 0;
        this.syncTimer = 0;
        this._scoreSyncTimer = 0;
        this._scoreSyncPending = false;
        this._origMaxItems = null;

        // 色のネゴシエーション開始
        this.claimColor();

        // 塗り用メッシュとテクスチャを生成（1ブロック64マス）
        this.createPaintMesh(); 
        
        // 準備期間(カウントダウン中)からアイテムを爆弾化しておく
        this.overrideItemSystem();

        // 落下フック
        this.originalExecuteRetire = window.MinigameManager.executeRetire;
        window.MinigameManager.executeRetire = () => {
            // main.js が落下時に立てるフラグで判定する（無ければ本当のリタイア）
            if (window._fallPenaltyPending) {
                window._fallPenaltyPending = false;
                if (this._canFallPenalty()) this.handleFallPenalty();
                return;
            }
            this.originalExecuteRetire.call(window.MinigameManager);
        };

        // ★ メンバーリスト同期のフック（コアを変更せずにスコアを伝える）
        this.originalReplyMyScore = window.MinigameManager.replyMyScore;
        const self = this;
        window.MinigameManager.replyMyScore = function() {
            if (this.currentProposal && this.currentProposal.gameId === 'paint_battle') {
                if (this.state !== 'PLAYING') return;
                
                const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
                const myData = this.resultData.find(d => String(d.id) === myId);
                if (!myData || (window.isSpectatorMode && !myData.isRetired)) return;

                let cVal = 0, cText = "", cStatus = "";

                if (myData && myData.isRetired) {
                    cVal = myData.scoreValue;
                    cText = myData.scoreText;
                    cStatus = "リタイア";
                } else {
                    cVal = self.myScore;
                    cText = `${self.myScore} pt`;
                    cStatus = "プレイ中";
                }

                if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                    window.MultiplayerManager.sendData({
                        type: 'mg_reply_score',
                        userId: myId,
                        currentScoreText: cText,
                        currentScoreValue: cVal,
                        currentStatusText: cStatus
                    });
                }
                
                if (myData) {
                    myData.currentScoreText = cText;
                    myData.currentScoreValue = cVal;
                    myData.currentStatusText = cStatus;
                }
                
                const statusEl = document.getElementById('member-score-' + myId);
                if (statusEl) {
                    statusEl.innerText = cText;
                    statusEl.style.color = '#ffaa00';
                }
            } else {
                if (self.originalReplyMyScore) self.originalReplyMyScore.call(this);
            }
        };
    },

    // ==========================================
    // 1. 色のネゴシエーション
    // ==========================================
    // 参加者だけが色を主張する（観戦・不参加・リタイア済みは主張しない）
    _canClaimColor: function() {
        if (window.isSpectatorMode || this._isMyRetired()) return false;
        const mgr = window.MinigameManager;
        if (!mgr) return true;
        if (mgr.myVote === false) return false;
        if (this.isPlaying && Array.isArray(mgr.resultData) && mgr.resultData.length > 0) {
            return mgr.resultData.some(d => String(d.id) === this._myId());
        }
        return mgr.myVote === true || this.isPlaying;
    },

    claimColor: function(excludeIdx) {
        const myId = this._myId();
        if (!this._canClaimColor()) {
            delete this.playerColors[myId];
            this.myColorIndex = -1;
            return;
        }
        delete this.playerColors[myId]; // 再主張時は自分の旧色を空き扱いにする
        const usedColors = Object.values(this.playerColors).map(c => c.idx);
        let available = [0,1,2,3,4,5,6,7,8,9].filter(i => !usedColors.includes(i) && i !== excludeIdx);
        
        if (available.length === 0) available = [0]; 
        
        const picked = available[Math.floor(Math.random() * available.length)];
        const ts = Date.now();
        
        this.playerColors[myId] = { idx: picked, timestamp: ts };
        this.myColorIndex = picked;
        
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'claim_color', userId: myId, idx: picked, timestamp: ts }
            });
        }
    },

    // 開始時に自分の色を再宣言する（init時の主張を取りこぼした相手へ届ける）
    redeclareColor: function() {
        const myId = this._myId();
        if (!this._canClaimColor()) {
            delete this.playerColors[myId];
            this.myColorIndex = -1;
            return;
        }
        const mine = this.playerColors[myId];
        if (!mine) { this.claimColor(); return; }
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'claim_color', userId: myId, idx: mine.idx, timestamp: mine.timestamp }
            });
        }
    },

    handleColorConflict: function(data) {
        data = Object.assign({}, data, { userId: String(data.userId) });
        // 参加者以外の主張は受け付けない（結果データ確定後のみ判定）
        const mgr = window.MinigameManager;
        if (this.isPlaying && mgr && Array.isArray(mgr.resultData) && mgr.resultData.length > 0 &&
            !mgr.resultData.some(d => String(d.id) === data.userId)) {
            return;
        }
        let conflictId = null;
        for (let id in this.playerColors) {
            if (id !== data.userId && this.playerColors[id].idx === data.idx) {
                conflictId = id; break;
            }
        }
        
        if (conflictId) {
            let existing = this.playerColors[conflictId];
            if (data.timestamp < existing.timestamp || (data.timestamp === existing.timestamp && data.userId < conflictId)) {
                this.playerColors[data.userId] = { idx: data.idx, timestamp: data.timestamp };
                if (conflictId === this._myId()) {
                    this.claimColor(data.idx);
                } else {
                    delete this.playerColors[conflictId];
                    this.notifyColorConflict(conflictId, data.idx, data.userId);
                }
            } else {
                // 既存が勝ち: 主張者へ競合を通知して色を変えさせる
                if (data.userId !== this._myId()) this.notifyColorConflict(data.userId, data.idx, conflictId);
            }
        } else {
            this.playerColors[data.userId] = { idx: data.idx, timestamp: data.timestamp };
        }
        this.updatePlayerColors();
    },

    notifyColorConflict: function(loserId, idx, winnerId) {
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'claim_color_conflict', to: String(loserId), idx: idx, winnerId: String(winnerId) }
            });
        }
    },

    updatePlayerColors: function() {
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        if (this.playerColors[myId]) {
            this.myColorIndex = this.playerColors[myId].idx;
            this.updateScoreUI();
        }
    },

    // ==========================================
    // 2. メッシュ生成と塗布システム (上面はテクスチャで64マス表現)
    // ==========================================
    // ★軽量化: 1ブロック8x8=64マスでも地形メッシュは上面1枚/レイヤーのままにし、
    // 塗りは小さなキャンバステクスチャ（レイヤーごとに8x8タイル）で表現する。
    // 旧方式はマスごとに頂点を持ち、塗るたび色バッファ全体（駐車場で約5MB）を
    // GPUへ再転送していたためフリーズしていた。テクスチャは約300KBで済む。
    PAINT_DIVS: 8,
    _paintCanvas: null,
    _paintCtx: null,
    _paintTexture: null,
    _paintTexDirty: false,

    createPaintMesh: function() {
        if (!window.MapGenerator || typeof scene === 'undefined') return;

        scene.children.forEach(child => {
            if (child.userData && child.userData.isTerrain && child !== this.paintMesh) {
                child.visible = false;
            }
        });

        const { parsedMap, mapW, mapD } = window.MapGenerator.parseMap();
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
        const divs = this.PAINT_DIVS;

        // レイヤー総数を数えてテクスチャアトラスの大きさを決める
        let layerCount = 0;
        for (let x = 0; x < mapW; x++) for (let z = 0; z < mapD; z++) {
            const layers = parsedMap[x][z];
            if (layers) for (const l of layers) if (l.val !== 0) layerCount++;
        }
        const tilesX = Math.max(1, Math.ceil(Math.sqrt(layerCount)));
        const tilesY = Math.max(1, Math.ceil(layerCount / tilesX));
        const texW = tilesX * divs;
        const texH = tilesY * divs + 1; // 最下行は側面用の白テクセル
        const canvas = document.createElement('canvas');
        canvas.width = texW; canvas.height = texH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, texH - 1, texW, 1);
        this._paintCanvas = canvas;
        this._paintCtx = ctx;
        this._paintTexDirty = false;
        const whiteU = 0.5 / texW;
        const whiteV = 1 - (texH - 0.5) / texH; // flipY 前提

        const vertices = [];
        const normals = [];
        const colors = [];
        const uvs = [];
        let cellId = 0;
        let tileIndex = 0;

        const colorOdd = new THREE.Color(0x81C784);
        const colorEven1 = new THREE.Color(0x4CAF50);
        const colorEven2 = new THREE.Color(0x388E3C);
        const white = new THREE.Color(0xffffff);

        const addFace = (v0, v1, v2, col, uv0, uv1, uv2) => {
            const vec1 = [v1[0]-v0[0], v1[1]-v0[1], v1[2]-v0[2]];
            const vec2 = [v2[0]-v0[0], v2[1]-v0[1], v2[2]-v0[2]];
            const nx = vec1[1]*vec2[2] - vec1[2]*vec2[1];
            const ny = vec1[2]*vec2[0] - vec1[0]*vec2[2];
            const nz = vec1[0]*vec2[1] - vec1[1]*vec2[0];
            const len = Math.sqrt(nx*nx + ny*ny + nz*nz);
            // 退化した面は頂点ごと捨てる（地面直置き坂道の低い側の側面など。
            // 頂点だけ残すと属性数がずれてメッシュ全体が描画されなくなる）
            if (len === 0) return;
            vertices.push(v0[0], v0[1], v0[2], v1[0], v1[1], v1[2], v2[0], v2[1], v2[2]);
            const n = [nx/len, ny/len, nz/len];
            normals.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
            colors.push(col.r, col.g, col.b, col.r, col.g, col.b, col.r, col.g, col.b);
            const a = uv0 || [whiteU, whiteV], b = uv1 || [whiteU, whiteV], c = uv2 || [whiteU, whiteV];
            uvs.push(a[0], a[1], b[0], b[1], c[0], c[1]);
        };
        const addQuad = (v0, v1, v2, v3, col, quadUvs) => {
            if (quadUvs) {
                addFace(v0, v1, v2, col, quadUvs[0], quadUvs[1], quadUvs[2]);
                addFace(v0, v2, v3, col, quadUvs[0], quadUvs[2], quadUvs[3]);
            } else {
                addFace(v0, v1, v2, col);
                addFace(v0, v2, v3, col);
            }
        };

        for (let x = 0; x < mapW; x++) {
            for (let z = 0; z < mapD; z++) {
                let layers = parsedMap[x][z];
                if (!layers || layers.length === 0) continue;

                const gridKey = `${x}_${z}`;
                this.gridMap[gridKey] = [];

                let isChecker = (x + z) % 2 === 0;
                let baseX = (x - mapW / 2 + 0.5) * bs;
                let baseZ = (z - mapD / 2 + 0.5) * bs;
                let stepSize = bs / divs;

                layers.forEach(l => {
                    if (l.val === 0) return;

                    let defaultColor = l.isOdd ? colorOdd : (isChecker ? colorEven1 : colorEven2);
                    let yB = l.bottom * bs;
                    let yT = l.top * bs;

                    let c_pXpZ = yT, c_mXpZ = yT, c_pXmZ = yT, c_mXmZ = yT, c_center = yT;

                    if (l.isOdd) {
                        let corners = window.MapGenerator.getCornerHeights(parsedMap, mapW, mapD, x, z, l.top);
                        c_pXpZ = corners.pXpZ * bs;
                        c_mXpZ = corners.mXpZ * bs;
                        c_pXmZ = corners.pXmZ * bs;
                        c_mXmZ = corners.mXmZ * bs;
                        c_center = corners.center * bs;
                    }

                    // このレイヤーのテクスチャタイルを初期色で塗る
                    const tileX = (tileIndex % tilesX) * divs;
                    const tileY = Math.floor(tileIndex / tilesX) * divs;
                    tileIndex++;
                    ctx.fillStyle = '#' + defaultColor.getHexString();
                    ctx.fillRect(tileX, tileY, divs, divs);

                    const px_m = baseX - bs/2, px_p = baseX + bs/2;
                    const pz_m = baseZ - bs/2, pz_p = baseZ + bs/2;

                    const v_mXmZ = [px_m, c_mXmZ, pz_m];
                    const v_pXmZ = [px_p, c_pXmZ, pz_m];
                    const v_pXpZ = [px_p, c_pXpZ, pz_p];
                    const v_mXpZ = [px_m, c_mXpZ, pz_p];

                    // 上面のUVでタイル全体を貼る（flipY前提でvを反転）
                    const u0 = tileX / texW, u1 = (tileX + divs) / texW;
                    const vTop = 1 - tileY / texH, vBottom = 1 - (tileY + divs) / texH;
                    if (l.isOdd) {
                        // 坂道は通常地形と同じ「中心点への4三角形」で作る。
                        // 1枚クアッドだと対角線で2方向の角が削れて登れなくなる。
                        // 坂道は1ブロック（2単位）上がる。斜め坂道（8方向）でも
                        // 角高さは getCornerHeights が返し、隣接坂道とは共有角が
                        // 調整済みで一致する。中心点への4三角形なので、調整で
                        // 非平面になってもUV（64マス）は各三角形内で線形に貼られる。
                        const v_center = [baseX, c_center, baseZ];
                        const uv_mXmZ = [u0, vTop], uv_pXmZ = [u1, vTop];
                        const uv_pXpZ = [u1, vBottom], uv_mXpZ = [u0, vBottom];
                        const uv_center = [(u0 + u1) / 2, (vTop + vBottom) / 2];
                        addFace(v_mXmZ, v_center, v_pXmZ, white, uv_mXmZ, uv_center, uv_pXmZ);
                        addFace(v_pXmZ, v_center, v_pXpZ, white, uv_pXmZ, uv_center, uv_pXpZ);
                        addFace(v_pXpZ, v_center, v_mXpZ, white, uv_pXpZ, uv_center, uv_mXpZ);
                        addFace(v_mXpZ, v_center, v_mXmZ, white, uv_mXpZ, uv_center, uv_mXmZ);
                    } else {
                        addQuad(v_mXmZ, v_mXpZ, v_pXpZ, v_pXmZ, white,
                            [[u0, vTop], [u0, vBottom], [u1, vBottom], [u1, vTop]]);
                    }

                    // マス情報（判定・スコア・同期用。ジオメトリは持たない）
                    for (let ix = 0; ix < divs; ix++) {
                        for (let iz = 0; iz < divs; iz++) {
                            const tx0 = ix / divs, tz0 = iz / divs;
                            const calcH = (tx, tz) => c_mXmZ * (1-tx)*(1-tz) + c_pXmZ * tx*(1-tz) + c_mXpZ * (1-tx)*tz + c_pXpZ * tx*tz;
                            const cell = {
                                id: cellId++,
                                cx: px_m + (ix + 0.5) * stepSize,
                                cz: pz_m + (iz + 0.5) * stepSize,
                                yInfo: calcH(tx0, tz0),
                                texX: tileX + ix,
                                texY: tileY + iz,
                                defaultColorHex: defaultColor.getHex(),
                                owner: null
                            };
                            this.cells.push(cell);
                            this.gridMap[gridKey].push(cell);
                        }
                    }

                    const b_mXmZ = [px_m, yB, pz_m];
                    const b_pXmZ = [px_p, yB, pz_m];
                    const b_pXpZ = [px_p, yB, pz_p];
                    const b_mXpZ = [px_m, yB, pz_p];

                    addQuad(b_mXmZ, b_pXmZ, b_pXpZ, b_mXpZ, defaultColor);

                    const checkHidden = (nx, nz, myTopCorner1, myTopCorner2) => {
                        if (nx < 0 || nx >= mapW || nz < 0 || nz >= mapD) return false;
                        for(let nl of parsedMap[nx][nz]) {
                            if (!nl.isOdd && (nl.bottom * bs) <= yB && (nl.top * bs) >= Math.max(myTopCorner1, myTopCorner2)) {
                                return true;
                            }
                        }
                        return false;
                    };

                    if (!checkHidden(x, z+1, c_mXpZ, c_pXpZ)) addQuad(b_pXpZ, v_pXpZ, v_mXpZ, b_mXpZ, defaultColor);
                    if (!checkHidden(x, z-1, c_mXmZ, c_pXmZ)) addQuad(b_mXmZ, v_mXmZ, v_pXmZ, b_pXmZ, defaultColor);
                    if (!checkHidden(x+1, z, c_pXmZ, c_pXpZ)) addQuad(b_pXmZ, v_pXmZ, v_pXpZ, b_pXpZ, defaultColor);
                    if (!checkHidden(x-1, z, c_mXmZ, c_mXpZ)) addQuad(b_mXpZ, v_mXpZ, v_mXmZ, b_mXmZ, defaultColor);
                });
            }
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
        geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));

        const tex = new THREE.CanvasTexture(canvas);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        this._paintTexture = tex;

        // 標準マテリアルより軽いランバート。影は受けるだけにして投射を切る
        const mat = new THREE.MeshLambertMaterial({
            vertexColors: true,
            map: tex
        });

        this.paintMesh = new THREE.Mesh(geo, mat);
        this.paintMesh.receiveShadow = true;
        this.paintMesh.castShadow = false;
        this.paintMesh.userData.isTerrain = true;

        scene.add(this.paintMesh);
    },

    updateCellColor: function(cell, ownerId) {
        if (!this._paintCtx) return;
        let hex = cell.defaultColorHex;
        if (this.playerColors[ownerId]) {
            hex = this.COLORS[this.playerColors[ownerId].idx].hex;
        }
        this._paintCtx.fillStyle = '#' + hex.toString(16).padStart(6, '0');
        this._paintCtx.fillRect(cell.texX, cell.texY, 1, 1);
        this._paintTexDirty = true;
    },

    // 塗りテクスチャのGPU転送はフレームに1回だけまとめる
    flushPaintTexture: function() {
        if (this._paintTexDirty && this._paintTexture) {
            this._paintTexture.needsUpdate = true;
            this._paintTexDirty = false;
        }
    },

    // ==========================================
    // 3. アイテムシステムのオーバーライド
    // ==========================================
    overrideItemSystem: function() {
        if (!window.ItemSystem || !window.ItemEffects) return;
        
        window.ItemSystem.forceItemType = 'bomb';
        window.ItemSystem.isStackable = false;
        if (this._origMaxItems === null) this._origMaxItems = window.ItemSystem.maxItems;
        window.ItemSystem.maxItems = this.settings && this.settings.items ? parseInt(this.settings.items, 10) : 1;

        this.originalPlaceFieldItem = window.ItemSystem.placeFieldItem;
        window.ItemSystem.placeFieldItem = function(id, pos) {
            if (typeof scene === 'undefined' || !scene) return;
            if (this.fieldItems[id]) return; 
            
            const group = new THREE.Group();
            const sphereGeo = new THREE.SphereGeometry(1.2, 16, 16);
            const glassMat = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.3, depthWrite: false });
            group.add(new THREE.Mesh(sphereGeo, glassMat));

            const canvas = document.createElement('canvas');
            canvas.width = 128; canvas.height = 128;
            const ctx = canvas.getContext('2d');
            ctx.font = 'bold 80px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillStyle = '#ffffff'; ctx.fillText('💣', 64, 64);
            
            const tex = new THREE.CanvasTexture(canvas);
            const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
            sprite.scale.set(1.8, 1.8, 1); 
            group.add(sprite);
            
            group.position.set(pos.x, pos.y, pos.z);
            group.userData = { baseY: pos.y, time: 0 }; 
            scene.add(group);
            this.fieldItems[id] = group;
        }.bind(window.ItemSystem);

        this.originalUpdateSlotUI = window.ItemSystem.updateSlotUI;
        const self = this;
        window.ItemSystem.updateSlotUI = function() {
            if (!this.slotUI) return;
            if (this.mySlotItem && !this.isCoolingDown) {
                this.slotUI.classList.add('active');
                let colorHex = '#ffffff';
                if (self.myColorIndex >= 0) colorHex = '#' + self.COLORS[self.myColorIndex].hex.toString(16).padStart(6, '0');
                
                this.slotUI.innerHTML = `<div style="font-size:30px; filter: drop-shadow(0 0 5px ${colorHex}); text-shadow: 0 0 10px ${colorHex}; pointer-events: none;">💣</div>`;
            } else if (!this.isCoolingDown) {
                this.slotUI.classList.remove('active');
                this.slotUI.innerHTML = '';
            }
        }.bind(window.ItemSystem);

        this.originalPlaceBomb = window.ItemEffects.placeBomb;
        window.ItemEffects.placeBomb = function(pos, isOriginator) {
            if (typeof scene === 'undefined' || !scene) return;
            if (isOriginator && (!self.isPlaying || window.isSpectatorMode || self._isMyRetired() || !self._isParticipant())) return;
            const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
            
            let ownerId = myId; 
            let colorVal = 0x111111;
            if (self.playerColors[ownerId]) colorVal = self.COLORS[self.playerColors[ownerId].idx].hex;

            const bombGroup = new THREE.Group();
            const geo = new THREE.SphereGeometry(0.8, 16, 16);
            const mat = new THREE.MeshStandardMaterial({color: colorVal, roughness: 0.5, emissive: colorVal, emissiveIntensity: 0.2});
            const mesh = new THREE.Mesh(geo, mat);
            bombGroup.add(mesh);
            bombGroup.position.set(pos.x, pos.y + 0.8, pos.z);
            scene.add(bombGroup);
            
            this.activeBombs.push({ mesh: bombGroup, timer: 3.0, ownerId: ownerId });
            
            if (isOriginator && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                window.MultiplayerManager.sendData({
                    type: 'mg_plugin_sync',
                    data: { action: 'place_colored_bomb', pos: pos, ownerId: ownerId }
                });
            }
        }.bind(window.ItemEffects);

        this.originalExplodeBomb = window.ItemEffects.explodeBomb;
        window.ItemEffects.explodeBomb = function(bomb) {
            
            let colorVal = 0xffaa00; 
            if (self.playerColors[String(bomb.ownerId)]) {
                colorVal = self.COLORS[self.playerColors[String(bomb.ownerId)].idx].hex;
            }
            const colorObj = new THREE.Color(colorVal);
            const prevExpLength = window.ItemEffects.explosions.length;

            self.originalExplodeBomb.call(window.ItemEffects, bomb);
            
            if (window.ItemEffects.explosions.length > prevExpLength) {
                for (let i = prevExpLength; i < window.ItemEffects.explosions.length; i++) {
                    const exp = window.ItemEffects.explosions[i];
                    const targetObjs = [exp.mesh, exp.group].filter(o => o != null);
                    targetObjs.forEach(obj => {
                        if (typeof obj.traverse === 'function') {
                            obj.traverse((child) => {
                                if (child.isMesh && child.material && child.material.color) {
                                    if (child.material.color.r < 0.99 || child.material.color.g < 0.99 || child.material.color.b < 0.99) {
                                        child.material.color.copy(colorObj);
                                    }
                                }
                            });
                        }
                    });
                }
            }

            if (!self.isPlaying) return;
            // リタイア済み（自分含む）の爆弾では塗れない
            {
                const mgr = window.MinigameManager;
                const ownerData = (mgr && mgr.resultData) ? mgr.resultData.find(d => String(d.id) === String(bomb.ownerId)) : null;
                if ((String(bomb.ownerId) === self._myId() && (window.isSpectatorMode || self._isMyRetired() || !self._isParticipant())) ||
                    (ownerData && ownerData.isRetired)) return;
            }

            const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
            const maxRadius = 4.5 * bs;
            const rSq = maxRadius * maxRadius;
            const ownerId = String(bomb.ownerId);
            const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
            let paintedCount = 0;
            
            let bx = bomb.mesh.position.x;
            let by = bomb.mesh.position.y;
            let bz = bomb.mesh.position.z;
            
            // ボクセル形式では rawMapData はオブジェクト。寸法は mapSize() で取る
            const { mapW, mapD } = window.MapGenerator.mapSize();
            
            let gx = Math.floor(bx / bs + mapW / 2);
            let gz = Math.floor(bz / bs + mapD / 2);
            let range = Math.ceil(maxRadius / bs);

            for (let dx = -range; dx <= range; dx++) {
                for (let dz = -range; dz <= range; dz++) {
                    let key = `${gx + dx}_${gz + dz}`;
                    let cellList = self.gridMap[key];
                    if (cellList) {
                        for (let cell of cellList) {
                            let distSq3D = (cell.cx - bx)**2 + (cell.yInfo - by)**2 + (cell.cz - bz)**2;
                            
                            if (distSq3D <= rSq) {
                                if (cell.owner !== ownerId) {
                                    if (cell.owner === myId) self.myScore--; 
                                    
                                    cell.owner = ownerId;
                                    self.updateCellColor(cell, ownerId);
                                    
                                    if (ownerId === myId) {
                                        self.paintBuffer.push(cell.id);
                                        self.myScore++; 
                                    }
                                    paintedCount++;
                                }
                            }
                        }
                    }
                }
            }

            if (paintedCount > 0) {
                self.flushPaintTexture();
                self.updateScoreUI();
                self.syncMyScoreToManager(); 
            }
        }.bind(window.ItemEffects);
    },

    // ==========================================
    // 4. ゲームループと判定
    // ==========================================
    start: function() {
        console.log("[Paint Battle] Game Started!");
        this.isPlaying = true;
        this.remainTime = this.timeLimit * 60;
        this.redeclareColor(); // 開始時に色を再宣言（取りこぼし対策）
    },

    update: function(delta) {
        if (!this.isPrepared) {
            this.isPrepared = true;
            this.createUI();
        }

        this.flushPaintTexture();

        if (!this.isPlaying) return;

        this.remainTime -= delta;
        if (this.remainTime <= 0) {
            this.remainTime = 0;
            this.finishGame();
            return;
        }

        if (this._canFallPenalty() && typeof player !== 'undefined' && player) {
            if (player.position.y < -20) {
                this.handleFallPenalty();
            }
        }

        let m = Math.floor(this.remainTime / 60);
        let s = Math.floor(this.remainTime % 60);
        let timeStr = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        if (window.MinigameUI) window.MinigameUI.updateTimer(timeStr);

        // 塗りバッファと保留スコアの定期送信（リスポーン中でも止めない）
        this.syncTimer += delta;
        if (this.syncTimer > 0.1) {
            this.syncTimer = 0;
            this.flushPaintBuffer();
        }
        this._scoreSyncTimer += delta;
        if (this._scoreSyncPending && this._scoreSyncTimer >= 0.25) {
            this._scoreSyncPending = false;
            this.syncMyScoreToManager("", true);
        }

        if (this.isRespawning) {
            this.respawnTimer -= delta;
            
            if (typeof player !== 'undefined' && player) {
                if (window.moveVector) window.moveVector.set(0, 0);   
                
                if (window.MapManager && typeof window.MapManager.getSpawnPosition === 'function') {
                    const spawnPos = window.MapManager.getSpawnPosition(window.MapManager.currentMapId);
                    player.position.x = spawnPos.x;
                    player.position.z = spawnPos.z;
                }
                
                if (window.ItemSystem) window.ItemSystem.isOnNet = true;

                const isVisible = Math.floor(this.respawnTimer * 10) % 2 === 0;
                player.traverse(child => { if (child.isMesh) child.visible = isVisible; });
            }

            if (this.respawnTimer <= 0) {
                this.isRespawning = false;
                
                if (window.ItemSystem) window.ItemSystem.isOnNet = false;
                
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#00ff00;">復帰しました！</span>', 'sys');
                if (typeof player !== 'undefined' && player) {
                    player.traverse(child => { if (child.isMesh) child.visible = true; });
                }
            }
            return; 
        }

        if (!window.isSpectatorMode && !this._isMyRetired() && this._isParticipant() && typeof player !== 'undefined' && player) {
            this.checkPlayerStep();
        }
    },

    flushPaintBuffer: function() {
        if (this.paintBuffer.length === 0) return;
        const cells = this.paintBuffer;
        this.paintBuffer = [];
        if (window.isSpectatorMode || this._isMyRetired() || !this._isParticipant()) return;
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'paint', cells: cells, ownerId: this._myId() }
            });
        }
    },

    checkPlayerStep: function() {
        if (!this.paintMesh || !this.isPlaying) return;
        if (window.isSpectatorMode || this._isMyRetired() || !this._isParticipant()) return;
        
        let pRadius = typeof playerRadius !== 'undefined' ? playerRadius : 1.2;
        let myStepHeight = typeof stepHeight !== 'undefined' ? stepHeight : 0.5;
        
        let px = player.position.x;
        let py = player.position.y;
        let pz = player.position.z;
        let rSq = pRadius * pRadius;
        
        let bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;
        const { mapW, mapD } = window.MapGenerator.mapSize();
        
        let gx = Math.floor(px / bs + mapW / 2);
        let gz = Math.floor(pz / bs + mapD / 2);
        
        let hitY = null;
        let closestDist = Infinity;

        let yDistTolerance = bs * 0.25; 
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        let paintedCount = 0;

        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                let key = `${gx + dx}_${gz + dz}`;
                let cellList = this.gridMap[key];
                if (cellList) {
                    for (let cell of cellList) {
                        let distSq = (cell.cx - px)**2 + (cell.cz - pz)**2;
                        
                        if (cell.yInfo <= py + myStepHeight + 0.5 && cell.yInfo >= py - 0.5) {
                            if (distSq < closestDist) {
                                closestDist = distSq;
                                hitY = cell.yInfo;
                            }
                        }
                        
                        if (hitY !== null && Math.abs(cell.yInfo - hitY) <= yDistTolerance) {
                            if (distSq <= rSq) {
                                if (cell.owner !== myId) {
                                    cell.owner = myId;
                                    this.updateCellColor(cell, myId);
                                    this.paintBuffer.push(cell.id);
                                    paintedCount++;
                                }
                            }
                        }
                    }
                }
            }
        }

        if (paintedCount > 0) {
            if (window.SFX) window.SFX.play('paint');
            this.flushPaintTexture();
            this.myScore += paintedCount;
            this.updateScoreUI();
            this.syncMyScoreToManager(); 
        }
    },

    syncMyScoreToManager: function(statusText = "", force = false) {
        if (!this._canSyncScore()) return;
        // スコア同期の洪水抑制: 通常は0.25秒に1回へまとめる（終了時は force）
        if (!force && !statusText && this._scoreSyncTimer < 0.25) {
            this._scoreSyncPending = true;
            return;
        }
        this._scoreSyncTimer = 0;
        this._scoreSyncPending = false;
        const myId = this._myId();
        let cText = `${this.myScore} pt`;
        
        if (window.MinigameManager && window.MinigameManager.resultData) {
            const myData = window.MinigameManager.resultData.find(d => String(d.id) === myId);
            if (myData && !myData.isRetired) {
                myData.scoreValue = this.myScore;
                myData.scoreText = cText;
                if (statusText) myData.statusText = statusText;
                
                myData.currentScoreValue = this.myScore;
                myData.currentScoreText = cText;
                if (statusText) myData.currentStatusText = statusText;
            }
        }
        
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_update_score',
                userId: myId,
                scoreValue: this.myScore,
                scoreText: cText,
                statusText: statusText,
                isRetired: this._isMyRetired()
            });
            // ★ リストUI用にmg_reply_scoreも同時に送信し、自分のUIも更新する
            window.MultiplayerManager.sendData({
                type: 'mg_reply_score',
                userId: myId,
                currentScoreText: cText,
                currentScoreValue: this.myScore,
                currentStatusText: statusText || "プレイ中"
            });
        }
        
        const statusEl = document.getElementById('member-score-' + myId);
        if (statusEl) {
            statusEl.innerText = cText;
            statusEl.style.color = '#ffaa00';
        }
    },

    handleFallPenalty: function() {
        if (!this._canFallPenalty()) return;
        if (this.isRespawning) return;
        this.isRespawning = true;
        this.respawnTimer = 3.0; 
        
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#ffaa00;">落下ペナルティ！ 3秒間動けません。</span>', 'sys');
        }
        
                if (typeof player !== 'undefined' && player) {
            if (window.MapManager && typeof window.MapManager.respawnPlayer === 'function') {
                window.MapManager.respawnPlayer();
            } else {
                player.position.set(0, 20, 0); 
                if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
                if (typeof window.setIsJumping === 'function') window.setIsJumping(true); 
            }
            if (window.ItemSystem) window.ItemSystem.isOnNet = true;
        }

        
        if (window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
            window.MultiplayerManager.forceSendPos();
        }
    },

    // ==========================================
    // 5. ネットワークと終了処理
    // ==========================================
    handleNetwork: function(data) {
        if (data.action === 'claim_color') {
            this.handleColorConflict(data);
        } else if (data.action === 'claim_color_conflict') {
            // 競合通知を受けた敗者は色を主張し直す
            if (String(data.to) === this._myId()) {
                const mine = this.playerColors[this._myId()];
                if (mine && mine.idx === data.idx) this.claimColor(data.idx);
            }
        } else if (data.action === 'paint') {
            let updated = false;
            let scoreChanged = false;
            const myId = this._myId();
            const ownerId = String(data.ownerId);
            const mgr = window.MinigameManager;
            const ownerData = (mgr && mgr.resultData) ? mgr.resultData.find(d => String(d.id) === ownerId) : null;
            if (ownerData && ownerData.isRetired) return; // リタイア後の塗りは受け付けない

            for (let id of data.cells) {
                let cell = this.cells[id];
                if (cell && cell.owner !== ownerId) {
                    if (cell.owner === myId) {
                        this.myScore--;
                        scoreChanged = true;
                    }
                    cell.owner = ownerId;
                    this.updateCellColor(cell, ownerId);
                    updated = true;
                }
            }
            if (scoreChanged) {
                this.updateScoreUI();
                this.syncMyScoreToManager(); // まとめて1回だけ
            }
            if (updated && this.paintMesh) this.flushPaintTexture();
        } else if (data.action === 'place_colored_bomb') {
            data = Object.assign({}, data, { ownerId: String(data.ownerId) });
            const mgr2 = window.MinigameManager;
            const ownerData2 = (mgr2 && mgr2.resultData) ? mgr2.resultData.find(d => String(d.id) === data.ownerId) : null;
            if (ownerData2 && ownerData2.isRetired) return;
            if (typeof scene === 'undefined' || !scene) return;
            let colorVal = 0x111111;
            if (this.playerColors[data.ownerId]) colorVal = this.COLORS[this.playerColors[data.ownerId].idx].hex;
            
            const bombGroup = new THREE.Group();
            const geo = new THREE.SphereGeometry(0.8, 16, 16);
            const mat = new THREE.MeshStandardMaterial({color: colorVal, roughness: 0.5, emissive: colorVal, emissiveIntensity: 0.2});
            bombGroup.add(new THREE.Mesh(geo, mat));
            bombGroup.position.set(data.pos.x, data.pos.y + 0.8, data.pos.z);
            scene.add(bombGroup);
            
            if (window.ItemEffects) window.ItemEffects.activeBombs.push({ mesh: bombGroup, timer: 3.0, ownerId: data.ownerId });
        }
    },

    finishGame: function() {
        if (!this.isPlaying) return;
        this.isPlaying = false;

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        
        let finalScore = 0;
        for (let cell of this.cells) {
            if (cell.owner === myId) finalScore++;
        }
        this.myScore = finalScore;
        
        this.updateScoreUI();
        this.flushPaintBuffer(); // 終了直前の塗りを必ず送る
        this.syncMyScoreToManager("タイムアップ", true);

        if (window.MinigameManager) window.MinigameManager.endGame();
    },

    onRetire: function(userId) {
        if (String(userId) === this._myId()) {
            this._retired = true;
            this.paintBuffer = []; // リタイア後の塗り送信を止める
        }
        if (window.MinigameManager && window.MinigameManager.resultData) {
            const data = window.MinigameManager.resultData.find(d => String(d.id) === String(userId));
            if (data) {
                data.isRetired = true;
                data.scoreValue = -1; 
                data.scoreText = "リタイア";
                data.statusText = "リタイア";
            }
        }
    },

    end: function() {
        console.log("[Paint Battle] Game Ended.");
        this.isPlaying = false;
        this.isPrepared = false;
        
        if (window.ItemSystem) window.ItemSystem.isOnNet = false; 
        
        if (typeof player !== 'undefined' && player) {
            player.traverse(child => { if (child.isMesh) child.visible = true; });
        }

        if (this.originalExecuteRetire) window.MinigameManager.executeRetire = this.originalExecuteRetire;
        if (this.originalPlaceFieldItem && window.ItemSystem) window.ItemSystem.placeFieldItem = this.originalPlaceFieldItem;
        if (this.originalUpdateSlotUI && window.ItemSystem) window.ItemSystem.updateSlotUI = this.originalUpdateSlotUI;
        if (this.originalPlaceBomb && window.ItemEffects) window.ItemEffects.placeBomb = this.originalPlaceBomb;
        if (this.originalExplodeBomb && window.ItemEffects) window.ItemEffects.explodeBomb = this.originalExplodeBomb;

        // ★ コアのreplyMyScoreを元に戻す
        if (this.originalReplyMyScore) {
            window.MinigameManager.replyMyScore = this.originalReplyMyScore;
            this.originalReplyMyScore = null;
        }

        if (this.paintMesh && typeof scene !== 'undefined') {
            scene.remove(this.paintMesh);
            this.paintMesh.geometry.dispose();
            this.paintMesh.material.dispose();
            if (this._paintTexture) { this._paintTexture.dispose(); this._paintTexture = null; }
            this._paintCanvas = null;
            this._paintCtx = null;
            this._paintTexDirty = false;
            this.paintMesh = null;
        }

        if (typeof scene !== 'undefined') {
            scene.children.forEach(child => {
                if (child.userData && child.userData.isTerrain) {
                    child.visible = true;
                }
            });
        }

        if (this.scoreUI) {
            this.scoreUI.remove();
            this.scoreUI = null;
        }

        if (window.ItemSystem && this._origMaxItems !== null) {
            window.ItemSystem.maxItems = this._origMaxItems;
            this._origMaxItems = null;
        }
        this.cells = [];
        this.gridMap = {};
        this.playerColors = {};
        this.paintBuffer = [];
    },

    createUI: function() {
        this.scoreUI = document.createElement('div');
        this.scoreUI.id = 'paint-battle-ui';
        
        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 
        
        let colorHex = '#ffffff';
        if (this.myColorIndex >= 0) colorHex = '#' + this.COLORS[this.myColorIndex].hex.toString(16).padStart(6, '0');
        
        this.scoreUI.style.cssText = `position: absolute; left: 10px; top: ${topExclusionHeight + 15}px; background: rgba(0,0,0,0.6); border: 2px solid ${colorHex}; border-radius: 12px; padding: 5px 15px; color: white; font-size: 18px; font-weight: bold; font-family: monospace; z-index: 100; box-shadow: 0 4px 10px rgba(0,0,0,0.5); pointer-events: none; display: flex; align-items: center; gap: 10px;`;
        
        this.scoreUI.innerHTML = `<div style="width:20px; height:20px; background-color:${colorHex}; border-radius:50%; border:2px solid white;"></div> <span id="paint-score-count">0 pt</span>`;
        
        const uiLayer = document.getElementById('ui-layer');
        if (uiLayer) uiLayer.appendChild(this.scoreUI);
    },

    // コア連携用インターフェース（リタイア時はペナルティ値を返す）
    getScoreValue: function() { return this._isMyRetired() ? -1 : this.myScore; },
    getScoreString: function() { return this._isMyRetired() ? "リタイア" : `${this.myScore} pt`; },
    getStatusString: function() { return this._isMyRetired() ? "リタイア" : (this.isPlaying ? "プレイ中" : "終了"); },

    updateScoreUI: function() {
        const countEl = document.getElementById('paint-score-count');
        if (countEl) countEl.innerText = `${this.myScore} pt`;
        
        if (this.scoreUI && this.myColorIndex >= 0) {
            let colorHex = '#' + this.COLORS[this.myColorIndex].hex.toString(16).padStart(6, '0');
            this.scoreUI.style.borderColor = colorHex;
            this.scoreUI.children[0].style.backgroundColor = colorHex;
        }
    }
};


