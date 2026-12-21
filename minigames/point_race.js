// =====================================
// minigames/point_race.js
// ポイントレース プラグイン
// ★シード値による共通チェックポイント生成（ユーザー間で位置の順番は完全一致）
// ★チェックポイントの取得判定はローカルで独立して進行（早い者勝ちではない）
// ★crown_chase.js の矢印ガイドを応用して次のチェックポイントの方向を指示
// ★落下時はリタイアにならず、前回通過したチェックポイントに復帰する
// ★🚩取得時のみスコアを送信し、リアルタイムで他ユーザーと順位を比較・表示する機能
// ★アイテムの出現条件と完全に同じ判定を導入し、複数階層（242などの下段）にも対応
// =====================================

window.MinigamePlugins = window.MinigamePlugins || {};

window.MinigamePlugins['point_race'] = {
    isPlaying: false,
    isPrepared: false,
    settings: null,
    timeLimit: 3,
    remainTime: 0,
    
    myScore: 0, // 通過したチェックポイント数
    scoreUI: null,
    
    validFloors: [],
    checkpointSequence: [],      // 生成されたチェックポイントの座標リスト
    currentCheckpointIndex: 0,   // 現在目指しているチェックポイントのインデックス
    
    checkpointGroup: null,       // チェックポイントのメッシュ
    guideArrow: null,            // 方向指示矢印
    
    respawnTimer: 0,
    isRespawning: false,

    originalExecuteRetire: null,
    originalReplyMyScore: null,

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
        console.log("[Point Race] Initializing...");
        this.isPlaying = false;
        this._retired = false;
        this.isPrepared = false;
        this.settings = settings;
        this.timeLimit = settings && settings.time ? parseInt(settings.time, 10) : 3;
        
        this.myScore = 0;
        this.respawnTimer = 0;
        this.isRespawning = false;
        
        this.validFloors = [];
        this.checkpointSequence = [];
        this.currentCheckpointIndex = 0;

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const self = this;

        // 1. 落下フック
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

        // 2. スコア同期のフック（コア側からの要請時）
        this.originalReplyMyScore = window.MinigameManager.replyMyScore;
        window.MinigameManager.replyMyScore = function() {
            if (this.currentProposal && this.currentProposal.gameId === 'point_race') {
                if (this.state !== 'PLAYING') return;
                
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
                    statusEl.style.color = '#00ffcc';
                }
            } else {
                if (self.originalReplyMyScore) self.originalReplyMyScore.call(this);
            }
        };
    },

    // ==========================================
    // 1. シード付き疑似乱数とチェックポイントのリスト生成
    // ==========================================
    createPRNG: function(seed) {
        return function() {
            var t = seed += 0x6D2B79F5;
            t = Math.imul(t ^ t >>> 15, t | 1);
            t ^= t + Math.imul(t ^ t >>> 7, t | 61);
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        }
    },

    collectValidFloors: function() {
        if (!window.MapGenerator) return;
        const { parsedMap, mapW, mapD } = window.MapGenerator.parseMap();
        const rawMap = window.MapGenerator.rawMapData;
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;

        // アイテム出現と同様に最外周を省く
        for (let x = 1; x < mapW - 1; x++) {
            for (let z = 1; z < mapD - 1; z++) {
                let str = rawMap[x][z] || "0";
                let currentY = 0;
                let isSolid = true;
                
                // 下から上へ解析
                for (let i = str.length - 1; i >= 0; i--) {
                    let val = parseInt(str[i], 10);
                    let height = val * 0.5;
                    
                    if (isSolid && val > 0) {
                        let py = currentY + height;
                        let isOdd = (val % 2 !== 0);
                        let spaceVal = (i - 1 >= 0) ? parseInt(str[i - 1], 10) : -1;
                        
                        // ブロックの上空が空いているかどうかの判定
                        if (spaceVal > 0 || spaceVal === -1) {
                            if (val !== 6) { // 外壁除外
                                if (isOdd) {
                                    let corners = window.MapGenerator.getCornerHeights(parsedMap, mapW, mapD, x, z, py);
                                    py = corners.center;
                                }
                                
                                // 高さを論理座標の 10.0 以下に制限
                                if (py <= 10.0) {
                                    let px = (x - mapW / 2 + 0.5) * bs;
                                    let pz = (z - mapD / 2 + 0.5) * bs;
                                    this.validFloors.push({ x: px, y: py * bs, z: pz });
                                }
                            }
                        }
                    }
                    currentY += height;
                    isSolid = !isSolid;
                }
            }
        }
    },

    generateCheckpoints: function(seed) {
        const prng = this.createPRNG(seed);
        this.checkpointSequence = [];
        
        // 余裕を持って1000個生成しておく
        for (let i = 0; i < 1000; i++) {
            let idx = Math.floor(prng() * this.validFloors.length);
            this.checkpointSequence.push(this.validFloors[idx]);
        }
    },

    // ==========================================
    // 2. メッシュ・エフェクト・ガイドの生成
    // ==========================================
    createCheckpointMesh: function() {
        this.checkpointGroup = new THREE.Group();
        
        // 光る円柱エフェクト
        const cylGeo = new THREE.CylinderGeometry(2.0, 2.0, 15.0, 16, 1, true);
        const cylMat = new THREE.MeshBasicMaterial({ color: 0x00ffcc, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false });
        const cylMesh = new THREE.Mesh(cylGeo, cylMat);
        cylMesh.position.y = 7.5; 
        this.checkpointGroup.add(cylMesh);

        // 床のリング
        const ringGeo = new THREE.RingGeometry(1.5, 2.5, 32);
        const ringMat = new THREE.MeshBasicMaterial({ color: 0x00ffcc, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false });
        const ringMesh = new THREE.Mesh(ringGeo, ringMat);
        ringMesh.rotation.x = -Math.PI / 2;
        ringMesh.position.y = 0.5; 
        this.checkpointGroup.add(ringMesh);

        // 中心に浮かぶ旗のアイコン
        const canvas = document.createElement('canvas');
        canvas.width = 128; canvas.height = 128;
        const ctx = canvas.getContext('2d');
        ctx.font = 'bold 80px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.shadowColor = 'rgba(0,0,0,0.8)'; ctx.shadowBlur = 4;
        ctx.shadowOffsetX = 2; ctx.shadowOffsetY = 2;
        ctx.fillStyle = '#ffffff'; ctx.fillText('🚩', 64, 64);
        
        const tex = new THREE.CanvasTexture(canvas);
        const spriteMat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true, depthWrite: false });
        const sprite = new THREE.Sprite(spriteMat);
        sprite.scale.set(3, 3, 1);
        sprite.position.y = 4.0;
        this.checkpointGroup.add(sprite);

        // 最初は隠しておく
        this.checkpointGroup.position.set(0, -100, 0);

        if (typeof scene !== 'undefined') {
            scene.add(this.checkpointGroup);
        }
    },

    createGuideArrow: function() {
        const canvas = document.createElement('canvas');
        canvas.width = 128; canvas.height = 128;
        const ctx = canvas.getContext('2d');
        
        ctx.fillStyle = 'rgba(0, 255, 204, 0.8)'; // チェックポイントと同系統のシアン
        ctx.beginPath();
        ctx.moveTo(64, 118); ctx.lineTo(100, 58); ctx.lineTo(76, 58);
        ctx.lineTo(76, 10); ctx.lineTo(52, 10); ctx.lineTo(52, 58);
        ctx.lineTo(28, 58); ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'; ctx.stroke();

        const tex = new THREE.CanvasTexture(canvas);
        const geo = new THREE.PlaneGeometry(4, 4);
        geo.rotateX(-Math.PI / 2); 
        
        const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false });
        this.guideArrow = new THREE.Mesh(geo, mat);
        this.guideArrow.visible = false;
        
        if (typeof scene !== 'undefined') {
            scene.add(this.guideArrow);
        }
    },

    // ==========================================
    // 3. ゲームループと判定
    // ==========================================
    // 準備処理（途中入室・遅延開始でも旗が見えるよう start/update どちらからでも呼べる）
    prepare: function() {
        if (this.isPrepared) return true;
        if (!window.MinigameManager || !(window.MinigameManager.targetStartTime > 0)) return false;
        this.isPrepared = true;
        this.collectValidFloors();
        this.generateCheckpoints(window.MinigameManager.targetStartTime);
        this.createCheckpointMesh();
        this.createGuideArrow();
        this.createUI();
        this.updateCheckpointVisual(); // 生成直後に現在の旗を表示する
        return true;
    },

    start: function() {
        console.log("[Point Race] Game Started!");
        this.isPlaying = true;
        this.remainTime = this.timeLimit * 60;

        this.currentCheckpointIndex = 0;
        this.prepare();
        this.updateCheckpointVisual();
        
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#00ffcc; font-weight:bold;">🚩 ポイントレース開始！ 矢印を追え！ 🚩</span>', 'sys');
        }
    },

    update: function(delta) {
        if (!this.isPrepared) {
            this.prepare();
            return;
        }

        if (!this.isPlaying) return;

        this.remainTime -= delta;
        if (this.remainTime <= 0) {
            this.remainTime = 0;
            this.finishGame();
            return;
        }

        let m = Math.floor(this.remainTime / 60);
        let s = Math.floor(this.remainTime % 60);
        let timeStr = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        if (window.MinigameUI) window.MinigameUI.updateTimer(timeStr);

        // 落下を main.js のリスポーン(-30)より手前(-20)で検知（観戦・不参加・リタイア済みでは発動しない）
        if (this._canFallPenalty() && typeof player !== 'undefined' && player) {
            if (player.position.y < -20) {
                this.handleFallPenalty();
            }
        }

        // 落下ペナルティ (スタン)
        if (this.isRespawning) {
            this.respawnTimer -= delta;
            if (typeof player !== 'undefined' && player) {
                if (window.moveVector) window.moveVector.set(0, 0);  
                
                // 前回通過したチェックポイントがあれば座標を固定し、なければ初期スポーン地点に固定する
                if (this.currentCheckpointIndex > 0 && this.checkpointSequence[this.currentCheckpointIndex - 1]) {
                    let lastCp = this.checkpointSequence[this.currentCheckpointIndex - 1];
                    player.position.x = lastCp.x;
                    player.position.z = lastCp.z;
                } else if (window.MapManager && typeof window.MapManager.getSpawnPosition === 'function') {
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

        // チェックポイントの回転アニメーション
        if (this.checkpointGroup && this.checkpointGroup.children[0]) {
            this.checkpointGroup.children[0].rotation.y += delta * 2.0;
            this.checkpointGroup.children[2].position.y = 4.0 + Math.sin(performance.now() * 0.005) * 0.5;
        }

        // ====================================================
        // ★ チェックポイントの通過判定と矢印ガイドの更新
        // ====================================================
        if (!window.isSpectatorMode && !this._isMyRetired() && this._isParticipant() && typeof player !== 'undefined' && player) {
            let targetPos = this.checkpointSequence[this.currentCheckpointIndex];
            
            if (targetPos) {
                // 1. 矢印ガイドの更新
                if (this.guideArrow) {
                    this.guideArrow.visible = true;
                    this.guideArrow.position.set(player.position.x, player.position.y + 0.2, player.position.z);
                    this.guideArrow.lookAt(targetPos.x, this.guideArrow.position.y, targetPos.z);
                }

                // 2. 通過（接触）判定
                let dx = player.position.x - targetPos.x;
                let dz = player.position.z - targetPos.z;
                let dy = player.position.y - targetPos.y;
                
                // 半径3.0の円柱範囲内に入ったか
                if (dx * dx + dz * dz <= 9.0 && dy >= -2.0 && dy <= 10.0) {
                    this.currentCheckpointIndex++;
                    this.myScore = this.currentCheckpointIndex;
                    
                    this.updateScoreUI();
                    this.syncMyScoreToManager(); // フラグ取得時のみ送信
                    this.updateCheckpointVisual();
                    
                    if (typeof window.addLog === 'function') {
                        window.addLog('<span style="color:#00ffcc;">🚩 チェックポイント通過！ 次へ急げ！</span>', 'sys');
                    }
                }
            }
        } else {
            if (this.guideArrow) this.guideArrow.visible = false;
        }
    },

    updateCheckpointVisual: function() {
        let nextPos = this.checkpointSequence[this.currentCheckpointIndex];
        if (nextPos && this.checkpointGroup) {
            this.checkpointGroup.position.set(nextPos.x, nextPos.y, nextPos.z);
        } else if (this.checkpointGroup) {
            this.checkpointGroup.position.set(0, -100, 0); // 弾切れフェイルセーフ
        }
    },

    // ==========================================
    // 4. 通信ネットワークとスコア受信
    // ==========================================
    handleNetwork: function(data) {
        if (data.action === 'sync_score') {
            // 受信したデータでメンバーリストと内部スコアを更新
            if (window.MinigameManager && window.MinigameManager.resultData) {
                const targetData = window.MinigameManager.resultData.find(d => String(d.id) === String(data.userId));
                if (targetData && !targetData.isRetired) {
                    targetData.scoreValue = data.score;
                    targetData.scoreText = data.text;
                    if (data.status) targetData.statusText = data.status;
                    
                    targetData.currentScoreValue = data.score;
                    targetData.currentScoreText = data.text;
                    if (data.status) targetData.currentStatusText = data.status;
                }
            }
            // メンバーリストUIの直接更新
            const statusEl = document.getElementById('member-score-' + String(data.userId));
            if (statusEl) {
                statusEl.innerText = data.text;
                statusEl.style.color = '#00ffcc';
            }
            
            // スコアが更新されたので順位を再計算
            this.updateRankUI();
        }
    },

    syncMyScoreToManager: function(statusText = "") {
        if (!this._canSyncScore()) return;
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
            // 他プレイヤーにスコアを知らせ、順位計算を促す専用パケット
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'sync_score', userId: myId, score: this.myScore, text: cText, status: statusText }
            });
            
            // コア側のデータ保持用（リザルトのため）
            window.MultiplayerManager.sendData({
                type: 'mg_update_score',
                userId: myId,
                scoreValue: this.myScore,
                scoreText: cText,
                statusText: statusText,
                isRetired: this._isMyRetired()
            });
        }
        
        const statusEl = document.getElementById('member-score-' + myId);
        if (statusEl) {
            statusEl.innerText = cText;
            statusEl.style.color = '#00ffcc';
        }
        
        // 自分のスコアが更新されたので順位を再計算
        this.updateRankUI();
    },

    // ==========================================
    // 5. UI・ペナルティ・リザルト管理
    // ==========================================
    updateRankUI: function() {
        if (!window.MinigameManager || !window.MinigameManager.resultData) return;
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        
        // 全プレイヤーのスコアを収集
        let scores = [];
        window.MinigameManager.resultData.forEach(d => {
            if (!d.isRetired) {
                scores.push({ id: String(d.id), score: d.scoreValue || 0 });
            }
        });

        // 降順（スコアが高い順）にソート
        scores.sort((a, b) => b.score - a.score);

        // 同一スコアを考慮して自分の順位を決定
        let myRank = 0;
        let currentRank = 1;
        for (let i = 0; i < scores.length; i++) {
            if (i > 0 && scores[i].score < scores[i-1].score) {
                currentRank = i + 1;
            }
            if (scores[i].id === myId) {
                myRank = currentRank;
                break;
            }
        }

        const rankEl = document.getElementById('point-race-rank');
        if (rankEl) {
            if (myRank === 0) {
                rankEl.innerText = '-位';
                rankEl.style.color = 'white';
                rankEl.style.borderColor = '#555';
            } else if (myRank === 1) {
                rankEl.innerText = '1位';
                rankEl.style.color = '#FFD700'; // 金色
                rankEl.style.borderColor = '#FFD700';
            } else if (myRank === 2) {
                rankEl.innerText = '2位';
                rankEl.style.color = '#C0C0C0'; // 銀色
                rankEl.style.borderColor = '#C0C0C0';
            } else if (myRank === 3) {
                rankEl.innerText = '3位';
                rankEl.style.color = '#cd7f32'; // 銅色
                rankEl.style.borderColor = '#cd7f32';
            } else {
                rankEl.innerText = myRank + '位';
                rankEl.style.color = 'white';  // その他は白
                rankEl.style.borderColor = '#555';
            }
        }
    },

    createUI: function() {
        this.scoreUI = document.createElement('div');
        this.scoreUI.id = 'point-race-ui';
        
        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 
        
        let colorHex = '#00ffcc';
        
        // 縦に並べるための親コンテナ設定
        this.scoreUI.style.cssText = `position: absolute; left: 10px; top: ${topExclusionHeight + 15}px; z-index: 100; pointer-events: none; display: flex; flex-direction: column; gap: 5px;`;
        
        this.scoreUI.innerHTML = `
            <div id="point-race-rank" style="font-size:20px; font-weight:bold; color:white; text-shadow: 0 2px 4px rgba(0,0,0,0.8); background: rgba(0,0,0,0.6); border: 2px solid #555; border-radius: 8px; padding: 2px 12px; display: inline-block; width: fit-content;">-位</div>
            <div style="background: rgba(0,0,0,0.6); border: 2px solid ${colorHex}; border-radius: 12px; padding: 5px 15px; color: white; font-size: 20px; font-weight: bold; font-family: monospace; box-shadow: 0 4px 10px rgba(0,0,0,0.5); display: flex; align-items: center; gap: 8px;">
                <span style="font-size:24px; filter: drop-shadow(0 0 5px ${colorHex}); text-shadow: 0 0 10px ${colorHex};">🚩</span> <span id="point-race-score-count">0 pt</span>
            </div>
        `;
        
        const uiLayer = document.getElementById('ui-layer');
        if (uiLayer) uiLayer.appendChild(this.scoreUI);
        
        // UI生成時に初期順位を計算
        this.updateRankUI();
    },

    updateScoreUI: function() {
        const countEl = document.getElementById('point-race-score-count');
        if (countEl) countEl.innerText = `${this.myScore} pt`;
    },

    handleFallPenalty: function() {
        if (!this._canFallPenalty()) return;
        if (this.isRespawning) return;
        this.isRespawning = true;
        this.respawnTimer = 3.0; 
        
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#ffaa00;">落下ペナルティ！ 前回のチェックポイントから復帰します。(3秒間停止)</span>', 'sys');
        }

        if (typeof player !== 'undefined' && player) {
            // 前回通過したチェックポイントがある場合はそこへ復帰、なければ初期位置
            if (this.currentCheckpointIndex > 0 && this.checkpointSequence[this.currentCheckpointIndex - 1]) {
                let lastCp = this.checkpointSequence[this.currentCheckpointIndex - 1];
                player.position.set(lastCp.x, lastCp.y + 5.0, lastCp.z);
            } else if (window.MapManager && typeof window.MapManager.respawnPlayer === 'function') {
                window.MapManager.respawnPlayer();
            } else {
                player.position.set(0, 20, 0); 
            }
            if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
            if (typeof window.setIsJumping === 'function') window.setIsJumping(true); 
            if (window.ItemSystem) window.ItemSystem.isOnNet = true;
        }

        if (window.MultiplayerManager && typeof window.MultiplayerManager.forceSendPos === 'function') {
            window.MultiplayerManager.forceSendPos();
        }
    },

    finishGame: function() {
        if (!this.isPlaying) return;
        this.isPlaying = false;

        this.updateScoreUI();
        this.syncMyScoreToManager("タイムアップ"); 

        if (window.MinigameManager) window.MinigameManager.endGame();
    },

    onRetire: function(userId) {
        if (String(userId) === this._myId()) this._retired = true;
        if (window.MinigameManager && window.MinigameManager.resultData) {
            const data = window.MinigameManager.resultData.find(d => String(d.id) === String(userId));
            if (data) {
                data.isRetired = true;
                data.scoreValue = -1; 
                data.scoreText = "リタイア";
                data.statusText = "リタイア";
            }
        }
        // 他ユーザーがリタイアした時も順位が変わる可能性があるので再計算
        this.updateRankUI();
    },

    end: function() {
        console.log("[Point Race] Game Ended.");
        this.isPlaying = false;
        this.isPrepared = false;
        
        if (window.ItemSystem) window.ItemSystem.isOnNet = false; 
        
        if (typeof player !== 'undefined' && player) {
            player.traverse(child => { if (child.isMesh) child.visible = true; });
        }

        if (this.originalExecuteRetire) window.MinigameManager.executeRetire = this.originalExecuteRetire;
        if (this.originalReplyMyScore) window.MinigameManager.replyMyScore = this.originalReplyMyScore;

        if (this.checkpointGroup && typeof scene !== 'undefined') {
            scene.remove(this.checkpointGroup);
            this.checkpointGroup.children.forEach(child => {
                if (child.geometry) child.geometry.dispose();
                if (child.material) child.material.dispose();
            });
            this.checkpointGroup = null;
        }
        
        if (this.guideArrow && typeof scene !== 'undefined') {
            scene.remove(this.guideArrow);
            this.guideArrow.material.map.dispose();
            this.guideArrow.material.dispose();
            this.guideArrow.geometry.dispose();
            this.guideArrow = null;
        }

        if (this.scoreUI) {
            this.scoreUI.remove();
            this.scoreUI = null;
        }

        this.validFloors = [];
        this.checkpointSequence = [];
    },

    // コア連携用インターフェース
    getScoreValue: function() { return this._isMyRetired() ? -1 : this.myScore; },
    getScoreString: function() { return this._isMyRetired() ? "リタイア" : `${this.myScore} pt`; },
    getStatusString: function() { return this._isMyRetired() ? "リタイア" : (this.isPlaying ? "プレイ中" : "終了"); }
};
