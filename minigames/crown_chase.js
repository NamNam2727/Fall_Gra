// =====================================
// minigames/crown_chase.js
// クラウンチェイス プラグイン
// ★シード付き疑似乱数を用いた決定論的配置
// ★positionHistoryを利用したラグ補正付き接触判定
// ★コアに手を加えないUIフックと競合解決ロジック
// ★落下時のリスポーン位置を MapManager の固有位置に変更
// =====================================

window.MinigamePlugins = window.MinigamePlugins || {};

window.MinigamePlugins['crown_chase'] = {
    isPlaying: false,
    isPrepared: false,
    settings: null,
    timeLimit: 3,
    remainTime: 0,
    
    // 👑の状態管理
    crownState: 'SPAWNED', // 'SPAWNED' (ドロップ中) or 'HELD' (誰かが所持)
    crownOwner: null,      // userId
    crownPos: new THREE.Vector3(0, 0, 0),
    lastCrownStateChangeTime: 0,
    currentCrownTimestamp: 0,
    
    validFloors: [],
    dropCrownSprite: null,
    remoteCrownSprites: {}, // userId -> sprite
    guideArrow: null,
    
    prevKbTimer: 0,
    
    respawnTimer: 0,
    isRespawning: false,
    penaltyType: null, // 'fall' or 'stun'

    scoreUI: null,

    // オリジナルの関数退避用
    originalExecuteRetire: null,
    originalReplyMyScore: null,
    originalUpdateSlotUI: null,
    originalUseItem: null,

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
        console.log("[Crown Chase] Initializing...");
        this.isPlaying = false;
        this._retired = false;
        this.isPrepared = false;
        this.settings = settings;
        this.timeLimit = settings && settings.time ? parseInt(settings.time, 10) : 3;
        
        this.crownState = 'SPAWNED';
        this.crownOwner = null;
        this.lastCrownStateChangeTime = 0;
        this.currentCrownTimestamp = 0;
        
        this.validFloors = [];
        this.remoteCrownSprites = {};
        this.prevKbTimer = 0;
        
        this.respawnTimer = 0;
        this.isRespawning = false;
        this.penaltyType = null;
        this._crownExitHandledFor = null;
        this._crownStateRequestedAt = 0;
        this._crownStateReceived = false;

        // メッシュ・UI等の生成
        this.createCrownSprites();
        this.createGuideArrow();
        this.createUI();
        this.collectValidFloors();

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const self = this;

        // 1. リタイア処理のフック
        // 落下（main.js のフラグあり）は落下ペナルティ、無ければ本当のリタイアとして👑をドロップ
        this.originalExecuteRetire = window.MinigameManager.executeRetire;
        window.MinigameManager.executeRetire = () => {
            if (window._fallPenaltyPending) {
                window._fallPenaltyPending = false;
                if (this._canFallPenalty()) this.handleFallPenalty();
                return;
            }
            if (String(this.crownOwner) === myId && typeof player !== 'undefined' && player) {
                let ts = Date.now();
                let dropPos = player.position.clone();
                this.dropCrown(dropPos, ts);
                if (window.MultiplayerManager) {
                    window.MultiplayerManager.sendData({
                        type: 'mg_plugin_sync',
                        data: { action: 'drop_crown', pos: dropPos, timestamp: ts }
                    });
                }
            }
            this.originalExecuteRetire.call(window.MinigameManager);
        };

        // 2. リザルト・メンバーリスト用スコアのフック
        this.originalReplyMyScore = window.MinigameManager.replyMyScore;
        window.MinigameManager.replyMyScore = function() {
            if (this.currentProposal && this.currentProposal.gameId === 'crown_chase') {
                if (this.state !== 'PLAYING') return;
                
                const myData = this.resultData.find(d => String(d.id) === myId);
                if (!myData || window.isSpectatorMode && !(myData && myData.isRetired)) return;
                let cVal = 0, cText = "-", cStatus = "負け";

                if (myData && myData.isRetired) {
                    cVal = 0;
                    cText = "-";
                    cStatus = "リタイア";
                } else if (self.crownState === 'SPAWNED') {
                    cVal = 0;
                    cText = "-";
                    cStatus = "引き分け";
                } else {
                    cVal = (String(self.crownOwner) === myId) ? 1 : 0;
                    cText = (String(self.crownOwner) === myId) ? '👑' : '-';
                    cStatus = (String(self.crownOwner) === myId) ? "勝ち" : "負け";
                }

                if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                    window.MultiplayerManager.sendData({
                        type: 'mg_reply_score', userId: myId, currentScoreText: cText, currentScoreValue: cVal, currentStatusText: cStatus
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
                    statusEl.style.color = (cVal === 1) ? '#ffaa00' : '#ffffff';
                }
            } else {
                if (self.originalReplyMyScore) self.originalReplyMyScore.call(this);
            }
        };

        // 3. アイテムスロット表示のフック (👑で上書き)
        if (window.ItemSystem) {
            this.originalUpdateSlotUI = window.ItemSystem.updateSlotUI;
            window.ItemSystem.updateSlotUI = function() {
                if (String(self.crownOwner) === myId) {
                    if (this.slotUI) {
                        this.slotUI.classList.add('active');
                        this.slotUI.innerHTML = '<div style="font-size:30px; filter: drop-shadow(0 0 5px #ffaa00); text-shadow: 0 0 10px #ffaa00; pointer-events: none;">👑</div>';
                    }
                } else {
                    self.originalUpdateSlotUI.call(this);
                }
            }.bind(window.ItemSystem);

            // 4. アイテム使用のフック (👑所持中は使用不可)
            this.originalUseItem = window.ItemSystem.useItem;
            window.ItemSystem.useItem = function() {
                if (String(self.crownOwner) === myId) {
                    if (typeof window.addLog === 'function') window.addLog('<span style="color:#ffaa00;">王冠所持中はアイテムを使用できません！</span>', 'sys');
                    return;
                }
                self.originalUseItem.call(this);
            }.bind(window.ItemSystem);
        }
    },

    // ==========================================
    // ユーティリティと初期準備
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
        const bs = typeof blockSize !== 'undefined' ? blockSize : 4.0;

        for (let x = 0; x < mapW; x++) {
            for (let z = 0; z < mapD; z++) {
                let layers = parsedMap[x][z];
                if (!layers || layers.length === 0) continue;
                
                let topLayer = layers[layers.length - 1];
                if (!topLayer.isOdd && topLayer.val === 6) continue; // 障害物などはスキップ（坂道上面は除く）

                let yT = topLayer.top;
                if (topLayer.isOdd) {
                    let corners = window.MapGenerator.getCornerHeights(parsedMap, mapW, mapD, x, z, yT);
                    yT = corners.center;
                }
                let px = (x - mapW / 2 + 0.5) * bs;
                let pz = (z - mapD / 2 + 0.5) * bs;
                
                // アイテムの出現位置と同様に高すぎる場所を省く
                if (yT <= 10.0) {
                    this.validFloors.push({ x: px, y: yT * bs, z: pz });
                }
            }
        }
    },

    createCrownSprites: function() {
        const createTex = () => {
            const canvas = document.createElement('canvas');
            canvas.width = 256; canvas.height = 256;
            const ctx = canvas.getContext('2d');
            ctx.font = '180px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.shadowColor = '#ffaa00'; ctx.shadowBlur = 20;
            ctx.fillText('👑', 128, 128);
            return new THREE.CanvasTexture(canvas);
        };
        const tex = createTex();
        
        // alphaTest と depthWrite を追加し、壁貫通（透過アーティファクト）を防止
        const matDrop = new THREE.SpriteMaterial({ map: tex, transparent: true, alphaTest: 0.5, depthTest: true, depthWrite: true });
        this.dropCrownSprite = new THREE.Sprite(matDrop);
        this.dropCrownSprite.scale.set(4, 4, 1);
        this.dropCrownSprite.visible = false;
        if (typeof scene !== 'undefined') scene.add(this.dropCrownSprite);
    },


    // 矢印ガイドを目標へ向ける。水平方向だけでなく高低差も傾きに反映する。
    // 目標が上なら矢印の先が上向き、下なら下向きになる（傾き上限±90度）。
    updateGuideArrow: function(targetPos) {
        if (!this.guideArrow || !targetPos) return;
        this.guideArrow.visible = true;
        this.guideArrow.position.set(player.position.x, player.position.y + 0.2, player.position.z);
        const dx = targetPos.x - player.position.x;
        const dz = targetPos.z - player.position.z;
        const dy = targetPos.y - player.position.y;
        const horiz = Math.sqrt(dx * dx + dz * dz);
        // 真上・真下に近い時は水平方向が定まらないので前回の向きを保つ
        // 矢印テクスチャの先端はローカル+Z方向（キャンバス下向きの矢印を
        // rotateX(-90度)で床に倒したため）。ヨーは+Z基準で求める
        if (horiz > 0.5) this._guideYaw = Math.atan2(dx, dz);
        const maxPitch = Math.PI / 2; // 90度（真上・真下まで向く）
        let pitch = Math.atan2(dy, Math.max(horiz, 0.001));
        pitch = Math.max(-maxPitch, Math.min(maxPitch, pitch));
        this.guideArrow.rotation.order = 'YXZ';
        this.guideArrow.rotation.set(-pitch, this._guideYaw || 0, 0); // +Z先端はX回転の負方向で上を向く
    },

    createGuideArrow: function() {
        const canvas = document.createElement('canvas');
        canvas.width = 128; canvas.height = 128;
        const ctx = canvas.getContext('2d');
        
        // 先端がローカル+Z方向になるよう、下向きの矢印を描画（床に倒すと+Zを指す）
        ctx.fillStyle = 'rgba(255, 170, 0, 0.8)';
        ctx.beginPath();
        ctx.moveTo(64, 118); ctx.lineTo(100, 58); ctx.lineTo(76, 58);
        ctx.lineTo(76, 10); ctx.lineTo(52, 10); ctx.lineTo(52, 58);
        ctx.lineTo(28, 58); ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'; ctx.stroke();

        const tex = new THREE.CanvasTexture(canvas);
        const geo = new THREE.PlaneGeometry(4, 4);
        geo.rotateX(-Math.PI / 2); // 床と平行
        
        const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, side: THREE.DoubleSide });
        this.guideArrow = new THREE.Mesh(geo, mat);
        this.guideArrow.visible = false;
        
        if (typeof scene !== 'undefined') scene.add(this.guideArrow);
    },

    // ==========================================
    // ゲームの進行
    // ==========================================
    start: function() {
        console.log("[Crown Chase] Game Started!");
        this.isPlaying = true;
        this.remainTime = this.timeLimit * 60;
        
        // 途中入室（開始時刻から大きく過ぎている）場合は初期配置を勝手に作らず、
        // 他クライアントへ現在の王冠状態を問い合わせる（応答が無ければ update で初期配置にフォールバック）
        const mgr = window.MinigameManager;
        const lateJoin = mgr && mgr.targetStartTime > 0 && (Date.now() - mgr.targetStartTime > 5000);
        if (lateJoin && this.currentCrownTimestamp === 0) {
            this._crownStateRequestedAt = Date.now();
            if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                window.MultiplayerManager.sendData({
                    type: 'mg_plugin_sync',
                    data: { action: 'request_crown_state', userId: this._myId() }
                });
            }
            return;
        }

        // STARTアニメーションが完了した直後に王冠をスポーンさせる
        if (this.currentCrownTimestamp === 0 && window.MinigameManager.targetStartTime > 0) {
            if (this.validFloors.length === 0) this.collectValidFloors();
            let prng = this.createPRNG(window.MinigameManager.targetStartTime);
            let idx = Math.floor(prng() * this.validFloors.length);
            let pos = this.validFloors[idx];
            
            this.respawnCrown(pos, window.MinigameManager.targetStartTime);
            if (typeof window.addLog === 'function') {
                window.addLog('<span style="color:#ffaa00; font-weight:bold;">👑 マップのどこかに王冠が出現した！ 👑</span>', 'sys');
            }
        }
    },

    update: function(delta) {
        if (!this.isPlaying) return;

        // 落下判定 (main.jsのリスポーン(-30)より手前(-20)で検知。観戦・不参加・リタイア済みでは発動しない)
        if (this._canFallPenalty() && typeof player !== 'undefined' && player && player.position.y < -20 && !this.isRespawning) {
            this.handleFallPenalty();
        }

        this.checkCrownOwnerExit();
        this.checkCrownStateFallback();

        this.remainTime -= delta;
        if (this.remainTime <= 0) {
            this.remainTime = 0;
            this.finishGame();
            return;
        }

        let m = Math.floor(this.remainTime / 60);
        let s = Math.floor(this.remainTime % 60);
        if (window.MinigameUI) window.MinigameUI.updateTimer(`${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`);

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');

        // デスペナルティ・硬直の進行
        if (this.isRespawning) {
            this.respawnTimer -= delta;
            if (typeof player !== 'undefined' && player) {
                if (window.moveVector) window.moveVector.set(0, 0);   
                
                // ★修正: 落下時のみマップ固有のリスポーン位置へワープ、奪われた時(stun)はその場に留まる
                if (this.penaltyType === 'fall') {
                    if (window.MapManager && typeof window.MapManager.getSpawnPosition === 'function') {
                        const spawnPos = window.MapManager.getSpawnPosition(window.MapManager.currentMapId);
                        player.position.x = spawnPos.x;
                        player.position.z = spawnPos.z;
                    } else {
                        player.position.x = 0; player.position.z = 0;
                    }
                }
                
                if (window.ItemSystem) window.ItemSystem.isOnNet = true;
                const isVisible = Math.floor(this.respawnTimer * 10) % 2 === 0;
                player.traverse(child => { if (child.isMesh) child.visible = isVisible; });
            }
            if (this.respawnTimer <= 0) {
                this.isRespawning = false;
                this.penaltyType = null;
                if (window.ItemSystem) window.ItemSystem.isOnNet = false;
                if (typeof player !== 'undefined' && player) {
                    player.traverse(child => { if (child.isMesh) child.visible = true; });
                }
            }
        } else {
            // ボムによるノックバックの検知とドロップ
            let kbTimer = 0;
            if (window.ItemEffects && window.ItemEffects.knockback) kbTimer = window.ItemEffects.knockback.timer;
            else if (window.ItemSystem && window.ItemSystem.knockback) kbTimer = window.ItemSystem.knockback.timer;

            if (kbTimer > 0 && this.prevKbTimer <= 0 && String(this.crownOwner) === myId && typeof player !== 'undefined') {
                let ts = Date.now();
                let dropPos = player.position.clone();
                dropPos.y += 1.0;
                this.dropCrown(dropPos, ts);
                if (window.MultiplayerManager) {
                    window.MultiplayerManager.sendData({
                        type: 'mg_plugin_sync', data: { action: 'drop_crown', pos: dropPos, timestamp: ts }
                    });
                }
                if (typeof window.addLog === 'function') window.addLog('<span style="color:#ff4444;">💥 爆発で王冠を落としてしまった！</span>', 'sys');
            }
            this.prevKbTimer = kbTimer;

            // クールダウンが明けていれば接触判定
            if (Date.now() - this.lastCrownStateChangeTime >= 300) {
                this.checkCollision(myId);
            }
        }

        this.updateVisuals(delta, myId);
    },

    // ==========================================
    // 接触判定とラグ補正
    // ==========================================
    // 王冠所持者が退室・リタイアしたら王冠を決定的な位置へ再配置する
    checkCrownOwnerExit: function() {
        if (!this.isPlaying || this.crownState !== 'HELD' || !this.crownOwner) return;
        const ownerId = String(this.crownOwner);
        if (ownerId === this._myId()) return;
        const others = (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) || {};
        const mgr = window.MinigameManager;
        const ownerData = (mgr && mgr.resultData) ? mgr.resultData.find(d => String(d.id) === ownerId) : null;
        const ownerGone = !others[ownerId];
        const ownerRetired = !!(ownerData && ownerData.isRetired);
        if (!ownerGone && !ownerRetired) return;
        const handledKey = ownerId + '@' + this.currentCrownTimestamp;
        if (this._crownExitHandledFor === handledKey) return;
        this._crownExitHandledFor = handledKey;
        if (this.validFloors.length === 0) this.collectValidFloors();
        if (this.validFloors.length === 0) return;
        // 全クライアントで同じ位置になるよう、開始時刻と所持開始時刻から決定的に選ぶ
        const seed = ((mgr && mgr.targetStartTime) || 0) + this.currentCrownTimestamp;
        const prng = this.createPRNG(seed);
        const pos = this.validFloors[Math.floor(prng() * this.validFloors.length)];
        const ts = this.currentCrownTimestamp + 1;
        this.respawnCrown(pos, ts);
        if (window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'respawn_crown', pos: pos, timestamp: ts }
            });
        }
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#ffaa00;">👑 王冠の所持者がいなくなったため、王冠が再配置された！</span>', 'sys');
        }
    },

    // 途中入室時の状態問い合わせに応答が無ければ初期配置にフォールバックする
    checkCrownStateFallback: function() {
        if (!this.isPlaying || this._crownStateReceived) return;
        if (!this._crownStateRequestedAt || this.currentCrownTimestamp !== 0) return;
        if (Date.now() - this._crownStateRequestedAt < 2000) return;
        this._crownStateRequestedAt = 0;
        const mgr = window.MinigameManager;
        if (mgr && mgr.targetStartTime > 0) {
            if (this.validFloors.length === 0) this.collectValidFloors();
            if (this.validFloors.length === 0) return;
            const prng = this.createPRNG(mgr.targetStartTime);
            const pos = this.validFloors[Math.floor(prng() * this.validFloors.length)];
            this.respawnCrown(pos, mgr.targetStartTime);
        }
    },

    checkCollision: function(myId) {
        if (window.isSpectatorMode || this._isMyRetired() || !this._isParticipant() || typeof player === 'undefined' || !player || this.isRespawning) return;

        const HIT_RADIUS = 3.0; 

        if (this.crownState === 'SPAWNED') {
            // ドロップ状態の王冠を取得
            let dx = player.position.x - this.crownPos.x;
            let dz = player.position.z - this.crownPos.z;
            let dy = Math.abs(player.position.y - this.crownPos.y);
            
            if (Math.hypot(dx, dz) < HIT_RADIUS && dy < 3.0) {
                this.tryTakeCrown(myId, 'drop');
            }
        } else if (this.crownState === 'HELD' && String(this.crownOwner) !== myId) {
            // 他人が持っている王冠を奪取
            let targetPlayer = window.MultiplayerManager ? window.MultiplayerManager.otherPlayers[this.crownOwner] : null;
            if (targetPlayer && targetPlayer.mesh) {
                let hit = false;
                
                // 1. positionHistory (過去約0.5秒分) との接触判定 (すり抜け防止)
                if (targetPlayer.positionHistory && targetPlayer.positionHistory.length > 0) {
                    for (let hist of targetPlayer.positionHistory) {
                        let dx = player.position.x - hist.x;
                        let dz = player.position.z - hist.z;
                        let dy = Math.abs(player.position.y - hist.y);
                        if (Math.hypot(dx, dz) < HIT_RADIUS && dy < 3.0) {
                            hit = true; break;
                        }
                    }
                }

                // 2. targetPos (最新の通信から算出した予測位置) との接触判定
                if (!hit && targetPlayer.targetPos) {
                    let dx = player.position.x - targetPlayer.targetPos.x;
                    let dz = player.position.z - targetPlayer.targetPos.z;
                    let dy = Math.abs(player.position.y - targetPlayer.targetPos.y);
                    if (Math.hypot(dx, dz) < HIT_RADIUS && dy < 3.0) {
                        hit = true;
                    }
                }

                if (hit) {
                    this.tryTakeCrown(myId, this.crownOwner);
                }
            }
        }
    },

    tryTakeCrown: function(myId, fromId) {
        let ts = Date.now();
        this.setCrownOwner(myId, ts); // ローカルで即時適用
        
        if (window.MultiplayerManager) {
            window.MultiplayerManager.sendData({
                type: 'mg_plugin_sync',
                data: { action: 'take_crown', userId: myId, timestamp: ts, from: fromId }
            });
        }
        
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#00ff00; font-weight:bold;">👑 王冠を獲得した！ 逃げ切れ！</span>', 'sys');
        }
    },

    // ==========================================
    // 状態の同期と描画更新
    // ==========================================
    handleNetwork: function(data) {
        const mgr = window.MinigameManager;
        const isRetiredUser = (uid) => {
            const d = (mgr && mgr.resultData) ? mgr.resultData.find(x => String(x.id) === String(uid)) : null;
            return !!(d && d.isRetired);
        };
        if (data.action === 'take_crown') {
            const senderId = String(data.userId);
            if (isRetiredUser(senderId)) return;
            const ts = data.timestamp;
            if (typeof ts !== 'number') return;
            // 競合解決: 状態変更直後(300ms以内)に届いた「より古い」主張は先着として勝たせる。
            // それ以外の古い主張（遅延到着）は現在の状態を巻き戻さない。
            const withinCooldown = Date.now() - this.lastCrownStateChangeTime < 300;
            if (ts < this.currentCrownTimestamp && !withinCooldown) return;
            if (ts === this.currentCrownTimestamp && this.crownOwner && senderId >= String(this.crownOwner)) return;
            this.setCrownOwner(senderId, ts);
        } else if (data.action === 'drop_crown') {
            if (typeof data.timestamp === 'number' && data.timestamp < this.currentCrownTimestamp) return;
            this.dropCrown(data.pos, data.timestamp);
        } else if (data.action === 'respawn_crown') {
            if (typeof data.timestamp === 'number' && data.timestamp < this.currentCrownTimestamp) return;
            this.respawnCrown(data.pos, data.timestamp);
        } else if (data.action === 'request_crown_state') {
            // 途中入室者へ現在の王冠状態を教える（状態を持っている参加者のみ応答）
            if (this.currentCrownTimestamp > 0 && this._isParticipant() && !this._isMyRetired() &&
                window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
                window.MultiplayerManager.sendData({
                    type: 'mg_plugin_sync',
                    data: {
                        action: 'crown_state',
                        state: this.crownState,
                        ownerId: this.crownOwner ? String(this.crownOwner) : null,
                        pos: { x: this.crownPos.x, y: this.crownPos.y, z: this.crownPos.z },
                        timestamp: this.currentCrownTimestamp
                    }
                });
            }
        } else if (data.action === 'crown_state') {
            if (typeof data.timestamp !== 'number') return;
            if (data.timestamp < this.currentCrownTimestamp) return;
            this._crownStateReceived = true;
            this._crownStateRequestedAt = 0;
            if (data.state === 'HELD' && data.ownerId) {
                this.setCrownOwner(String(data.ownerId), data.timestamp);
            } else if (data.pos) {
                this.dropCrown(data.pos, data.timestamp);
            }
        }
    },

    setCrownOwner: function(userId, timestamp) {
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        const oldOwner = this.crownOwner;
        
        this.crownState = 'HELD';
        this.crownOwner = String(userId);
        this.currentCrownTimestamp = timestamp;
        this.lastCrownStateChangeTime = Date.now();
        
        // 自分が奪われた場合のペナルティ処理（スタン）
        if (String(oldOwner) === myId && String(userId) !== myId) {
            if (window.SFX) window.SFX.play('crownLost');
            this.handleStunPenalty();
        }
        if (String(userId) === myId && String(oldOwner) !== myId) if (window.SFX) window.SFX.play('crownGet');
        
        if (this.dropCrownSprite) this.dropCrownSprite.visible = false;
        this.syncHeadCrowns();

        // UIの即時同期
        this.syncMyScoreToManager();

        // 自分が取得した場合はアイテムを空にし、取得不能にする
        if (String(userId) === myId) {
            if (window.ItemSystem) {
                window.ItemSystem.mySlotItem = 'crown';
                window.ItemSystem.stackedCount = 0;
                window.ItemSystem.canPickup = false;
                window.ItemSystem.updateSlotUI();
            }
        } else {
            // 他人に奪われた場合、スロットの👑を消す
            if (window.ItemSystem && window.ItemSystem.mySlotItem === 'crown') {
                window.ItemSystem.mySlotItem = null;
                window.ItemSystem.canPickup = true;
                window.ItemSystem.updateSlotUI();
            }
        }
    },

    dropCrown: function(pos, timestamp) {
        this.crownState = 'SPAWNED';
        this.crownOwner = null;
        this.crownPos.copy(pos);
        this.currentCrownTimestamp = timestamp;
        this.lastCrownStateChangeTime = Date.now();

        if (this.dropCrownSprite) {
            this.dropCrownSprite.position.copy(this.crownPos);
            this.dropCrownSprite.visible = true;
        }
        this.syncHeadCrowns();
        this.syncMyScoreToManager();

        if (window.ItemSystem && window.ItemSystem.mySlotItem === 'crown') {
            window.ItemSystem.mySlotItem = null;
            window.ItemSystem.canPickup = true;
            window.ItemSystem.updateSlotUI();
        }
    },

    respawnCrown: function(pos, timestamp) {
        // 出現位置を少し持ち上げる
        let rPos = new THREE.Vector3(pos.x, pos.y + 2.0, pos.z);
        this.dropCrown(rPos, timestamp);
    },

    syncHeadCrowns: function() {
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        
        // 自分自身
        if (String(this.crownOwner) === myId && typeof player !== 'undefined' && player) {
            if (!this.remoteCrownSprites[myId]) {
                const mat = new THREE.SpriteMaterial({ map: this.dropCrownSprite.material.map, transparent: true, alphaTest: 0.5, depthTest: true, depthWrite: true });
                const spr = new THREE.Sprite(mat);
                spr.scale.set(2, 2, 1);
                spr.position.y = 3.5;
                player.add(spr);
                this.remoteCrownSprites[myId] = spr;
            }
            this.remoteCrownSprites[myId].visible = true;
        } else if (this.remoteCrownSprites[myId]) {
            this.remoteCrownSprites[myId].visible = false;
        }

        // 他プレイヤー
        if (window.MultiplayerManager && window.MultiplayerManager.otherPlayers) {
            for (let id in window.MultiplayerManager.otherPlayers) {
                let op = window.MultiplayerManager.otherPlayers[id];
                if (!op.mesh) continue;

                if (String(this.crownOwner) === String(id)) {
                    if (!this.remoteCrownSprites[id]) {
                        const mat = new THREE.SpriteMaterial({ map: this.dropCrownSprite.material.map, transparent: true, alphaTest: 0.5, depthTest: true, depthWrite: true });
                        const spr = new THREE.Sprite(mat);
                        spr.scale.set(2, 2, 1);
                        spr.position.y = 3.5;
                        op.mesh.add(spr);
                        this.remoteCrownSprites[id] = spr;
                    }
                    this.remoteCrownSprites[id].visible = true;
                } else if (this.remoteCrownSprites[id]) {
                    this.remoteCrownSprites[id].visible = false;
                }
            }
        }
    },

    updateVisuals: function(delta, myId) {
        // ドロップ中のアニメーション
        if (this.crownState === 'SPAWNED' && this.dropCrownSprite) {
            this.dropCrownSprite.position.y = this.crownPos.y + Math.sin(performance.now() * 0.003) * 0.5;
        }

        // 矢印ガイドの更新
        if (String(this.crownOwner) === myId || !this.isPlaying || window.isSpectatorMode || typeof player === 'undefined') {
            if (this.guideArrow) this.guideArrow.visible = false;
        } else {
            if (this.guideArrow) {
                this.guideArrow.visible = true;
                let targetPos = null;

                if (this.crownState === 'SPAWNED') {
                    targetPos = this.crownPos;
                } else if (this.crownOwner && window.MultiplayerManager && window.MultiplayerManager.otherPlayers[this.crownOwner]) {
                    targetPos = window.MultiplayerManager.otherPlayers[this.crownOwner].targetPos;
                }

                if (targetPos) {
                    this.updateGuideArrow(targetPos);
                } else {
                    this.guideArrow.visible = false;
                }
            }
        }
    },

    // ==========================================
    // UI・ペナルティ・勝敗
    // ==========================================
    syncMyScoreToManager: function() {
        const myId = this._myId();
        
        let cVal = 0;
        let cText = "-";
        let cStatus = "負け";

        if (this.crownState === 'SPAWNED') {
            cStatus = "引き分け";
        } else if (String(this.crownOwner) === myId) {
            cVal = 1;
            cText = '👑';
            cStatus = "勝ち";
        } else {
            cVal = 0;
            cText = '-';
            cStatus = "負け";
        }

        if (window.MinigameManager && window.MinigameManager.resultData) {
            const myData = window.MinigameManager.resultData.find(d => String(d.id) === myId);
            if (myData && !myData.isRetired) {
                myData.scoreValue = cVal;
                myData.scoreText = cText;
                myData.statusText = cStatus;
                myData.currentScoreValue = cVal;
                myData.currentScoreText = cText;
                myData.currentStatusText = cStatus;
            }
        }

        if (this._canSyncScore() && window.MultiplayerManager && typeof window.MultiplayerManager.sendData === 'function') {
            window.MultiplayerManager.sendData({
                type: 'mg_update_score', userId: myId, scoreValue: cVal, scoreText: cText, statusText: cStatus, isRetired: this._isMyRetired()
            });
        }
        this.updateScoreUI();
    },

    // 奪われた際のスタン処理
    handleStunPenalty: function() {
        if (this.isRespawning) return;
        this.isRespawning = true;
        this.penaltyType = 'stun';
        this.respawnTimer = 3.0; 
        
        if (typeof window.addLog === 'function') {
            window.addLog('<span style="color:#ff4444;">王冠を奪われた！ 3秒間動けません。</span>', 'sys');
        }
        
        if (typeof player !== 'undefined' && player) {
            if (typeof window.setVerticalVelocity === 'function') window.setVerticalVelocity(0);
            if (window.ItemSystem) window.ItemSystem.isOnNet = true; 
        }
    },

    handleFallPenalty: function() {
        if (!this._canFallPenalty()) return;
        if (this.isRespawning) return;
        this.isRespawning = true;
        this.penaltyType = 'fall';
        this.respawnTimer = 3.0; 
        
        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');

        if (String(this.crownOwner) === myId) {
            // ランダムに再配置
            let prng = this.createPRNG(Date.now()); 
            if (this.validFloors.length === 0) this.collectValidFloors();
            let idx = Math.floor(prng() * this.validFloors.length);
            let pos = this.validFloors[idx];
            let ts = Date.now();
            
            this.respawnCrown(pos, ts);
            
            if (window.MultiplayerManager) {
                window.MultiplayerManager.sendData({
                    type: 'mg_plugin_sync', data: { action: 'respawn_crown', pos: pos, timestamp: ts }
                });
            }
            if (typeof window.addLog === 'function') {
                window.addLog('<span style="color:#ffaa00;">王冠を持ったまま落下した！ マップのどこかへ移動した...</span>', 'sys');
            }
        } else {
            if (typeof window.addLog === 'function') {
                window.addLog('<span style="color:#ffaa00;">落下ペナルティ！ 3秒間動けません。</span>', 'sys');
            }
        }
        
        // ★修正: MapManager があればマップ固有のリスポーン位置を使う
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

    finishGame: function() {
        if (!this.isPlaying) return;
        this.isPlaying = false;

        if (window.MinigameManager && window.MinigameManager.resultData) {
            // 自分の最終スコアだけを確定する（他人の分は各自が送信する）
            const myData = window.MinigameManager.resultData.find(d => String(d.id) === this._myId());
            if (myData && !myData.isRetired && this._isParticipant() && !window.isSpectatorMode) {
                myData.scoreValue = this.getScoreValue();
                myData.scoreText = this.getScoreString();
                myData.statusText = this.crownState === 'SPAWNED' ? "引き分け" :
                    (String(this.crownOwner) === this._myId() ? "WIN" : "LOSE");
            }
            window.MinigameManager.endGame();
        }
    },

    onRetire: function(userId) {
        if (String(userId) === this._myId()) this._retired = true;
        if (window.MinigameManager && window.MinigameManager.resultData) {
            const data = window.MinigameManager.resultData.find(d => String(d.id) === String(userId));
            if (data) {
                data.isRetired = true;
                data.scoreValue = -1;
                data.scoreText = "-";
                data.statusText = "リタイア";
            }
        }
    },

    end: function() {
        console.log("[Crown Chase] Game Ended.");
        this.isPlaying = false;
        this.isPrepared = false;
        
        if (window.ItemSystem) window.ItemSystem.isOnNet = false; 
        
        if (typeof player !== 'undefined' && player) {
            player.traverse(child => { if (child.isMesh) child.visible = true; });
        }

        // オリジナルのフックを復元
        if (this.originalExecuteRetire) window.MinigameManager.executeRetire = this.originalExecuteRetire;
        if (this.originalReplyMyScore) window.MinigameManager.replyMyScore = this.originalReplyMyScore;
        if (window.ItemSystem) {
            if (this.originalUpdateSlotUI) window.ItemSystem.updateSlotUI = this.originalUpdateSlotUI;
            if (this.originalUseItem) window.ItemSystem.useItem = this.originalUseItem;
            window.ItemSystem.mySlotItem = null;
            window.ItemSystem.canPickup = true;
            window.ItemSystem.updateSlotUI();
        }

        // メッシュの削除
        if (this.dropCrownSprite && typeof scene !== 'undefined') {
            scene.remove(this.dropCrownSprite);
            this.dropCrownSprite.material.map.dispose();
            this.dropCrownSprite.material.dispose();
            this.dropCrownSprite = null;
        }
        if (this.guideArrow && typeof scene !== 'undefined') {
            scene.remove(this.guideArrow);
            this.guideArrow.material.map.dispose();
            this.guideArrow.material.dispose();
            this.guideArrow.geometry.dispose();
            this.guideArrow = null;
        }
        for (let id in this.remoteCrownSprites) {
            let spr = this.remoteCrownSprites[id];
            if (spr.parent) spr.parent.remove(spr);
            spr.material.dispose();
        }
        this.remoteCrownSprites = {};
        
        if (this.scoreUI) {
            this.scoreUI.remove();
            this.scoreUI = null;
        }
        this.validFloors = [];
        this.currentCrownTimestamp = 0;
    },

    createUI: function() {
        this.scoreUI = document.createElement('div');
        this.scoreUI.id = 'crown-chase-ui';
        
        const screenHeight = window.innerHeight;
        const topExclusionHeight = screenHeight >= 812 ? 98 : 74; 
        
        this.scoreUI.style.cssText = `position: absolute; left: 10px; top: ${topExclusionHeight + 15}px; background: rgba(0,0,0,0.6); border: 2px solid #ffaa00; border-radius: 8px; padding: 2px 10px; color: white; font-size: 14px; font-weight: bold; font-family: monospace; z-index: 100; box-shadow: 0 4px 10px rgba(0,0,0,0.5); pointer-events: none; display: flex; align-items: center; gap: 6px;`;
        
        this.scoreUI.innerHTML = `<span style="font-size:18px; filter: drop-shadow(0 0 5px #ffaa00);">👑</span> <span id="crown-chase-status">待機中</span>`;
        
        const uiLayer = document.getElementById('ui-layer');
        if (uiLayer) uiLayer.appendChild(this.scoreUI);
    },

    updateScoreUI: function() {
        const statusEl = document.getElementById('crown-chase-status');
        if (!statusEl) return;
        
        if (!this.isPlaying) {
            statusEl.innerText = "待機中";
            statusEl.style.color = "#aaaaaa";
            return;
        }

        const myId = String((window.GameState && window.GameState.userInfo) ? window.GameState.userInfo.user_id : 'local');
        
        if (this.crownState === 'SPAWNED') {
            statusEl.innerText = "ドロップ中";
            statusEl.style.color = "#ffffff";
        } else if (String(this.crownOwner) === myId) {
            statusEl.innerText = "逃げ切れ！";
            statusEl.style.color = "#00ff00";
        } else {
            statusEl.innerText = "奪え！";
            statusEl.style.color = "#ff4444";
        }
    },

    // コア連携用インターフェース（リタイア時はペナルティ値を返す）
    getScoreValue: function() {
        if (this._isMyRetired()) return -1;
        return (this.crownState === 'HELD' && String(this.crownOwner) === this._myId()) ? 1 : 0;
    },
    getScoreString: function() {
        if (this._isMyRetired()) return "-";
        return (this.crownState === 'HELD' && String(this.crownOwner) === this._myId()) ? "👑" : "-";
    },
    getStatusString: function() {
        if (this._isMyRetired()) return "リタイア";
        if (this.crownState === 'SPAWNED') return "引き分け";
        return String(this.crownOwner) === this._myId() ? "勝ち" : "負け";
    }
};

